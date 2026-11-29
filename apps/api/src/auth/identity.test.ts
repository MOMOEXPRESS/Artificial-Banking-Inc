/**
 * Identity: accounts, sessions, memberships, invitations, CSRF.
 *
 * Before this there were no users. "Signing in" meant pasting a bearer key that
 * never expired, lived in browser localStorage, and could not be rotated — so
 * any XSS was permanent total compromise, a lost key was a lost organization,
 * and approvals recorded whatever display name the client sent.
 *
 * Driven over real HTTP so the cookie and CSRF behaviour is exercised as a
 * browser would meet it.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pv-identity-"));
process.env.POLICYVAULT_DB = join(dir, "identity.db");
process.env.ABI_KEY_PEPPER = "test-pepper";
process.env.ABI_NO_LISTEN = "1";
process.env.POLICYVAULT_MOCK_TRANSFER = "1";
process.env.ABI_CHAT_LLM = "0";
process.env.ABI_CHAT_AGENT = "0";

const { app } = await import("../index.js");
const { hashPassword, passwordProblem, verifyPassword } = await import("./password.js");

let base = "";
let server: ReturnType<typeof app.listen>;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server?.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

/** Minimal cookie jar — enough to behave like a browser for these flows. */
class Jar {
  private jar = new Map<string, string>();

  absorb(res: Response) {
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(";");
      const eq = pair!.indexOf("=");
      const k = pair!.slice(0, eq);
      const v = pair!.slice(eq + 1);
      if (v === "") this.jar.delete(k);
      else this.jar.set(k, v);
    }
  }

  header() {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  get(name: string) {
    return this.jar.get(name);
  }

  get csrf() {
    return decodeURIComponent(this.jar.get("abi_csrf") ?? "");
  }
}

