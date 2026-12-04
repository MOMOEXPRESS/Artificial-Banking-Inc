import { financialReport } from "./financial-report.js";
import { accountRoleMutationAllowed, adminManagementPath } from "./account-role-policy.js";
import { LEGAL_FOOTER, formatMicroToUsdc, parseUsdcToMicro } from "@policyvault/common";
import {
  DevLocalProvider,
  SelfCustodyVaultProvider,
  onchainSignerConfigured,
  getCustodyProvider,
  setCustodyProvider,
} from "@policyvault/custody";
import { recogniseRevenue } from "@policyvault/ledger";
import { evaluatePolicy, matchedAutomationRules } from "@policyvault/policy";
import {
  canonicalJson,
  limitsView,
  sha256Hex,
  verifyDecisionReceipt,
} from "./decision-receipts.js";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import type { Server } from "node:http";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { loadConfig, getConfig, ConfigError } from "./config.js";
import { getLogger, requestLogMiddleware } from "./platform/logger.js";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";
import {
  agentFundingContext,
  approvalExpiresAt,
  approvalTtlMinutes,
  executeIntent,
  id,
  recordDecision,
  resolveApproval,
  rulesFor,
  scopedIdempotencyKey,
  settleEscrow,
  sweepApprovalExpiry,
  sweepStaleApprovals,
  approvalBindingHash,
  sweepEscrowTimeouts,
  type ExecInput,
} from "./engine.js";
import { buildDenial } from "./denial.js";
import { approvalRecord, intentStatus, outflowReconciliation } from "./outcomes.js";
import { anomalies, burnForecast, jobEconomics, vendorLedger } from "./analytics.js";
import { answerQuestion, buildSummary } from "./insights.js";
import { attachmentContext, chatInput } from "./chat-attachments.js";
import { commerceDatabase } from "./store.js";
import { workspaceAuthorization, workspaceRequest } from "./workspace-context.js";
import {
  canUseWorkspace,
  findWorkspace,
  viewWorkspace,
  workspaceForAgent,
  WorkspaceError,
} from "./workspaces.js";
import { registerAuthChallengeCompatibility } from "./auth/challenge-compatibility.js";
import { externalSessionGuard } from "./auth/supabase.js";
import { registerSupabaseAuth } from "./routes/supabase-auth-routes.js";
import { registerWorkspaceRoutes } from "./workspace-routes.js";
import { runAbiAgent, runMemoryCommand } from "./abi-agent/index.js";
import { parseMemoryCommand } from "./abi-agent/memory-commands.js";
import {
  scopedStore,
  store,
  type ApprovalRow,
  type EscrowRow,
  type InvoiceRow,
  type OrgRow,
  type RunRow,
} from "./store.js";
import { isTestnetChain } from "./chain/asset-adapters.js";
import { parseMppChallenge } from "./rails/mpp-wire.js";
import { previewTestnetEnabled } from "./preview-testnet.js";
import { activeChain } from "./chain/network.js";
import { reconcileOrgOnchain } from "./treasury-backing.js";
import {
  startTelegramPolling,
  telegramEnabled,
  registerTelegramNotifier,
  registerTelegramWebhookRoute,
} from "./telegram.js";
import { notify, registerInAppNotifier, registerNotifier } from "./platform/notifier.js";
import { presentAnswer, setFactRephraser } from "./platform/ai.js";
import {
  AI_EGRESS_DISCLOSURE,
  AiSettingsError,
  aiSettingsView,
  resolveAiEgress,
  updateAiSettings,
} from "./abi-agent/ai-settings.js";
import { createOpenAiFactRephraser } from "./platform/openai-rephraser.js";
import {
  recordObs,
  setObservabilitySink,
  PrometheusSink,
  getObservabilitySink,
} from "./platform/observability.js";
import { emitEvent } from "./webhooks.js";
import { openApiDocument } from "./platform/openapi.js";
import { fetchNoRedirect, outboundUrlProblem, webhookUrlProblem } from "./outbound-url.js";
import { hashSecret } from "./secrets.js";
import { csrfProblem, parseCookies, SESSION_COOKIE } from "./auth/session.js";
import { signupTokenProblem } from "./auth/signup-token.js";
import { assertAuthRuntimeReady } from "./auth/key-encryption.js";
import { registerDeliveryRoutes } from "./routes/delivery-routes.js";
import { currentUser, registerAuthRoutes } from "./routes/auth-routes.js";
import { registerMfaRoutes, stepUpThresholdMicro } from "./routes/mfa-routes.js";
import { registerAgentRoutes } from "./routes/agent-routes.js";
import { registerNotificationRoutes } from "./routes/notification-routes.js";
import { registerVoiceRoutes, voiceAvailable } from "./routes/voice-routes.js";
import { registerWaitlistRoutes } from "./waitlist.js";
import { registerComplianceRoutes } from "./compliance-routes.js";
import { registerListingsRoutes } from "./listings-routes.js";
import { registerCardFundingRoutes } from "./card-funding-routes.js";
import { registerMarketplaceRoutes } from "./marketplace-routes.js";
import { actionEventsMiddleware } from "./action-events.js";
import { startScheduler } from "./jobs/scheduler.js";
import { registerPaymentRoutes } from "./routes/payment-routes.js";
import { registerPlatformRoutes } from "./routes/platform-routes.js";
import { registerSellerRoutes } from "./routes/seller-routes.js";
import { registerSellerFeatureRoutes } from "./routes/seller-feature-routes.js";
import { registerPartnerAuthRoutes } from "./routes/partner-auth-routes.js";
import { registerHostedX402Routes } from "./seller-x402.js";
import { registerX401Routes } from "./identity/x401/routes.js";
import { registerPolicyRoutes } from "./routes/policy-routes.js";
import { registerConnectionRoutes } from "./routes/connection-routes.js";
import { registerTreasuryRoutes } from "./routes/treasury-routes.js";
import { registerRemoteMcp } from "./remote-mcp.js";
import { unrefTimer } from "./platform/timers.js";
import { syncOrgOnchainDeposits } from "./chain/sync-deposits.js";

// Validate env before wiring routes. Tests set process.env, then import this
// module — so this runs with the test env already applied.
try {
  loadConfig();
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(e.message);
    if (process.env.ABI_NO_LISTEN !== "1") process.exit(1);
    throw e;
  }
  throw e;
}

const app = express();
const config = getConfig();
const log = getLogger();

/**
 * CORS.
 *
 * `cors()` with no options replies `Access-Control-Allow-Origin: *`, which
 * browsers refuse to combine with credentials — so cookie auth would silently
 * fail cross-origin. The console calls same-origin `/abi-api` and needs no
 * CORS at all; anything else must be named explicitly in ABI_CORS_ORIGINS.
 */
app.use(
  cors({
    origin: config.corsOrigins.length ? config.corsOrigins : false,
    credentials: config.corsOrigins.length > 0,
    exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE", "WWW-Authenticate", "Payment-Receipt"],
  }),
);
// Behind the Next proxy / a load balancer, so req.ip must come from
// X-Forwarded-For or every caller shares one rate-limit bucket.
// On Cloudflare Workers, prefer CF-Connecting-IP (set by the edge).
app.set("trust proxy", true);
app.use((req, _res, next) => {
  const cf = req.header("cf-connecting-ip")?.trim();
  if (cf) {
    // Express trust-proxy uses x-forwarded-for; ensure CF IP is visible.
    if (!req.headers["x-forwarded-for"]) {
      req.headers["x-forwarded-for"] = cf;
    }
  }
  next();
});
app.use(
  helmet({
    // API is JSON-only; CSP is for HTML. HSTS is for TLS terminators in front.
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  }),
);
app.use("/v1/billing/webhook", express.raw({ type: "application/json", limit: "1mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(requestLogMiddleware);
app.use(actionEventsMiddleware());

const PORT = config.PORT;
const STARTED_AT = Date.now();

registerInAppNotifier();
registerTelegramNotifier();

/** Prometheus + optional console JSON — scrape GET /metrics. */
const promSink = new PrometheusSink({ consoleAlso: true });
setObservabilitySink(promSink);

function notifyOrgId(
  payload: Parameters<Parameters<typeof registerNotifier>[1]>[0],
): string | undefined {
  if (payload.kind === "approval.pending") return payload.approval.orgId;
  if ("orgId" in payload) return payload.orgId as string;
  return undefined;
}

function formatNotifyText(payload: Parameters<Parameters<typeof registerNotifier>[1]>[0]): string {
  if (payload.kind === "approval.pending") {
    return `ABI approval pending · $${payload.approval.amountUsdc} → ${payload.approval.destination}`;
  }
  if ("title" in payload) return `${payload.title}: ${payload.body}`;
  return `ABI ${payload.kind}`;
}

/**
 * Email is sent from the notification history (notifications.ts), through
 * Brevo, to the per-org recipient — once per recorded notification. This
 * channel stays registered so callers' fan-out is unchanged, but it no longer
 * sends on its own (that would double-send every approval email).
 */
registerNotifier("email", () => undefined);

/** Slack — incoming webhook when SLACK_WEBHOOK_URL set; else log stub. */
registerNotifier("slack", (payload) => {
  const orgId = notifyOrgId(payload);
  const url = process.env.SLACK_WEBHOOK_URL?.trim();
  const text = formatNotifyText(payload);
  if (url) {
    void fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `*ABI* ${text}` }),
    }).catch((e) => console.error("slack notify failed:", e));
    return;
  }
  console.log(JSON.stringify({ type: "abi.notify.slack", kind: payload.kind, orgId, stub: true }));
});

/** Optional phrasing layer — facts stay deterministic; LLM may polish wording. */
if (process.env.ABI_FACT_REPHRASER === "echo") {
  setFactRephraser(() => ({
    name: "echo",
    async rewrite({ facts }) {
      return facts;
    },
  }));
} else if (process.env.ABI_FACT_REPHRASER !== "off") {
  // Per organization, resolved at call time. An org that has not opted into
  // model egress gets no rephraser and reads the deterministic facts — which
  // is the same answer, in plainer language. See abi-agent/ai-settings.ts.
  setFactRephraser((orgId) => {
    const egress = resolveAiEgress(orgId);
    return egress ? createOpenAiFactRephraser(egress) : null;
  });
  console.log(
    JSON.stringify({
      type: "abi.ai",
      rephraser: "per-org",
      note: "Model egress is off by default; each org opts in under Settings.",
    }),
  );
}

/** Webhook channel — fans notify payloads into the existing signed delivery path. */
registerNotifier("webhook", (payload) => {
  if (payload.kind === "approval.pending") {
    emitEvent(payload.approval.orgId, "approval.pending", {
      approvalId: payload.approval.id,
      agentId: payload.approval.agentId,
      amountUsdc: payload.approval.amountUsdc,
      destination: payload.approval.destination,
    });
    return;
  }
  if (payload.kind === "approval.resolved") {
    emitEvent(payload.orgId, "approval.resolved", {
      approvalId: payload.approvalId,
      status: payload.status,
      resolvedBy: payload.resolvedBy,
    });
    return;
  }
  if (payload.kind === "policy.denied") {
    emitEvent(payload.orgId, "policy.denied", {
      title: payload.title,
      body: payload.body,
      ...payload.meta,
    });
    return;
  }
  if (payload.kind === "agent.frozen") {
    emitEvent(payload.orgId, "agent.frozen", {
      title: payload.title,
      body: payload.body,
      ...payload.meta,
    });
    return;
  }
  if (payload.kind === "compliance.flagged") {
    emitEvent(payload.orgId, "compliance.flagged", {
      title: payload.title,
      body: payload.body,
      ...payload.meta,
    });
  }
});

/**
 * Custody selection.
 *
 * Both branches are SELF-CUSTODY: the org's private key is read from the
 * database and signed with locally. CDP credentials only pick the
 * production-mode label; they are not used to call Coinbase. Real CDP Server
 * Wallet custody is roadmap P4-T1.
 */
{
  const lookup = (orgId: string) => {
    const privateKey = store.getVaultPrivateKey(orgId);
    const address = store.getVaultAddress(orgId);
    if (!privateKey || !address) return null;
    return {
      address: address as `0x${string}`,
      privateKey,
      network: (process.env.CHAIN === "base" ? "base" : "base-sepolia") as "base" | "base-sepolia",
    };
  };
  const sign = async (
    privateKey: `0x${string}`,
    typedData: {
      domain: Record<string, unknown>;
      types: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    },
  ) => {
    const account = privateKeyToAccount(privateKey);
    return account.signTypedData({
      domain: typedData.domain as Parameters<typeof account.signTypedData>[0]["domain"],
      types: typedData.types as Parameters<typeof account.signTypedData>[0]["types"],
      primaryType: typedData.primaryType,
      message: typedData.message as Parameters<typeof account.signTypedData>[0]["message"],
    });
  };
  if (onchainSignerConfigured()) {
    setCustodyProvider(
      new SelfCustodyVaultProvider(lookup, sign, {
        apiKeyId: process.env.CDP_API_KEY_ID,
        network: process.env.CHAIN === "base" ? "base" : "base-sepolia",
      }),
    );
    console.log(
      JSON.stringify({
        type: "abi.custody",
        provider: "self-custody",
        note:
          "On-chain mode. Keys are held by this application, NOT by Coinbase CDP. " +
          "Fund vaultAddress shown in Treasury → Fund.",
      }),
    );
  } else {
    setCustodyProvider(new DevLocalProvider(lookup, sign));
  }
}

// ---------------------------------------------------------------------------
// Rate limiting: sliding window per bearer key (falls back to IP).
// Generous dev default — this is abuse protection, not throttling.
// ---------------------------------------------------------------------------
const RATE_LIMIT_PER_MIN = config.rateLimitPerMin;
const RATE_LIMIT_READ_PER_MIN = config.rateLimitReadPerMin;
/** Credential-minting routes get their own, far tighter budget per IP. */
const SIGNUP_LIMIT_PER_HOUR = Number(
  process.env.ABI_SIGNUP_LIMIT_PER_HOUR ?? (config.isProduction ? 10 : 1000),
);
const SANDBOX_TRY_PATH = /^\/v1\/sandbox\/offers\/([^/]+)\/try$/;
const SANDBOX_TRIES_PER_MIN = Number(process.env.ABI_SANDBOX_TRIES_PER_MIN ?? 20);
/** Cap the window map so a key-rotating caller cannot exhaust memory. */
const RATE_MAX_KEYS = 50_000;

const rateWindows = new Map<string, number[]>();

/**
 * Bucket key.
 *
 * This used to be the raw `Authorization` header, which is attacker-controlled:
 * rotating the header on each request produced a fresh full budget, so the
 * limiter only ever slowed down honest clients. Bucket on the *hash* of the
 * credential when one is presented — identifying the caller without holding the
 * secret in memory — and fall back to the source IP otherwise.
 */
function rateKey(req: express.Request): string {
  const cred = bearer(req);
  if (cred) return `k:${hashSecret(cred)}`;
  // Console traffic authenticates with the httpOnly session cookie, not a
  // bearer header. Bucket it per session so guardians behind one NAT (or one
  // proxy egress) do not share a budget. Unknown cookies still cost budget.
  const session = parseCookies(req)[SESSION_COOKIE];
  if (session) return `s:${hashSecret(session)}`;
  return `i:${req.ip ?? "anon"}`;
}

function overLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (rateWindows.get(key) ?? []).filter((t) => t > now - windowMs);
  hits.push(now);
  // Evict oldest-inserted keys rather than growing without bound.
  if (!rateWindows.has(key) && rateWindows.size >= RATE_MAX_KEYS) {
    const oldest = rateWindows.keys().next().value;
    if (oldest !== undefined) rateWindows.delete(oldest);
  }
  rateWindows.set(key, hits);
  return hits.length > limit;
}

const SIGNUP_PATHS = new Set([
  "/v1/auth/signup",
  "/v1/partner/auth/signup",
  "/v1/guardian/orgs",
  "/v1/demo/bootstrap",
]);
const AUTH_LIMITS: Record<string, { ipLimit: number; accountLimit: number; windowMs: number }> = {
  "/v1/auth/login": { ipLimit: 30, accountLimit: 20, windowMs: 15 * 60_000 },
  "/v1/auth/supabase/exchange": { ipLimit: 30, accountLimit: 20, windowMs: 15 * 60_000 },
  "/v1/partner/auth/login": { ipLimit: 30, accountLimit: 20, windowMs: 15 * 60_000 },
  "/v1/partner/auth/email/resend": { ipLimit: 10, accountLimit: 5, windowMs: 60 * 60_000 },
  "/v1/auth/email/resend": { ipLimit: 10, accountLimit: 5, windowMs: 60 * 60_000 },
  "/v1/auth/password-reset/request": { ipLimit: 10, accountLimit: 5, windowMs: 60 * 60_000 },
  // Setting a new password from an emailed link: bucketed per token, so one
  // link cannot be hammered and one user's attempts never throttle another's.
  "/v1/auth/password-reset/confirm": { ipLimit: 20, accountLimit: 10, windowMs: 15 * 60_000 },
  // Guessing the current password from a hijacked session: bucket per session.
  "/v1/auth/change-password": { ipLimit: 20, accountLimit: 5, windowMs: 15 * 60_000 },
};

app.use((req, res, next) => {
  if (req.path === "/health" || req.path === "/ready" || req.path === "/metrics") return next();

  const authLimit = req.method === "POST" ? AUTH_LIMITS[req.path] : undefined;
  if (authLimit) {
    const ip = req.ip ?? "anon";
    const rawEmail = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const sessionToken = parseCookies(req)[SESSION_COOKIE];
    const rawToken =
      typeof req.body?.token === "string"
        ? req.body.token
        : req.path === "/v1/auth/supabase/exchange"
          ? (bearer(req) ?? "")
          : "";
    const identity = rawEmail
      ? hashSecret(rawEmail)
      : rawToken
        ? `t:${hashSecret(rawToken)}`
        : sessionToken
          ? `s:${hashSecret(sessionToken)}`
          : "invalid";
    if (
      overLimit(`auth-ip:${req.path}:${ip}`, authLimit.ipLimit, authLimit.windowMs) ||
      overLimit(`auth-account:${req.path}:${identity}`, authLimit.accountLimit, authLimit.windowMs)
    ) {
      res.setHeader("Retry-After", String(Math.ceil(authLimit.windowMs / 1000)));
      return res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many authentication requests. Try again later.",
        },
      });
    }
  }

  // Routes that mint a root credential are limited per IP per hour, so a token
  // leak or an open dev instance cannot be farmed for organizations.
  if (SIGNUP_PATHS.has(req.path) && req.method === "POST") {
    if (overLimit(`signup:${req.ip ?? "anon"}`, SIGNUP_LIMIT_PER_HOUR, 3_600_000)) {
      return res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: `Over ${SIGNUP_LIMIT_PER_HOUR} organizations/hour from this address`,
        },
      });
    }
  }

  // Sandbox tries never count toward a seller's paid rate limits; they get
  // their own small per-address bucket per offer instead.
  const sandboxTry = req.method === "POST" ? SANDBOX_TRY_PATH.exec(req.path) : null;
  if (sandboxTry) {
    if (overLimit(`sandbox:${sandboxTry[1]}:${req.ip ?? "anon"}`, SANDBOX_TRIES_PER_MIN, 60_000)) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: `Over ${SANDBOX_TRIES_PER_MIN} sandbox tries/minute for this offer from this address`,
        },
      });
    }
  }

  const safeMethod = req.method === "GET" || req.method === "HEAD";
  const limit = safeMethod ? RATE_LIMIT_READ_PER_MIN : RATE_LIMIT_PER_MIN;
  if (overLimit(`${safeMethod ? "r" : "w"}:${rateKey(req)}`, limit, 60_000)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({
      error: { code: "RATE_LIMITED", message: `Over ${limit} requests/minute` },
    });
  }
  next();
});
// Rate-limit map cleanup. Skipped on Workers — DO lifetime is request/alarm scoped.
if (process.env.ABI_RUNTIME !== "cloudflare-workers") {
  const rateCleanup = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [key, hits] of rateWindows) {
      const alive = hits.filter((t) => t > cutoff);
      if (alive.length === 0) rateWindows.delete(key);
      else rateWindows.set(key, alive);
    }
  }, 30_000);
  unrefTimer(rateCleanup);
}

function bearer(req: express.Request): string | null {
  const header = req.header("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim();
}

type AgentAuth = {
  orgId: string;
  agentId: string;
  scopes: string[];
  /** Set when the caller used a session key (pv_sess_). */
  sessionId?: string;
};

function authAgent(req: express.Request): AgentAuth | null {
  const key = bearer(req);
  if (!key) return null;
  if (key.startsWith("pv_sess_")) {
    const session = store.getSessionByToken(key, req.header("x-abi-workspace"));
    if (!session) return null;
    // Frozen / archived agents still authenticate: their intents hit the policy
    // engine and produce an explainable agent_frozen/org_frozen deny in the trace.
    return {
      orgId: session.agent.orgId,
      agentId: session.agent.id,
      scopes: session.scopes,
      sessionId: session.sessionId,
    };
  }
  if (key.startsWith("pv_agent_")) {
    const agent = store.getAgentByKey(key);
    if (!agent) return null;
    // Full agent keys carry all scopes.
    return { orgId: agent.orgId, agentId: agent.id, scopes: ["read", "pay", "escrow"] };
  }
  return null;
}

/** Returns true when the caller may proceed; otherwise writes 403 and returns false. */
function requireAgentScope(auth: AgentAuth, scope: string, res: express.Response): boolean {
  if (auth.scopes.includes(scope)) return true;
  res.status(403).json({
    error: {
      code: "INSUFFICIENT_SCOPE",
      message: `Session key lacks scope '${scope}'`,
      required: scope,
      scopes: auth.scopes,
    },
  });
  return false;
}

/**
 * Guardian auth. The org is always derived from the credential, never from the
 * request body.
 *
 * Two credential types, deliberately:
 *   - **Session cookie** — a signed-in human. Carries a real user identity, so
 *     approval votes and the audit trail can name a person rather than whatever
 *     display string the client chose to send.
 *   - **Bearer `pv_guardian_` key** — machine access and the pre-identity
 *     migration path. Retained so existing integrations keep working; roadmap
 *     P3-T5 narrows it to service accounts only.
 *
 * A session picks its org from `x-abi-org` (or the caller's only membership),
 * and the membership row decides the role — so one person can hold different
 * roles in different organizations, which a single key could never express.
 */
type GuardianRole = "owner" | "admin" | "member" | "approver" | "viewer";
type GuardianCtx = {
  org: OrgRow;
  role: GuardianRole;
  /** Stable identity for quorum counting and vote attribution. */
  guardianId: string;
  /** Present when the caller is a signed-in human. */
  user?: { id: string; email: string; name: string };
  via: "session" | "key";
};

function authGuardianCtx(req: express.Request): GuardianCtx | null {
  // Prefer the session: it is the stronger identity when both are present.
  const me = currentUser(req);
  if (me) {
    const memberships = store.listMembershipsForUser(me.user.id);
    if (memberships.length === 0) return null;
    const requested = req.header("x-abi-org")?.trim();
    const membership = requested
      ? memberships.find((m) => m.orgId === requested)
      : memberships.length === 1
        ? memberships[0]
        : undefined;
    if (!membership) return null;
    const org = store.getOrg(membership.orgId);
    if (!org) return null;
    return {
      org,
      role: membership.role,
      // Prefixed so a user id can never collide with a guardian-seat id when
      // quorum counts distinct approvers.
      guardianId: `user:${me.user.id}`,
      user: { id: me.user.id, email: me.user.email, name: me.user.name },
      via: "session",
    };
  }

  const key = bearer(req);
  if (!key || !key.startsWith("pv_guardian_")) return null;
  const founder = store.findOrgByGuardianKey(key);
  if (founder) return { org: founder, role: "owner", guardianId: "owner", via: "key" };
  const invited = store.findGuardianByKey(key);
  if (!invited || invited.revokedAt) return null;
  const org = store.getOrg(invited.orgId);
  if (!org) return null;
  return { org, role: invited.role, guardianId: invited.id, via: "key" };
}

/** Identity of the acting guardian, for vote attribution under quorum. */
function guardianIdentity(req: express.Request): string {
  return authGuardianCtx(req)?.guardianId ?? "owner";
}

function guardianRoute(
  handler: (org: OrgRow, req: express.Request, res: express.Response) => unknown,
  opts?: { ownerOnly?: boolean },
): express.RequestHandler {
  return (req, res) => {
    const ctx = authGuardianCtx(req);
    if (!ctx) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    // Cookies are sent by the browser automatically, so a cookie-authenticated
    // mutation needs a token the attacker's origin cannot read. Bearer callers
    // are exempt: nothing attaches those headers on their behalf.
    if (ctx.via === "session") {
      const problem = csrfProblem(req);
      if (problem) {
        return res.status(403).json({ error: { code: "CSRF_FAILED", message: problem } });
      }
    }
    // Stash for handlers that need role (e.g. GET /org actor).
    (req as express.Request & { guardianCtx?: GuardianCtx }).guardianCtx = ctx;
    // Viewers may read (GET/HEAD) only — mutates require approver or owner.
    const method = req.method.toUpperCase();

    if (!accountRoleMutationAllowed(ctx.role, method, req.path)) {
      return res.status(403).json({
        error: {
          code: "UNAUTHORIZED",
          message: "Your role does not permit this account action",
        },
      });
    }
    if (
      ctx.role === "admin" &&
      /\/members(?:\/|$)/.test(req.path) &&
      !["GET", "HEAD"].includes(method)
    ) {
      const targetId = String(req.body?.userId ?? req.params.userId ?? "");
      const target = store.getMembership(targetId, ctx.org.id);
      if (
        !target ||
        !["member", "viewer"].includes(target.role) ||
        req.body?.role === "approver" ||
        req.body?.maxApproveUsdc !== undefined
      )
        return res.status(403).json({
          error: {
            code: "OWNER_REQUIRED",
            message: "Only an owner can change payment approval access.",
          },
        });
    }
    if (
      opts?.ownerOnly &&
      ctx.role !== "owner" &&
      !(ctx.role === "admin" && adminManagementPath(req.path))
    ) {
      return res.status(403).json({
        error: {
          code: "UNAUTHORIZED",
          message: "This action requires an owner guardian key",
        },
      });
    }
    const actorUserId = currentUser(req)?.user.id;
    const checkAgent = (id: string | undefined) => {
      const linked = id ? workspaceForAgent(id) : undefined;
      if (linked && !canUseWorkspace(ctx.org.id, String(linked.id), ctx.role, actorUserId))
        throw new WorkspaceError(
          "WORKSPACE_FORBIDDEN",
          "This workspace has not been shared with you.",
          403,
        );
    };
    try {
      checkAgent(typeof req.body?.agentId === "string" ? req.body.agentId : undefined);
      if (req.path.includes("/agents/") && typeof req.params.id === "string")
        checkAgent(req.params.id);
      if (req.path.includes("/approvals/") && typeof req.params.id === "string")
        checkAgent(store.getApprovalAnyOrg(req.params.id)?.agentId);
      if (req.path.includes("/session-keys/") && typeof req.params.id === "string")
        checkAgent(store.listSessionKeys(ctx.org.id).find((k) => k.id === req.params.id)?.agentId);
    } catch (e) {
      return res.status(e instanceof WorkspaceError ? e.status : 403).json({
        error: {
          code: "WORKSPACE_FORBIDDEN",
          message: e instanceof Error ? e.message : "Workspace access denied",
        },
      });
    }
    if (ctx.role !== "owner" && !req.header("x-abi-workspace")) {
      const json = res.json.bind(res);
      const canSeeFunding = (scope: string, id: string) => {
        const row = commerceDatabase()
          .prepare(
            "SELECT id FROM abi_workspaces WHERE org_id=? AND funding_scope=? AND funding_id=?",
          )
          .get(ctx.org.id, scope, id) as { id: string } | undefined;
        return !row || canUseWorkspace(ctx.org.id, row.id, ctx.role, actorUserId);
      };
      res.json = ((value: unknown) => {
        if (value && typeof value === "object") {
          const data = value as Record<string, unknown>;
          if (Array.isArray(data.balances))
            data.balances = (data.balances as { id: string }[]).filter((b) => {
              const [scope, id] = String(b.id).split(":");
              return (
                !["dept", "shared"].includes(scope ?? "") ||
                canSeeFunding(scope === "dept" ? "department" : "shared", id ?? "")
              );
            });
          for (const [field, scope] of [
            ["departments", "department"],
            ["shared", "shared"],
          ])
            if (Array.isArray(data[field!]))
              data[field!] = (data[field!] as { id: string }[]).filter((row) =>
                canSeeFunding(scope!, row.id),
              );
        }
        if (value && typeof value === "object")
          for (const field of ["agents", "approvals", "decisions", "sessionKeys", "runs"]) {
            const data = value as Record<string, unknown>;
            if (Array.isArray(data[field]))
              data[field] = (data[field] as Record<string, unknown>[]).filter((row) => {
                const aid = field === "agents" ? row.id : row.agentId;
                const linked = typeof aid === "string" ? workspaceForAgent(aid) : undefined;
                return (
                  !linked || canUseWorkspace(ctx.org.id, String(linked.id), ctx.role, actorUserId)
                );
              });
          }
        return json(value);
      }) as typeof res.json;
    }
    const workspaceId = req.header("x-abi-workspace");
    if (workspaceId) {
      try {
        findWorkspace(ctx.org.id, workspaceId);
        if (!canUseWorkspace(ctx.org.id, workspaceId, ctx.role, currentUser(req)?.user.id))
          throw new WorkspaceError(
            "WORKSPACE_FORBIDDEN",
            "This workspace has not been shared with your account.",
            403,
          );
        const agentId =
          typeof req.params.id === "string" && req.path.includes("/agents/")
            ? req.params.id
            : req.body?.agentId;
        if (agentId && workspaceForAgent(agentId)?.id !== workspaceId)
          throw new WorkspaceError(
            "WORKSPACE_MISMATCH",
            "This agent belongs to a different workspace.",
            403,
          );
        if (req.path.includes("/session-keys/") && req.params.id) {
          const key = store.listSessionKeys(ctx.org.id).find((k) => k.id === req.params.id);
          if (key && workspaceForAgent(key.agentId)?.id !== workspaceId)
            throw new WorkspaceError(
              "WORKSPACE_MISMATCH",
              "This key belongs to another workspace.",
              403,
            );
        }
        const json = res.json.bind(res);
        res.json = ((value: unknown) => {
          if (value && typeof value === "object") {
            const data = value as Record<string, unknown>;
            const inWorkspace = (row: Record<string, unknown>) =>
              typeof row.agentId !== "string" || workspaceForAgent(row.agentId)?.id === workspaceId;
            for (const name of [
              "agents",
              "approvals",
              "decisions",
              "sessionKeys",
              "runs",
              "orders",
            ]) {
              if (Array.isArray(data[name]))
                data[name] = (data[name] as Record<string, unknown>[]).filter((row) =>
                  name === "agents"
                    ? workspaceForAgent(String(row.id))?.id === workspaceId
                    : inWorkspace(row),
                );
            }
            if (req.path === "/v1/guardian/org") {
              const w = viewWorkspace(ctx.org.id, workspaceId);
              if (data.org && typeof data.org === "object")
                data.org = { ...data.org, name: w.name };
              data.balances = [
                { id: workspaceId, kind: "org_available", usdc: w.balance.availableUsdc },
              ];
              data.workspace = w;
            }
          }
          return json(value);
        }) as typeof res.json;
      } catch (e) {
        return res.status(e instanceof WorkspaceError ? e.status : 400).json({
          error: {
            code: e instanceof WorkspaceError ? e.code : "WORKSPACE_INVALID",
            message: e instanceof Error ? e.message : "Invalid workspace",
          },
        });
      }
    }
    const allowedAgentIds =
      ctx.role === "owner"
        ? undefined
        : new Set(
            store
              .listAgents(ctx.org.id)
              .filter((a) => {
                const w = workspaceForAgent(a.id);
                return !w || canUseWorkspace(ctx.org.id, String(w.id), ctx.role, actorUserId);
              })
              .map((a) => a.id),
          );
    const invoke = () =>
      workspaceAuthorization.run(
        { orgId: ctx.org.id, role: ctx.role, userId: actorUserId, allowedAgentIds },
        () => handler(ctx.org, req, res),
      );
    Promise.resolve(
      workspaceId
        ? workspaceRequest.run(
            {
              orgId: ctx.org.id,
              workspaceId,
              agentIds: new Set(
                viewWorkspace(ctx.org.id, workspaceId).connections.map((c) =>
                  String((c as { agentId: string }).agentId),
                ),
              ),
            },
            invoke,
          )
        : invoke(),
    ).catch((e) => {
      if (e instanceof z.ZodError) {
        return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: e.message } });
      }
      if (isInvalidUsdcAmount(e)) {
        return res.status(400).json({
          error: { code: "VALIDATION_ERROR", message: "Invalid USDC amount" },
        });
      }
      (req.log ?? log).error({ err: e }, "guardian route error");
      res.status(500).json({ error: { code: "RAIL_FAILED", message: "Internal error" } });
    });
  };
}

