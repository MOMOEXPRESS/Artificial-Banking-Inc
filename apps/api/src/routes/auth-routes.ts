/**
 * Identity routes: sign up, sign in, sessions, memberships, invitations.
 *
 * Replaces "paste a bearer key that never expires" with actual accounts. Bearer
 * keys survive as *machine* credentials for agents and automation; humans use
 * sessions.
 */
import type express from "express";
import { z } from "zod";
import { hashPassword, passwordProblem, verifyPassword } from "../auth/password.js";
import { isExternalOnly } from "../auth/supabase.js";
import {
  CSRF_COOKIE,
  csrfProblem,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  clearSessionCookies,
  newToken,
  parseCookies,
  setSessionCookies,
} from "../auth/session.js";
import { formatMicroToUsdc } from "@policyvault/common";
import { recordObs } from "../platform/observability.js";
import { store, type UserRow } from "../store.js";
import { signupTokenProblem } from "../auth/signup-token.js";
import { KYC_TERMS_VERSION } from "../kyc-kya.js";
import { assertAuthRuntimeReady } from "../auth/key-encryption.js";
import {
  allowUnverifiedSignup,
  emailDeliveryConfigured,
  resolveConsoleUrl,
  sendEmail,
} from "../platform/email.js";

const INVITE_TTL_MS = 7 * 24 * 3600_000;
const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60_000;

export function asyncRoute(
  handler: (req: express.Request, res: express.Response) => Promise<unknown>,
): express.RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
}

const emailSchema = z.string().email().max(200);

/** Resolve the signed-in user from the session cookie, if any. */
export function currentUser(req: express.Request): { user: UserRow; sessionId: string } | null {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  return store.getUserBySessionToken(token) ?? null;
}

function orgMembershipView(m: {
  orgId: string;
  orgName: string;
  orgKind: "buyer" | "seller";
  role: string;
}) {
  return { id: m.orgId, name: m.orgName, role: m.role, kind: m.orgKind };
}

function userView(user: UserRow) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: store.getAccountProfile(user.id)?.avatarUrl ?? null,
    createdAt: user.createdAt,
    emailVerified: Boolean(user.emailVerifiedAt),
  };
}

async function sendVerificationEmail(
  email: string,
  name: string,
  token: string,
): Promise<{ sent: boolean; error?: string }> {
  const console = resolveConsoleUrl();
  if (!console.ok) return { sent: false, error: console.error };
  const link = `${console.url}/console?verify=${encodeURIComponent(token)}`;
  const result = await sendEmail({
    to: email,
    subject: "Verify your ABI account",
    text: `Hi ${name},\n\nVerify your ABI account: ${link}\n\nThis link expires in 24 hours. If you did not create this account, ignore this email.`,
  });
  return result.ok ? { sent: true } : { sent: false, error: result.error };
}

/**
 * Deliberately identical response for "no such account" and "wrong password".
 * Distinguishing them turns the login form into an account-existence oracle.
 */
const LOGIN_FAILED = {
  error: { code: "UNAUTHORIZED", message: "Email or password is incorrect." },
};