async function call(
  path: string,
  opts: { method?: string; body?: unknown; jar?: Jar; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
  if (opts.jar) {
    const cookie = opts.jar.header();
    if (cookie) headers.cookie = cookie;
    if (opts.jar.csrf) headers["x-abi-csrf"] = opts.jar.csrf;
  }
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  opts.jar?.absorb(res);
  return res;
}

const PASSWORD = "correct-horse-battery";
let seq = 0;
const uniqueEmail = () => `user${++seq}-${Date.now()}@example.com`;

async function signup(jar: Jar, email = uniqueEmail(), orgName = "Acme") {
  const res = await call("/v1/auth/signup", {
    method: "POST",
    jar,
    body: { email, name: "Test User", password: PASSWORD, orgName },
  });
  const body = (await res.clone().json()) as { devVerificationToken?: string };
  if (body.devVerificationToken) {
    await call("/v1/auth/email/verify", {
      method: "POST",
      jar,
      body: { token: body.devVerificationToken },
    });
  }
  return { res, email };
}

describe("password hashing", () => {
  it("verifies a correct password and rejects a wrong one", async () => {
    const stored = await hashPassword(PASSWORD);
    assert.equal(await verifyPassword(PASSWORD, stored), true);
    assert.equal(await verifyPassword("wrong", stored), false);
  });

  it("produces a different hash each time (salted)", async () => {
    assert.notEqual(await hashPassword(PASSWORD), await hashPassword(PASSWORD));
  });

  it("returns false for malformed stored values instead of throwing", async () => {
    for (const bad of ["", "garbage", "s2:only:three", "s9:16384:8:1:aa:bb"]) {
      assert.equal(await verifyPassword(PASSWORD, bad), false);
    }
  });

  it("enforces a minimum length and rejects obvious passwords", () => {
    assert.ok(passwordProblem("short"));
    assert.ok(passwordProblem("password123"));
    assert.equal(passwordProblem(PASSWORD), null);
  });
});

describe("signup and login", () => {
  it("requires a one-time email verification before issuing a session", async () => {
    const email = uniqueEmail();
    const pendingJar = new Jar();
    const created = await call("/v1/auth/signup", {
      method: "POST",
      jar: pendingJar,
      body: { email, name: "Test User", password: PASSWORD, orgName: "Acme" },
    });
    assert.equal(created.status, 201);
    assert.equal(pendingJar.get("abi_session"), undefined);
    const body = (await created.json()) as { devVerificationToken?: string };
    assert.ok(body.devVerificationToken);

    const blocked = await call("/v1/auth/login", {
      method: "POST",
      body: { email, password: PASSWORD },
    });
    assert.equal(blocked.status, 403);
    assert.equal(
      ((await blocked.json()) as { error: { code: string } }).error.code,
      "EMAIL_NOT_VERIFIED",
    );

    const verifiedJar = new Jar();
    const verified = await call("/v1/auth/email/verify", {
      method: "POST",
      jar: verifiedJar,
      body: { token: body.devVerificationToken },
    });
    assert.equal(verified.status, 200);
    assert.ok(verifiedJar.get("abi_session"));
    const replay = await call("/v1/auth/email/verify", {
      method: "POST",
      body: { token: body.devVerificationToken },
    });
    assert.equal(replay.status, 400);
  });

  it("creates an account, an org, and an owner membership", async () => {
    const jar = new Jar();
    const { res } = await signup(jar);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { org: { role: string } };
    assert.equal(body.org.role, "owner");
    assert.ok(jar.get("abi_session"), "session cookie issued");
    assert.ok(jar.get("abi_csrf"), "csrf cookie issued");
  });

  it("refuses a duplicate email", async () => {
    const jar = new Jar();
    const { email } = await signup(jar);
    const dup = await call("/v1/auth/signup", {
      method: "POST",
      body: { email, name: "Impostor", password: PASSWORD, orgName: "Other" },
    });
    assert.equal(dup.status, 409);
  });

  it("refuses a weak password", async () => {
    const res = await call("/v1/auth/signup", {
      method: "POST",
      body: { email: uniqueEmail(), name: "X", password: "short", orgName: "Y" },
    });
    assert.equal(res.status, 400);
  });

  it("returns JSON validation errors without terminating the API", async () => {
    const invalid = await call("/v1/auth/signup", { method: "POST", body: {} });
    assert.equal(invalid.status, 400);
    assert.equal(
      ((await invalid.json()) as { error: { code: string } }).error.code,
      "VALIDATION_ERROR",
    );
    assert.equal((await call("/health")).status, 200);
  });

  it("gives the same answer for a wrong password and a missing account", async () => {
    // Distinguishing them turns the login form into an account-existence oracle.
    const jar = new Jar();
    const { email } = await signup(jar);

    const wrongPw = await call("/v1/auth/login", {
      method: "POST",
      body: { email, password: "not-the-password" },
    });
    const noSuchUser = await call("/v1/auth/login", {
      method: "POST",
      body: { email: uniqueEmail(), password: PASSWORD },
    });

    assert.equal(wrongPw.status, 401);
    assert.equal(noSuchUser.status, 401);
    assert.deepEqual(await wrongPw.json(), await noSuchUser.json());
  });

  it("signs in and reports memberships", async () => {
    const setup = new Jar();
    const { email } = await signup(setup, uniqueEmail(), "Sign In Co");

    const jar = new Jar();
    const res = await call("/v1/auth/login", {
      method: "POST",
      jar,
      body: { email, password: PASSWORD },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { orgs: { name: string; role: string }[] };
    assert.equal(body.orgs.length, 1);
    assert.equal(body.orgs[0]!.role, "owner");
  });
});

describe("sessions", () => {
  it("authorizes guardian routes with a cookie, no bearer key", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "Cookie Co");

    const res = await call("/v1/guardian/org", { jar });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { actor: { role: string } };
    assert.equal(body.actor.role, "owner");
  });

  it("rejects a request with no credential at all", async () => {
    assert.equal((await call("/v1/guardian/org")).status, 401);
  });

  it("stops working after logout", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "Logout Co");
    assert.equal((await call("/v1/guardian/org", { jar })).status, 200);

    await call("/v1/auth/logout", { method: "POST", jar });
    assert.equal((await call("/v1/guardian/org", { jar })).status, 401);
  });

  it("lists and revokes only this user's other active sessions", async () => {
    const email = uniqueEmail();
    const owner = new Jar();
    await signup(owner, email, "Sessions Co");
    const other = new Jar();
    await call("/v1/auth/login", {
      method: "POST",
      jar: other,
      body: { email, password: PASSWORD },
    });

    const listed = await call("/v1/auth/sessions", { jar: owner });
    assert.equal(listed.status, 200);
    const sessions = ((await listed.json()) as { sessions: { id: string; current: boolean }[] })
      .sessions;
    assert.equal(sessions.length, 2);
    const current = sessions.find((session) => session.current);
    const target = sessions.find((session) => !session.current);
    assert.ok(current && target);
    assert.equal(
      (await call(`/v1/auth/sessions/${current.id}`, { method: "DELETE", jar: owner })).status,
      400,
      "the current browser must use Sign out rather than revoke itself",
    );
    assert.equal(
      (await call(`/v1/auth/sessions/${target.id}`, { method: "DELETE", jar: owner })).status,
      200,
    );
    assert.equal((await call("/v1/guardian/org", { jar: other })).status, 401);
  });

  it("revokes every session when the password changes", async () => {
    const jar = new Jar();
    const { email } = await signup(jar, uniqueEmail(), "Rotate Co");

    // A second, independent session for the same user.
    const other = new Jar();
    await call("/v1/auth/login", {
      method: "POST",
      jar: other,
      body: { email, password: PASSWORD },
    });
    assert.equal((await call("/v1/guardian/org", { jar: other })).status, 200);

    const changed = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: { currentPassword: PASSWORD, newPassword: "a-brand-new-password-1" },
    });
    assert.equal(changed.status, 200);

    // A stolen session must not survive the action taken to contain it.
    assert.equal((await call("/v1/guardian/org", { jar: other })).status, 401);
  });

  it("refuses a password change without the current password", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "Guarded Co");
    const res = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: { currentPassword: "wrong", newPassword: "another-valid-password" },
    });
    assert.equal(res.status, 403);
  });
});