registerAuthChallengeCompatibility(app);
app.use(externalSessionGuard());
registerSupabaseAuth(app);
registerAuthRoutes(app);
registerDeliveryRoutes(app);
registerWorkspaceRoutes(app, { guardianRoute, authAgent });
registerMfaRoutes(app);
registerTreasuryRoutes(app, { guardianRoute, guardianIdentity });
app.get(
  "/v1/guardian/preview/treasury",
  guardianRoute(
    async (org, _req, res) => {
      if (!previewTestnetEnabled())
        return res.status(404).json({ error: { code: "PREVIEW_DISABLED" } });
      const chain = activeChain(),
        wallet = await getCustodyProvider().getAddress(org.id);
      if (
        !wallet ||
        wallet.network !== "base-sepolia" ||
        wallet.address.toLowerCase() !== store.getVaultAddress(org.id)?.toLowerCase()
      )
        return res.status(409).json({
          error: {
            code: "TREASURY_UNAVAILABLE",
            message: "The execution treasury could not be verified. No deposit address is offered.",
          },
        });
      const deposits = await syncOrgOnchainDeposits(org.id, { maxLogCalls: 4 });
      res.json({
        preview: true,
        network: chain.name,
        chainId: chain.chainId,
        address: wallet.address,
        provider: wallet.provider,
        asset: {
          id: "base-sepolia:usdc",
          symbol: "USDC",
          network: chain.name,
          chainId: chain.chainId,
          testnet: true,
        },
        explorerAddress: chain.explorerAddress(wallet.address),
        protocols: ["x402-v2", "mpp-evm"],
        sync: {
          status: !deposits.ok
            ? "unavailable"
            : deposits.logsError
              ? "partial"
              : deposits.snap.scanIncomplete
                ? "backfilling"
                : "current",
          creditedCount: deposits.newly.length,
          onchainUsdc: deposits.ok ? deposits.snap.onchainBalanceUsdc : null,
          expectedOnchainUsdc: formatMicroToUsdc(store.expectedOnchainMicro(org.id)),
          historicalAdjustmentUsdc: formatMicroToUsdc(-store.getUnbackedMicro(org.id)),
          nativeBalanceEth: deposits.ok ? deposits.snap.nativeBalanceEth : null,
          hasGas: deposits.ok ? deposits.snap.hasGas : null,
          scannedThrough: deposits.snap.scannedThrough,
          recentScannedThrough: deposits.snap.recentScannedThrough ?? null,
          head: deposits.ok ? deposits.snap.blockNumber : null,
          message: deposits.error ?? deposits.logsError ?? null,
          observedAt: new Date().toISOString(),
        },
        availableUsdc: formatMicroToUsdc(
          store.getAccountMap(org.id).get(`org:${org.id}:available`)?.balanceMicro ?? 0n,
        ),
      });
    },
    { ownerOnly: true },
  ),
);

registerAgentRoutes(app, { guardianRoute });
registerNotificationRoutes(app, { guardianRoute });
registerVoiceRoutes(app, { guardianRoute, overLimit });
registerWaitlistRoutes(app, { guardianRoute });
registerComplianceRoutes(app, { guardianRoute });
registerListingsRoutes(app, { guardianRoute });
registerCardFundingRoutes(app, { guardianRoute });
registerMarketplaceRoutes(app, {
  guardianRoute,
  authAgent,
  payment: async (actor, payment) => {
    let status = 200;
    let body: Record<string, unknown> = {};
    // Capture the existing governed route result; no alternative payment path.
    const response = {
      status(code: number) {
        status = code;
        return this;
      },
      json(value: Record<string, unknown>) {
        body = value;
        return this;
      },
    } as express.Response;
    const micro = BigInt(payment.priceMicro);
    await handleIntent(response, {
      orgId: actor.orgId,
      agentId: actor.agentId,
      sessionId: actor.sessionId,
      tool: "pay_api",
      destination: payment.endpointUrl,
      amountMicro: micro,
      amountUsdc: formatMicroToUsdc(micro),
      idempotencyKey: payment.idempotencyKey,
      jobId: payment.orderId,
      memo: `Marketplace order ${payment.orderId}`,
    });
    return { status, body };
  },
});
registerPolicyRoutes(app, { guardianRoute });
registerConnectionRoutes(app, { guardianRoute });
registerPaymentRoutes(app, { guardianRoute });
registerPlatformRoutes(app, { guardianRoute });
registerPartnerAuthRoutes(app);
registerSellerRoutes(app);
registerSellerFeatureRoutes(app);
registerHostedX402Routes(app);
registerX401Routes(app);
registerRemoteMcp(app);
registerTelegramWebhookRoute(app);

/** Wrap an async route handler so rejections become clean HTTP errors. */
function asyncRoute(
  fn: (req: express.Request, res: express.Response) => Promise<unknown>,
): express.RequestHandler {
  return (req, res) => {
    fn(req, res).catch((e) => {
      if (e instanceof z.ZodError) {
        return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: e.message } });
      }
      if (isInvalidUsdcAmount(e)) {
        return res.status(400).json({
          error: { code: "VALIDATION_ERROR", message: "Invalid USDC amount" },
        });
      }
      (req.log ?? log).error({ err: e }, "route error");
      res.status(500).json({ error: { code: "RAIL_FAILED", message: "Internal error" } });
    });
  };
}

function isInvalidUsdcAmount(e: unknown): boolean {
  return e instanceof Error && e.message === "INVALID_USDC_AMOUNT";
}

/** Fire notify / freeze_agent actions for matched automation rules. */
function applyAutomationSideEffects(
  input: Omit<ExecInput, "intentId" | "payeeAgentId" | "timeoutMinutes"> & {
    intentId: string;
    idempotencyKey: string;
    decisionRuleIds: string[];
  },
): void {
  const rules = rulesFor(input.agentId, input.orgId, input.destination);
  const matched = matchedAutomationRules(
    {
      agentId: input.agentId,
      orgId: input.orgId,
      tool: input.tool,
      amountMicro: input.amountMicro,
      destination: input.destination,
      jobId: input.jobId,
      idempotencyKey: input.idempotencyKey,
      memo: input.memo,
    },
    rules,
  );
  for (const rule of matched) {
    if (rule.then.kind === "notify") {
      const channel = rule.then.channel;
      void notify(
        {
          kind: "info",
          orgId: input.orgId,
          title: `Automation: ${rule.name}`,
          body: `${input.tool} $${input.amountUsdc} → ${input.destination}`,
          meta: { ruleId: rule.id, intentId: input.intentId, agentId: input.agentId },
        },
        channel ? [channel] : undefined,
      );
    }
    if (
      rule.then.kind === "freeze_agent" &&
      input.decisionRuleIds.includes(`automation:${rule.id}`)
    ) {
      store.setAgentStatus(input.agentId, "frozen");
      store.addFreeze(input.orgId, input.agentId, `automation:${rule.id}`);
      emitEvent(input.orgId, "agent.frozen", {
        agentId: input.agentId,
        reason: `automation:${rule.id}`,
        intentId: input.intentId,
      });
      void notify({
        kind: "agent.frozen",
        orgId: input.orgId,
        title: "Agent frozen by automation",
        body: `Rule “${rule.name}” froze agent ${input.agentId}`,
        meta: { ruleId: rule.id, agentId: input.agentId },
      });
      recordObs({
        name: "agent.frozen",
        orgId: input.orgId,
        agentId: input.agentId,
        attrs: { ruleId: rule.id },
      });
    }
  }
}

function approvalView(a: ApprovalRow) {
  const { amountMicro: _m, ...rest } = a;
  return rest;
}

function escrowView(e: EscrowRow) {
  const { amountMicro, ...rest } = e;
  return { ...rest, amountUsdc: formatMicroToUsdc(amountMicro) };
}

/** Policy-gated agent intent entrypoint. */
/**
 * Validate a re-proposal's `supersedes` link: the referenced intent must
 * belong to the same org and agent, and its latest decision must be a deny.
 * Lets an auditor tell a fair retry from an attempt to dodge a cap.
 */
function supersedesProblem(orgId: string, agentId: string, supersedes: string): string | null {
  const prior = store.getDecision(orgId, supersedes);
  if (!prior || prior.agentId !== agentId)
    return "supersedes must reference one of your own intents";
  if (prior.outcome !== "deny") return "supersedes must reference an intent that was refused";
  return null;
}