export function registerAuthRoutes(app: express.Express) {
  /**
   * Create an account, and an organization to own.
   *
   * Gated the same way org creation is: this mints an owner. Roadmap P3-T5
   * adds email verification, at which point the token gate can relax.
   */
  app.post(
    "/v1/auth/signup",
    asyncRoute(async (req, res) => {
      const gate = signupTokenProblem(req);
      if (gate) {
        return res.status(403).json({ error: { code: "UNAUTHORIZED", message: gate } });
      }

      const body = z
        .object({
          email: emailSchema,
          name: z.string().min(1).max(80),
          password: z.string(),
          orgName: z.string().min(1).max(80).optional(),
          /** Accept an invitation instead of creating a new org. */
          invitationToken: z.string().optional(),
          /** The console's "I accept the Terms and Privacy Notice" box. */
          acceptTerms: z.boolean().optional(),
        })
        .parse(req.body);

      const pwProblem = passwordProblem(body.password);
      if (pwProblem) {
        return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: pwProblem } });
      }

      const skipVerify = allowUnverifiedSignup();
      if (process.env.NODE_ENV === "production" && !emailDeliveryConfigured() && !skipVerify) {
        return res.status(503).json({
          error: {
            code: "EMAIL_DELIVERY_UNAVAILABLE",
            message:
              "Account verification email is not configured. On the API host set BREVO_API_KEY " +
              "(recommended free path), ABI_NOTIFY_EMAIL_FROM (your Brevo-verified sender), " +
              "and ABI_CONSOLE_URL. Optional fallback: RESEND_API_KEY. " +
              "For testnet-only demos without mail, set ABI_ALLOW_UNVERIFIED_SIGNUP=1 " +
              "(refused when CHAIN=base).",
          },
        });
      }
      if (!skipVerify) {
        const console = resolveConsoleUrl();
        if (!console.ok) {
          return res.status(503).json({
            error: { code: "EMAIL_DELIVERY_UNAVAILABLE", message: console.error },
          });
        }
      }

      const invitation = body.invitationToken
        ? store.findLiveInvitationByToken(body.invitationToken)
        : undefined;
      if (body.invitationToken && !invitation) {
        return res.status(400).json({
          error: { code: "INVALID_INVITATION", message: "That invitation is invalid or expired." },
        });
      }
      if (invitation && invitation.email !== body.email.trim().toLowerCase()) {
        return res.status(400).json({
          error: {
            code: "INVALID_INVITATION",
            message: "This invitation was issued to a different email address.",
          },
        });
      }

      // Check secret-dependent org and session operations before committing a user.
      // This prevents a configuration error from leaving an orphan account.
      assertAuthRuntimeReady();

      const verificationToken = newToken();
      const created = store.createAccountWithOrg({
        email: body.email,
        name: body.name,
        ...(body.orgName ? { orgName: body.orgName } : {}),
        passwordHash: await hashPassword(body.password),
        ...(body.invitationToken ? { invitationToken: body.invitationToken } : {}),
        verificationToken,
        verificationTtlMs: VERIFY_EMAIL_TTL_MS,
        markEmailVerified: skipVerify,
      });
      if (created.status === "created" && body.acceptTerms) {
        store.recordTermsAcceptance(created.user.id, KYC_TERMS_VERSION);
      }
      if (created.status === "conflict") {
        return res.status(409).json({
          error: { code: "EMAIL_IN_USE", message: "An account with that email already exists." },
        });
      }
      if (created.status === "invalid_invitation") {
        return res.status(400).json({
          error: { code: "INVALID_INVITATION", message: "That invitation is invalid or expired." },
        });
      }
      if (created.status === "email_mismatch") {
        return res.status(400).json({
          error: {
            code: "INVALID_INVITATION",
            message: "This invitation was issued to a different email address.",
          },
        });
      }

      if (skipVerify) {
        issueSession(res, created.user, req);
        return res.status(201).json({
          user: userView(created.user),
          org: { id: created.orgId, role: created.role },
          verificationRequired: false,
          emailSent: false,
          note: "Signed up without email verification (ABI_ALLOW_UNVERIFIED_SIGNUP). Testnet/demo only.",
        });
      }

      const delivery = await sendVerificationEmail(
        created.user.email,
        created.user.name,
        verificationToken,
      );
      if (!delivery.sent && process.env.NODE_ENV === "production") {
        return res.status(503).json({
          error: {
            code: "EMAIL_DELIVERY_FAILED",
            message:
              "Your account was created, but the verification email could not be sent. " +
              "Check SMTP/Resend configuration on the API host, then use Resend verification. " +
              (delivery.error ? `(${delivery.error})` : ""),
          },
          user: userView(created.user),
          org: { id: created.orgId, role: created.role },
          verificationRequired: true,
          emailSent: false,
        });
      }
      res.status(201).json({
        user: userView(created.user),
        org: { id: created.orgId, role: created.role },
        verificationRequired: true,
        emailSent: delivery.sent,
        ...(process.env.NODE_ENV !== "production" && !delivery.sent
          ? { devVerificationToken: verificationToken }
          : {}),
        note: delivery.sent
          ? "Verify your email before signing in. The link expires in 24 hours."
          : "Email could not be sent. Use the development verification token or fix mail config.",
      });
    }),
  );

  app.post("/v1/auth/email/verify", (req, res) => {
    const body = z.object({ token: z.string().min(1) }).parse(req.body);
    const user = store.consumeEmailVerification(body.token);
    if (!user) {
      return res.status(400).json({
        error: {
          code: "INVALID_TOKEN",
          message: "That verification link is invalid, used, or expired.",
        },
      });
    }
    issueSession(res, user, req);
    res.json({
      user: userView(user),
      orgs: store.listMembershipsForUser(user.id).map(orgMembershipView),
    });
  });

  app.post(
    "/v1/auth/email/resend",
    asyncRoute(async (req, res) => {
      const body = z.object({ email: emailSchema }).parse(req.body);
      const found = store.findUserCredentialsByEmail(body.email);
      let devVerificationToken: string | undefined;
      let deliveryError: string | undefined;
      if (found && !found.disabled && !found.user.emailVerifiedAt) {
        const token = newToken();
        store.revokeEmailVerifications(found.user.id);
        store.createEmailVerification(found.user.id, token, VERIFY_EMAIL_TTL_MS);
        const delivery = await sendVerificationEmail(found.user.email, found.user.name, token);
        if (!delivery.sent) {
          res.setHeader("x-abi-email-delivery", "unavailable");
          deliveryError = delivery.error;
        }
        if (process.env.NODE_ENV !== "production" && !delivery.sent) {
          devVerificationToken = token;
        }
      }
      res.json({
        ok: true,
        note: deliveryError
          ? `If an unverified account exists for that address, a verification link could not be sent (${deliveryError}).`
          : "If an unverified account exists for that address, a verification link is on its way.",
        ...(devVerificationToken ? { devVerificationToken } : {}),
        ...(deliveryError ? { emailSent: false, emailError: deliveryError } : { emailSent: true }),
      });
    }),
  );

  app.post(
    "/v1/auth/login",
    asyncRoute(async (req, res) => {
      const body = z
        .object({
          email: emailSchema,
          password: z.string(),
          mfaCode: z.string().max(100).optional(),
        })
        .parse(req.body);
      const found = store.findUserCredentialsByEmail(body.email);

      if (!found) {
        // Spend comparable time on the miss so response latency does not reveal
        // whether the account exists.
        await verifyPassword(body.password, "s2:16384:8:1:00:00");
        return res.status(401).json(LOGIN_FAILED);
      }
      if (found.disabled || isExternalOnly(found.user.id))
        return res.status(401).json(LOGIN_FAILED);
      if (!(await verifyPassword(body.password, found.passwordHash))) {
        return res.status(401).json(LOGIN_FAILED);
      }
      if (!found.user.emailVerifiedAt) {
        return res.status(403).json({
          error: { code: "EMAIL_NOT_VERIFIED", message: "Verify your email before signing in." },
        });
      }

      // Sign-in uses the verified password. Enrolled factors remain available
      // for explicit step-up actions and are not consumed by login.
      store.markUserLogin(found.user.id);
      issueSession(res, found.user, req);
      res.json({
        user: userView(found.user),
        orgs: store.listMembershipsForUser(found.user.id).map(orgMembershipView),
      });
    }),
  );

  app.post("/v1/auth/logout", (req, res) => {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (token) store.revokeUserSessionByToken(token);
    clearSessionCookies(res);
    res.json({ ok: true });
  });

  /** Sign out on every device: revoke all of this user's sessions, this one included. */
  app.post("/v1/auth/logout-all", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    const revoked = store.revokeAllUserSessions(me.user.id);
    clearSessionCookies(res);
    res.json({ ok: true, revoked });
  });

  app.get("/v1/auth/me", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    res.json({
      user: userView(me.user),
      passwordManagedExternally: isExternalOnly(me.user.id),
      orgs: store.listMembershipsForUser(me.user.id).map(orgMembershipView),
      csrfToken: parseCookies(req)[CSRF_COOKIE] ?? null,
    });
  });

  app.patch("/v1/auth/me", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    const csrf = csrfProblem(req);
    if (csrf) return res.status(403).json({ error: { code: "CSRF_FAILED", message: csrf } });
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        avatarUrl: z.string().max(140000).nullable().optional(),
      })
      .parse(req.body);
    if (body.avatarUrl) {
      const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.avatarUrl);
      const image = match ? Buffer.from(match[1]!, "base64") : Buffer.alloc(0);
      if (
        image.length < 24 ||
        image.length > 100000 ||
        !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        image.toString("ascii", 12, 16) !== "IHDR" ||
        image.readUInt32BE(16) < 1 ||
        image.readUInt32BE(20) < 1 ||
        image.readUInt32BE(16) > 512 ||
        image.readUInt32BE(20) > 512
      )
        return res.status(400).json({
          error: {
            code: "INVALID_AVATAR",
            message: "Use a PNG profile picture up to 512 pixels and 100 KB.",
          },
        });
    }
    store.saveAccountProfile(me.user.id, body.name, body.avatarUrl);
    return res.json({ user: userView(store.getUser(me.user.id)!) });
  });

  app.get("/v1/auth/sessions", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    res.json({
      sessions: store.listUserSessions(me.user.id).map((session) => ({
        ...session,
        current: session.id === me.sessionId,
      })),
    });
  });

  app.delete("/v1/auth/sessions/:sessionId", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    if (req.params.sessionId === me.sessionId) {
      return res.status(400).json({
        error: { code: "CURRENT_SESSION", message: "Use Sign out to end the current session." },
      });
    }
    if (!store.revokeUserSession(me.user.id, req.params.sessionId)) {
      return res.status(404).json({ error: { code: "NOT_FOUND" } });
    }
    res.json({ ok: true });
  });

  app.post(
    "/v1/auth/change-password",
    asyncRoute(async (req, res) => {
      const me = currentUser(req);
      if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
      if (isExternalOnly(me.user.id))
        return res.status(409).json({
          error: {
            code: "EXTERNAL_IDENTITY",
            message:
              "Use your Google or GitHub account to manage sign-in. No ABI password was created.",
          },
        });
      const body = z
        .object({
          currentPassword: z.string().max(1024),
          newPassword: z.string().max(1024),
          /** Optional server-side check of the console's confirmation field. */
          confirmPassword: z.string().max(1024).optional(),
          /** Sign this session out too (default keeps it; every other session is revoked). */
          signOutEverywhere: z.boolean().optional(),
        })
        .parse(req.body);

      const found = store.findUserCredentialsByEmail(me.user.email);
      if (!found || !(await verifyPassword(body.currentPassword, found.passwordHash))) {
        return res.status(403).json({
          error: { code: "UNAUTHORIZED", message: "Current password is incorrect." },
        });
      }
      if (body.confirmPassword !== undefined && body.confirmPassword !== body.newPassword) {
        return res.status(400).json({
          error: { code: "VALIDATION_ERROR", message: "New password and confirmation differ." },
        });
      }
      if (body.newPassword === body.currentPassword) {
        return res.status(400).json({
          error: {
            code: "VALIDATION_ERROR",
            message: "Choose a new password different from the current one.",
          },
        });
      }
      const problem = passwordProblem(body.newPassword);
      if (problem) {
        return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: problem } });
      }

      // Every other session is revoked — changing a password must not leave a
      // stolen session alive. The session that proved the current password
      // stays signed in unless the caller asks to sign out everywhere.
      const keep = body.signOutEverywhere ? undefined : me.sessionId;
      store.setUserPassword(me.user.id, await hashPassword(body.newPassword), {
        keepSessionId: keep,
      });
      if (!keep) clearSessionCookies(res);
      res.json({
        ok: true,
        signedOut: !keep,
        note: keep
          ? "Password changed. Every other session was signed out."
          : "Password changed. All sessions signed out — sign in again.",
      });
    }),
  );

  // -------------------------------------------------------------- invitations

  /** Owner-only: invite a colleague to this org by email. */
  app.post(
    "/v1/auth/orgs/:orgId/invitations",
    asyncRoute(async (req, res) => {
      const gate = requireOwner(req, res, true);
      if (!gate) return;
      const body = z
        .object({
          email: emailSchema,
          delivery: z.enum(["email", "link", "both"]).default("email"),
          role: z.enum(["owner", "admin", "member", "approver", "viewer"]).default("member"),
        })
        .parse(req.body);

      const actor = store.getMembership(gate.user.id, gate.orgId)!;
      if (actor.role !== "owner" && !["admin", "member"].includes(body.role))
        return res.status(403).json({ error: { code: "OWNER_REQUIRED" } });
      if (store.listMembersOfOrg(gate.orgId).some((m) => m.email === body.email))
        return res.status(409).json({
          error: { code: "ALREADY_MEMBER", message: "This person already belongs to the team." },
        });
      const token = newToken();
      const invitation = store.createInvitation({
        orgId: gate.orgId,
        email: body.email,
        role: body.role,
        token,
        invitedBy: gate.user.id,
        ttlMs: INVITE_TTL_MS,
      });
      const console = resolveConsoleUrl();
      let emailSent = false;
      let emailError: string | undefined;
      let emailProvider: string | undefined;
      let emailMessageId: string | undefined;
      if (body.delivery === "link") {
        // Explicit link delivery does not attempt email.
      } else if (!console.ok) {
        emailError = console.error;
      } else {
        const inviteLink = `${console.url}/console?invite=${encodeURIComponent(token)}`;
        const delivery = await sendEmail({
          to: invitation.email,
          subject: "You have been invited to an ABI organization",
          text: `You were invited to join an ABI organization as ${invitation.role}.\n\nAccept the invitation and create or sign in to your account: ${inviteLink}\n\nThis link expires in seven days. If you did not expect this invitation, ignore this email.`,
        });
        emailSent = delivery.ok;
        if (!delivery.ok) emailError = delivery.error;
        else {
          emailProvider = delivery.provider;
          emailMessageId = delivery.messageId;
        }
        recordObs({
          name: emailSent ? "team.invitation_email_accepted" : "team.invitation_email_failed",
          orgId: gate.orgId,
          attrs: {
            invitationId: invitation.id,
            ...(delivery.ok
              ? { provider: delivery.provider, messageId: delivery.messageId }
              : { code: delivery.code }),
          },
        });
      }
      res.status(201).json({
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
        },
        invitationLink: console.ok
          ? `${console.url}/console?invite=${encodeURIComponent(token)}`
          : null,
        ...(!emailSent ? { invitationToken: token } : {}),
        emailSent,
        emailStatus: body.delivery === "link" ? "not_requested" : emailSent ? "accepted" : "failed",
        ...(emailProvider ? { emailProvider } : {}),
        ...(emailMessageId ? { emailMessageId } : {}),
        ...(emailError ? { emailError } : {}),
        note:
          body.delivery === "link"
            ? "Share this personal invitation link with the invited email address."
            : emailSent
              ? "Invitation sent. The invitee can accept it with the invited email address."
              : "Email is unavailable; share this invitation token securely with the invitee.",
      });
    }),
  );

  app.get("/v1/auth/orgs/:orgId/invitations", (req, res) => {
    const gate = requireOwner(req, res, true);
    if (!gate) return;
    res.json({ invitations: store.listInvitations(gate.orgId) });
  });

  app.delete("/v1/auth/orgs/:orgId/invitations/:id", (req, res) => {
    const gate = requireOwner(req, res, true);
    if (!gate) return;
    if (!store.revokeInvitation(gate.orgId, req.params.id)) {
      return res.status(404).json({ error: { code: "NOT_FOUND" } });
    }
    res.json({ ok: true });
  });

  /** Accept an invitation as an already-registered user. */
  app.post("/v1/auth/invitations/accept", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    const body = z.object({ invitationToken: z.string() }).parse(req.body);

    const result = store.acceptInvitationForUser(me.user.id, me.user.email, body.invitationToken);
    if (result.status === "invalid") {
      return res.status(400).json({
        error: { code: "INVALID_INVITATION", message: "That invitation is invalid or expired." },
      });
    }
    if (result.status === "email_mismatch") {
      return res.status(403).json({
        error: {
          code: "INVALID_INVITATION",
          message: "This invitation was issued to a different email address.",
        },
      });
    }
    res.json({ ok: true, org: { id: result.orgId, role: result.role } });
  });

  // ------------------------------------------------------------------ members

  app.get("/v1/auth/orgs/:orgId/members", (req, res) => {
    const me = currentUser(req);
    if (!me) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    const membership = store.getMembership(me.user.id, req.params.orgId);
    if (!membership) return res.status(403).json({ error: { code: "UNAUTHORIZED" } });
    res.json({
      members: store.listMembersOfOrg(req.params.orgId).map((m) => ({
        userId: m.userId,
        email: m.email,
        name: m.name,
        role: m.role,
        joinedAt: m.createdAt,
      })),
    });
  });

  app.patch("/v1/auth/orgs/:orgId/members/:userId", (req, res) => {
    const gate = requireOwner(req, res, true);
    if (!gate) return;
    const body = z
      .object({ role: z.enum(["owner", "admin", "member", "approver", "viewer"]) })
      .parse(req.body);
    const target = store.getMembership(req.params.userId, gate.orgId);
    if (!target) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    if (
      store.getMembership(gate.user.id, gate.orgId)?.role !== "owner" &&
      (!["admin", "member"].includes(body.role) || !["admin", "member"].includes(target.role))
    )
      return res.status(403).json({ error: { code: "OWNER_REQUIRED" } });
    const outcome = store.changeMembershipRole(gate.orgId, req.params.userId, body.role);
    if (outcome === "last_owner")
      return res
        .status(409)
        .json({ error: { code: "LAST_OWNER", message: "Keep at least one owner on the team." } });
    return res.json({ ok: outcome === "ok" });
  });

  app.delete("/v1/auth/orgs/:orgId/members/:userId", (req, res) => {
    const gate = requireOwner(req, res, true);
    if (!gate) return;
    const target = store.getMembership(req.params.userId, gate.orgId);
    if (!target) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    if (
      store.getMembership(gate.user.id, gate.orgId)?.role !== "owner" &&
      !["admin", "member"].includes(target.role)
    )
      return res.status(403).json({ error: { code: "OWNER_REQUIRED" } });
    // Removing the last owner would strand the organization with nobody able
    // to administer it — and there is no support channel to recover from that.
    if (target.role === "owner" && store.countOwners(gate.orgId) <= 1) {
      return res.status(409).json({
        error: {
          code: "LAST_OWNER",
          message: "An organization must keep at least one owner. Promote someone else first.",
        },
      });
    }
    store.revokeMembership(req.params.userId, gate.orgId);
    res.json({ ok: true });
  });

  // -------------------------------------------------------------- go live

  /**
   * Owner-only: make sure this org is on live books.
   *
   * Sandbox mode is gone — every org is live and testnet vs mainnet is the
   * deployment's CHAIN. Orgs created before that are moved at boot
   * (migrateSandboxOrgsToLive); this route runs the same atomic step on
   * demand, so the console's old "Switch to live" never needs a manual
   * Treasury clean-up first: any simulated balance is written off with a
   * `sandbox_writeoff:go_live` journal and nothing is sent on-chain.
   * Asking for "sandbox" is refused.
   */
  app.post("/v1/auth/orgs/:orgId/ledger-mode", (req, res) => {
    const gate = requireOwner(req, res);
    if (!gate) return;
    const parsed = z.object({ mode: z.string() }).safeParse(req.body);
    if (!parsed.success || parsed.data.mode !== "live") {
      return res.status(410).json({
        error: {
          code: "SANDBOX_REMOVED",
          message:
            "Sandbox mode was removed. Every organization is live (Base Sepolia testnet on this deployment).",
        },
      });
    }
    const result = store.retireSandbox(gate.orgId, { actor: gate.user.id, reason: "go_live" });
    if (result.changed) {
      recordObs({
        name: "org.sandbox.retired",
        orgId: gate.orgId,
        attrs: {
          from: result.previousMode,
          by: gate.user.id,
          writtenOffUsdc: formatMicroToUsdc(result.writtenOffMicro),
          journalId: result.journalId ?? "",
        },
      });
    }
    res.json({
      ok: true,
      ledgerMode: "live",
      changed: result.changed,
      writtenOffUsdc: formatMicroToUsdc(result.writtenOffMicro),
      remainingUnbackedUsdc: formatMicroToUsdc(result.remainingUnbackedMicro),
      journalId: result.journalId,
      assetsZeroed: result.assetsZeroed.map((a) => ({
        assetId: a.assetId,
        amountMicro: a.amountMicro.toString(),
      })),
    });
  });

  // ------------------------------------------------------------------ helpers

  function issueSession(res: express.Response, user: UserRow, req: express.Request) {
    const sessionToken = newToken();
    const csrfToken = newToken();
    store.createUserSession({
      userId: user.id,
      token: sessionToken,
      ttlMs: SESSION_TTL_MS,
      userAgent: req.header("user-agent") ?? undefined,
      ip: req.ip,
    });
    setSessionCookies(res, sessionToken, csrfToken);
  }

  function requireOwner(
    req: express.Request,
    res: express.Response,
    allowAdmin = false,
  ): { user: UserRow; orgId: string } | null {
    const me = currentUser(req);
    if (!me) {
      res.status(401).json({ error: { code: "UNAUTHORIZED" } });
      return null;
    }
    const csrf = csrfProblem(req);
    if (csrf) {
      res.status(403).json({ error: { code: "CSRF_FAILED", message: csrf } });
      return null;
    }
    const orgId = req.params.orgId;
    const membership = store.getMembership(me.user.id, orgId);
    if (
      !membership ||
      (membership.role !== "owner" && !(allowAdmin && membership.role === "admin"))
    ) {
      res.status(403).json({
        error: { code: "UNAUTHORIZED", message: "This action requires an organization owner." },
      });
      return null;
    }
    return { user: me.user, orgId };
  }
}