describe("CSRF", () => {
  it("rejects a cookie-authenticated mutation with no CSRF header", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "CSRF Co");

    // Cookies ride along automatically on a cross-site form post; the header
    // cannot be forged, so its absence must be fatal.
    const res = await fetch(`${base}/v1/guardian/freeze`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: jar.header() },
      body: JSON.stringify({ reason: "csrf-attempt" }),
    });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "CSRF_FAILED");
  });

  it("allows the same mutation when the header matches the cookie", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "CSRF OK Co");
    const res = await call("/v1/guardian/freeze", {
      method: "POST",
      jar,
      body: { reason: "legit" },
    });
    assert.equal(res.status, 200);
  });

  it("does not require CSRF for reads", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "Read Co");
    const res = await fetch(`${base}/v1/guardian/org`, { headers: { cookie: jar.header() } });
    assert.equal(res.status, 200);
  });
});

describe("invitations and membership", () => {
  it("invites a colleague, who joins with the role they were given", async () => {
    const ownerJar = new Jar();
    const signupRes = await signup(ownerJar, uniqueEmail(), "Invite Co");
    const orgId = ((await signupRes.res.json()) as { org: { id: string } }).org.id;

    const inviteeEmail = uniqueEmail();
    const invite = await call(`/v1/auth/orgs/${orgId}/invitations`, {
      method: "POST",
      jar: ownerJar,
      body: { email: inviteeEmail, role: "viewer" },
    });
    assert.equal(invite.status, 201);
    const token = ((await invite.json()) as { invitationToken: string }).invitationToken;

    const inviteeJar = new Jar();
    const joined = await call("/v1/auth/signup", {
      method: "POST",
      jar: inviteeJar,
      body: {
        email: inviteeEmail,
        name: "Invited",
        password: PASSWORD,
        invitationToken: token,
      },
    });
    assert.equal(joined.status, 201);
    const joinedBody = (await joined.json()) as {
      org: { role: string };
      devVerificationToken: string;
    };
    assert.equal(joinedBody.org.role, "viewer");
    await call("/v1/auth/email/verify", {
      method: "POST",
      jar: inviteeJar,
      body: { token: joinedBody.devVerificationToken },
    });

    // The role is enforced, not merely recorded: viewers cannot move money.
    const denied = await call("/v1/guardian/freeze", {
      method: "POST",
      jar: inviteeJar,
      body: { reason: "should be refused" },
    });
    assert.equal(denied.status, 403);
  });

  it("refuses an invitation redeemed by a different email", async () => {
    const ownerJar = new Jar();
    const signupRes = await signup(ownerJar, uniqueEmail(), "Strict Invite Co");
    const orgId = ((await signupRes.res.json()) as { org: { id: string } }).org.id;

    const invite = await call(`/v1/auth/orgs/${orgId}/invitations`, {
      method: "POST",
      jar: ownerJar,
      body: { email: uniqueEmail(), role: "approver" },
    });
    const token = ((await invite.json()) as { invitationToken: string }).invitationToken;

    const res = await call("/v1/auth/signup", {
      method: "POST",
      body: {
        email: uniqueEmail(),
        name: "Wrong Person",
        password: PASSWORD,
        invitationToken: token,
      },
    });
    assert.equal(res.status, 400);
  });

  it("refuses an unknown invitation token", async () => {
    const res = await call("/v1/auth/signup", {
      method: "POST",
      body: {
        email: uniqueEmail(),
        name: "Nobody",
        password: PASSWORD,
        invitationToken: "not-a-real-token",
      },
    });
    assert.equal(res.status, 400);
  });

  it("refuses to remove the last owner", async () => {
    const jar = new Jar();
    const signupRes = await signup(jar, uniqueEmail(), "Last Owner Co");
    const body = (await signupRes.res.json()) as { org: { id: string }; user: { id: string } };

    const res = await call(`/v1/auth/orgs/${body.org.id}/members/${body.user.id}`, {
      method: "DELETE",
      jar,
    });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "LAST_OWNER");
  });

  it("keeps one org's members invisible to another org's owner", async () => {
    const a = new Jar();
    const aRes = await signup(a, uniqueEmail(), "Org A");
    const aOrg = ((await aRes.res.json()) as { org: { id: string } }).org.id;

    const b = new Jar();
    await signup(b, uniqueEmail(), "Org B");

    const res = await call(`/v1/auth/orgs/${aOrg}/members`, { jar: b });
    assert.equal(res.status, 403, "a non-member must not read another org's roster");
  });
});