async function handleIntent(
  res: express.Response,
  input: Omit<ExecInput, "intentId"> & { idempotencyKey: string; supersedes?: string },
) {
  /** The principal asking — recorded on any approval so it can never approve itself. */
  const requestedBy = input.sessionId ? `session:${input.sessionId}` : `agent:${input.agentId}`;
  if (input.supersedes) {
    const problem = supersedesProblem(input.orgId, input.agentId, input.supersedes);
    if (problem) {
      return res.status(400).json({
        error: { code: "VALIDATION_ERROR", message: problem, field: "supersedes" },
      });
    }
  }
  const idemKey = scopedIdempotencyKey(input.agentId, input.idempotencyKey);
  const requestHash = sha256Hex(
    canonicalJson({
      agentId: input.agentId,
      tool: input.tool,
      amountUsdc: input.amountUsdc,
      destination: input.destination,
      idempotencyKey: input.idempotencyKey,
      jobId: input.jobId ?? null,
      memo: input.memo ?? null,
      payeeAgentId: input.payeeAgentId ?? null,
    }),
  );
  // Claim the key first. Anything already recorded — settled, denied, parked
  // or in flight — replays instead of executing a second time.
  if (!store.reserveIdempotent(input.orgId, idemKey, { requestHash })) {
    const existing = store.getIdempotent(input.orgId, idemKey) as
      { status?: string; httpStatus?: number; intentId?: string } | undefined;
    const meta = store.getIdempotentMeta(input.orgId, idemKey);
    // Same key, different request: the caller cannot know which one ran.
    // That is an unknown outcome to read, never a failure to retry around.
    if (meta?.requestHash && meta.requestHash !== requestHash) {
      return res.status(409).json({
        outcome: "unknown",
        state: "outcome_unknown",
        ...(existing?.intentId && {
          intentId: existing.intentId,
          status_url: `/v1/agent/intents/${existing.intentId}/status`,
        }),
        error: {
          code: "IDEMPOTENCY_MISMATCH",
          message:
            "This idempotency key was already used for a different request. Read that request's status; do not resend it under a new key.",
        },
      });
    }
    if (existing?.status === "in_flight") {
      return res.status(409).json({
        outcome: "unknown",
        state: "outcome_unknown",
        recheck_after: new Date(Date.now() + 5_000).toISOString(),
        ...(existing.intentId && {
          intentId: existing.intentId,
          status_url: `/v1/agent/intents/${existing.intentId}/status`,
        }),
        error: {
          code: "IDEMPOTENCY_REPLAY",
          message: "An identical request is still in flight — poll rather than retry.",
        },
      });
    }
    // Replay the original status: a denial must not come back as HTTP 200.
    const { httpStatus, ...payload } = (existing ?? {}) as Record<string, unknown> & {
      httpStatus?: number;
    };
    return res.status(typeof httpStatus === "number" ? httpStatus : 200).json({
      ...payload,
      replayed: true,
    });
  }

  // Fail closed. If the policy, the caps' inputs or the evaluator cannot be
  // read, the answer is a refusal with a rule code — never an allow, never a
  // half-done payment. Nothing is held or signed, and the idempotency key is
  // freed so the same request can be retried once the policy reads again.
  let decision: ReturnType<typeof evaluatePolicy>;
  try {
    decision = evaluatePolicy(
      {
        agentId: input.agentId,
        orgId: input.orgId,
        tool: input.tool,
        amountMicro: input.amountMicro,
        destination: input.destination,
        jobId: input.jobId,
        idempotencyKey: input.idempotencyKey,
        memo: input.memo,
      },
      rulesFor(input.agentId, input.orgId, input.destination, { sessionId: input.sessionId }),
      store.getPolicyVersion(input.orgId),
    );
    if (
      decision.outcome !== "allow" &&
      decision.outcome !== "deny" &&
      decision.outcome !== "review"
    ) {
      throw new Error(`unknown policy outcome: ${String(decision.outcome)}`);
    }
  } catch (e) {
    log.error({ err: e, agentId: input.agentId }, "policy evaluation failed — refusing");
    store.releaseIdempotent(input.orgId, idemKey);
    const intentId = id("int");
    const denial = buildDenial({ ruleIds: ["policy_unavailable"] });
    // Record it as "not assessed" so the status read can say so. Best effort:
    // the store may be what failed.
    try {
      recordDecision({
        intentId,
        orgId: input.orgId,
        agentId: input.agentId,
        outcome: "deny",
        ruleIds: ["policy_unavailable"],
        reasons: ["Not assessed: the policy could not be read or evaluated"],
        tool: input.tool,
        amountUsdc: input.amountUsdc,
        destination: input.destination,
        requestHash,
      });
    } catch {
      /* the refusal below stands on its own */
    }
    return res.status(503).json({
      intentId,
      outcome: "deny" as const,
      state: "not_assessed" as const,
      recheck_after: new Date(Date.now() + 30_000).toISOString(),
      ruleIds: ["policy_unavailable"],
      error: {
        code: "POLICY_UNAVAILABLE",
        message: "ABI could not evaluate the policy, so it refused. Nothing was sent.",
        rule_code: "policy_unavailable",
      },
      denial,
    });
  }
  const intentId = id("int");
  // Let a concurrent retry under the same key find this intent's status.
  store.setIdempotent(input.orgId, idemKey, { status: "in_flight", intentId });
  const recorded = recordDecision({
    intentId,
    orgId: input.orgId,
    agentId: input.agentId,
    outcome: decision.outcome,
    ruleIds: decision.ruleIds,
    reasons: decision.reasons,
    tool: input.tool,
    amountUsdc: input.amountUsdc,
    destination: input.destination,
    limits: decision.limits,
    supersedes: input.supersedes,
    policyVersion: decision.policyVersion,
    requestHash,
  });

  // Automation side-effects (notify / freeze) — money outcome already decided.
  applyAutomationSideEffects({
    orgId: input.orgId,
    agentId: input.agentId,
    intentId,
    tool: input.tool,
    amountMicro: input.amountMicro,
    amountUsdc: input.amountUsdc,
    destination: input.destination,
    jobId: input.jobId,
    memo: input.memo,
    idempotencyKey: input.idempotencyKey,
    decisionRuleIds: decision.ruleIds,
  });

  if (decision.outcome === "deny") {
    const denial = buildDenial({ ruleIds: decision.ruleIds, numbers: recorded.limits });
    const payload = {
      intentId,
      outcome: "deny" as const,
      error: {
        code: "POLICY_DENIED" as const,
        message: decision.reasons.join("; "),
        rule_code: denial.rule_code,
      },
      ruleIds: decision.ruleIds,
      ...(recorded.limits && { limits: recorded.limits }),
      ...(input.supersedes && { supersedes: input.supersedes }),
      receipt: recorded.receipt,
      denial,
    };
    store.setIdempotent(input.orgId, idemKey, { ...payload, httpStatus: 403 });
    emitEvent(input.orgId, "policy.denied", {
      intentId,
      agentId: input.agentId,
      tool: input.tool,
      amountUsdc: input.amountUsdc,
      destination: input.destination,
      ruleIds: decision.ruleIds,
      reasons: decision.reasons,
      ...(recorded.limits && { limits: recorded.limits }),
      denial,
    });
    void notify({
      kind: "policy.denied",
      orgId: input.orgId,
      title: "Policy denied",
      body: decision.reasons.join("; "),
      meta: { intentId, agentId: input.agentId, ruleIds: decision.ruleIds },
    });
    recordObs({
      name: "policy.denied",
      orgId: input.orgId,
      agentId: input.agentId,
      attrs: { ruleIds: decision.ruleIds },
    });
    return res.status(403).json(payload);
  }

  if (decision.outcome === "review") {
    const approval: ApprovalRow = {
      id: id("apr"),
      orgId: input.orgId,
      agentId: input.agentId,
      intentId,
      tool: input.tool,
      amountMicro: input.amountMicro,
      amountUsdc: input.amountUsdc,
      destination: input.destination,
      jobId: input.jobId,
      memo: input.memo,
      idempotencyKey: input.idempotencyKey,
      payeeAgentId: input.payeeAgentId,
      timeoutMinutes: input.timeoutMinutes,
      requestedBy,
      sessionId: input.sessionId,
      ruleIds: decision.ruleIds,
      reasons: decision.reasons,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: approvalExpiresAt(),
      // The approval record binds the exact rules it was checked against.
      // Caps, budgets and allowlists only (not spend counters): if any of
      // them change before a guardian decides, the approval is cancelled.
      rulesHash: approvalBindingHash(input.agentId, input.orgId, input.sessionId),
      policyRevision: decision.policyVersion ?? store.getPolicyVersion(input.orgId),
    };
    store.createApproval(approval);
    const reviewDenial = buildDenial({
      ruleIds: decision.ruleIds,
      paymentState: "awaiting_approval",
      approvalId: approval.id,
    });
    // Persist the parked result under the key so a retry replays the SAME
    // approval instead of parking a second one that could also be approved.
    const reviewPayload = {
      intentId,
      outcome: "review" as const,
      approvalId: approval.id,
      expiresAt: approval.expiresAt,
      error: {
        code: "NEEDS_APPROVAL" as const,
        message: decision.reasons.join("; "),
        rule_code: reviewDenial.rule_code,
      },
      ruleIds: decision.ruleIds,
      state: "awaiting_approval" as const,
      recheck_after: approvalRecord(approval).recheck_after,
      status_url: `/v1/agent/intents/${intentId}/status`,
      hint: "Poll GET /v1/agent/approvals/:id until approved/denied/expired.",
      receipt: recorded.receipt,
      denial: reviewDenial,
      httpStatus: 202,
    };
    store.setIdempotent(input.orgId, idemKey, reviewPayload);
    // notify() already fans approval.pending into the webhook channel via
    // registerNotifier("webhook"). Do not also call emitEvent here — that
    // duplicated every approval.pending delivery in the webhook log.
    void notify({ kind: "approval.pending", approval });
    const { httpStatus: _status, ...reviewBody } = reviewPayload;
    return res.status(202).json(reviewBody);
  }

  const { supersedes: _supersedes, ...execInput } = input;
  const result = await executeIntent({ ...execInput, intentId });
  // Store the key and its retention expiry next to the operation.
  store.annotateSettlement(intentId, {
    idempotencyKey: input.idempotencyKey,
    idempotencyExpiresAt: store.getIdempotentMeta(input.orgId, idemKey)?.expiresAt,
  });
  if (result.ok) {
    const payload = { ...result.payload, receipt: recorded.receipt };
    store.setIdempotent(input.orgId, idemKey, { ...payload, httpStatus: 200 });
    return res.json(payload);
  }
  // Free the key only when nothing irreversible happened. Once an x402
  // authorization is signed (or a rail moved money the ledger could not book),
  // the seller can still settle it, so a retry under the same key would sign a
  // second payment. Keep the key and replay this failure instead.
  const attempt = store.getSettlement(intentId);
  if (!attempt || attempt.state === "failed") {
    store.releaseIdempotent(input.orgId, idemKey);
  } else {
    store.setIdempotent(input.orgId, idemKey, { ...result.payload, httpStatus: result.status });
  }
  return res.status(result.status).json(result.payload);
}

app.get("/health", (_req, res) => {
  // Liveness: process is up. Do not touch the DB here — health probes should
  // stay cheap even when SQLite is briefly busy.
  const revision = process.env.ABI_GIT_COMMIT?.trim() ?? "";
  res.json({
    ok: true,
    service: "abi-api",
    previewTestnet: previewTestnetEnabled(),
    paymentProtocols: ["x402-v2", "mpp-evm"],
    // Set at deploy time (`wrangler deploy --var ABI_GIT_COMMIT:<sha>`) so the
    // console proxy's upstream can be matched to a commit.
    revision: /^[a-f0-9]{40}$/i.test(revision) ? revision : null,
    runtime: process.env.ABI_RUNTIME === "cloudflare-workers" ? "cloudflare-workers" : "node",
    uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    legal: LEGAL_FOOTER,
    telegram: telegramEnabled(),
  });
});

app.get("/ready", (_req, res) => {
  // Readiness: can serve money-path traffic. Checks SQLite responds.
  try {
    const orgCount = store.listOrgIds().length;
    res.json({
      ok: true,
      service: "abi-api",
      ready: true,
      db: "ok",
      orgs: orgCount,
      demoMode: config.allowBootstrap,
      mockTransfer: config.mockTransfer,
    });
  } catch (e) {
    log.error({ err: e }, "readiness check failed");
    res.status(503).json({
      ok: false,
      service: "abi-api",
      ready: false,
      error: { code: "NOT_READY", message: "Database not ready" },
    });
  }
});

/** Prometheus text exposition (Observability pillar). */
app.get("/metrics", (_req, res) => {
  const sink = getObservabilitySink();
  const text =
    typeof sink.prometheusText === "function" ? sink.prometheusText() : "# no prometheus sink\n";
  res.type("text/plain; version=0.0.4; charset=utf-8").send(text);
});

app.get("/v1/openapi.json", (_req, res) => {
  res.json(openApiDocument(`http://localhost:${PORT}`));
});

/**
 * Seed a demo organization.
 *
 * This route used to be DESTRUCTIVE: it wiped every org in the database, and
 * it required no authentication, so any anonymous request could erase every
 * tenant's ledger, audit trail and vault private keys. It now creates a *new*
 * org and touches nothing that already exists. The global wipe survives only
 * as a local script (`npm run db:reset`) and is not reachable over HTTP.
 *
 * Still gated, because it mints a root guardian key: an open endpoint that
 * hands out credentials is an abuse vector even when it is non-destructive.
 */
const ALLOW_DEMO_SEED = config.allowBootstrap;

app.get("/v1/demo/status", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  // Status is informational and must not require the signup token — otherwise
  // the console proxy attaching the token to this path made the token a
  // public capability. Bootstrap POST still checks the token.
  res.json({
    enabled: ALLOW_DEMO_SEED,
    requiresSignupToken: Boolean(config.ABI_SIGNUP_TOKEN?.trim()),
    productionSafe: config.isProduction && !ALLOW_DEMO_SEED,
  });
});

app.post(
  "/v1/demo/bootstrap",
  asyncRoute(async (req, res) => {
    if (!ALLOW_DEMO_SEED) {
      return res.status(403).json({
        error: {
          code: "UNAUTHORIZED",
          message:
            "Demo seeding is disabled in this environment. For disposable demos only, set " +
            "POLICYVAULT_ALLOW_BOOTSTRAP=1 and ABI_ALLOW_UNSAFE_PROD=1 (never with real funds).",
        },
      });
    }
    const gate = signupTokenProblem(req);
    if (gate) {
      return res.status(403).json({ error: { code: "UNAUTHORIZED", message: gate } });
    }
    try {
      const demo = store.seedDemoOrg();
      res.json({
        ...demo,
        vaultAddress: store.getVaultAddress(demo.orgId),
        legal: LEGAL_FOOTER,
        note: "Demo org seeded. agentApiKey = agent Bearer token; guardianKey = guardian Bearer token. Existing organizations were not modified.",
      });
    } catch (e) {
      log.error({ err: e }, "demo seed failed");
      return res.status(500).json({
        error: {
          code: "BOOTSTRAP_FAILED",
          message: config.isProduction
            ? "Demo bootstrap failed"
            : e instanceof Error
              ? e.message
              : String(e),
        },
      });
    }
  }),
);

// ---------------------------------------------------------------------------
// Guardian routes (Bearer pv_guardian_... — org derived from the key)
// ---------------------------------------------------------------------------

/**
 * Create a real org (empty agent roster).
 *
 * This route returns a root guardian key to an otherwise unauthenticated
 * caller, so it is gated twice: by the feature flag, and by the signup token
 * (mandatory in production). Roadmap P3-T1 replaces both with real accounts.
 *
 * Ledger `depositUsdc` is optional mock float; live USDC comes from on-chain
 * vault funding + auto-credit.
 */
const ALLOW_PUBLIC_ORG_CREATE = config.allowPublicOrgCreate;

app.post(
  "/v1/guardian/orgs",
  asyncRoute(async (req, res) => {
    if (!ALLOW_PUBLIC_ORG_CREATE) {
      return res.status(403).json({
        error: {
          code: "UNAUTHORIZED",
          message:
            "Public org creation disabled. Use /v1/auth/signup, or for disposable demos set " +
            "POLICYVAULT_ALLOW_PUBLIC_ORG_CREATE=1 with ABI_ALLOW_UNSAFE_PROD=1.",
        },
      });
    }
    const gate = signupTokenProblem(req);
    if (gate) {
      return res.status(403).json({ error: { code: "UNAUTHORIZED", message: gate } });
    }
    const body = z
      .object({
        name: z.string().min(1).max(80),
        depositUsdc: z.string().default("100"),
      })
      .parse(req.body);
    const org = store.createOrg(body.name, parseUsdcToMicro(body.depositUsdc));
    res.status(201).json({
      orgId: org.id,
      name: org.name,
      guardianKey: org.guardianKey,
      vaultAddress: store.getVaultAddress(org.id),
      depositUsdc: body.depositUsdc,
      note: "Store guardianKey now — it authenticates all /v1/guardian routes for this org.",
      legal: LEGAL_FOOTER,
    });
  }),
);

app.get(
  "/v1/guardian/org",
  guardianRoute((org, req, res) => {
    // Belt and braces for the boot migration: an org still flagged sandbox is
    // moved to live (simulated balance written off) the first time it loads.
    if (store.isLegacySandboxOrg(org.id)) {
      try {
        const r = store.retireSandbox(org.id, { actor: "system:first-load", reason: "migration" });
        recordObs({
          name: "org.sandbox.retired",
          orgId: org.id,
          attrs: {
            from: r.previousMode,
            by: "system:first-load",
            writtenOffUsdc: formatMicroToUsdc(r.writtenOffMicro),
          },
        });
      } catch (e) {
        console.error(`[sandbox-retire] first-load org=${org.id} failed:`, e);
      }
    }
    const agents = store.listAgents(org.id);
    const template = store.getPolicyTemplate(org.id);
    const actor = (req as express.Request & { guardianCtx?: GuardianCtx }).guardianCtx;
    const agentViews = agents.map(({ apiKey: _, ...rest }) => {
      const funding = agentFundingContext(rest.id, org.id);
      const funds = store.getAccountMap(org.id);
      return {
        ...rest,
        budgetId: funding?.budget.id ?? rest.budgetId,
        availableUsdc: formatMicroToUsdc(
          funding ? (funds.get(funding.availableId)?.balanceMicro ?? 0n) : 0n,
        ),
        heldUsdc: formatMicroToUsdc(funding ? (funds.get(funding.heldId)?.balanceMicro ?? 0n) : 0n),
        budget: funding ? { id: funding.budget.id, name: funding.budget.name } : null,
        spent24hUsdc: formatMicroToUsdc(store.spentLast24h(rest.id)),
      };
    });
    // Funding resolution may migrate a legacy assignment; report the matching
    // account snapshot rather than the pre-migration balances.
    const accounts = [...store.getAccountMap(org.id).values()];
    res.json({
      org: {
        id: org.id,
        name: org.name,
        status: org.status,
        kind: org.kind,
        settings: org.settings,
      },
      actor: actor
        ? { role: actor.role, guardianId: actor.guardianId }
        : { role: "owner", guardianId: "owner" },
      agents: agentViews,
      dailyMaxUsdc: formatMicroToUsdc(template.dailyMaxMicro),
      balances: accounts.map((a) => ({
        id: a.id,
        kind: a.kind,
        agentId: a.agentId,
        usdc: formatMicroToUsdc(a.balanceMicro),
      })),
      vaultAddress: store.getVaultAddress(org.id),
      // Every org is live (sandbox mode was removed). Testnet vs mainnet is
      // the deployment's chain; the console keys practice tools off it.
      network: { id: activeChain().id, testnet: isTestnetChain(activeChain().id) },
      legal: LEGAL_FOOTER,
    });
  }),
);

// --------------------------------------------------------- subscriptions

function subView(s: ReturnType<typeof store.listSubscriptions>[number]) {
  const { amountMicro, spentMicro, maxTotalMicro, ...rest } = s;
  return {
    ...rest,
    amountUsdc: formatMicroToUsdc(amountMicro),
    spentUsdc: formatMicroToUsdc(spentMicro),
    maxTotalUsdc: maxTotalMicro ? formatMicroToUsdc(maxTotalMicro) : null,
  };
}

app.get(
  "/v1/guardian/subscriptions",
  guardianRoute((org, _req, res) => {
    res.json({ subscriptions: store.listSubscriptions(org.id).map(subView) });
  }),
);

/** Recurring agent spend — each run still passes the full policy engine. */
app.post(
  "/v1/guardian/subscriptions",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          agentId: z.string(),
          vendor: z.string().min(1),
          amountUsdc: z.string(),
          intervalHours: z
            .number()
            .int()
            .min(1)
            .max(24 * 90),
          maxTotalUsdc: z.string().optional(),
          memo: z.string().max(200).optional(),
          startNow: z.boolean().default(false),
        })
        .parse(req.body);
      const agent = scopedStore(org.id).getAgent(body.agentId);
      if (!agent) {
        return res.status(404).json({ error: { code: "NOT_FOUND", message: "agent" } });
      }
      const sub = {
        id: id("sub"),
        orgId: org.id,
        agentId: body.agentId,
        vendor: body.vendor,
        amountMicro: parseUsdcToMicro(body.amountUsdc),
        intervalHours: body.intervalHours,
        kind: "recurring" as const,
        status: "active" as const,
        createdAt: new Date().toISOString(),
        nextRunAt: new Date(
          Date.now() + (body.startNow ? 0 : body.intervalHours * 3600_000),
        ).toISOString(),
        runs: 0,
        spentMicro: 0n,
        maxTotalMicro: body.maxTotalUsdc ? parseUsdcToMicro(body.maxTotalUsdc) : undefined,
        memo: body.memo,
      };
      store.createSubscription(sub);
      res.status(201).json({ subscription: subView(sub) });
    },
    { ownerOnly: true },
  ),
);

app.post(
  "/v1/guardian/subscriptions/:id/:action",
  guardianRoute(
    (org, req, res) => {
      const action = req.params.action;
      if (!["pause", "resume", "cancel"].includes(action)) {
        return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "bad action" } });
      }
      const sub = store.getSubscription(req.params.id, org.id);
      if (!sub) return res.status(404).json({ error: { code: "NOT_FOUND" } });
      const allowed =
        (action === "pause" && sub.status === "active") ||
        (action === "resume" && sub.status === "paused") ||
        (action === "cancel" && (sub.status === "active" || sub.status === "paused"));
      if (!allowed) {
        return res.status(409).json({
          error: {
            code: "INVALID_STATE",
            message: `Cannot ${action} a ${sub.status} ${sub.kind === "one_shot" ? "schedule" : "subscription"}`,
          },
        });
      }
      store.setSubscriptionStatus(
        sub.id,
        action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled",
      );
      res.json({
        ok: true,
        status: action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled",
      });
    },
    { ownerOnly: true },
  ),
);

// ------------------------------------------------------------- guardians

app.get(
  "/v1/guardian/guardians",
  guardianRoute((org, _req, res) => {
    res.json({
      guardians: store
        .listGuardians(org.id)
        .map(({ guardianKey: _k, ...rest }) => ({ ...rest, guardianKey: "pv_guardian_***" })),
      quorum: store.getPolicyTemplate(org.id).approvalQuorum ?? 1,
      owner: { name: org.name, role: "owner" as const },
    });
  }),
);

/** Update secondary guardian role / HITL conditions. */
app.patch(
  "/v1/guardian/guardians/:id",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          role: z.enum(["approver", "viewer"]).optional(),
          conditions: z
            .object({
              restricted: z.boolean().optional(),
              maxApproveUsdc: z.string().optional(),
              note: z.string().max(200).optional(),
            })
            .nullable()
            .optional(),
        })
        .parse(req.body);
      const updated = store.updateGuardian(org.id, req.params.id, body);
      if (!updated) {
        return res
          .status(404)
          .json({ error: { code: "NOT_FOUND", message: "Guardian not found" } });
      }
      const { guardianKey: _k, ...rest } = updated;
      res.json({ guardian: { ...rest, guardianKey: "pv_guardian_***" } });
    },
    { ownerOnly: true },
  ),
);

/** Invite a second decision-maker. Their key is shown once. */
app.post(
  "/v1/guardian/guardians",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          name: z.string().min(1).max(60),
          // Inviting another owner requires a future dual-control flow — not via this route.
          role: z.enum(["approver", "viewer"]).default("approver"),
        })
        .parse(req.body);
      const g = store.createGuardian(org.id, body.name, body.role);
      res.status(201).json({
        guardian: { id: g.id, name: g.name, role: g.role },
        guardianKey: g.guardianKey,
        note: "Shown once. This key can sign in to the console for this org.",
      });
    },
    { ownerOnly: true },
  ),
);

app.delete(
  "/v1/guardian/guardians/:id",
  guardianRoute(
    (org, req, res) => {
      if (!store.revokeGuardian(req.params.id, org.id)) {
        return res.status(404).json({ error: { code: "NOT_FOUND" } });
      }
      res.json({ ok: true });
    },
    { ownerOnly: true },
  ),
);

/** How many distinct approvals a payment needs before it executes — see policy-routes. */

// ------------------------------------------------------------- analytics

app.get(
  "/v1/guardian/vendors",
  guardianRoute((org, _req, res) => {
    res.json(vendorLedger(org.id));
  }),
);

/** Merchant directory metadata layered on known counterparties. */
app.get(
  "/v1/guardian/merchants",
  guardianRoute((org, _req, res) => {
    res.json({ merchants: store.listMerchants(org.id) });
  }),
);

app.post(
  "/v1/guardian/merchants",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          key: z.string().min(1),
          label: z.string().optional(),
          category: z.string().optional(),
          meta: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(req.body);
      const merchant = store.upsertMerchant({ orgId: org.id, ...body });
      store.addKnownCounterparty(org.id, body.key);
      res.json({ merchant });
    },
    { ownerOnly: true },
  ),
);

/** Begin seller onboarding without taking custody of merchant funds. */
app.post(
  "/v1/guardian/merchant-gateway/onboard",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          label: z.string().min(1).max(120),
          endpoint: z.string().url(),
          payoutAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
          priceUsdc: z.string().regex(/^\d+(?:\.\d{1,6})?$/),
          category: z.string().min(1).max(80).optional(),
          network: z.enum(["eip155:84532", "eip155:8453"]).optional(),
        })
        .parse(req.body);
      const urlProblem = outboundUrlProblem(body.endpoint, "Merchant endpoint");
      if (urlProblem) {
        return res
          .status(400)
          .json({ error: { code: "INVALID_DESTINATION", message: urlProblem } });
      }
      const amountMicro = parseUsdcToMicro(body.priceUsdc);
      if (amountMicro <= 0n) {
        return res
          .status(400)
          .json({ error: { code: "VALIDATION_ERROR", message: "Price must be positive." } });
      }
      const network = body.network ?? "eip155:84532";
      const merchant = store.upsertMerchant({
        orgId: org.id,
        key: body.endpoint,
        label: body.label,
        category: body.category,
        meta: {
          gateway: {
            protocol: "x402-v2",
            status: "pending_verification",
            endpoint: body.endpoint,
            payoutAddress: body.payoutAddress,
            priceUsdc: body.priceUsdc,
            amountMicro: amountMicro.toString(),
            network,
            createdAt: new Date().toISOString(),
          },
        },
      });
      res.status(201).json({
        merchant,
        next: `POST /v1/guardian/merchant-gateway/${merchant.id}/verify`,
        sellerConfig: {
          x402Version: 2,
          scheme: "exact",
          network,
          payTo: body.payoutAddress,
          price: `$${body.priceUsdc}`,
          facilitatorUrl: process.env.X402_FACILITATOR_URL ?? "https://x402.org/facilitator",
        },
      });
    },
    { ownerOnly: true },
  ),
);

/** Verify the endpoint's unpaid x402 challenge against the onboarding declaration. */
app.post(
  "/v1/guardian/merchant-gateway/:id/verify",
  guardianRoute(
    async (org, req, res) => {
      const merchant = store.listMerchants(org.id).find((item) => item.id === req.params.id);
      const gateway = merchant?.meta?.gateway as Record<string, unknown> | undefined;
      if (!merchant || !gateway) {
        return res
          .status(404)
          .json({ error: { code: "NOT_FOUND", message: "Merchant gateway profile" } });
      }
      const endpoint = String(gateway.endpoint ?? "");
      const urlProblem = outboundUrlProblem(endpoint, "Merchant endpoint");
      if (urlProblem) {
        return res
          .status(400)
          .json({ error: { code: "INVALID_DESTINATION", message: urlProblem } });
      }
      try {
        const response = await fetchNoRedirect(
          endpoint,
          { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } },
          "Merchant endpoint",
        );
        if (response.status !== 402)
          throw new Error(`Expected HTTP 402; received ${response.status}.`);
        const contentType = response.headers.get("content-type") ?? "";
        const responseBody = contentType.includes("application/json")
          ? await response.json()
          : await response.text();
        const required: PaymentRequired =
          !response.headers.get("payment-required") && response.headers.get("www-authenticate")
            ? parseMppChallenge(response.headers.get("www-authenticate")!, endpoint).required
            : new x402HTTPClient(new x402Client()).getPaymentRequiredResponse(
                (name) => response.headers.get(name),
                responseBody,
              );
        const match = required.accepts.find(
          (accept) =>
            required.x402Version === 2 &&
            accept.scheme === "exact" &&
            accept.network === gateway.network &&
            accept.asset.toLowerCase() ===
              (gateway.network === "eip155:8453"
                ? "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
                : "0x036cbd53842c5426634e7929541ec2318f3dcf7e") &&
            accept.payTo.toLowerCase() === String(gateway.payoutAddress).toLowerCase() &&
            accept.amount === gateway.amountMicro,
        );
        if (!match)
          throw new Error(
            "The x402 challenge does not match the declared network, USDC asset, wallet, and price.",
          );
        const verified = store.upsertMerchant({
          orgId: org.id,
          key: merchant.key,
          label: merchant.label,
          category: merchant.category,
          meta: {
            ...merchant.meta,
            gateway: {
              ...gateway,
              status: "verified",
              verifiedAt: new Date().toISOString(),
              asset: match.asset,
              x402Version: required.x402Version,
            },
          },
        });
        store.addKnownCounterparty(org.id, endpoint);
        res.json({ merchant: verified, verified: true });
      } catch (error) {
        res.status(422).json({
          error: {
            code: "MERCHANT_VERIFICATION_FAILED",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    },
    { ownerOnly: true },
  ),
);

/** Seller activity is scoped to the organization and this exact paid endpoint. */
app.get(
  "/v1/guardian/merchant-gateway/:id/activity",
  guardianRoute((org, req, res) => {
    const merchant = store.listMerchants(org.id).find((item) => item.id === req.params.id);
    const gateway = merchant?.meta?.gateway as Record<string, unknown> | undefined;
    if (!merchant || !gateway || typeof gateway.endpoint !== "string") {
      return res
        .status(404)
        .json({ error: { code: "NOT_FOUND", message: "Merchant gateway profile" } });
    }
    const explorer =
      gateway.network === "eip155:8453"
        ? "https://basescan.org/tx/"
        : "https://sepolia.basescan.org/tx/";
    const settlements = store.listMerchantSettlements(org.id, gateway.endpoint).map((row) => ({
      intentId: row.intentId,
      state: row.state,
      amountUsdc: formatMicroToUsdc(row.chargedMicro ?? row.amountMicro),
      chargedUsdc: row.chargedMicro === undefined ? null : formatMicroToUsdc(row.chargedMicro),
      rail: row.rail ?? null,
      txHash:
        ["x402-v2", "mpp-evm"].includes(row.rail ?? "") && row.state === "settled"
          ? (row.txHash ?? null)
          : null,
      explorerUrl:
        ["x402-v2", "mpp-evm"].includes(row.rail ?? "") && row.state === "settled" && row.txHash
          ? `${explorer}${row.txHash}`
          : null,
      createdAt: row.createdAt,
      error: row.state === "failed" ? (row.error ?? null) : null,
    }));
    res.json({ merchantId: merchant.id, endpoint: gateway.endpoint, settlements });
  }),
);

app.get(
  "/v1/guardian/burn",
  guardianRoute((org, _req, res) => {
    res.json({ forecast: burnForecast(org.id) });
  }),
);

app.get(
  "/v1/guardian/anomalies",
  guardianRoute((org, _req, res) => {
    res.json(anomalies(org.id));
  }),
);

app.get(
  "/v1/guardian/economics",
  guardianRoute((org, _req, res) => {
    res.json({ economics: jobEconomics(org.id) });
  }),
);

/** Replay real history against a proposed ruleset — see policy-routes. */

// ------------------------------------------------------- insights & Q&A

app.get(
  "/v1/guardian/summary",
  guardianRoute((org, req, res) => {
    const hours = Math.min(Number(req.query.hours ?? 24), 24 * 30);
    res.json({ summary: buildSummary(org.id, hours) });
  }),
);

app.post(
  "/v1/guardian/ask",
  guardianRoute(async (org, req, res) => {
    const body = z.object({ question: z.string().max(400) }).parse(req.body);
    // "Remember / forget / what do you remember" typed into the Overview panel
    // goes to the same durable org memory as the ABI chat, instead of the
    // stateless Q&A (which silently dropped it).
    const memoryCmd = parseMemoryCommand(body.question);
    if (memoryCmd) {
      const prior = store.listChatMessages(org.id, 24).map((m) => ({
        role: m.role,
        body: m.body,
        meta: m.meta,
      }));
      const mem = runMemoryCommand(org.id, memoryCmd, prior);
      res.json({ answer: mem.answer, goto: mem.goto });
      return;
    }
    const raw = answerQuestion(org.id, body.question);
    const answer = await presentAnswer(org.id, body.question, raw.answer);
    res.json({ answer, goto: raw.goto });
  }),
);

/** In-app ABI Assistant — durable chat + approval cards (Telegram is optional). */
app.get(
  "/v1/guardian/chat",
  guardianRoute((org, _req, res) => {
    res.json({
      messages: store.listChatMessages(org.id),
      assistant: {
        modelEnabled: process.env.ABI_CHAT_AGENT !== "0" && Boolean(resolveAiEgress(org.id)),
        voiceEnabled: voiceAvailable(org.id),
        ...aiSettingsView(org.id),
      },
    });
  }),
);

app.post(
  "/v1/guardian/chat",
  guardianRoute(async (org, req, res) => {
    if (overLimit(`chat:${org.id}`, 15, 60_000)) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Please wait a minute before sending more messages.",
        },
      });
    }
    const body = chatInput.parse(req.body);
    if (
      body.attachments.length &&
      (process.env.ABI_CHAT_AGENT === "0" || !resolveAiEgress(org.id))
    ) {
      return res.status(400).json({
        error: {
          code: "AI_NOT_CONFIGURED",
          message: "Enable a model in Assistant settings before sending attachments.",
        },
      });
    }
    // Load history before appending so follow-ups see prior assistant toolsUsed.
    const prior = store.listChatMessages(org.id, 24).map((m) => ({
      role: m.role,
      body:
        m.body +
        attachmentContext(
          (m.meta?.attachmentText ?? []) as import("./chat-attachments.js").ChatAttachment[],
        ),
      meta: m.meta,
    }));
    store.appendChatMessage({
      orgId: org.id,
      role: "user",
      kind: "text",
      body: body.message,
      meta: body.attachments.length
        ? {
            attachments: body.attachments.map((f) => ({ name: f.name, kind: f.kind })),
            attachmentText: body.attachments.filter((f) => f.kind === "text"),
          }
        : undefined,
    });
    // ABI agent: read-only org survey + HITL external proposals. ABI_CHAT_AGENT=0 → legacy Q&A.
    const useAgent = process.env.ABI_CHAT_AGENT !== "0";
    const raw = useAgent
      ? await runAbiAgent(org.id, body.message, prior, {
          role: (req as express.Request & { guardianCtx?: GuardianCtx }).guardianCtx?.role,
          attachments: body.attachments,
        })
      : { ...answerQuestion(org.id, body.message), toolsUsed: [] as string[] };
    // The LLM tool loop already synthesized a final answer. Sending that answer
    // through a second model call adds cost and gives another model a chance to
    // distort verified figures. Only polish deterministic/keyword output.
    const text =
      "via" in raw && raw.via === "llm"
        ? raw.answer
        : await presentAnswer(org.id, body.message, raw.answer);
    const reply = store.appendChatMessage({
      orgId: org.id,
      role: "assistant",
      kind: "text",
      body: text,
      meta: {
        ...(raw.goto ? { goto: raw.goto } : {}),
        ...(raw.toolsUsed?.length ? { toolsUsed: raw.toolsUsed } : {}),
        ...("via" in raw && raw.via ? { via: raw.via } : {}),
        ...("scratchpad" in raw && raw.scratchpad ? { scratchpad: raw.scratchpad } : {}),
        ...("intent" in raw && raw.intent ? { intent: raw.intent } : {}),
        ...("suggestions" in raw && raw.suggestions?.length
          ? { suggestions: raw.suggestions }
          : {}),
      },
    });
    res.json({
      reply,
      goto: raw.goto,
      toolsUsed: raw.toolsUsed ?? [],
      intent: "intent" in raw ? raw.intent : undefined,
      suggestions: "suggestions" in raw ? (raw.suggestions ?? []) : [],
      messages: store.listChatMessages(org.id),
    });
  }),
);