describe("account settings: sign out and password", () => {
  it("logout-all revokes every session for the user, including this one", async () => {
    const jar = new Jar();
    const { email } = await signup(jar, uniqueEmail(), "Everywhere Co");
    const other = new Jar();
    await call("/v1/auth/login", {
      method: "POST",
      jar: other,
      body: { email, password: PASSWORD },
    });
    assert.equal((await call("/v1/guardian/org", { jar: other })).status, 200);

    const out = await call("/v1/auth/logout-all", { method: "POST", jar });
    assert.equal(out.status, 200);
    assert.ok(((await out.json()) as { revoked: number }).revoked >= 2);
    assert.equal((await call("/v1/guardian/org", { jar })).status, 401);
    assert.equal((await call("/v1/guardian/org", { jar: other })).status, 401);
  });

  it("logout-all needs a signed-in user", async () => {
    assert.equal((await call("/v1/auth/logout-all", { method: "POST" })).status, 401);
  });

  it("logout-all does not touch another user's sessions", async () => {
    const a = new Jar();
    await signup(a, uniqueEmail(), "A Co");
    const b = new Jar();
    await signup(b, uniqueEmail(), "B Co");
    assert.equal((await call("/v1/auth/logout-all", { method: "POST", jar: a })).status, 200);
    assert.equal((await call("/v1/guardian/org", { jar: b })).status, 200);
  });

  it("change-password keeps this session and revokes the others", async () => {
    const jar = new Jar();
    const { email } = await signup(jar, uniqueEmail(), "Keep Co");
    const other = new Jar();
    await call("/v1/auth/login", {
      method: "POST",
      jar: other,
      body: { email, password: PASSWORD },
    });

    const NEW = "a-fresh-settings-password-7";
    const changed = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: { currentPassword: PASSWORD, newPassword: NEW, confirmPassword: NEW },
    });
    assert.equal(changed.status, 200);
    const body = (await changed.json()) as Record<string, unknown>;
    assert.equal(body.signedOut, false);
    // Never echo a password back.
    assert.ok(!JSON.stringify(body).includes(NEW));
    assert.equal((await call("/v1/guardian/org", { jar })).status, 200);
    assert.equal((await call("/v1/guardian/org", { jar: other })).status, 401);
    // Old password dead, new one works.
    assert.equal(
      (await call("/v1/auth/login", { method: "POST", body: { email, password: PASSWORD } }))
        .status,
      401,
    );
    assert.equal(
      (await call("/v1/auth/login", { method: "POST", body: { email, password: NEW } })).status,
      200,
    );
  });

  it("change-password can sign out everywhere", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "All Out Co");
    const res = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: {
        currentPassword: PASSWORD,
        newPassword: "yet-another-good-password",
        signOutEverywhere: true,
      },
    });
    assert.equal(res.status, 200);
    assert.equal((await call("/v1/guardian/org", { jar })).status, 401);
  });

  it("change-password refuses a wrong current password and leaves the password unchanged", async () => {
    const jar = new Jar();
    const { email } = await signup(jar, uniqueEmail(), "Wrong Co");
    const res = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: { currentPassword: "not-the-password", newPassword: "some-new-password-99" },
    });
    assert.equal(res.status, 403);
    assert.equal(
      (await call("/v1/auth/login", { method: "POST", body: { email, password: PASSWORD } }))
        .status,
      200,
    );
  });

  it("change-password rejects a mismatched confirmation and weak passwords", async () => {
    const jar = new Jar();
    await signup(jar, uniqueEmail(), "Confirm Co");
    const mismatch = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: {
        currentPassword: PASSWORD,
        newPassword: "first-new-password-1",
        confirmPassword: "second-new-password-2",
      },
    });
    assert.equal(mismatch.status, 400);
    const weak = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: { currentPassword: PASSWORD, newPassword: "short" },
    });
    assert.equal(weak.status, 400);
    const same = await call("/v1/auth/change-password", {
      method: "POST",
      jar,
      body: { currentPassword: PASSWORD, newPassword: PASSWORD },
    });
    assert.equal(same.status, 400);
  });

  it("change-password needs a signed-in user", async () => {
    const res = await call("/v1/auth/change-password", {
      method: "POST",
      body: { currentPassword: PASSWORD, newPassword: "whatever-password-1" },
    });
    assert.equal(res.status, 401);
  });

  it("a newer reset link burns the older one, and each token works once", async () => {
    const jar = new Jar();
    const { email } = await signup(jar, uniqueEmail(), "Reset Co");
    const first = (await (
      await call("/v1/auth/password-reset/request", { method: "POST", body: { email } })
    ).json()) as { devResetToken?: string };
    const second = (await (
      await call("/v1/auth/password-reset/request", { method: "POST", body: { email } })
    ).json()) as { devResetToken?: string };
    assert.ok(first.devResetToken && second.devResetToken);
    assert.equal(
      (
        await call("/v1/auth/password-reset/confirm", {
          method: "POST",
          body: { token: first.devResetToken, newPassword: "reset-password-one-1" },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await call("/v1/auth/password-reset/confirm", {
          method: "POST",
          body: { token: second.devResetToken, newPassword: "reset-password-two-2" },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await call("/v1/auth/password-reset/confirm", {
          method: "POST",
          body: { token: second.devResetToken, newPassword: "reset-password-three-3" },
        })
      ).status,
      400,
    );
  });
});

describe("password recovery end to end", () => {
  it("reset link: generic answer, hashed single-use token, sessions revoked, old password dead", async () => {
    const jar = new Jar();
    const { email } = await signup(jar, uniqueEmail(), "Recovery Co");
    assert.equal((await call("/v1/auth/me", { jar })).status, 200);

    // Unknown and known addresses get the same production answer shape.
    const unknown = await call("/v1/auth/password-reset/request", {
      method: "POST",
      body: { email: `nobody-${Date.now()}@example.com` },
    });
    assert.equal(unknown.status, 200);
    const unknownBody = (await unknown.json()) as { ok: boolean; devResetToken?: string };
    assert.equal(unknownBody.ok, true);
    assert.equal(unknownBody.devResetToken, undefined);

    const req = await call("/v1/auth/password-reset/request", { method: "POST", body: { email } });
    assert.equal(req.status, 200);
    const { devResetToken: token } = (await req.json()) as { devResetToken?: string };
    assert.ok(token);

    // Only a hash of the token is stored.
    const Database = (await import("better-sqlite3")).default;
    const db = new Database(process.env.POLICYVAULT_DB!, { readonly: true });
    const rows = db.prepare("SELECT token_hash FROM password_resets").all() as {
      token_hash: string;
    }[];
    db.close();
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.token_hash !== token && !r.token_hash.includes(token!)));

    // A mismatched confirmation is refused and does not burn the link.
    const mismatch = await call("/v1/auth/password-reset/confirm", {
      method: "POST",
      body: { token, newPassword: "brand-new-password-9", confirmPassword: "brand-new-password-8" },
    });
    assert.equal(mismatch.status, 400);
    // Weak passwords are refused without burning it either.
    const weak = await call("/v1/auth/password-reset/confirm", {
      method: "POST",
      body: { token, newPassword: "short", confirmPassword: "short" },
    });
    assert.equal(weak.status, 400);

    const ok = await call("/v1/auth/password-reset/confirm", {
      method: "POST",
      body: { token, newPassword: "brand-new-password-9", confirmPassword: "brand-new-password-9" },
    });
    assert.equal(ok.status, 200);

    // The session that existed before the reset is gone.
    assert.equal((await call("/v1/auth/me", { jar })).status, 401);
    // The link worked once.
    const again = await call("/v1/auth/password-reset/confirm", {
      method: "POST",
      body: { token, newPassword: "another-new-password-7" },
    });
    assert.equal(again.status, 400);

    const oldPw = await call("/v1/auth/login", {
      method: "POST",
      body: { email, password: PASSWORD },
    });
    assert.equal(oldPw.status, 401);
    const fresh = new Jar();
    const newPw = await call("/v1/auth/login", {
      method: "POST",
      jar: fresh,
      body: { email, password: "brand-new-password-9" },
    });
    assert.equal(newPw.status, 200);
    assert.equal((await call("/v1/auth/me", { jar: fresh })).status, 200);

    // Log out ends that session too.
    assert.equal((await call("/v1/auth/logout", { method: "POST", jar: fresh })).status, 200);
    assert.equal((await call("/v1/auth/me", { jar: fresh })).status, 401);
  });
});