/** Policy versions + restore — see policy-routes. */

app.get(
  "/v1/guardian/reports/financial",
  guardianRoute(
    (org, req, res) => {
      const days = Number(req.query.days ?? 30);
      if (days !== 7 && days !== 30 && days !== 90)
        return res
          .status(400)
          .json({ error: { code: "INVALID_RANGE", message: "Choose 7, 30 or 90 days." } });
      res.setHeader("Cache-Control", "no-store");
      res.json({ ...financialReport(org.id, days), journals: store.listJournals(org.id, 80) });
    },
    { ownerOnly: true },
  ),
);

// ---------------------------------------------------------------- invoices

function invoiceView(i: InvoiceRow) {
  const { amountMicro, ...rest } = i;
  return { ...rest, amountUsdc: formatMicroToUsdc(amountMicro) };
}

app.get(
  "/v1/guardian/invoices",
  guardianRoute((org, _req, res) => {
    // Overdue marking happens in the background sweep — a GET must not write.
    const invoices = store.listInvoices(org.id);
    const paid = invoices.filter((i) => i.status === "paid");
    const open = invoices.filter((i) => i.status === "sent" || i.status === "overdue");
    const overdue = invoices.filter((i) => i.status === "overdue");
    // Payment score: on-time collection rate, penalised by overdue exposure.
    const settled = paid.length + overdue.length;
    const base = settled === 0 ? 80 : Math.round((paid.length / settled) * 100);
    const score = Math.max(0, Math.min(100, base - overdue.length * 5));
    res.json({
      invoices: invoices.map(invoiceView),
      stats: {
        paidUsdc: formatMicroToUsdc(paid.reduce((a, i) => a + i.amountMicro, 0n)),
        outstandingUsdc: formatMicroToUsdc(open.reduce((a, i) => a + i.amountMicro, 0n)),
        overdueCount: overdue.length,
        paymentScore: score,
      },
    });
  }),
);

app.post(
  "/v1/guardian/invoices",
  guardianRoute((org, req, res) => {
    const body = z
      .object({
        counterparty: z.string().min(1).max(80),
        amountUsdc: z.string(),
        dueInDays: z.number().int().min(0).max(365).default(14),
        memo: z.string().max(200).optional(),
        jobId: z.string().optional(),
        runId: z.string().optional(),
        status: z.enum(["draft", "sent"]).default("sent"),
      })
      .parse(req.body);
    const invoiceAmount = parseUsdcToMicro(body.amountUsdc);
    if (invoiceAmount <= 0n)
      return res.status(400).json({
        error: { code: "INVALID_AMOUNT", message: "Invoice amount must be greater than zero." },
      });
    const invoice = store.createInvoice({
      id: id("inv"),
      orgId: org.id,
      counterparty: body.counterparty,
      amountMicro: invoiceAmount,
      status: body.status,
      issuedAt: new Date().toISOString(),
      dueAt: new Date(Date.now() + body.dueInDays * 864e5).toISOString(),
      memo: body.memo,
      jobId: body.jobId,
      runId: body.runId,
    });
    emitEvent(org.id, "invoice.created", {
      invoiceId: invoice.id,
      number: invoice.number,
      counterparty: invoice.counterparty,
      amountUsdc: formatMicroToUsdc(invoice.amountMicro),
      status: invoice.status,
      runId: invoice.runId,
    });
    void notify({
      kind: "info",
      orgId: org.id,
      title: "Invoice created",
      body: `${invoice.number} for ${formatMicroToUsdc(invoice.amountMicro)} USDC was issued to ${invoice.counterparty}.`,
      meta: { invoiceId: invoice.id, number: invoice.number, runId: invoice.runId },
    });
    res.status(201).json({ invoice: invoiceView(invoice) });
  }),
);

/** Mark an invoice settled — books the cash into the treasury and the income. */
app.post(
  "/v1/guardian/invoices/:id/pay",
  guardianRoute((org, req, res) => {
    const invoice = store.getInvoice(req.params.id, org.id);
    if (!invoice) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    if (invoice.status === "paid") {
      return res
        .status(409)
        .json({ error: { code: "VALIDATION_ERROR", message: "Invoice is already paid" } });
    }
    store.applyEntries(org.id, [
      recogniseRevenue({
        orgId: org.id,
        journalId: id("j"),
        revenueAccountId: `org:${org.id}:revenue`,
        orgAvailableId: `org:${org.id}:available`,
        amountMicro: invoice.amountMicro,
        memo: `invoice_paid:${invoice.number}`,
      }),
    ]);
    store.updateInvoiceStatus(invoice.id, "paid", new Date().toISOString());
    emitEvent(org.id, "payment.succeeded", {
      kind: "invoice_settled",
      invoiceId: invoice.id,
      number: invoice.number,
      counterparty: invoice.counterparty,
      amountUsdc: formatMicroToUsdc(invoice.amountMicro),
    });
    emitEvent(org.id, "invoice.paid", {
      invoiceId: invoice.id,
      number: invoice.number,
      counterparty: invoice.counterparty,
      amountUsdc: formatMicroToUsdc(invoice.amountMicro),
      status: "paid",
    });
    void notify({
      kind: "info",
      orgId: org.id,
      title: "Invoice paid",
      body: `${invoice.number} was settled for ${formatMicroToUsdc(invoice.amountMicro)} USDC; cash and revenue are reconciled.`,
      meta: { invoiceId: invoice.id, number: invoice.number },
    });
    res.json({ ok: true, invoice: invoiceView(store.getInvoice(invoice.id, org.id)!) });
  }),
);

app.post(
  "/v1/guardian/invoices/:id/void",
  guardianRoute((org, req, res) => {
    const invoice = store.getInvoice(req.params.id, org.id);
    if (!invoice) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    if (invoice.status === "paid") {
      return res
        .status(409)
        .json({ error: { code: "VALIDATION_ERROR", message: "Cannot void a paid invoice" } });
    }
    store.updateInvoiceStatus(invoice.id, "void");
    res.json({ ok: true });
  }),
);

// -------------------------------------------------------------------- runs

function runView(r: RunRow, invoice?: InvoiceRow) {
  const { costMicro, ...rest } = r;
  return {
    ...rest,
    costUsdc: formatMicroToUsdc(costMicro),
    invoice: invoice
      ? {
          id: invoice.id,
          number: invoice.number,
          status: invoice.status,
          amountUsdc: formatMicroToUsdc(invoice.amountMicro),
          counterparty: invoice.counterparty,
        }
      : undefined,
  };
}

app.get(
  "/v1/guardian/runs",
  guardianRoute((org, _req, res) => {
    const invoicesByRun = new Map(
      store
        .listInvoices(org.id)
        .filter((invoice) => invoice.runId)
        .map((invoice) => [invoice.runId!, invoice]),
    );
    res.json({
      runs: store.listRuns(org.id).map((run) => runView(run, invoicesByRun.get(run.id))),
    });
  }),
);

app.get(
  "/v1/guardian/runs/:id",
  guardianRoute((org, req, res) => {
    const run = store.getRun(req.params.id, org.id);
    if (!run) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    const invoice = store.listInvoices(org.id).find((item) => item.runId === run.id);
    res.json({ run: runView(run, invoice) });
  }),
);

/** Upsert a mission run record (the console streams progress here). */
app.put(
  "/v1/guardian/runs/:id",
  guardianRoute((org, req, res) => {
    const body = z
      .object({
        missionId: z.string(),
        title: z.string(),
        agentId: z.string().optional(),
        agentName: z.string().optional(),
        status: z.enum(["running", "complete", "failed", "cancelled"]),
        startedAt: z.string(),
        finishedAt: z.string().optional(),
        costUsdc: z.string().default("0"),
        steps: z
          .array(
            z.object({
              id: z.string(),
              title: z.string(),
              detail: z.string(),
              status: z.string(),
              summary: z.string().optional(),
              output: z.string().optional(),
            }),
          )
          .default([]),
        deliverableMd: z.string().optional(),
      })
      .parse(req.body);
    store.upsertRun({
      id: req.params.id,
      orgId: org.id,
      missionId: body.missionId,
      title: body.title,
      agentId: body.agentId,
      agentName: body.agentName,
      status: body.status,
      startedAt: body.startedAt,
      finishedAt: body.finishedAt,
      costMicro: parseUsdcToMicro(body.costUsdc),
      steps: body.steps,
      deliverableMd: body.deliverableMd,
    });
    res.json({ ok: true });
  }),
);

app.get(
  "/v1/guardian/journals",
  guardianRoute((org, req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100), 500);
    res.json({ journals: store.listJournals(org.id, limit) });
  }),
);

app.post(
  "/v1/guardian/allocate",
  guardianRoute(
    (_org, _req, res) => {
      res.status(410).json({
        error: {
          code: "INDIVIDUAL_AGENT_FUNDS_REMOVED",
          message: "Agents do not receive individual funds. Fund their group budget instead.",
          successor: "/v1/guardian/agent-groups/:id/fund",
        },
      });
    },
    { ownerOnly: true },
  ),
);

/**
 * Pull a stipend back from an agent into the org treasury — the inverse of
 * allocate. Only *available* funds can be reclaimed: money already held mid-
 * payment or locked in escrow belongs to an in-flight commitment.
 */
app.post(
  "/v1/guardian/reclaim",
  guardianRoute(
    (_org, _req, res) => {
      res.status(410).json({
        error: {
          code: "INDIVIDUAL_AGENT_FUNDS_REMOVED",
          message: "Agents do not own balances. Move money out of the group budget in Treasury.",
          successor: "/v1/guardian/wallets/move",
        },
      });
    },
    { ownerOnly: true },
  ),
);

/**
 * Move a stipend directly between two agents — the "I funded the wrong agent"
 * fix. Routed as one balanced journal so the treasury is never touched and the
 * books cannot land half-done.
 */
app.post(
  "/v1/guardian/transfer",
  guardianRoute(
    (_org, _req, res) => {
      res.status(410).json({
        error: {
          code: "INDIVIDUAL_AGENT_FUNDS_REMOVED",
          message:
            "Agent-to-agent transfers no longer exist. Reassign agents or move group budgets.",
          successor: "/v1/guardian/wallets/move",
        },
      });
    },
    { ownerOnly: true },
  ),
);

app.post(
  "/v1/guardian/freeze",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          agentId: z.string().optional(),
          reason: z.string().default("manual"),
        })
        .parse(req.body);
      if (body.agentId) {
        const agent = scopedStore(org.id).getAgent(body.agentId);
        if (!agent) {
          return res.status(404).json({ error: { code: "NOT_FOUND" } });
        }
        store.setAgentStatus(body.agentId, "frozen");
        emitEvent(org.id, "agent.frozen", { agentId: body.agentId, reason: body.reason });
        void notify({
          kind: "agent.frozen",
          orgId: org.id,
          title: "Agent frozen",
          body: `${agent.name} frozen — ${body.reason}`,
          meta: { agentId: body.agentId },
        });
      } else {
        store.setOrgStatus(org.id, "frozen");
        void notify({
          kind: "agent.frozen",
          orgId: org.id,
          title: "Organization frozen",
          body: body.reason,
        });
      }
      store.addFreeze(org.id, body.agentId, body.reason);
      recordObs({
        name: "freeze",
        orgId: org.id,
        agentId: body.agentId,
        attrs: { reason: body.reason },
      });
      res.json({ ok: true });
    },
    { ownerOnly: true },
  ),
);

app.post(
  "/v1/guardian/unfreeze",
  guardianRoute(
    (org, req, res) => {
      const body = z.object({ agentId: z.string().optional() }).parse(req.body);
      if (body.agentId) {
        const agent = scopedStore(org.id).getAgent(body.agentId);
        if (!agent) {
          return res.status(404).json({ error: { code: "NOT_FOUND" } });
        }
        store.setAgentStatus(body.agentId, "active");
        emitEvent(org.id, "agent.unfrozen", { agentId: body.agentId });
      } else {
        store.setOrgStatus(org.id, "active");
        emitEvent(org.id, "agent.unfrozen", { org: true });
      }
      res.json({ ok: true });
    },
    { ownerOnly: true },
  ),
);

app.get(
  "/v1/guardian/activity",
  guardianRoute((org, req, res) => {
    const raw = typeof req.query.limit === "string" ? Number(req.query.limit) : 80;
    const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 200) : 80;
    res.json({ decisions: store.listDecisions(org.id, limit) });
  }),
);

app.get(
  "/v1/guardian/metrics",
  guardianRoute((org, _req, res) => {
    const m = store.orgMetrics(org.id);
    res.json({
      metrics: {
        ...m,
        balancesUsdc: Object.fromEntries(
          Object.entries(m.balancesMicro).map(([k, v]) => [k, formatMicroToUsdc(BigInt(v))]),
        ),
      },
    });
  }),
);

app.get(
  "/v1/guardian/reconcile",
  guardianRoute((org, _req, res) => {
    res.json({ reconciliation: store.reconcileOrg(org.id) });
  }),
);

/**
 * Books against the chain, rather than books against themselves.
 * See treasury-backing.ts for what "expected" means.
 */
/**
 * Where this org's financial data may go (P8-T2).
 *
 * The disclosure list is served alongside the setting so the console cannot
 * show a consent toggle without showing what is being consented to.
 */
app.get(
  "/v1/guardian/settings/ai",
  guardianRoute((org, _req, res) => {
    res.json({ ai: aiSettingsView(org.id), discloses: AI_EGRESS_DISCLOSURE });
  }),
);

app.put(
  "/v1/guardian/settings/ai",
  guardianRoute(
    (org, req, res) => {
      const body = z
        .object({
          mode: z.enum(["off", "platform", "byo"]).optional(),
          apiKey: z.string().max(200).nullable().optional(),
          baseUrl: z.string().max(300).nullable().optional(),
          model: z.string().max(80).nullable().optional(),
        })
        .parse(req.body);
      try {
        const ai = updateAiSettings(org.id, body);
        // Turning egress on or off is a data-protection decision. It belongs in
        // the audit trail next to policy changes, not only in a settings blob.
        recordObs({
          name: "ai.egress.changed",
          orgId: org.id,
          attrs: { mode: ai.mode, host: ai.egressHost ?? "none" },
        });
        res.json({ ai, discloses: AI_EGRESS_DISCLOSURE });
      } catch (e) {
        if (e instanceof AiSettingsError) {
          return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: e.message } });
        }
        throw e;
      }
    },
    { ownerOnly: true },
  ),
);

app.get(
  "/v1/guardian/reconcile/onchain",
  guardianRoute(async (org, _req, res) => {
    res.json({ backing: await reconcileOrgOnchain(org.id) });
  }),
);

/**
 * Integration / go-live status for the Settings screen.
 *
 * This endpoint is the product's own disclosure surface, so it must not
 * overstate. It previously reported `custody: "cdp"` and `cdpWired: true`
 * whenever CDP env vars were present, while the signer was a locally-held
 * private key — the console, and therefore the customer, were told their keys
 * were in Coinbase custody. The fields below say what is actually true.
 */
app.get(
  "/v1/guardian/setup",
  guardianRoute((_org, _req, res) => {
    let custodyName = "none";
    try {
      custodyName = getCustodyProvider().name;
    } catch {
      /* unregistered */
    }
    const network = process.env.CHAIN === "base" ? "base" : "base-sepolia";
    const onchainMode = onchainSignerConfigured();
    res.json({
      setup: {
        previewTestnet: previewTestnetEnabled(),
        custody: custodyName,
        // Every provider shipped today holds the key in this application.
        custodyModel: "self-custody",
        managedCustodyProvider: null,
        custodyDisclosure:
          "Vault keys are generated and held by this application, encrypted at rest under " +
          "ABI_KEK. They are NOT in Coinbase CDP, an HSM, or MPC custody: a compromise of both " +
          "the database and this process's environment still exposes them. Treat this deployment " +
          "as self-custodied.",
        network,
        settlement:
          custodyName === "self-custody"
            ? `onchain (self-custodied signer) · ${network}`
            : "mock (dev facilitator / transfer-mock)",
        onchainMode,
        // Deprecated compatibility fields. Presence of these environment
        // variables never means Coinbase API authentication or CDP custody.
        productionMode: onchainMode,
        cdpApiKeyConfigured: false,
        cdpWired: false,
        keysHashedAtRest: true,
        // AES-256-GCM under ABI_KEK, with the org id as authenticated data.
        vaultKeysEncryptedAtRest: true,
        // Serialised per vault so concurrent agent payments cannot collide on
        // the nonce and silently replace one another.
        outboundTransactionsSerialized: true,
        note:
          custodyName === "dev-local"
            ? "Dev-local signer. Set ABI_ONCHAIN_ENABLED=1 to enable the on-chain self-custody signer; this does not connect Coinbase CDP."
            : "On-chain mode with application-managed self-custody. Managed custody (Coinbase CDP Server Wallets) is not implemented.",
        telegram: telegramEnabled(),
        rateLimitPerMin: RATE_LIMIT_PER_MIN,
        rateLimitReadPerMin: RATE_LIMIT_READ_PER_MIN,
        approvalTtlMinutes: approvalTtlMinutes(),
      },
    });
  }),
);

app.get(
  "/v1/guardian/approvals",
  guardianRoute((org, req, res) => {
    sweepApprovalExpiry();
    sweepStaleApprovals(org.id);
    const status = req.query.status ? String(req.query.status) : undefined;
    res.json({ approvals: store.listApprovals(org.id, status).map(approvalView) });
  }),
);

// An agent credential (API key or session key) never votes on an approval.
// Without this an agent key simply got a generic 401 here; now the refusal
// says why, with a stable rule code, and the approval is left untouched.
app.post("/v1/guardian/approvals/:id/resolve", (req, res, next) => {
  const agentCaller = authAgent(req);
  if (!agentCaller) return next();
  const approval = store.getApproval(req.params.id, agentCaller.orgId);
  const own =
    approval !== undefined &&
    (approval.agentId === agentCaller.agentId ||
      (approval.sessionId !== undefined && approval.sessionId === agentCaller.sessionId));
  const ruleCode = own ? "self_approval_forbidden" : "agent_cannot_approve";
  if (approval) {
    emitEvent(agentCaller.orgId, "approval.vote_refused", {
      approvalId: approval.id,
      intentId: approval.intentId,
      voter: agentCaller.sessionId
        ? `session:${agentCaller.sessionId}`
        : `agent:${agentCaller.agentId}`,
      rule_code: ruleCode,
    });
  }
  return res.status(403).json({
    error: {
      code: "SELF_APPROVAL_FORBIDDEN",
      message: own
        ? "An agent cannot approve its own payment. A guardian must decide."
        : "Agent credentials cannot vote on approvals. A guardian must decide.",
      rule_code: ruleCode,
    },
    denial: buildDenial({
      ruleIds: [ruleCode],
      ruleCode,
      paymentState: "awaiting_approval",
      ...(approval && { approvalId: approval.id }),
    }),
  });
});

app.post(
  "/v1/guardian/approvals/:id/resolve",
  guardianRoute(async (org, req, res) => {
    const body = z
      .object({
        approve: z.boolean(),
        resolvedBy: z.string().default("guardian"),
      })
      .parse(req.body);

    // Step-up: approving a large payment must require more than possession of
    // a live session. Only approvals are gated — a deny is always allowed to
    // proceed, because making it harder to stop money is the wrong asymmetry.
    if (body.approve) {
      const ctx = (req as express.Request & { guardianCtx?: GuardianCtx }).guardianCtx;
      const approval = store.getApproval(req.params.id, org.id);
      const threshold = stepUpThresholdMicro();
      if (
        approval &&
        threshold > 0n &&
        approval.amountMicro >= threshold &&
        ctx?.via === "session" &&
        !store.hasLiveStepUp(currentUser(req)?.sessionId ?? "")
      ) {
        return res.status(403).json({
          error: {
            code: "STEP_UP_REQUIRED",
            message:
              `Approving $${approval.amountUsdc} requires re-confirming your identity. ` +
              "POST /v1/auth/step-up, then retry.",
          },
          stepUp: {
            thresholdUsdc: (Number(threshold) / 1e6).toString(),
            amountUsdc: approval.amountUsdc,
          },
        });
      }
    }

    const outcome = await resolveApproval(
      org.id,
      req.params.id,
      body.approve,
      body.resolvedBy,
      guardianIdentity(req),
    );
    switch (outcome.kind) {
      case "not_found":
        return res.status(404).json({ error: { code: "NOT_FOUND" } });
      case "conflict":
        return res.status(409).json({
          error: {
            code: "VALIDATION_ERROR",
            message: `Approval is ${outcome.approval.status}`,
          },
          approval: approvalView(outcome.approval),
        });
      case "expired":
        return res.status(409).json({
          error: {
            code: "APPROVAL_TIMEOUT",
            message: "Approval expired. Nothing was sent.",
            rule_code: "approval_timeout",
          },
          denial: buildDenial({ ruleIds: ["approval_timeout"], paymentState: "expired_not_sent" }),
          approval: approvalView(outcome.approval),
        });
      case "stale":
        return res.status(409).json({
          error: {
            code: "APPROVAL_STALE",
            message: `The rules changed after this payment was parked (${outcome.staleReasons.join(", ")}). The approval was cancelled and nothing was sent; the agent must re-request it.`,
            rule_code: "approval_stale",
          },
          staleReasons: outcome.staleReasons,
          denial: buildDenial({ ruleIds: ["approval_stale"], paymentState: "cancelled_not_sent" }),
          approval: approvalView(outcome.approval),
        });
      case "frozen":
        return res
          .status(409)
          .json({ error: { code: "FROZEN" }, approval: approvalView(outcome.approval) });
      case "forbidden":
        return res.status(403).json({
          error: { code: "GUARDIAN_FORBIDDEN", message: outcome.message },
          approval: approvalView(outcome.approval),
        });
      case "refused":
        return res.status(403).json({
          error: {
            code: "SELF_APPROVAL_FORBIDDEN",
            message: outcome.message,
            rule_code: outcome.ruleCode,
          },
          denial: buildDenial({
            ruleIds: [outcome.ruleCode],
            ruleCode: outcome.ruleCode,
            paymentState: "awaiting_approval",
            approvalId: outcome.approval.id,
          }),
          approval: approvalView(outcome.approval),
        });
      case "pending_quorum":
        return res.status(202).json({
          ok: true,
          pendingQuorum: true,
          have: outcome.have,
          need: outcome.need,
          message: `Vote recorded — ${outcome.have} of ${outcome.need} guardians have approved.`,
          approval: approvalView(outcome.approval),
        });
      case "resolved":
        return res
          .status(outcome.ok ? 200 : (outcome.execStatus ?? 500))
          .json({ ok: outcome.ok, approval: approvalView(outcome.approval) });
    }
  }),
);

app.get(
  "/v1/guardian/escrows",
  guardianRoute((org, _req, res) => {
    sweepEscrowTimeouts();
    res.json({ escrows: store.listEscrows(org.id).map(escrowView) });
  }),
);

/** Guardian dispute resolution: force release or refund a locked escrow. */
app.post(
  "/v1/guardian/escrows/:id/resolve",
  guardianRoute((org, req, res) => {
    const body = z
      .object({
        action: z.enum(["release", "refund"]),
        resolvedBy: z.string().default("guardian"),
      })
      .parse(req.body);
    const escrow = store.getEscrow(req.params.id, org.id);
    if (!escrow) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    const result = settleEscrow(escrow, body.action, `guardian:${body.resolvedBy}`);
    if (!result.ok) return res.status(result.status).json(result.payload);
    return res.json({ ok: true, escrow: escrowView(store.getEscrow(req.params.id, org.id)!) });
  }),
);

app.post(
  "/v1/guardian/webhooks",
  guardianRoute(
    (org, req, res) => {
      const body = z.object({ url: z.string().url() }).parse(req.body);
      const problem = webhookUrlProblem(body.url);
      if (problem) {
        return res.status(400).json({
          error: { code: "VALIDATION_ERROR", message: problem },
        });
      }
      const webhook = store.createWebhook(org.id, body.url);
      res.status(201).json({
        id: webhook.id,
        url: webhook.url,
        secret: webhook.secret,
        note: "Verify x-policyvault-signature (HMAC-SHA256 of raw body with this secret) and dedupe on x-policyvault-delivery.",
      });
    },
    { ownerOnly: true },
  ),
);

app.get(
  "/v1/guardian/webhooks",
  guardianRoute((org, _req, res) => {
    res.json({
      webhooks: store
        .listWebhooks(org.id)
        .map(({ secret: _s, ...rest }) => ({ ...rest, secret: "pv_whsec_***" })),
    });
  }),
);

app.delete(
  "/v1/guardian/webhooks/:id",
  guardianRoute(
    (org, req, res) => {
      const deleted = store.deleteWebhook(req.params.id, org.id);
      if (!deleted) return res.status(404).json({ error: { code: "NOT_FOUND" } });
      res.json({ ok: true });
    },
    { ownerOnly: true },
  ),
);

app.post(
  "/v1/guardian/webhooks/:id/rotate",
  guardianRoute(
    (org, req, res) => {
      const secret = store.rotateWebhookSecret(req.params.id, org.id);
      if (!secret) return res.status(404).json({ error: { code: "NOT_FOUND" } });
      res.json({
        id: req.params.id,
        secret,
        note: "New signing secret shown once — update receivers before the next delivery.",
      });
    },
    { ownerOnly: true },
  ),
);

app.get(
  "/v1/guardian/webhooks/deliveries",
  guardianRoute((org, _req, res) => {
    res.json({ deliveries: store.listDeliveries(org.id) });
  }),
);

/** Fire a signed test event so receivers can verify their integration. */
app.post(
  "/v1/guardian/webhooks/:id/test",
  guardianRoute(
    (org, req, res) => {
      const webhook = scopedStore(org.id).getWebhook(req.params.id);
      if (!webhook) {
        return res.status(404).json({ error: { code: "NOT_FOUND" } });
      }
      emitEvent(org.id, "payment.succeeded", {
        test: true,
        intentId: "int_test",
        receiptId: "rcpt_test",
        amountUsdc: "0",
        destination: "test",
        note: "Test delivery fired from the guardian console",
      });
      res.json({ ok: true, note: "Test event dispatched to all endpoints — check deliveries." });
    },
    { ownerOnly: true },
  ),
);

// ---------------------------------------------------------------------------
// Agent routes (Bearer pv_agent_...)
// ---------------------------------------------------------------------------