describe("go-live (sandbox mode removed)", () => {
  /** Put an org back into the pre-retirement sandbox state, as production rows were. */
  async function legacySandbox(orgId: string, simulatedMicro: bigint) {
    const { store } = await import("../store.js");
    const { default: Database } = await import("better-sqlite3");
    const raw = new Database(process.env.POLICYVAULT_DB!);
    raw.prepare("UPDATE orgs SET ledger_mode = 'sandbox' WHERE id = ?").run(orgId);
    raw.close();
    // What the removed "Add simulated balance" route booked.
    store.applyEntries(orgId, [
      {
        id: `j_legacy_${orgId}`,
        orgId,
        memo: "sandbox_deposit",
        createdAt: new Date().toISOString(),
        lines: [
          { accountId: `org:${orgId}:external`, deltaMicro: -simulatedMicro },
          { accountId: `org:${orgId}:available`, deltaMicro: simulatedMicro },
        ],
      },
    ]);
    store.addUnbackedMicro(orgId, simulatedMicro);
  }

  it("signups start live; going live writes off simulated balance with no manual step", async () => {
    const { store } = await import("../store.js");
    const { formatMicroToUsdc } = await import("@policyvault/common");
    const ownerJar = new Jar();
    const signupRes = await signup(ownerJar, uniqueEmail(), "Mode Co");
    const orgId = ((await signupRes.res.json()) as { org: { id: string } }).org.id;
    assert.ok(!store.listSandboxOrgIds().includes(orgId), "new signups start live");

    // Anonymous and wrong-org callers are refused.
    const anon = await call(`/v1/auth/orgs/${orgId}/ledger-mode`, {
      method: "POST",
      body: { mode: "live" },
    });
    assert.ok(anon.status === 401 || anon.status === 403);
    const otherJar = new Jar();
    await signup(otherJar, uniqueEmail(), "Other Co");
    const foreign = await call(`/v1/auth/orgs/${orgId}/ledger-mode`, {
      method: "POST",
      jar: otherJar,
      body: { mode: "live" },
    });
    assert.equal(foreign.status, 403);

    // The case that used to fail: 10,000 USDC of simulated sandbox balance.
    await legacySandbox(orgId, 10_000_000_000n);
    assert.ok(store.listSandboxOrgIds().includes(orgId));
    const live = await call(`/v1/auth/orgs/${orgId}/ledger-mode`, {
      method: "POST",
      jar: ownerJar,
      body: { mode: "live" },
    });
    assert.equal(live.status, 200);
    const body = (await live.json()) as {
      ok: boolean;
      ledgerMode: string;
      changed: boolean;
      writtenOffUsdc: string;
      remainingUnbackedUsdc: string;
      journalId: string | null;
    };
    assert.equal(body.ok, true);
    assert.equal(body.ledgerMode, "live");
    assert.equal(body.changed, true);
    assert.equal(body.writtenOffUsdc, formatMicroToUsdc(10_000_000_000n));
    assert.equal(body.remainingUnbackedUsdc, formatMicroToUsdc(0n));
    assert.ok(body.journalId);
    assert.ok(!store.listSandboxOrgIds().includes(orgId));
    assert.equal(store.getUnbackedMicro(orgId), 0n);
    assert.equal(store.getAccountMap(orgId).get(`org:${orgId}:available`)?.balanceMicro, 0n);
    const journal = store.listJournals(orgId, 50).find((j) => j.id === body.journalId);
    assert.equal(journal?.memo, "sandbox_writeoff:go_live");

    // Idempotent.
    const again = await call(`/v1/auth/orgs/${orgId}/ledger-mode`, {
      method: "POST",
      jar: ownerJar,
      body: { mode: "live" },
    });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { changed: boolean }).changed, false);

    // There is no way back into sandbox.
    for (const mode of ["sandbox", "mainnet"]) {
      const refused = await call(`/v1/auth/orgs/${orgId}/ledger-mode`, {
        method: "POST",
        jar: ownerJar,
        body: { mode },
      });
      assert.equal(refused.status, 410);
      assert.equal(
        ((await refused.json()) as { error: { code: string } }).error.code,
        "SANDBOX_REMOVED",
      );
    }
    assert.ok(!store.listSandboxOrgIds().includes(orgId));
  });

  it("an approver cannot run the go-live step", async () => {
    const { store } = await import("../store.js");
    const ownerJar = new Jar();
    const signupRes = await signup(ownerJar, uniqueEmail(), "Mode Roles Co");
    const orgId = ((await signupRes.res.json()) as { org: { id: string } }).org.id;
    const email = uniqueEmail();
    const invite = await call(`/v1/auth/orgs/${orgId}/invitations`, {
      method: "POST",
      jar: ownerJar,
      body: { email, role: "approver" },
    });
    const token = ((await invite.json()) as { invitationToken: string }).invitationToken;
    const jar = new Jar();
    const joined = await call("/v1/auth/signup", {
      method: "POST",
      jar,
      body: { email, name: "Approver", password: PASSWORD, invitationToken: token },
    });
    const dev = ((await joined.json()) as { devVerificationToken?: string }).devVerificationToken;
    if (dev) await call("/v1/auth/email/verify", { method: "POST", jar, body: { token: dev } });
    await legacySandbox(orgId, 1_000_000n);
    const res = await call(`/v1/auth/orgs/${orgId}/ledger-mode`, {
      method: "POST",
      jar,
      body: { mode: "live" },
    });
    assert.equal(res.status, 403);
    assert.ok(store.listSandboxOrgIds().includes(orgId));
    assert.equal(store.getUnbackedMicro(orgId), 1_000_000n);
  });
});

describe("personal profile and account team roles", () => {
  it("saves personal name without changing organization, rejects unauthenticated and cross-site writes", async () => {
    const jar = new Jar();
    await signup(jar);
    const before = (await (await call("/v1/auth/me", { jar })).json()) as any;
    const saved = await call("/v1/auth/me", {
      jar,
      method: "PATCH",
      body: { name: "Updated Person" },
    });
    assert.equal(saved.status, 200);
    const after = (await saved.json()) as any;
    assert.equal(after.user.name, "Updated Person");
    assert.equal(after.user.email, before.user.email);
    const refreshed = (await (await call("/v1/auth/me", { jar })).json()) as any;
    assert.deepEqual(refreshed.orgs, before.orgs);
    assert.equal(
      (await call("/v1/auth/me", { method: "PATCH", body: { name: "Other" } })).status,
      401,
    );
    assert.equal(
      (
        await call("/v1/auth/me", {
          method: "PATCH",
          headers: { cookie: jar.header(), "x-abi-csrf": "wrong" },
          body: { name: "Other" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call("/v1/auth/me", {
          jar,
          method: "PATCH",
          body: { name: "Updated Person", avatarUrl: "data:image/svg+xml;base64,PHN2Zy8+" },
        })
      ).status,
      400,
    );
  });
  it("protects the last owner and prevents an admin from granting ownership or approval rights", async () => {
    const owner = new Jar();
    await signup(owner);
    const me = (await (await call("/v1/auth/me", { jar: owner })).json()) as any;
    const orgId = me.orgs[0].id;
    const { store } = await import("../store.js");
    const admin = new Jar();
    await signup(admin);
    const other = (await (await call("/v1/auth/me", { jar: admin })).json()) as any;
    store.addMembership(other.user.id, orgId, "admin");
    const basePath = `/v1/auth/orgs/${orgId}`;
    assert.equal(
      (
        await call(`${basePath}/members/${me.user.id}`, {
          jar: owner,
          method: "PATCH",
          body: { role: "member" },
        })
      ).status,
      409,
    );
    for (const role of ["owner", "approver"]) {
      assert.equal(
        (
          await call(`${basePath}/invitations`, {
            jar: admin,
            method: "POST",
            body: { email: uniqueEmail(), role, delivery: "link" },
          })
        ).status,
        403,
      );
    }
    assert.equal(
      (await call(`${basePath}/members/${me.user.id}`, { jar: admin, method: "DELETE" })).status,
      403,
    );
    const invited = await call(`${basePath}/invitations`, {
      jar: admin,
      method: "POST",
      body: { email: uniqueEmail(), role: "member", delivery: "link" },
    });
    assert.equal(invited.status, 201);
    const body = (await invited.json()) as any;
    assert.equal(body.emailSent, false);
    assert.equal(body.invitation.role, "member");
    assert.ok(body.invitationLink || body.invitationToken);
  });
});