app.get("/v1/agent/budget", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  const funding = agentFundingContext(auth.agentId, auth.orgId);
  if (!funding) {
    return res.status(409).json({
      error: {
        code: "AGENT_GROUP_REQUIRED",
        message: "This agent is not assigned to an active group budget.",
      },
    });
  }
  const map = store.getAccountMap(auth.orgId);
  const av = map.get(funding.availableId);
  const held = map.get(funding.heldId);
  const rules = rulesFor(auth.agentId, auth.orgId);
  const spent = store.spentLast24h(auth.agentId);
  const remaining = rules.dailyMaxMicro - spent;
  const bound = workspaceForAgent(auth.agentId);
  const workspace = bound ? viewWorkspace(auth.orgId, String(bound.id)) : undefined;
  if (bound)
    commerceDatabase()
      .prepare("UPDATE abi_workspace_connections SET verified_at=? WHERE agent_id=?")
      .run(new Date().toISOString(), auth.agentId);
  res.json({
    ...(workspace ? { workspace } : {}),
    agentId: auth.agentId,
    agentName: scopedStore(auth.orgId).getAgent(auth.agentId)?.name ?? auth.agentId,
    groups: scopedStore(auth.orgId)
      .listAgentGroupIds(auth.agentId)
      .map((groupId) => {
        const group = scopedStore(auth.orgId).getAgentGroup(groupId);
        return group ? { id: group.id, name: group.name } : null;
      })
      .filter((group): group is { id: string; name: string } => Boolean(group)),
    budget: { id: funding.budget.id, name: funding.budget.name },
    availableUsdc: formatMicroToUsdc(av?.balanceMicro ?? 0n),
    heldUsdc: formatMicroToUsdc(held?.balanceMicro ?? 0n),
    dailyRemainingUsdc: formatMicroToUsdc(remaining < 0n ? 0n : remaining),
    frozen: rules.agentFrozen || rules.orgFrozen,
  });
});

app.get("/v1/agent/activity", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  const limitRaw = typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 50;
  res.json({
    decisions: store.listDecisionsForAgent(auth.orgId, auth.agentId, limit),
  });
});

app.get("/v1/agent/decisions/:intentId", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  const decision = store.getDecision(auth.orgId, req.params.intentId);
  if (!decision || decision.agentId !== auth.agentId) {
    return res.status(404).json({ error: { code: "NOT_FOUND" } });
  }
  res.json({ decision });
});

/** Check a decision receipt's signature (agent side). */
app.post("/v1/agent/decision-receipts/verify", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  const receipt = (req.body as { receipt?: unknown } | undefined)?.receipt;
  const result = verifyDecisionReceipt(receipt);
  const body = (receipt as { body?: { orgId?: string } } | undefined)?.body;
  if (result.valid && body?.orgId !== auth.orgId) {
    return res.status(404).json({ error: { code: "NOT_FOUND" } });
  }
  res.json(result);
});

/** Check a decision receipt's signature (guardian side). */
app.post(
  "/v1/guardian/decision-receipts/verify",
  guardianRoute((org, req, res) => {
    const receipt = (req.body as { receipt?: unknown } | undefined)?.receipt;
    const result = verifyDecisionReceipt(receipt);
    const body = (receipt as { body?: { orgId?: string } } | undefined)?.body;
    if (result.valid && body?.orgId !== org.id) {
      return res.status(404).json({ error: { code: "NOT_FOUND" } });
    }
    res.json(result);
  }),
);

const payBody = z.object({
  amountUsdc: z.string(),
  destination: z.string(),
  idempotencyKey: z.string().min(8),
  jobId: z.string().optional(),
  memo: z.string().optional(),
  /** Intent id of an earlier refused intent this payment re-proposes. */
  supersedes: z.string().min(1).max(64).optional(),
});

async function handlePay(req: express.Request, res: express.Response, tool: "pay" | "pay_api") {
  const auth = authAgent(req);
  if (!auth) {
    res.status(401).json({ error: { code: "UNAUTHORIZED" } });
    return;
  }
  if (!requireAgentScope(auth, "pay", res)) return;
  const parsed = payBody.parse(req.body);
  await handleIntent(res, {
    orgId: auth.orgId,
    agentId: auth.agentId,
    tool,
    amountMicro: parseUsdcToMicro(parsed.amountUsdc),
    amountUsdc: parsed.amountUsdc,
    destination: parsed.destination,
    jobId: parsed.jobId,
    memo: parsed.memo,
    idempotencyKey: parsed.idempotencyKey,
    supersedes: parsed.supersedes,
    sessionId: auth.sessionId,
  });
}

app.post(
  "/v1/agent/pay_api",
  asyncRoute((req, res) => handlePay(req, res, "pay_api")),
);
app.post(
  "/v1/agent/pay",
  asyncRoute((req, res) => handlePay(req, res, "pay")),
);

app.post("/v1/agent/simulate", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  const body = z
    .object({
      tool: z.enum(["pay", "pay_api", "escrow_lock"]),
      amountUsdc: z.string(),
      destination: z.string(),
      jobId: z.string().optional(),
    })
    .parse(req.body);
  const amountMicro = parseUsdcToMicro(body.amountUsdc);
  const decision = evaluatePolicy(
    {
      agentId: auth.agentId,
      orgId: auth.orgId,
      tool: body.tool,
      amountMicro,
      destination: body.destination,
      jobId: body.jobId,
      idempotencyKey: "simulate",
    },
    rulesFor(auth.agentId, auth.orgId, body.destination),
  );
  res.json({ ...decision, limits: limitsView(decision.limits) });
});

app.get("/v1/agent/approvals/:id", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  sweepApprovalExpiry();
  sweepStaleApprovals(auth.orgId);
  const approval = store.getApproval(req.params.id, auth.orgId);
  if (!approval || approval.agentId !== auth.agentId) {
    return res.status(404).json({ error: { code: "NOT_FOUND" } });
  }
  // The approval record: who approved and when, the rules hash and policy
  // revision it was checked against, and what would make it stale.
  res.json({ approval: approvalRecord(approval) });
});

/**
 * Cheap, idempotent status read for one intent (Oct 30 reliability). Returns
 * one of: in_flight, settled, failed, outcome_unknown, unresolved_closed,
 * claimed_unbooked, expired_unclaimed, awaiting_approval, expired_not_sent,
 * rejected_by_policy, not_assessed, allowed — plus `recheck_after` while the
 * answer can still change, so a well-behaved agent polls on a schedule.
 */
app.get("/v1/agent/intents/:intentId/status", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  sweepApprovalExpiry();
  sweepStaleApprovals(auth.orgId);
  const status = intentStatus(auth.orgId, req.params.intentId, auth.agentId);
  if (!status) return res.status(404).json({ error: { code: "NOT_FOUND" } });
  res.json(status);
});

/** Guardian status read: any intent or treasury withdrawal in the org. */
app.get(
  "/v1/guardian/settlements/:intentId",
  guardianRoute((org, req, res) => {
    const status = intentStatus(org.id, String(req.params.intentId));
    if (!status) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    res.json(status);
  }),
);

/**
 * A named human closes an unknown outcome: recorded as "unresolved, closed by
 * <name> at <time>", never "failed". The amount stays held and counted, and
 * the recheck job keeps reading it.
 */
app.post(
  "/v1/guardian/settlements/:intentId/close",
  guardianRoute((org, req, res) => {
    const intentId = String(req.params.intentId);
    const row = store.getSettlementForOrg(org.id, intentId);
    if (!row) return res.status(404).json({ error: { code: "NOT_FOUND" } });
    const isOpen =
      row.outcome === "outcome_unknown" || (!row.outcome && row.state === "needs_review");
    if (!isOpen) {
      return res.status(409).json({
        error: {
          code: "NOT_UNKNOWN",
          message: "Only an outcome that is still unknown can be closed as unresolved.",
        },
        status: intentStatus(org.id, intentId),
      });
    }
    if (!row.outcome) {
      // Legacy needs_review row from before the recheck plan existed.
      store.markOutcomeUnknown(intentId, {
        recheckAfter: new Date().toISOString(),
        escalateAt: new Date().toISOString(),
      });
    }
    store.closeUnknownSettlement(org.id, intentId, guardianIdentity(req));
    res.json(intentStatus(org.id, intentId));
  }),
);

/**
 * Outflow reconciliation: every send that left (or may have left) the vault,
 * with transfer id, policy revision, staleness fields, and where released or
 * cancelled money went. `?onchain=1` cross-checks against the chain (vault
 * nonce for direct sends; Transfer logs + authorization state for x402).
 */
app.get(
  "/v1/guardian/reconciliation/outflows",
  guardianRoute(async (org, req, res) => {
    const limitRaw = Number(req.query.limit ?? 100);
    res.json(
      await outflowReconciliation(org.id, {
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
        onchain: req.query.onchain === "1" || req.query.onchain === "true",
      }),
    );
  }),
);

app.post(
  "/v1/agent/escrow/lock",
  asyncRoute(async (req, res) => {
    const auth = authAgent(req);
    if (!auth) {
      res.status(401).json({ error: { code: "UNAUTHORIZED" } });
      return;
    }
    if (!requireAgentScope(auth, "escrow", res)) return;
    const body = z
      .object({
        amountUsdc: z.string(),
        payeeAgentId: z.string(),
        idempotencyKey: z.string().min(8),
        jobId: z.string().optional(),
        memo: z.string().optional(),
        timeoutMinutes: z
          .number()
          .int()
          .positive()
          .max(7 * 24 * 60)
          .optional(),
        supersedes: z.string().min(1).max(64).optional(),
      })
      .parse(req.body);
    const payee = scopedStore(auth.orgId).getAgent(body.payeeAgentId);
    if (!payee) {
      res.status(404).json({ error: { code: "NOT_FOUND", message: "payeeAgentId not in org" } });
      return;
    }
    if (payee.id === auth.agentId) {
      res
        .status(400)
        .json({ error: { code: "VALIDATION_ERROR", message: "Cannot escrow to self" } });
      return;
    }
    await handleIntent(res, {
      orgId: auth.orgId,
      agentId: auth.agentId,
      tool: "escrow_lock",
      amountMicro: parseUsdcToMicro(body.amountUsdc),
      amountUsdc: body.amountUsdc,
      destination: body.payeeAgentId,
      jobId: body.jobId,
      memo: body.memo,
      idempotencyKey: body.idempotencyKey,
      payeeAgentId: body.payeeAgentId,
      timeoutMinutes: body.timeoutMinutes,
      supersedes: body.supersedes,
      sessionId: auth.sessionId,
    });
  }),
);

app.get("/v1/agent/escrow/:id", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "read", res)) return;
  sweepEscrowTimeouts();
  const escrow = store.getEscrow(req.params.id, auth.orgId);
  if (!escrow) return res.status(404).json({ error: { code: "NOT_FOUND" } });
  res.json({ escrow: escrowView(escrow) });
});

app.post("/v1/agent/escrow/:id/release", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "escrow", res)) return;
  const escrow = store.getEscrow(req.params.id, auth.orgId);
  if (!escrow) return res.status(404).json({ error: { code: "NOT_FOUND" } });
  if (escrow.payerAgentId !== auth.agentId) {
    return res.status(403).json({
      error: { code: "UNAUTHORIZED", message: "Only the payer agent can release escrow" },
    });
  }
  // Releasing moves money, so the kill switch must apply here too.
  const rel = rulesFor(auth.agentId, auth.orgId);
  if (rel.agentFrozen || rel.orgFrozen) {
    return res.status(403).json({
      error: { code: "FROZEN", message: "Frozen — escrow release requires a guardian" },
    });
  }
  const result = settleEscrow(escrow, "release", `agent:${auth.agentId}`);
  if (!result.ok) return res.status(result.status).json(result.payload);
  return res.json({ ok: true, escrow: escrowView(store.getEscrow(req.params.id, auth.orgId)!) });
});

app.post("/v1/agent/escrow/:id/refund", (req, res) => {
  const auth = authAgent(req);
  if (!auth) return res.status(401).json({ error: { code: "UNAUTHORIZED" } });
  if (!requireAgentScope(auth, "escrow", res)) return;
  const escrow = store.getEscrow(req.params.id, auth.orgId);
  if (!escrow) return res.status(404).json({ error: { code: "NOT_FOUND" } });
  if (escrow.payerAgentId !== auth.agentId && escrow.payeeAgentId !== auth.agentId) {
    return res.status(403).json({
      error: { code: "UNAUTHORIZED", message: "Only escrow parties can refund" },
    });
  }
  const result = settleEscrow(escrow, "refund", `agent:${auth.agentId}`);
  if (!result.ok) return res.status(result.status).json(result.payload);
  return res.json({ ok: true, escrow: escrowView(store.getEscrow(req.params.id, auth.orgId)!) });
});

// ---------------------------------------------------------------------------
// Background sweeps + reconciliation watchdog
// ---------------------------------------------------------------------------

/**
 * Terminal error handler: guarantees every failure leaves as the documented
 * JSON envelope. Without it a Zod throw escapes as Express's HTML 500 page,
 * which SDK clients cannot parse.
 */
app.use(
  (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof SyntaxError && (err as { type?: string }).type === "entity.parse.failed") {
      return res.status(400).json({
        error: { code: "INVALID_JSON", message: "Request body contains invalid JSON." },
      });
    }
    if (err instanceof z.ZodError) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        },
      });
    }
    if (isInvalidUsdcAmount(err)) {
      return res.status(400).json({
        error: { code: "VALIDATION_ERROR", message: "Invalid USDC amount" },
      });
    }
    log.error({ err }, "unhandled route error");
    res.status(500).json({ error: { code: "RAIL_FAILED", message: "Internal error" } });
  },
);

/** Exported so tests can drive the API over an ephemeral port. */
export { app };

/**
 * Tests import `app` to drive it over an ephemeral port, so they suppress the
 * listener. Everything else — including every deployment — listens.
 */
const noListen = config.ABI_NO_LISTEN === true;

/**
 * Background jobs run in-process by default, which is correct for the
 * single-instance topology. Set ABI_RUN_JOBS=0 when running `apps/worker`
 * alongside the API so the two do not compete for the same leases.
 */
const runJobsInProcess = config.runJobsInProcess;

let httpServer: Server | undefined;
let schedulerHandle: ReturnType<typeof startScheduler> | undefined;

if (!noListen) {
  // Do not advertise a healthy API that cannot create accounts or sessions.
  assertAuthRuntimeReady();

  if (runJobsInProcess) {
    schedulerHandle = startScheduler();
    startTelegramPolling();
  } else {
    log.info(
      { type: "abi.jobs.delegated" },
      "ABI_RUN_JOBS=0 — background jobs are expected from the worker process.",
    );
  }

  httpServer = app.listen(PORT, () => {
    log.info({ port: PORT }, "ABI API listening (SQLite-backed)");
    log.info(LEGAL_FOOTER);
  });
  httpServer.requestTimeout = 60_000;
  httpServer.headersTimeout = 65_000;
  httpServer.keepAliveTimeout = 72_000;

  const shutdown = (signal: string) => {
    log.info({ signal }, "shutting down");
    schedulerHandle?.stop();
    httpServer?.close((err) => {
      if (err) log.error({ err }, "error during server.close");
      process.exit(err ? 1 : 0);
    });
    // Hard ceiling so a stuck keep-alive cannot hang the process forever.
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

export { closeDb, getDbPath } from "./store.js";
