/**
 * SQLite-backed storage layer (better-sqlite3). This is the durable
 * source of truth: orgs, agents, double-entry accounts + journals, policies,
 * decisions, escrows, approvals, webhooks.
 *
 * Journal mode: WAL locally; DELETE on Vercel so a single file can sync via
 * Runtime Cache across serverless isolates.
 *
 * Postgres/Prisma (packages/db) swaps in behind this same surface when a real
 * Postgres is available — endpoint code never touches SQL directly.
 */
import { workspaceRequest } from "./workspace-context.js";
import { WORKSPACE_SCHEMA } from "./workspace-schema.js";
import type { AgentActivityStats, KyaRecord, KycRecord } from "./kyc-kya.js";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { applyJournal, type JournalEntry, type LedgerAccount } from "@policyvault/ledger";
import {
  templateSoloSwarm,
  withDerivedMonthlyMax,
  type PolicyOverride,
  type PolicyTemplate,
} from "@policyvault/policy";
import type {
  AgentGroupRecord,
  AssetRecord,
  AutoFundConfig,
  MerchantRecord,
  MicroUsdc,
  OrgSettings,
  SessionKeyRecord,
  WalletScope,
} from "@policyvault/common";
import { accountId, agentApiKeyIsLive, formatMicroToUsdc } from "@policyvault/common";
import { hashSecret, isHashedSecret, lookupHash } from "./secrets.js";
import { localSellersAllowed } from "./outbound-url.js";
import { decryptSecret, encryptSecret, isEncrypted } from "./auth/key-encryption.js";
import { registerLeaseBackend } from "./chain/vault-queue.js";

/** Role a user holds within one organization. */
export type GuardianRoleName = "owner" | "admin" | "member" | "approver" | "viewer";

export interface UserRow {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  lastLoginAt?: string;
  emailVerifiedAt?: string;
}

export interface MembershipRow {
  id: string;
  userId: string;
  orgId: string;
  role: GuardianRoleName;
  createdAt: string;
  revokedAt?: string;
}

export interface InvitationRow {
  id: string;
  orgId: string;
  email: string;
  role: GuardianRoleName;
  invitedBy?: string;
  createdAt: string;
  expiresAt: string;
  acceptedAt?: string;
}

export type SettlementState = "pending" | "broadcast" | "settled" | "failed" | "needs_review";

export interface SettlementRow {
  intentId: string;
  orgId: string;
  agentId: string;
  tool: string;
  destination: string;
  amountMicro: bigint;
  rail?: string;
  state: SettlementState;
  txHash?: string;
  chargedMicro?: bigint;
  error?: string;
  createdAt: string;
  updatedAt: string;
  sessionId?: string;
  /**
   * Named resolver: who/what decides the outcome if the response is lost.
   * `x402:authorization_state` (EIP-3009 nonce used on-chain?),
   * `chain:tx_receipt` (transaction mined?), or `human` (nothing to read).
   */
  resolver?: string;
  /** Named person an unknown outcome is handed to at the second deadline. */
  escalateTo?: string;
  /** End state, independent of the legacy `state` column. See OUTCOMES. */
  outcome?: SettlementOutcome;
  /** First deadline: when the recheck job may next read the outcome. */
  recheckAfter?: string;
  /** Second deadline: when an unknown outcome is handed to `escalateTo`. */
  escalateAt?: string;
  escalatedAt?: string;
  resolvedBy?: string;
  resolvedAt?: string;
  /** Exactly what was signed (EIP-3009 value or transfer amount), micro-USDC. */
  signedMaxMicro?: bigint;
  /** EIP-3009 authorization details, when the rail signed one. */
  authorization?: SignedAuthorization;
  /** Policy revision the send was approved under (staleness check). */
  policyRevision?: string;
  /** Ledger accounts the hold sits in, so a later job can release it. */
  heldAccountId?: string;
  availableAccountId?: string;
  /** Money returned from the hold after the fact, and the account it went to. */
  releasedMicro?: bigint;
  releasedTo?: string;
  releaseReason?: string;
  /** Last time the recheck job read the outcome (store clock). */
  checkedAt?: string;
  /** Idempotency key that produced this send, and when that key expires. */
  idempotencyKey?: string;
  idempotencyExpiresAt?: string;
}

/**
 * Settlement end states readable by the agent and the guardian.
 *   settled            — money moved and is booked.
 *   failed             — never sent (or reverted); nothing moved.
 *   outcome_unknown    — something may have moved; amount stays held; rechecked.
 *   unresolved_closed  — a named human closed an unknown; amount STAYS counted.
 *   claimed_unbooked   — chain shows it moved but the ledger has no entry; human books it.
 *   expired_unclaimed  — the signed authorization expired unused; hold released.
 */
export type SettlementOutcome =
  | "settled"
  | "failed"
  | "outcome_unknown"
  | "unresolved_closed"
  | "claimed_unbooked"
  | "expired_unclaimed";

export interface SignedAuthorization {
  nonce: string;
  /** Unix seconds; after this the authorization can never be used. */
  validBefore?: string;
  payer?: string;
  payTo?: string;
  asset?: string;
  network?: string;
}

export type OrgStatus = "active" | "frozen" | "archived";
/** Security boundary: buyer float vs seller partnership catalog. */
export type OrgKind = "buyer" | "seller";
export type AgentStatus = "active" | "frozen" | "archived";
export type EscrowState = "locked" | "settling" | "released" | "refunded" | "timeout_refunded";
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  /** The rules it was parked under changed: cancelled, nothing sent. */
  | "cancelled_stale";
export type SellerProfileStatus = "draft" | "ready";
export type OfferStatus = "draft" | "verified" | "published" | "paused";

export interface OrgRow {
  id: string;
  name: string;
  status: OrgStatus;
  /** `buyer` (default) or `seller` — separate orgs for partners. */
  kind: OrgKind;
  guardianKey: string;
  /** Feature / plan / SSO flags — extend without migrations per flag. */
  settings: OrgSettings;
}

export interface SellerProfileRow {
  orgId: string;
  displayName: string;
  payoutAddress?: string;
  network: string;
  status: SellerProfileStatus;
  website: string;
  description: string;
  supportEmail: string;
  updatedAt: string;
}

export type OfferAccessMode = "open" | "allowlist";

export interface OfferRow {
  id: string;
  orgId: string;
  slug: string;
  title: string;
  endpointUrl: string;
  priceUsdcMicro: string;
  network: string;
  status: OfferStatus;
  createdAt: string;
  updatedAt: string;
  version: string;
  deprecatedAt?: string;
  sunsetAt?: string;
  successorOfferId?: string;
  directoryListed: boolean;
  sandboxEnabled: boolean;
  description: string;
  category: string;
  /** `allowlist` admits only buyers named by an allow policy on the offer or seller. */
  accessMode: OfferAccessMode;
  /** Shared by every version of one product; the first version's id. */
  familyId: string;
  archivedAt?: string;
  /** Served by ABI's own x402 resource route instead of the seller's server. */
  hosted: boolean;
  /** What a paid call to a hosted offer returns. */
  hostedContent: string;
  /**
   * Identity proof a hosted offer demands before it will take payment.
   * `x401` = an x401 (HTTP Proof Requirement) presentation verified by ABI.
   * Identity never replaces payment or buyer policy; it is an extra gate.
   */
  identityRequirement: OfferIdentityRequirement;
}

export type OfferIdentityRequirement = "none" | "x401";

export interface OfferIntegrationRow {
  offerId: string;
  lastChallengeJson?: string;
  snippetVersion?: string;
  lastVerifiedAt?: string;
  error?: string;
  /**
   * When the seller last proved control of the endpoint's origin (a token at
   * /.well-known/abi-seller-verification). Only set for offers on the seller's
   * own server; ABI-hosted offers are owned by construction.
   */
  ownershipVerifiedAt?: string;
  /** The origin that proof covered; a moved endpoint needs a new proof. */
  ownershipOrigin?: string;
}

export interface PartnerAccountRow {
  id: string;
  email: string;
  name: string;
  orgId: string;
  createdAt: string;
  emailVerifiedAt?: string;
  lastLoginAt?: string;
  passwordChangedAt?: string;
}

export interface AgentRow {
  id: string;
  orgId: string;
  name: string;
  status: AgentStatus;
  apiKey: string;
  apiKeyExpiresAt?: string;
  apiKeyHint?: string;
  /** The single budget this agent is authorized to spend from. Groups are labels only. */
  budgetId?: string;
  /** Extensible profile for groups, ownership, reputation, runtime metadata. */
  profile: Record<string, unknown>;
}

export interface FreezeRow {
  id: number;
  orgId: string;
  agentId?: string;
  reason: string;
  at: string;
}

export interface ChatMessageRow {
  id: string;
  orgId: string;
  role: "user" | "assistant" | "system";
  kind: "text" | "approval_request" | "system" | "alert";
  body: string;
  approvalId?: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

export interface DecisionRow {
  intentId: string;
  orgId: string;
  agentId: string;
  outcome: string;
  ruleIds: string[];
  reasons: string[];
  tool: string;
  amountUsdc: string;
  destination: string;
  at: string;
  /** Cap numbers on a denial (wire form). */
  limits?: Record<string, unknown>;
  /** Intent id of an earlier refused intent this one re-proposes. */
  supersedes?: string;
  policyVersion?: string;
  /** Signed decision receipt (see decision-receipts.ts). */
  receipt?: Record<string, unknown>;
}

function decisionFromRow(r: Record<string, unknown>): DecisionRow {
  const parse = (v: unknown) => (typeof v === "string" && v ? JSON.parse(v) : undefined);
  return {
    intentId: r.intent_id as string,
    orgId: r.org_id as string,
    agentId: r.agent_id as string,
    outcome: r.outcome as string,
    ruleIds: JSON.parse(r.rule_ids_json as string),
    reasons: JSON.parse(r.reasons_json as string),
    tool: r.tool as string,
    amountUsdc: r.amount_usdc as string,
    destination: r.destination as string,
    at: r.at as string,
    ...(r.limits_json ? { limits: parse(r.limits_json) } : {}),
    ...(r.supersedes ? { supersedes: r.supersedes as string } : {}),
    ...(r.policy_version ? { policyVersion: r.policy_version as string } : {}),
    ...(r.receipt_json ? { receipt: parse(r.receipt_json) } : {}),
  };
}

export interface EscrowRow {
  id: string;
  orgId: string;
  payerAgentId: string;
  payeeAgentId: string;
  amountMicro: MicroUsdc;
  state: EscrowState;
  jobId?: string;
  memo?: string;
  createdAt: string;
  timeoutAt: string;
  resolvedAt?: string;
}

export interface ApprovalRow {
  id: string;
  orgId: string;
  agentId: string;
  intentId: string;
  tool: string;
  amountMicro: MicroUsdc;
  amountUsdc: string;
  destination: string;
  jobId?: string;
  memo?: string;
  idempotencyKey: string;
  payeeAgentId?: string;
  timeoutMinutes?: number;
  /** Schedule that owns this approval, when the scheduler parked the charge. */
  subscriptionId?: string;
  /**
   * Principal that asked for this payment, e.g. `agent:<id>` or
   * `session:<id>`. An approval vote from the same principal is refused
   * (`self_approval_forbidden`): nobody may approve their own request.
   */
  requestedBy?: string;
  /** Session key the request came through, when it used one (x402 budgets). */
  sessionId?: string;
  ruleIds: string[];
  reasons: string[];
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  result?: unknown;
  /** sha256 of the canonical rules JSON the request was checked against. */
  rulesHash?: string;
  /** Policy revision in force when the request was parked. */
  policyRevision?: string;
  /** Why it was cancelled as stale (`cancelled_stale` only). */
  staleReasons?: string[];
}

export interface WaitlistRow {
  id: number;
  email: string;
  createdAt: string;
  source?: string;
  referrer?: string;
  notifyStatus?: string;
  notifiedAt?: string;
}

export type GuardianRole = GuardianRoleName;

export interface GuardianRow {
  id: string;
  orgId: string;
  name: string;
  role: GuardianRole;
  guardianKey: string;
  createdAt: string;
  revokedAt?: string;
  /** Optional HITL approval conditions (e.g. max amount, Telegram link). */
  conditions?: {
    maxApproveUsdc?: string;
    note?: string;
    restricted?: boolean;
    /** Telegram user id bound to this seat for approval buttons. */
    telegramUserId?: string;
  };
}

export interface VoteRow {
  approvalId: string;
  guardianId: string;
  guardianName: string;
  approve: boolean;
  at: string;
}

export type SubscriptionStatus =
  "active" | "paused" | "awaiting_approval" | "completed" | "failed" | "cancelled" | "exhausted";
export type SubscriptionKind = "recurring" | "one_shot";

export interface SubscriptionRow {
  id: string;
  orgId: string;
  agentId: string;
  vendor: string;
  amountMicro: MicroUsdc;
  intervalHours: number;
  kind: SubscriptionKind;
  status: SubscriptionStatus;
  createdAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  runs: number;
  spentMicro: MicroUsdc;
  maxTotalMicro?: MicroUsdc;
  memo?: string;
  lastError?: string;
}

export type InvoiceStatus = "draft" | "sent" | "paid" | "overdue" | "void";

export interface InvoiceRow {
  id: string;
  orgId: string;
  number: string;
  counterparty: string;
  amountMicro: MicroUsdc;
  status: InvoiceStatus;
  issuedAt: string;
  dueAt: string;
  paidAt?: string;
  jobId?: string;
  runId?: string;
  memo?: string;
}

export interface RunStepRecord {
  id: string;
  title: string;
  detail: string;
  status: string;
  summary?: string;
  output?: string;
}

export interface RunRow {
  id: string;
  orgId: string;
  missionId: string;
  title: string;
  agentId?: string;
  agentName?: string;
  status: "running" | "complete" | "failed" | "cancelled";
  startedAt: string;
  finishedAt?: string;
  costMicro: MicroUsdc;
  steps: RunStepRecord[];
  deliverableMd?: string;
}

export interface WebhookRow {
  id: string;
  orgId: string;
  url: string;
  secret: string;
  createdAt: string;
}

export interface WebhookDeliveryRow {
  id: number;
  orgId: string;
  webhookId: string;
  event: string;
  payload: unknown;
  url: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastError?: string;
  createdAt: string;
  deliveredAt?: string;
  /** When status is pending, earliest time the durable retry job may re-drive. */
  nextAttemptAt?: string;
}

export interface DepartmentRow {
  id: string;
  orgId: string;
  name: string;
  status: "active" | "archived";
  createdAt: string;
}

export interface SharedWalletRow {
  id: string;
  orgId: string;
  name: string;
  status: "active" | "archived";
  createdAt: string;
  memberAgentIds: string[];
}

export type TreasuryMoveStatus = "pending" | "executed" | "denied" | "cancelled";

export interface TreasuryMoveRow {
  id: string;
  orgId: string;
  fromScope: WalletScope;
  fromId: string;
  toScope: WalletScope;
  toId: string;
  amountMicro: MicroUsdc;
  assetId: string;
  memo?: string;
  status: TreasuryMoveStatus;
  votes: string[];
  createdAt: string;
  resolvedAt?: string;
  resolvedBy?: string;
  /**
   * "move" (default) shifts money between internal wallets. "withdraw" is a
   * guardian withdrawal out of the org treasury that went above the treasury
   * approval threshold and is waiting for guardian review.
   */
  kind?: "move" | "withdraw";
  /** Withdrawals only: where the money goes once approved. */
  destination?: string;
}

export interface RecoveryEventRow {
  id: string;
  orgId: string;
  kind: string;
  targetId?: string;
  note?: string;
  meta?: Record<string, unknown>;
  at: string;
}

export type PolicyRulesTemplate = PolicyTemplate;

export interface PolicyVersionRow {
  id: string;
  orgId: string;
  version: string;
  rules: PolicyRulesTemplate;
  createdAt: string;
  note?: string;
}

function id(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

/** On Vercel serverless, only /tmp is writable — ephemeral demo DB is fine. */
const DB_PATH =
  process.env.POLICYVAULT_DB ??
  (process.env.VERCEL
    ? join("/tmp", "policyvault.db")
    : join(process.cwd(), "data", "policyvault.db"));

function isWorkersRuntime(): boolean {
  return (
    process.env.ABI_RUNTIME === "cloudflare-workers" ||
    (globalThis as { __ABI_STORE_DB__?: unknown }).__ABI_STORE_DB__ != null
  );
}

function applyEssentialPragmas(database: Database.Database): void {
  // Durable Object SQLite ignores / owns journaling; skip pragmas there.
  if (isWorkersRuntime()) return;
  // DELETE on Vercel so a single file can be synced via Runtime Cache (no -wal/-shm).
  database.pragma(process.env.VERCEL ? "journal_mode = DELETE" : "journal_mode = WAL");
  database.pragma("foreign_keys = ON");
}

/**
 * Every mutating prepare bumps dataRevision. Re-installed after reloadDbFromDisk
 * so the hook always binds the live Database handle.
 */
function installPrepareRevisionHook(database: Database.Database): void {
  const rawPrepare = database.prepare.bind(database);
  const MUTATES = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (database as any).prepare = (sql: string) => {
    const stmt = rawPrepare(sql);
    if (MUTATES.test(sql)) {
      const rawRun = stmt.run.bind(stmt);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (stmt as any).run = (...args: any[]) => {
        const info = rawRun(...args);
        bumpRevision();
        return info;
      };
    }
    return stmt;
  };
}

/**
 * Open SQLite lazily so Cloudflare Workers can inject a Durable Object
 * SqlStorage adapter (`globalThis.__ABI_STORE_DB__`) before first use.
 * Node keeps the previous on-disk better-sqlite3 path.
 */
function openStoreDatabase(): Database.Database {
  const injected = (globalThis as { __ABI_STORE_DB__?: Database.Database }).__ABI_STORE_DB__;
  if (injected) return injected;
  if (!isWorkersRuntime()) {
    mkdirSync(dirname(DB_PATH), { recursive: true });
  }
  const database = new Database(DB_PATH);
  applyEssentialPragmas(database);
  return database;
}

let dbInstance: Database.Database | null = null;
let prepareHookInstalled = false;
/** Last injected handle — Workers rebind per DO invocation via globalThis. */
let lastInjected: Database.Database | null = null;

function ensureDb(): Database.Database {
  // Prefer live Durable Object injection on every access so alarms/fetch always
  // use the current actor's SqlStorage (cross-DO I/O is forbidden).
  const injected = (globalThis as { __ABI_STORE_DB__?: Database.Database }).__ABI_STORE_DB__;
  if (injected) {
    if (injected !== lastInjected) {
      lastInjected = injected;
      dbInstance = injected;
      if (!prepareHookInstalled) {
        installPrepareRevisionHook(injected);
        prepareHookInstalled = true;
      }
    }
    return injected;
  }
  if (!dbInstance) {
    dbInstance = openStoreDatabase();
  }
  return dbInstance;
}

/**
 * Proxy so existing `db.prepare` / `db.transaction` call sites stay sync and
 * unchanged, while construction becomes lazy/injectable for Workers.
 */
const db: Database.Database = new Proxy({} as Database.Database, {
  get(_target, prop, _receiver) {
    const real = ensureDb();
    const value = Reflect.get(real, prop, real);
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(real) : value;
  },
  set(_target, prop, value) {
    return Reflect.set(ensureDb(), prop, value);
  },
});

/** Test / Worker helper: replace the live handle (must be called before first use). */
export function injectStoreDatabase(database: Database.Database): void {
  if (dbInstance) {
    throw new Error("injectStoreDatabase: store database already opened");
  }
  dbInstance = database;
  (globalThis as { __ABI_STORE_DB__?: Database.Database }).__ABI_STORE_DB__ = database;
}

/** Shared database for additive marketplace records; never exposes keys over HTTP. */
export function commerceDatabase(): Database.Database {
  return db;
}

/** A13 — rehash any leftover plaintext secrets once at boot (idempotent). */
function migrateSecretsAtRest(): void {
  const rehash = (table: string, column: string, prefix: string) => {
    const rows = db.prepare(`SELECT rowid AS rid, ${column} AS secret FROM ${table}`).all() as {
      rid: number;
      secret: string;
    }[];
    const upd = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
    for (const row of rows) {
      if (!row.secret || isHashedSecret(row.secret)) continue;
      if (!row.secret.startsWith(prefix) && prefix !== "") continue;
      upd.run(hashSecret(row.secret), row.rid);
    }
  };
  try {
    rehash("orgs", "guardian_key", "pv_guardian_");
    rehash("agents", "api_key", "pv_agent_");
    rehash("guardians", "guardian_key", "pv_guardian_");
    rehash("session_keys", "token", "pv_sess_");
  } catch (e) {
    console.error("A13 secret migration skipped:", e);
  }
}

/**
 * C4 — encrypt any vault key still stored in plaintext.
 *
 * Idempotent, and runs at every boot so a database written by an earlier build
 * is upgraded in place. Unlike the API-key migration this cannot be lazy: a
 * plaintext key sitting in a backup is the exact exposure being closed.
 */
function migrateVaultKeysAtRest(): void {
  // Each table is guarded independently: a missing one (an older schema, a
  // partially-created database) must not stop the other from being secured.
  const encryptColumn = (table: string, idColumn: string) => {
    try {
      const rows = db
        .prepare(`SELECT ${idColumn} AS ref, org_id, private_key FROM ${table}`)
        .all() as { ref: string; org_id: string; private_key: string | null }[];
      const update = db.prepare(`UPDATE ${table} SET private_key = ? WHERE ${idColumn} = ?`);
      let migrated = 0;
      for (const row of rows) {
        if (!row.private_key || isEncrypted(row.private_key)) continue;
        update.run(encryptSecret(row.private_key, row.org_id), row.ref);
        migrated += 1;
      }
      return migrated;
    } catch (e) {
      // Loud, because the alternative is silently continuing to store money
      // keys in plaintext while believing they are encrypted.
      console.error(`C4 vault key encryption FAILED for ${table} — keys remain plaintext:`, e);
      return 0;
    }
  };

  const n = encryptColumn("vaults", "org_id") + encryptColumn("vault_key_archive", "id");
  if (n > 0) {
    console.log(JSON.stringify({ type: "abi.migration", name: "vault-keys-encrypted", rows: n }));
  }
}

export function getDbPath(): string {
  return DB_PATH;
}

/** Release the SQLite handle so hydrate can safely replace the file on disk. */
export function closeDb(): void {
  try {
    ensureDb().close();
  } catch {
    /* already closed */
  }
  dbInstance = null;
  prepareHookInstalled = false;
}

/**
 * Close and reopen SQLite from disk (after Runtime Cache hydrate on a warm isolate).
 * Re-applies pragmas + idempotent secret migration; invalidates derived caches.
 */
export function reloadDbFromDisk(): void {
  closeDb();
  dbInstance = openStoreDatabase();
  installPrepareRevisionHook(dbInstance);
  prepareHookInstalled = true;
  migrateSecretsAtRest();
  migrateVaultKeysAtRest();
  migrateChallengeChecks();
  migrateHostedOfferUrls();
  bumpRevision();
}

/**
 * Hosted offers created while ABI_PUBLIC_API_URL was not reaching the runtime
 * stored http://localhost:… endpoints. Point every hosted offer at the
 * configured public base. Idempotent; a no-op when the base is unset.
 */
function migrateHostedOfferUrls(): void {
  const base = process.env.ABI_PUBLIC_API_URL?.trim().replace(/\/+$/, "");
  if (!base) return;
  try {
    const rows = db.prepare("SELECT id, endpoint_url FROM offers WHERE hosted = 1").all() as {
      id: string;
      endpoint_url: string;
    }[];
    const upd = db.prepare("UPDATE offers SET endpoint_url = ? WHERE id = ?");
    for (const row of rows) {
      const want = `${base}/v1/x402/offers/${row.id}`;
      if (row.endpoint_url !== want) upd.run(want, row.id);
    }
  } catch (e) {
    console.error("hosted offer URL backfill skipped:", e);
  }
}

/**
 * Offers verified before challenge checks carried a `problems` list stored the
 * check without it. Add an empty list so every saved check has one. Idempotent.
 */
function migrateChallengeChecks(): void {
  try {
    const rows = db
      .prepare(
        `SELECT offer_id, last_challenge_json FROM offer_integrations
         WHERE last_challenge_json IS NOT NULL AND last_challenge_json NOT LIKE '%"problems"%'`,
      )
      .all() as { offer_id: string; last_challenge_json: string }[];
    const upd = db.prepare(
      "UPDATE offer_integrations SET last_challenge_json = ? WHERE offer_id = ?",
    );
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.last_challenge_json);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const check = parsed as Record<string, unknown>;
      if (Array.isArray(check.problems)) continue;
      upd.run(JSON.stringify({ ...check, problems: [] }), row.offer_id);
    }
  } catch (e) {
    console.error("challenge check backfill skipped:", e);
  }
}

/** Flush WAL into the main DB file before persisting a single-file snapshot. */
export function flushDbForPersist(): void {
  if (isWorkersRuntime()) return;
  const mode = String(ensureDb().pragma("journal_mode", { simple: true }) ?? "").toLowerCase();
  if (mode === "wal") {
    ensureDb().pragma("wal_checkpoint(TRUNCATE)");
  }
  // DELETE mode: better-sqlite3 writes sync to the main file.
}

db.exec(`
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  guardian_key TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS account_social_profiles (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id), public_id TEXT NOT NULL UNIQUE,
  email_discoverable INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS account_social_lookup_limits (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id), window_start INTEGER NOT NULL, attempts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS account_transfer_contacts (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL REFERENCES orgs(id), recipient_org_id TEXT NOT NULL,
  label TEXT NOT NULL, receiving_code TEXT NOT NULL, UNIQUE(org_id,recipient_org_id)
);
CREATE TABLE IF NOT EXISTS account_contact_requests (
  id TEXT PRIMARY KEY, source_org_id TEXT NOT NULL REFERENCES orgs(id), target_org_id TEXT NOT NULL REFERENCES orgs(id),
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(source_org_id,target_org_id)
);
CREATE INDEX IF NOT EXISTS idx_contact_requests_target ON account_contact_requests(target_org_id,status);
CREATE TABLE IF NOT EXISTS account_transfer_recent (
  org_id TEXT NOT NULL REFERENCES orgs(id), address TEXT NOT NULL, label TEXT NOT NULL, receiving_code TEXT, used_at TEXT NOT NULL,
  PRIMARY KEY(org_id,address)
);
CREATE INDEX IF NOT EXISTS idx_account_transfer_recent ON account_transfer_recent(org_id,used_at DESC);
CREATE TABLE IF NOT EXISTS account_transfer_drafts (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id), review_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  api_key TEXT NOT NULL UNIQUE,
  budget_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_agents_org ON agents(org_id);
CREATE TABLE IF NOT EXISTS vaults (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  address TEXT NOT NULL,
  private_key TEXT
);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  kind TEXT NOT NULL,
  agent_id TEXT,
  balance_micro TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_accounts_org ON accounts(org_id);
CREATE TABLE IF NOT EXISTS journals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  intent_id TEXT,
  memo TEXT NOT NULL,
  lines_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journals_org ON journals(org_id);
CREATE TABLE IF NOT EXISTS policies (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  rules_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS known_counterparties (
  org_id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (org_id, value)
);
CREATE TABLE IF NOT EXISTS pay_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  amount_micro TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pay_events_agent ON pay_events(agent_id, at_ms);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  rule_ids_json TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  tool TEXT NOT NULL,
  amount_usdc TEXT NOT NULL,
  destination TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_org ON decisions(org_id, id);
CREATE TABLE IF NOT EXISTS escrows (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  payer_agent_id TEXT NOT NULL,
  payee_agent_id TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  state TEXT NOT NULL,
  job_id TEXT,
  memo TEXT,
  created_at TEXT NOT NULL,
  timeout_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_escrows_org ON escrows(org_id);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  amount_usdc TEXT NOT NULL,
  destination TEXT NOT NULL,
  job_id TEXT,
  memo TEXT,
  idempotency_key TEXT NOT NULL,
  payee_agent_id TEXT,
  timeout_minutes INTEGER,
  subscription_id TEXT,
  rule_ids_json TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  result_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_org ON approvals(org_id);
CREATE TABLE IF NOT EXISTS idempotency (
  org_id TEXT NOT NULL,
  key TEXT NOT NULL,
  response_json TEXT NOT NULL,
  PRIMARY KEY (org_id, key)
);
CREATE TABLE IF NOT EXISTS freezes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  agent_id TEXT,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS guardians (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'approver',
  guardian_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_guardians_org ON guardians(org_id);
CREATE TABLE IF NOT EXISTS approval_votes (
  approval_id TEXT NOT NULL,
  guardian_id TEXT NOT NULL,
  guardian_name TEXT NOT NULL,
  approve INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (approval_id, guardian_id)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  agent_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  interval_hours INTEGER NOT NULL,
  schedule_kind TEXT NOT NULL DEFAULT 'recurring',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  spent_micro TEXT NOT NULL DEFAULT '0',
  max_total_micro TEXT,
  memo TEXT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_subs_org ON subscriptions(org_id);
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  number TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent',
  issued_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  paid_at TEXT,
  job_id TEXT,
  run_id TEXT,
  memo TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoices_org ON invoices(org_id);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  mission_id TEXT NOT NULL,
  title TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  cost_micro TEXT NOT NULL DEFAULT '0',
  steps_json TEXT NOT NULL DEFAULT '[]',
  deliverable_md TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_org ON runs(org_id, started_at);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhooks_org ON webhooks(org_id);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_deliveries_org ON webhook_deliveries(org_id, id);
-- In-app notification history (console bell). Written for every emitted
-- event, whether or not the org has a webhook endpoint. Additive only.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  link TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  -- Subject id (approval / run / agent) so the UI can collapse pending -> resolved.
  ref TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_org ON notifications(org_id, id);
CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(org_id, read_at);
-- Public waitlist (POST /v1/public/waitlist). Not org-scoped. Email is stored
-- lowercased and unique, so re-joining never creates a duplicate. The IP is
-- kept only as a peppered hash. Additive only.
CREATE TABLE IF NOT EXISTS waitlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  source TEXT,
  referrer TEXT,
  ip_hash TEXT,
  -- Owner alert for this signup: sent | failed:<code> | capped | not_configured
  notify_status TEXT,
  notified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_waitlist_created ON waitlist(created_at);
CREATE INDEX IF NOT EXISTS idx_waitlist_notified ON waitlist(notified_at);
-- Per-org notification email recipient. No row = send to the org owner.
CREATE TABLE IF NOT EXISTS delivery_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id), details_json TEXT NOT NULL,
  verified_phone TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS delivery_phone_challenges (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), phone TEXT NOT NULL,
  created_at INTEGER NOT NULL, provider_sid TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS delivery_phone_user ON delivery_phone_challenges(user_id,created_at);
CREATE INDEX IF NOT EXISTS delivery_phone_number ON delivery_phone_challenges(phone,created_at);
CREATE TABLE IF NOT EXISTS account_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  avatar_data_url TEXT
);
CREATE TABLE IF NOT EXISTS notification_balance_state (
  org_id TEXT NOT NULL REFERENCES orgs(id), workspace_id TEXT NOT NULL,
  below INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(org_id, workspace_id)
);
CREATE TABLE IF NOT EXISTS notification_settings (
  org_id TEXT PRIMARY KEY,
  email TEXT,
  email_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS policy_versions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  version TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_policy_versions_org ON policy_versions(org_id, created_at);
CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  approval_id TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_org ON chat_messages(org_id, created_at);
-- Retired in P8-T3: the approve/reject flow above this table terminated in a
-- no-op, so the surface was removed. The table stays so existing rows remain
-- readable; nothing writes to it.
CREATE TABLE IF NOT EXISTS external_actions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  platform TEXT NOT NULL,
  action TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_external_actions_org ON external_actions(org_id, created_at);
CREATE TABLE IF NOT EXISTS abi_memories (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  fact TEXT NOT NULL,
  source TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_abi_memories_org ON abi_memories(org_id, created_at);
`);

// Dev migrations: add columns introduced after the tables first shipped.
for (const migration of [
  "ALTER TABLE vaults ADD COLUMN private_key TEXT",
  "ALTER TABLE orgs ADD COLUMN deposit_micro TEXT",
  "ALTER TABLE agents ADD COLUMN profile_json TEXT",
  // Phase 6: a real cooldown needs to know when a counterparty was first seen.
  "ALTER TABLE known_counterparties ADD COLUMN first_seen_at TEXT",
  // Phase 6: org-wide daily caps need spend attributable to the organization.
  "ALTER TABLE pay_events ADD COLUMN org_id TEXT",
  "ALTER TABLE orgs ADD COLUMN settings_json TEXT",
  "ALTER TABLE notification_settings ADD COLUMN preferences_json TEXT",
  "ALTER TABLE guardians ADD COLUMN conditions_json TEXT",
  // Phase 7 added a per-org sandbox/live mode. Sandbox has since been removed:
  // rows that still say 'sandbox' are moved to live at boot, with their
  // simulated balance written off (see migrateSandboxOrgsToLive).
  "ALTER TABLE orgs ADD COLUMN ledger_mode TEXT NOT NULL DEFAULT 'sandbox'",
  // Running total of ledger money that is NOT backed by vault funds:
  // simulated credits add, simulated debits subtract. Expected on-chain
  // balance = -(external) - unbacked_micro.
  "ALTER TABLE orgs ADD COLUMN unbacked_micro TEXT NOT NULL DEFAULT '0'",
  // P6-T3: category caps need spend attributable to a category.
  "ALTER TABLE pay_events ADD COLUMN category TEXT",
  // P6-T3: risk scoring reads payment history per destination.
  "ALTER TABLE pay_events ADD COLUMN destination TEXT",
  // L4: an escrow that is refunded must give back the daily-cap headroom it
  // took at lock time. Reversal keys on this ref rather than matching by
  // amount, which would pick the wrong row when two escrows are the same size.
  "ALTER TABLE pay_events ADD COLUMN ref TEXT",
  "ALTER TABLE subscriptions ADD COLUMN schedule_kind TEXT NOT NULL DEFAULT 'recurring'",
  "ALTER TABLE approvals ADD COLUMN subscription_id TEXT",
  // Decision receipts: denial numbers, re-proposal link, policy pin, signature.
  "ALTER TABLE decisions ADD COLUMN limits_json TEXT",
  "ALTER TABLE decisions ADD COLUMN supersedes TEXT",
  "ALTER TABLE decisions ADD COLUMN policy_version TEXT",
  "ALTER TABLE decisions ADD COLUMN receipt_json TEXT",
  // Durable webhook retries — survives process restarts (replaces in-memory setTimeout).
  "ALTER TABLE webhook_deliveries ADD COLUMN next_attempt_at TEXT",
  // Seller partnership Phase 0: buyer vs seller org boundary.
  "ALTER TABLE orgs ADD COLUMN kind TEXT NOT NULL DEFAULT 'buyer'",
  "ALTER TABLE partner_accounts ADD COLUMN email_verified_at TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already exists */
  }
}

db.exec(`
CREATE TABLE IF NOT EXISTS seller_profiles (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  display_name TEXT NOT NULL,
  payout_address TEXT,
  network TEXT NOT NULL DEFAULT 'base-sepolia',
  status TEXT NOT NULL DEFAULT 'draft',
  website TEXT,
  description TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  price_usdc_micro TEXT NOT NULL,
  network TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(org_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_offers_org ON offers(org_id);
CREATE TABLE IF NOT EXISTS offer_integrations (
  offer_id TEXT PRIMARY KEY REFERENCES offers(id),
  last_challenge_json TEXT,
  snippet_version TEXT,
  last_verified_at TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS seller_settlements (
  id TEXT PRIMARY KEY,
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  offer_id TEXT REFERENCES offers(id),
  buyer_org_id TEXT,
  amount_micro TEXT NOT NULL,
  tx_hash TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seller_settlements_org ON seller_settlements(seller_org_id, created_at);
-- Hosted settles that threw after reaching the facilitator: the transfer may be
-- on-chain. Reconcile by (payer, nonce) against the USDC authorization state.
CREATE TABLE IF NOT EXISTS hosted_settle_unknown (
  id TEXT PRIMARY KEY,
  offer_id TEXT NOT NULL REFERENCES offers(id),
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  buyer_org_id TEXT,
  nonce TEXT NOT NULL,
  payer TEXT,
  amount_micro TEXT NOT NULL,
  network TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS idx_hosted_settle_unknown_open ON hosted_settle_unknown(resolved_at, created_at);
-- Partner (seller) identities are deliberately separate from buyer users:
-- the same email may hold an unrelated account in each, and neither session
-- can read the other's organizations.
CREATE TABLE IF NOT EXISTS partner_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  created_at TEXT NOT NULL,
  email_verified_at TEXT,
  last_login_at TEXT,
  disabled_at TEXT
);
CREATE TABLE IF NOT EXISTS partner_email_verifications (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES partner_accounts(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS partner_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES partner_accounts(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_partner_sessions_account ON partner_sessions(account_id);
`);

// Seller platform features. Offer columns are added after the offers table exists
// so fresh and existing databases converge on the same shape.
for (const migration of [
  "ALTER TABLE offers ADD COLUMN version TEXT NOT NULL DEFAULT 'v1'",
  "ALTER TABLE offers ADD COLUMN deprecated_at TEXT",
  "ALTER TABLE offers ADD COLUMN sunset_at TEXT",
  "ALTER TABLE offers ADD COLUMN successor_offer_id TEXT",
  // Listed by default: sellers opt out to hide an offer from buyer directories.
  "ALTER TABLE offers ADD COLUMN directory_listed INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE offers ADD COLUMN sandbox_enabled INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE offers ADD COLUMN description TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE offers ADD COLUMN category TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE offers ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'open'",
  "ALTER TABLE offers ADD COLUMN family_id TEXT",
  "ALTER TABLE offers ADD COLUMN archived_at TEXT",
  "ALTER TABLE offers ADD COLUMN hosted INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE offers ADD COLUMN hosted_content TEXT",
  "ALTER TABLE offers ADD COLUMN identity_requirement TEXT NOT NULL DEFAULT 'none'",
  "ALTER TABLE seller_profiles ADD COLUMN support_email TEXT",
  "ALTER TABLE partner_sessions ADD COLUMN user_agent TEXT",
  "ALTER TABLE partner_sessions ADD COLUMN ip TEXT",
  "ALTER TABLE partner_accounts ADD COLUMN password_changed_at TEXT",
  // Proof of control of a seller's own endpoint origin (well-known token).
  "ALTER TABLE offer_integrations ADD COLUMN ownership_verified_at TEXT",
  "ALTER TABLE offer_integrations ADD COLUMN ownership_origin TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already exists */
  }
}

// x401 identity verification (apps/api/src/identity/x401). Only hashes of the
// challenge nonce and holder key are stored: never credentials or claims.
db.exec(`
CREATE TABLE IF NOT EXISTS x401_challenges (
  nonce_sha256 TEXT PRIMARY KEY,
  offer_id TEXT NOT NULL,
  method TEXT NOT NULL,
  resource TEXT NOT NULL,
  caller_org_id TEXT,
  caller_agent_id TEXT,
  client_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_x401_challenges_expires ON x401_challenges(expires_at);
CREATE TABLE IF NOT EXISTS x401_audit_events (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  seller_org_id TEXT NOT NULL,
  caller_org_id TEXT,
  caller_agent_id TEXT,
  stage TEXT NOT NULL,
  outcome TEXT NOT NULL,
  error_code TEXT,
  issuer TEXT,
  vct TEXT,
  holder_key_sha256 TEXT
);
CREATE INDEX IF NOT EXISTS idx_x401_audit_offer ON x401_audit_events(offer_id, created_at);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS seller_usage_events (
  id TEXT PRIMARY KEY,
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  offer_id TEXT NOT NULL REFERENCES offers(id),
  buyer_org_id TEXT,
  agent_id TEXT,
  mode TEXT NOT NULL,
  amount_micro TEXT NOT NULL DEFAULT '0',
  settlement_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seller_usage_org ON seller_usage_events(seller_org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_seller_usage_offer ON seller_usage_events(offer_id, created_at);
CREATE TABLE IF NOT EXISTS seller_access_policies (
  id TEXT PRIMARY KEY,
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  offer_id TEXT,
  buyer_org_id TEXT,
  agent_id TEXT,
  effect TEXT NOT NULL,
  rate_per_minute INTEGER,
  rate_per_day INTEGER,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seller_policies_org ON seller_access_policies(seller_org_id);
CREATE TABLE IF NOT EXISTS seller_invoices (
  id TEXT PRIMARY KEY,
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  total_micro TEXT NOT NULL,
  settlement_count INTEGER NOT NULL,
  payout_address TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(seller_org_id, period_start, period_end)
);
CREATE TABLE IF NOT EXISTS seller_usage_alerts (
  id TEXT PRIMARY KEY,
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  offer_id TEXT,
  threshold_calls INTEGER NOT NULL,
  last_fired_day TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seller_alerts_org ON seller_usage_alerts(seller_org_id);
CREATE TABLE IF NOT EXISTS partner_mfa (
  account_id TEXT PRIMARY KEY REFERENCES partner_accounts(id),
  secret TEXT NOT NULL,
  confirmed_at TEXT,
  last_step INTEGER
);
CREATE TABLE IF NOT EXISTS partner_recovery_codes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES partner_accounts(id),
  code_hash TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS partner_password_resets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES partner_accounts(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS seller_payout_address_changes (
  id TEXT PRIMARY KEY,
  seller_org_id TEXT NOT NULL REFERENCES orgs(id),
  old_address TEXT,
  new_address TEXT,
  changed_by TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seller_payout_changes_org ON seller_payout_address_changes(seller_org_id, created_at);
`);

for (const migration of [
  "ALTER TABLE seller_invoices ADD COLUMN number TEXT",
  "ALTER TABLE seller_invoices ADD COLUMN lines_json TEXT",
  "ALTER TABLE seller_invoices ADD COLUMN fee_micro TEXT NOT NULL DEFAULT '0'",
  "ALTER TABLE seller_invoices ADD COLUMN network TEXT",
  "ALTER TABLE seller_invoices ADD COLUMN emailed_at TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already exists */
  }
}

// Backfill the canonical one-shot memos written before schedule_kind existed.
db.exec(`
UPDATE subscriptions
SET schedule_kind = 'one_shot'
WHERE schedule_kind = 'recurring'
  AND max_total_micro IS NOT NULL
  AND (memo = 'scheduled_one_shot' OR memo LIKE 'batch_%');
`);

db.exec(`
CREATE TABLE IF NOT EXISTS merchants (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  key TEXT NOT NULL,
  label TEXT,
  category TEXT,
  meta_json TEXT,
  UNIQUE(org_id, key)
);
CREATE INDEX IF NOT EXISTS idx_merchants_org ON merchants(org_id);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_departments_org ON departments(org_id);

CREATE TABLE IF NOT EXISTS shared_wallets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_wallets_org ON shared_wallets(org_id);

CREATE TABLE IF NOT EXISTS shared_wallet_members (
  wallet_id TEXT NOT NULL REFERENCES shared_wallets(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  can_spend INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (wallet_id, agent_id)
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  symbol TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  chain TEXT NOT NULL,
  contract TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS treasury_moves (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  from_scope TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_scope TEXT NOT NULL,
  to_id TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  memo TEXT,
  status TEXT NOT NULL,
  votes_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_treasury_moves_org ON treasury_moves(org_id);

CREATE TABLE IF NOT EXISTS recovery_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  kind TEXT NOT NULL,
  target_id TEXT,
  note TEXT,
  meta_json TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_org ON recovery_events(org_id);

CREATE TABLE IF NOT EXISTS agent_groups (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  budget_id TEXT,
  auto_fund_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_groups_org ON agent_groups(org_id);

CREATE TABLE IF NOT EXISTS agent_group_members (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  group_id TEXT NOT NULL REFERENCES agent_groups(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, group_id)
);
CREATE INDEX IF NOT EXISTS idx_agm_group ON agent_group_members(org_id, group_id);
CREATE INDEX IF NOT EXISTS idx_agm_agent ON agent_group_members(org_id, agent_id);

CREATE TABLE IF NOT EXISTS auto_fund_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auto_fund_runs_pair ON auto_fund_runs(group_id, agent_id, at);

CREATE TABLE IF NOT EXISTS session_keys (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  token TEXT NOT NULL UNIQUE,
  label TEXT,
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_keys_org ON session_keys(org_id);
CREATE INDEX IF NOT EXISTS idx_session_keys_agent ON session_keys(agent_id);
CREATE INDEX IF NOT EXISTS idx_session_keys_token ON session_keys(token);
`);

// Existing DBs created agent_groups before budget_id / auto_fund existed.
for (const migration of [
  "ALTER TABLE agent_groups ADD COLUMN budget_id TEXT",
  "ALTER TABLE agent_groups ADD COLUMN auto_fund_json TEXT",
  "ALTER TABLE agents ADD COLUMN budget_id TEXT",
  "ALTER TABLE agents ADD COLUMN api_key_expires_at TEXT",
  "ALTER TABLE agents ADD COLUMN api_key_hint TEXT",
  // Treasury approval threshold: withdrawals above it park in treasury_moves
  // for guardian review (kind = 'withdraw', destination = where it goes).
  "ALTER TABLE treasury_moves ADD COLUMN kind TEXT",
  "ALTER TABLE treasury_moves ADD COLUMN destination TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already exists */
  }
}

// Treat accounts from before email verification as verified; newly created
// accounts must complete verification before signing in.
try {
  db.exec("ALTER TABLE users ADD COLUMN email_verified_at TEXT");
  db.exec("UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL");
} catch {
  /* column already exists */
}

// Separate an agent's single funding assignment from its many descriptive
// group memberships. Migrate only when active legacy group links resolve to
// one distinct active budget; ambiguous agents fail closed.
db.exec(`
UPDATE agents
SET budget_id = (
  SELECT MIN(g.budget_id)
  FROM agent_group_members m
  JOIN agent_groups g ON g.id = m.group_id AND g.org_id = m.org_id
  JOIN departments d ON d.id = g.budget_id AND d.org_id = g.org_id
  WHERE m.agent_id = agents.id AND m.org_id = agents.org_id
    AND g.status = 'active' AND d.status = 'active'
  GROUP BY m.agent_id
  HAVING COUNT(DISTINCT g.budget_id) = 1
)
WHERE budget_id IS NULL
  AND (
    SELECT COUNT(DISTINCT g.budget_id)
    FROM agent_group_members m
    JOIN agent_groups g ON g.id = m.group_id AND g.org_id = m.org_id
    JOIN departments d ON d.id = g.budget_id AND d.org_id = g.org_id
    WHERE m.agent_id = agents.id AND m.org_id = agents.org_id
      AND g.status = 'active' AND d.status = 'active'
  ) = 1;
`);

migrateSecretsAtRest();

// One-way migration of the legacy `profile.groupId` hint into the membership
// join table. Runs at boot and is idempotent (INSERT OR IGNORE). Nothing writes
// `profile.groupId` any more (P8-T1); this only converts rows written before
// multi-membership existed, and can be deleted once no such row remains.
{
  const agents = db.prepare("SELECT id, org_id, profile_json FROM agents").all() as {
    id: string;
    org_id: string;
    profile_json: string | null;
  }[];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO agent_group_members (org_id, agent_id, group_id, created_at)
     VALUES (?, ?, ?, ?)`,
  );
  const stamp = new Date().toISOString();
  for (const a of agents) {
    if (!a.profile_json) continue;
    try {
      const profile = JSON.parse(a.profile_json) as { groupId?: unknown };
      if (typeof profile.groupId !== "string" || !profile.groupId) continue;
      const g = db
        .prepare("SELECT id FROM agent_groups WHERE id = ? AND org_id = ?")
        .get(profile.groupId, a.org_id);
      if (!g) continue;
      insert.run(a.org_id, a.id, profile.groupId, stamp);
    } catch {
      /* ignore bad profile */
    }
  }
}

/** Circle EURC on Base Sepolia (verified on-chain: name/symbol "EURC"). */
const BASE_SEPOLIA_EURC = "0x808456652fdb597867f38412077A9182bf77359F";
/** The mistyped address seeded before — no contract exists there on any chain. */
const BAD_EURC_SEED = "0x808456652fdb597867f384939655eD02696bA000";
const ACTIVE_CHAIN_ID = process.env.CHAIN === "base" ? "base" : "base-sepolia";
/** EVM mainnets that a testnet deployment cannot read or settle on. */
const MAINNET_EVM_CHAINS = new Set(["ethereum", "base"]);

// Seed platform settlement assets once (majors + USDC spend rail).
{
  const seed = db.prepare(
    "INSERT OR IGNORE INTO assets (id, org_id, symbol, decimals, chain, contract, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?)",
  );
  const stamp = new Date().toISOString();
  // Spend rail (ledger) — Base Sepolia USDC by default; CHAIN=base uses mainnet USDC elsewhere.
  seed.run(
    "asset_usdc",
    "USDC",
    6,
    "base-sepolia",
    "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    stamp,
  );
  seed.run(
    "asset_usdt",
    "USDT",
    6,
    "ethereum",
    "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    stamp,
  );
  seed.run("asset_eurc", "EURC", 6, "base-sepolia", BASE_SEPOLIA_EURC, stamp);
  // Native gas on the chain this deployment runs on — the vault's real ETH,
  // read with eth_getBalance (it used to be labelled Ethereum mainnet and
  // recorded by hand, so it always looked empty).
  seed.run("asset_eth", "ETH", 18, ACTIVE_CHAIN_ID, null, stamp);
  seed.run("asset_btc", "BTC", 8, "bitcoin", null, stamp);
  seed.run("asset_sol", "SOL", 9, "solana", null, stamp);
  seed.run("asset_dai", "DAI", 18, "ethereum", "0x6B175474E89094C44Da98b954EedeAC495271d0F", stamp);
}

// Non-destructive asset fixes for databases seeded before them (rows are
// updated in place, never deleted, and recorded balances are untouched).
// Idempotent: a no-op once applied, so it is safe on every Durable Object start.
function runAssetMigrations(): void {
  db.prepare(
    "UPDATE assets SET contract = ? WHERE id = 'asset_eurc' AND lower(contract) = lower(?)",
  ).run(BASE_SEPOLIA_EURC, BAD_EURC_SEED);
  db.prepare(
    "UPDATE assets SET chain = ? WHERE id = 'asset_eth' AND org_id IS NULL AND chain = 'ethereum' AND contract IS NULL",
  ).run(ACTIVE_CHAIN_ID);
}
runAssetMigrations();

db.exec(`
CREATE TABLE IF NOT EXISTS org_asset_balances (
  org_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  balance_micro TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY (org_id, asset_id)
);

CREATE TABLE IF NOT EXISTS onchain_deposits (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  chain TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  asset_id TEXT NOT NULL DEFAULT 'asset_usdc',
  credited_at TEXT NOT NULL,
  UNIQUE (org_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_onchain_deposits_org ON onchain_deposits(org_id, credited_at);

-- Per-vault Transfer-log scan cursor: the highest block already scanned for
-- deposits, so each sweep only reads new blocks (RPC log-range and Workers
-- subrequest limits make re-scanning history every tick impossible). Keyed by
-- address too, so a rotated vault starts its own scan.
CREATE TABLE IF NOT EXISTS onchain_scan_cursors (
  org_id TEXT NOT NULL,
  chain TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  last_block TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, chain, vault_address)
);

CREATE TABLE IF NOT EXISTS vault_asset_events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  memo TEXT,
  counterparty TEXT,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_asset_events_org ON vault_asset_events(org_id, at);

-- Superseded vault keys. Rotation used to overwrite vaults.private_key in
-- place, discarding the only key that could move funds still sitting at the old
-- address. Retiring a key now archives it so an operator can always sweep.
CREATE TABLE IF NOT EXISTS vault_key_archive (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  address TEXT NOT NULL,
  private_key TEXT NOT NULL,
  retired_at TEXT NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_vault_key_archive_org ON vault_key_archive(org_id, retired_at);

-- Advisory leases for background jobs. Sweeps used to run on a bare
-- setInterval inside the API process, so a second instance would double-run
-- them — and a subscription charge that runs twice is a double-spend.
CREATE TABLE IF NOT EXISTS job_locks (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Small persisted job state (last run times, round-robin positions). A Durable
-- Object is evicted between alarm ticks, so module-level variables reset and
-- hourly jobs re-ran every minute while rotations always restarted at org 0.
CREATE TABLE IF NOT EXISTS job_state (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Identity (Phase 3).
--
-- Until now there were no users. "Signing in" meant pasting a bearer key that
-- never expired, lived in browser localStorage, and could not be rotated — so
-- any XSS was total, permanent org compromise, and a lost key meant a lost
-- organization with no recovery. Approvals recorded whatever display name the
-- client sent, so the audit trail named a string rather than a person.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  -- Stored lowercased; UNIQUE gives us case-insensitive identity for free.
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  email_verified_at TEXT,
  last_login_at TEXT,
  disabled_at TEXT
);

-- A user's role within one organization. The same person may hold different
-- roles in different orgs, which the single-key model could not express.
CREATE TABLE IF NOT EXISTS memberships (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  org_id TEXT NOT NULL REFERENCES orgs(id),
  role TEXT NOT NULL DEFAULT 'approver',
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  UNIQUE (user_id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org ON memberships(org_id);

-- Server-side sessions. Only the hash is stored, so a database read does not
-- yield usable session tokens.
CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);

-- Invitations replace "send someone a root credential over chat".
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'approver',
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_invitations_org ON invitations(org_id);

-- Second factor. last_step records the TOTP window a code was accepted in:
-- a code stays valid for its whole 30s window, so without this a
-- shoulder-surfed code works a second time inside it.
CREATE TABLE IF NOT EXISTS user_mfa (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  secret TEXT NOT NULL,
  confirmed_at TEXT,
  last_step INTEGER,
  created_at TEXT NOT NULL
);

-- Single-use codes for a lost device. Hashed at rest; without these, losing a
-- phone means losing the organization.
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON user_recovery_codes(user_id);

-- Password reset. Tokens are hashed, single-use and short-lived; a forgotten
-- password previously meant a permanently lost organization.
CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Verification tokens are one-time and stored only as hashes.
CREATE TABLE IF NOT EXISTS email_verifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Step-up: proof that a human re-authenticated recently, consumed by
-- high-value approvals.
CREATE TABLE IF NOT EXISTS step_up_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stepup_session ON step_up_grants(session_id);

-- Durable record of an in-flight settlement.
--
-- The rail broadcasts an irreversible on-chain transfer and only then does the
-- ledger record it. A crash, a restart or a timeout in that window left money
-- moved with no trace of it — every balance and report silently wrong from
-- then on. A row is written BEFORE the rail runs and the tx hash is recorded
-- the moment it is known, so recovery can always ask the chain what happened.
CREATE TABLE IF NOT EXISTS settlement_attempts (
  intent_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  destination TEXT NOT NULL,
  amount_micro TEXT NOT NULL,
  rail TEXT,
  -- pending -> broadcast -> settled | failed | needs_review
  state TEXT NOT NULL,
  tx_hash TEXT,
  charged_micro TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_settlement_state ON settlement_attempts(state, updated_at);
CREATE INDEX IF NOT EXISTS idx_settlement_org ON settlement_attempts(org_id, created_at);

-- Per-agent policy overrides (Phase 6).
--
-- Policy was a single row per organization, so every agent shared one set of
-- caps, allowlists and thresholds. "Assign programmable budgets" - the
-- headline capability - was only a ledger stipend and a freeze flag; nothing
-- an operator set could differ between a research bot and a payments bot.
-- Stored as a partial: anything absent inherits the org default.
CREATE TABLE IF NOT EXISTS agent_policies (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  org_id TEXT NOT NULL REFERENCES orgs(id),
  rules_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_policies_org ON agent_policies(org_id);
`);

// Columns added after approvals / session_keys / settlement_attempts shipped.
// Runs here, after every table above exists, so a fresh DB gets them too.
for (const migration of [
  // Who asked for a parked payment — an approval by the same principal is refused.
  "ALTER TABLE approvals ADD COLUMN requested_by TEXT",
  // Session key a parked payment came through, so its x402 budget is rechecked on approval.
  "ALTER TABLE approvals ADD COLUMN session_id TEXT",
  // x402 session budget: total pay_api spend allowed through one session key.
  "ALTER TABLE session_keys ADD COLUMN x402_budget_micro TEXT",
  // Which session key a settlement attempt was made through (budget accounting).
  "ALTER TABLE settlement_attempts ADD COLUMN session_id TEXT",
  // Oct 30 reliability: recheck uncertain payments with a named resolver and
  // two deadlines, reserve the signed maximum, and reconcile outflows. All
  // nullable and additive — older rows read as "no recheck plan yet".
  "ALTER TABLE settlement_attempts ADD COLUMN resolver TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN escalate_to TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN outcome TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN recheck_after TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN escalate_at TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN escalated_at TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN resolved_by TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN resolved_at TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN signed_max_micro TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN auth_json TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN policy_revision TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN held_account_id TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN available_account_id TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN released_micro TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN released_to TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN release_reason TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN checked_at TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN idempotency_key TEXT",
  "ALTER TABLE settlement_attempts ADD COLUMN idempotency_expires_at TEXT",
  "CREATE INDEX IF NOT EXISTS idx_settlement_recheck ON settlement_attempts(outcome, recheck_after)",
  // Approval record: the exact rules it was checked against, and their revision.
  "ALTER TABLE approvals ADD COLUMN rules_hash TEXT",
  "ALTER TABLE approvals ADD COLUMN policy_revision TEXT",
  // Stale approvals are cancelled; record why.
  "ALTER TABLE approvals ADD COLUMN stale_reasons_json TEXT",
  // Idempotency: what the key was used for, and when it stops being honoured.
  "ALTER TABLE idempotency ADD COLUMN request_hash TEXT",
  "ALTER TABLE idempotency ADD COLUMN created_at TEXT",
  "ALTER TABLE idempotency ADD COLUMN expires_at TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already exists */
  }
}

// C4 — runs after every table exists, so both vaults and the key archive
// are covered. Idempotent, so it is safe on every boot.
migrateVaultKeysAtRest();
migrateChallengeChecks();
migrateHostedOfferUrls();

// ---------------------------------------------------------------------------
// In-house KYC / KYA (Oct 30). Additive. Organizations that already exist when
// the column is first added are grandfathered: their spending is not capped by
// the starter limits (restriction and agent suspension still apply).
// ---------------------------------------------------------------------------
db.exec(`
CREATE TABLE IF NOT EXISTS org_kyc (
  org_id TEXT PRIMARY KEY,
  subject_user_id TEXT,
  entity_type TEXT NOT NULL DEFAULT 'individual',
  legal_name TEXT NOT NULL DEFAULT '',
  business_name TEXT,
  registration_number TEXT,
  country TEXT NOT NULL DEFAULT '',
  age_attested INTEGER NOT NULL DEFAULT 0,
  sanctions_attested INTEGER NOT NULL DEFAULT 0,
  pep_declared INTEGER NOT NULL DEFAULT 0,
  intended_use TEXT NOT NULL DEFAULT '',
  expected_volume TEXT NOT NULL DEFAULT 'under_1k',
  status TEXT NOT NULL DEFAULT 'unverified',
  risk_tier TEXT NOT NULL DEFAULT 'medium',
  status_reasons_json TEXT NOT NULL DEFAULT '[]',
  terms_version TEXT,
  terms_accepted_at TEXT,
  submitted_at TEXT,
  verified_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_kya (
  agent_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL DEFAULT '',
  model TEXT,
  provider TEXT,
  allowed_categories_json TEXT NOT NULL DEFAULT '[]',
  allowed_counterparties_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'unattested',
  attested_by_user_id TEXT,
  attested_by_name TEXT,
  attested_at TEXT,
  suspended_reason TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_kya_org ON agent_kya(org_id);
CREATE TABLE IF NOT EXISTS compliance_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compliance_events_org ON compliance_events(org_id, id);
`);

// ---------------------------------------------------------------------------
// Marketplace products spike (additive). First-class product entity for the
// agentic marketplace. No vendor onboarding / search / checkout yet — create
// + read by id only. Money is stored as TEXT minor units (price_micro), same
// convention as amount_micro / price_usdc_micro elsewhere.
// ---------------------------------------------------------------------------
db.exec(`
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  price_micro TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USDC',
  stock_level INTEGER NOT NULL DEFAULT 0,
  vendor_id TEXT NOT NULL,
  images_json TEXT NOT NULL DEFAULT '[]',
  attributes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_products_vendor ON products(vendor_id);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_products_org ON products(org_id);
`);
for (const migration of [
  "ALTER TABLE users ADD COLUMN terms_version TEXT",
  "ALTER TABLE users ADD COLUMN terms_accepted_at TEXT",
]) {
  try {
    db.exec(migration);
  } catch {
    /* column already exists */
  }
}
try {
  db.exec("ALTER TABLE orgs ADD COLUMN compliance_grandfathered INTEGER NOT NULL DEFAULT 0");
  // First boot with KYC/KYA: everything that already exists is grandfathered.
  db.exec("UPDATE orgs SET compliance_grandfathered = 1");
} catch {
  /* column already exists */
}

// Seed platform USDC asset once (legacy path kept for older DBs).
{
  const exists = db.prepare("SELECT id FROM assets WHERE id = ?").get("asset_usdc");
  if (!exists) {
    db.prepare(
      "INSERT INTO assets (id, org_id, symbol, decimals, chain, contract, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?)",
    ).run(
      "asset_usdc",
      "USDC",
      6,
      "base-sepolia",
      "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      new Date().toISOString(),
    );
  }
}

/**
 * The store's clock. Deadlines (recheck_after, escalate_at, key expiry) are
 * stamped and compared with this one clock, never a worker's own, so a
 * restarted or skewed worker cannot move a deadline. Tests shift it to
 * simulate "the process died and came back after the deadline".
 */
let storeClockOffsetMs = 0;
export function storeNowMs(): number {
  return Date.now() + storeClockOffsetMs;
}
export function __setStoreClockOffsetForTests(ms: number): void {
  storeClockOffsetMs = ms;
}

function nowIso(): string {
  return new Date(storeNowMs()).toISOString();
}

/**
 * How long an idempotency key is guaranteed to be honoured (default 7 days,
 * ABI_IDEMPOTENCY_TTL_HOURS, 1h..90d). Stored next to the key. The
 * unknown-outcome escalation deadline is always set well before it, so an
 * unresolved payment reaches a human while its key still replays.
 */
export function idempotencyTtlMs(): number {
  const h = Number(process.env.ABI_IDEMPOTENCY_TTL_HOURS ?? 168);
  const hours = Number.isFinite(h) ? Math.min(Math.max(h, 1), 90 * 24) : 168;
  return Math.round(hours * 3_600_000);
}

/**
 * Ledger-derived reads (reconciliation, metrics, summaries) are pure functions
 * of the stored rows, so they only need recomputing when something is written.
 * A single global revision counter guards every derived cache.
 *
 * Deliberately global rather than per-org: a missed invalidation in money code
 * would serve a stale balance, which is far worse than the occasional wasted
 * recompute when a different org writes. Writes are rare; polls are constant.
 */
let dataRevision = 0;

export function bumpRevision(): void {
  dataRevision++;
}

/** Current data revision — other modules cache derived reads against this. */
export function currentRevision(): number {
  return dataRevision;
}

const derivedCache = new Map<string, { rev: number; value: unknown }>();

function cached<T>(key: string, compute: () => T): T {
  const slot = derivedCache.get(key);
  if (slot && slot.rev === dataRevision) return slot.value as T;
  const value = compute();
  derivedCache.set(key, { rev: dataRevision, value });
  return value;
}

/**
 * Single choke point for invalidation: every mutating statement bumps the
 * revision automatically. Hand-placing bump calls in each writer would
 * eventually miss one and serve a stale balance — this cannot.
 *
 * Installed on first ensureDb() after schema bootstrap (module-level SQL below
 * already opened the handle via the Proxy).
 */
if (!prepareHookInstalled) {
  installPrepareRevisionHook(ensureDb());
  prepareHookInstalled = true;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

function rowToOrg(r: Row): OrgRow {
  let settings: OrgSettings = {};
  if (typeof r.settings_json === "string" && r.settings_json) {
    try {
      settings = JSON.parse(r.settings_json) as OrgSettings;
    } catch {
      settings = {};
    }
  }
  const kind: OrgKind = r.kind === "seller" ? "seller" : "buyer";
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    kind,
    guardianKey: r.guardian_key,
    settings,
  };
}

function rowToSellerProfile(r: Row): SellerProfileRow {
  const status: SellerProfileStatus = r.status === "ready" ? "ready" : "draft";
  return {
    orgId: String(r.org_id),
    displayName: String(r.display_name),
    payoutAddress: r.payout_address ? String(r.payout_address) : undefined,
    network: String(r.network ?? "base-sepolia"),
    status,
    website: String(r.website ?? ""),
    description: String(r.description ?? ""),
    supportEmail: String(r.support_email ?? ""),
    updatedAt: String(r.updated_at),
  };
}

function rowToOffer(r: Row): OfferRow {
  const statusRaw = String(r.status ?? "draft");
  const status: OfferStatus =
    statusRaw === "verified" || statusRaw === "published" || statusRaw === "paused"
      ? statusRaw
      : "draft";
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    slug: String(r.slug),
    title: String(r.title),
    endpointUrl: String(r.endpoint_url),
    priceUsdcMicro: String(r.price_usdc_micro),
    network: String(r.network),
    status,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    version: r.version ? String(r.version) : "v1",
    deprecatedAt: r.deprecated_at ? String(r.deprecated_at) : undefined,
    sunsetAt: r.sunset_at ? String(r.sunset_at) : undefined,
    successorOfferId: r.successor_offer_id ? String(r.successor_offer_id) : undefined,
    directoryListed:
      r.directory_listed === undefined || r.directory_listed === null
        ? true
        : Number(r.directory_listed) === 1,
    sandboxEnabled:
      r.sandbox_enabled === undefined || r.sandbox_enabled === null
        ? true
        : Number(r.sandbox_enabled) === 1,
    description: String(r.description ?? ""),
    category: String(r.category ?? ""),
    accessMode: r.access_mode === "allowlist" ? "allowlist" : "open",
    familyId: r.family_id ? String(r.family_id) : String(r.id),
    archivedAt: r.archived_at ? String(r.archived_at) : undefined,
    hosted: Number(r.hosted ?? 0) === 1,
    hostedContent: String(r.hosted_content ?? ""),
    identityRequirement: r.identity_requirement === "x401" ? "x401" : "none",
  };
}

function rowToOfferIntegration(r: Row): OfferIntegrationRow {
  return {
    offerId: String(r.offer_id),
    lastChallengeJson: r.last_challenge_json ? String(r.last_challenge_json) : undefined,
    snippetVersion: r.snippet_version ? String(r.snippet_version) : undefined,
    lastVerifiedAt: r.last_verified_at ? String(r.last_verified_at) : undefined,
    error: r.error ? String(r.error) : undefined,
    ownershipVerifiedAt: r.ownership_verified_at ? String(r.ownership_verified_at) : undefined,
    ownershipOrigin: r.ownership_origin ? String(r.ownership_origin) : undefined,
  };
}

function rowToPartnerAccount(r: Row): PartnerAccountRow {
  return {
    id: String(r.id),
    email: String(r.email),
    name: String(r.name),
    orgId: String(r.org_id),
    createdAt: String(r.created_at),
    emailVerifiedAt: r.email_verified_at ? String(r.email_verified_at) : undefined,
    lastLoginAt: r.last_login_at ? String(r.last_login_at) : undefined,
    passwordChangedAt: r.password_changed_at ? String(r.password_changed_at) : undefined,
  };
}

function rowToAgent(r: Row): AgentRow {
  let profile: Record<string, unknown> = {};
  if (typeof r.profile_json === "string" && r.profile_json) {
    try {
      profile = JSON.parse(r.profile_json) as Record<string, unknown>;
    } catch {
      profile = {};
    }
  }
  return {
    id: r.id,
    orgId: r.org_id,
    name: r.name,
    status: r.status,
    apiKey: r.api_key,
    apiKeyExpiresAt: (r.api_key_expires_at as string | null) ?? undefined,
    apiKeyHint: (r.api_key_hint as string | null) ?? undefined,
    budgetId: (r.budget_id as string | null) ?? undefined,
    profile,
  };
}

function rowToAgentGroup(r: Row): AgentGroupRecord {
  let autoFund: AutoFundConfig | undefined;
  if (typeof r.auto_fund_json === "string" && r.auto_fund_json) {
    try {
      autoFund = JSON.parse(r.auto_fund_json) as AutoFundConfig;
    } catch {
      autoFund = undefined;
    }
  }
  return {
    id: r.id as string,
    orgId: r.org_id as string,
    name: r.name as string,
    status: r.status as "active" | "archived",
    createdAt: r.created_at as string,
    budgetId: (r.budget_id as string | null) ?? undefined,
    autoFund,
  };
}

function rowToAccount(r: Row): LedgerAccount {
  return {
    id: r.id,
    orgId: r.org_id,
    kind: r.kind,
    agentId: r.agent_id ?? undefined,
    balanceMicro: BigInt(r.balance_micro),
  };
}

function rowToTreasuryMove(r: Row): TreasuryMoveRow {
  return {
    id: r.id as string,
    orgId: r.org_id as string,
    fromScope: r.from_scope as WalletScope,
    fromId: r.from_id as string,
    toScope: r.to_scope as WalletScope,
    toId: r.to_id as string,
    amountMicro: BigInt(r.amount_micro as string),
    assetId: r.asset_id as string,
    memo: (r.memo as string | null) ?? undefined,
    status: r.status as TreasuryMoveStatus,
    votes: JSON.parse((r.votes_json as string) || "[]") as string[],
    createdAt: r.created_at as string,
    resolvedAt: (r.resolved_at as string | null) ?? undefined,
    resolvedBy: (r.resolved_by as string | null) ?? undefined,
    kind: r.kind === "withdraw" ? "withdraw" : "move",
    destination: (r.destination as string | null) ?? undefined,
  };
}

function rowToEscrow(r: Row): EscrowRow {
  return {
    id: r.id,
    orgId: r.org_id,
    payerAgentId: r.payer_agent_id,
    payeeAgentId: r.payee_agent_id,
    amountMicro: BigInt(r.amount_micro),
    state: r.state,
    jobId: r.job_id ?? undefined,
    memo: r.memo ?? undefined,
    createdAt: r.created_at,
    timeoutAt: r.timeout_at,
    resolvedAt: r.resolved_at ?? undefined,
  };
}

// ------------------------------------------------- policy-change listeners
//
// The store cannot import the engine (cycle), so the engine registers what to
// do when an org's rules change: cancel every pending approval they made
// stale, at the moment of the change.
type PolicyChangeListener = (orgId: string) => void;
const policyChangeListeners: PolicyChangeListener[] = [];

export function onPolicyChange(fn: PolicyChangeListener): void {
  policyChangeListeners.push(fn);
}

function notifyPolicyChange(orgId: string): void {
  for (const fn of policyChangeListeners) {
    try {
      fn(orgId);
    } catch (e) {
      // The policy write already committed; the sweep and the vote-time check
      // still catch anything a failed listener missed.
      console.error("policy-change listener failed:", e);
    }
  }
}

function rowToApproval(r: Row): ApprovalRow {
  return {
    id: r.id,
    orgId: r.org_id,
    agentId: r.agent_id,
    intentId: r.intent_id,
    tool: r.tool,
    amountMicro: BigInt(r.amount_micro),
    amountUsdc: r.amount_usdc,
    destination: r.destination,
    jobId: r.job_id ?? undefined,
    memo: r.memo ?? undefined,
    idempotencyKey: r.idempotency_key,
    payeeAgentId: r.payee_agent_id ?? undefined,
    timeoutMinutes: r.timeout_minutes ?? undefined,
    subscriptionId: r.subscription_id ?? undefined,
    requestedBy: r.requested_by ?? undefined,
    sessionId: r.session_id ?? undefined,
    ruleIds: JSON.parse(r.rule_ids_json),
    reasons: JSON.parse(r.reasons_json),
    status: r.status,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    resolvedAt: r.resolved_at ?? undefined,
    resolvedBy: r.resolved_by ?? undefined,
    result: r.result_json ? JSON.parse(r.result_json) : undefined,
    ...(r.rules_hash && { rulesHash: String(r.rules_hash) }),
    ...(r.policy_revision && { policyRevision: String(r.policy_revision) }),
    ...(r.stale_reasons_json && { staleReasons: JSON.parse(String(r.stale_reasons_json)) }),
  };
}

/**
 * Read a money column that should hold an integer string.
 *
 * Tolerates a REAL-shaped value ("2000000.0") left by an older build rather
 * than throwing — a single malformed row used to 500 the entire list endpoint,
 * turning a cosmetic write bug into a total outage of the Subscriptions screen.
 */
/**
 * How long pay events are kept.
 *
 * Was 24h, because velocity and the daily cap were the only readers. Category
 * caps and time-boxed budgets (P6-T3/T4) span weeks, and counterparty risk
 * reads payment history, so the horizon has to cover a quarter. One row per
 * payment makes this cheap.
 */
const PAY_EVENT_RETENTION_MS = 92 * 24 * 60 * 60 * 1000;

function parseMicroColumn(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  const raw = String(value ?? "0").trim();
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    // "2000000.0" / "2e6" — truncate toward zero, which is what the intended
    // integer arithmetic would have produced.
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0n;
    return BigInt(Math.trunc(n));
  }
}

function rowToSettlement(r: Row): SettlementRow {
  return {
    intentId: String(r.intent_id),
    orgId: String(r.org_id),
    agentId: String(r.agent_id),
    tool: String(r.tool),
    destination: String(r.destination),
    amountMicro: parseMicroColumn(r.amount_micro),
    rail: r.rail ? String(r.rail) : undefined,
    state: String(r.state) as SettlementState,
    txHash: r.tx_hash ? String(r.tx_hash) : undefined,
    chargedMicro:
      r.charged_micro === null || r.charged_micro === undefined
        ? undefined
        : parseMicroColumn(r.charged_micro),
    error: r.error ? String(r.error) : undefined,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    ...(r.session_id && { sessionId: String(r.session_id) }),
    ...(r.resolver && { resolver: String(r.resolver) }),
    ...(r.escalate_to && { escalateTo: String(r.escalate_to) }),
    ...(r.outcome && { outcome: String(r.outcome) as SettlementOutcome }),
    ...(r.recheck_after && { recheckAfter: String(r.recheck_after) }),
    ...(r.escalate_at && { escalateAt: String(r.escalate_at) }),
    ...(r.escalated_at && { escalatedAt: String(r.escalated_at) }),
    ...(r.resolved_by && { resolvedBy: String(r.resolved_by) }),
    ...(r.resolved_at && { resolvedAt: String(r.resolved_at) }),
    ...(r.signed_max_micro != null && { signedMaxMicro: parseMicroColumn(r.signed_max_micro) }),
    ...(r.auth_json && { authorization: safeJson(r.auth_json) as SignedAuthorization }),
    ...(r.policy_revision && { policyRevision: String(r.policy_revision) }),
    ...(r.held_account_id && { heldAccountId: String(r.held_account_id) }),
    ...(r.available_account_id && { availableAccountId: String(r.available_account_id) }),
    ...(r.released_micro != null && { releasedMicro: parseMicroColumn(r.released_micro) }),
    ...(r.released_to && { releasedTo: String(r.released_to) }),
    ...(r.release_reason && { releaseReason: String(r.release_reason) }),
    ...(r.checked_at && { checkedAt: String(r.checked_at) }),
    ...(r.idempotency_key && { idempotencyKey: String(r.idempotency_key) }),
    ...(r.idempotency_expires_at && { idempotencyExpiresAt: String(r.idempotency_expires_at) }),
  };
}

function safeJson(v: unknown): unknown {
  try {
    return JSON.parse(String(v));
  } catch {
    return undefined;
  }
}

function rowToUser(r: Row): UserRow {
  return {
    id: String(r.id),
    email: String(r.email),
    name: String(r.name),
    createdAt: String(r.created_at),
    lastLoginAt: r.last_login_at ? String(r.last_login_at) : undefined,
    emailVerifiedAt: r.email_verified_at ? String(r.email_verified_at) : undefined,
  };
}

function rowToMembership(r: Row): MembershipRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    orgId: String(r.org_id),
    role: String(r.role) as GuardianRoleName,
    createdAt: String(r.created_at),
    revokedAt: r.revoked_at ? String(r.revoked_at) : undefined,
  };
}

function rowToInvitation(r: Row): InvitationRow {
  return {
    id: String(r.id),
    orgId: String(r.org_id),
    email: String(r.email),
    role: String(r.role) as GuardianRoleName,
    invitedBy: r.invited_by ? String(r.invited_by) : undefined,
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    acceptedAt: r.accepted_at ? String(r.accepted_at) : undefined,
  };
}

function rowToSub(r: Row): SubscriptionRow {
  return {
    id: r.id,
    orgId: r.org_id,
    agentId: r.agent_id,
    vendor: r.vendor,
    amountMicro: BigInt(r.amount_micro),
    intervalHours: r.interval_hours,
    kind: (r.schedule_kind ?? "recurring") as SubscriptionKind,
    status: r.status,
    createdAt: r.created_at,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at ?? undefined,
    runs: r.runs,
    spentMicro: parseMicroColumn(r.spent_micro),
    maxTotalMicro: r.max_total_micro ? parseMicroColumn(r.max_total_micro) : undefined,
    memo: r.memo ?? undefined,
    lastError: r.last_error ?? undefined,
  };
}

function rowToInvoice(r: Row): InvoiceRow {
  return {
    id: r.id,
    orgId: r.org_id,
    number: r.number,
    counterparty: r.counterparty,
    amountMicro: BigInt(r.amount_micro),
    status: r.status,
    issuedAt: r.issued_at,
    dueAt: r.due_at,
    paidAt: r.paid_at ?? undefined,
    jobId: r.job_id ?? undefined,
    runId: r.run_id ?? undefined,
    memo: r.memo ?? undefined,
  };
}

function rowToRun(r: Row): RunRow {
  return {
    id: r.id,
    orgId: r.org_id,
    missionId: r.mission_id,
    title: r.title,
    agentId: r.agent_id ?? undefined,
    agentName: r.agent_name ?? undefined,
    status: r.status,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? undefined,
    costMicro: BigInt(r.cost_micro ?? "0"),
    steps: JSON.parse(r.steps_json ?? "[]"),
    deliverableMd: r.deliverable_md ?? undefined,
  };
}

function rowToWebhook(r: Row): WebhookRow {
  return { id: r.id, orgId: r.org_id, url: r.url, secret: r.secret, createdAt: r.created_at };
}

function rowToDelivery(r: Row): WebhookDeliveryRow {
  return {
    id: r.id as number,
    orgId: r.org_id as string,
    webhookId: r.webhook_id as string,
    event: r.event as string,
    payload: JSON.parse(r.payload_json as string),
    url: r.url as string,
    status: r.status as WebhookDeliveryRow["status"],
    attempts: r.attempts as number,
    lastError: (r.last_error as string | null) ?? undefined,
    createdAt: r.created_at as string,
    deliveredAt: (r.delivered_at as string | null) ?? undefined,
    nextAttemptAt: (r.next_attempt_at as string | null) ?? undefined,
  };
}

const FACT_STOPWORDS = new Set(
  "a an the and or but of to in on at for is are was were be been it its this that these those our we us you your my me i do does did what which who how about with from as by have has had any some all not no so if then than there their they them".split(
    " ",
  ),
);

/** Meaningful lower-case words of a fact / query (for relevance matching). */
export function factWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9$€£.]+/i)
    .map((w) => w.replace(/^\.+|\.+$/g, ""))
    .filter((w) => w.length >= 3 && !FACT_STOPWORDS.has(w));
}

function normalizeFact(fact: string): string {
  return fact
    .toLowerCase()
    .replace(/[\s"“”'‘’]+/g, " ")
    .replace(/[.!;,\s]+$/g, "")
    .trim();
}

export type NotificationSeverity = "info" | "ok" | "warn" | "bad";
export type NotificationRow = {
  id: number;
  orgId: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  severity: NotificationSeverity;
  ref: string | null;
  createdAt: string;
  readAt: string | null;
};
function rowToNotification(r: Row): NotificationRow {
  return {
    id: Number(r.id),
    orgId: String(r.org_id),
    kind: String(r.kind),
    title: String(r.title),
    body: String(r.body ?? ""),
    link: (r.link as string | null) ?? null,
    severity: String(r.severity) as NotificationSeverity,
    ref: (r.ref as string | null) ?? null,
    createdAt: String(r.created_at),
    readAt: (r.read_at as string | null) ?? null,
  };
}

function kyaFromRow(r: Row): KyaRecord {
  return {
    agentId: r.agent_id,
    orgId: r.org_id,
    purpose: r.purpose,
    operator: r.operator,
    model: r.model ?? undefined,
    provider: r.provider ?? undefined,
    allowedCategories: JSON.parse(r.allowed_categories_json || "[]") as string[],
    allowedCounterparties: JSON.parse(r.allowed_counterparties_json || "[]") as string[],
    status: r.status,
    attestedByUserId: r.attested_by_user_id ?? undefined,
    attestedByName: r.attested_by_name ?? undefined,
    attestedAt: r.attested_at ?? undefined,
    suspendedReason: r.suspended_reason ?? undefined,
    updatedAt: r.updated_at,
  };
}

export interface ComplianceEventRow {
  id: number;
  subjectKind: "org" | "agent";
  subjectId: string;
  action: string;
  actor?: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export type ProductRecord = {
  id: string;
  orgId: string;
  name: string;
  description: string;
  category: string;
  /** Integer minor units as a decimal-digit string (USDC micro when currency is USDC). */
  priceMicro: string;
  currency: string;
  stockLevel: number;
  vendorId: string;
  images: string[];
  attributes: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

function rowToProduct(r: Row): ProductRecord {
  return {
    id: r.id as string,
    orgId: r.org_id as string,
    name: r.name as string,
    description: (r.description as string) ?? "",
    category: (r.category as string) ?? "",
    priceMicro: String(r.price_micro),
    currency: (r.currency as string) ?? "USDC",
    stockLevel: Number(r.stock_level ?? 0),
    vendorId: r.vendor_id as string,
    images: JSON.parse((r.images_json as string) || "[]") as string[],
    attributes: JSON.parse((r.attributes_json as string) || "{}") as Record<string, unknown>,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

db.exec(WORKSPACE_SCHEMA);

function memoryScope(orgId: string) {
  const scope = workspaceRequest.getStore();
  if (!scope || scope.orgId !== orgId) return { sql: "", args: [] as (string | number)[] };
  const general = !!db
    .prepare("SELECT 1 FROM abi_workspaces WHERE id=? AND org_id=? AND is_default=1")
    .get(scope.workspaceId, orgId);
  return {
    sql: " AND (source=? OR (?=1 AND source NOT LIKE 'workspace:%'))",
    args: [`workspace:${scope.workspaceId}`, general ? 1 : 0],
  };
}

export const store = {
  // ------------------------------------------------------------------ orgs
  createOrg(name: string, depositMicro: MicroUsdc, opts?: { kind?: OrgKind }): OrgRow {
    const orgId = id("org");
    const guardianKey = `pv_guardian_${randomBytes(12).toString("hex")}`;
    const guardianKeyHash = hashSecret(guardianKey);
    const kind: OrgKind = opts?.kind === "seller" ? "seller" : "buyer";
    const tx = db.transaction(() => {
      // Every org is live: its books only gain money that arrives at the vault
      // on-chain. Testnet vs mainnet is the deployment's CHAIN, not an org
      // mode. (Sandbox mode and simulated top-ups were removed.)
      //
      // An opening balance (seedDemoOrg / tests only — never a public route
      // in production) is written straight onto org:available and
      // `unbacked_micro` stays 0 even for a seeded org: the opening balance is
      // written straight onto org:available and never debits `external`, so
      // -(external) already excludes it. Counting it here would subtract it
      // twice and make every seeded org look short by its own float.
      const ledgerMode = "live";
      db.prepare(
        "INSERT INTO orgs (id, name, status, guardian_key, deposit_micro, ledger_mode, unbacked_micro, kind) VALUES (?, ?, 'active', ?, ?, ?, ?, ?)",
      ).run(orgId, name, guardianKeyHash, depositMicro.toString(), ledgerMode, "0", kind);
      const privateKey = generatePrivateKey();
      const address = privateKeyToAccount(privateKey).address;
      db.prepare("INSERT INTO vaults (org_id, address, private_key) VALUES (?, ?, ?)").run(
        orgId,
        address,
        encryptSecret(privateKey, orgId),
      );
      db.prepare(
        "INSERT INTO accounts (id, org_id, kind, agent_id, balance_micro) VALUES (?, ?, 'org_available', NULL, ?)",
      ).run(`org:${orgId}:available`, orgId, depositMicro.toString());
      db.prepare(
        "INSERT INTO accounts (id, org_id, kind, agent_id, balance_micro) VALUES (?, ?, 'external', NULL, '0')",
      ).run(`org:${orgId}:external`, orgId);
      db.prepare(
        "INSERT INTO accounts (id, org_id, kind, agent_id, balance_micro) VALUES (?, ?, 'revenue', NULL, '0')",
      ).run(`org:${orgId}:revenue`, orgId);
      const template = templateSoloSwarm();
      const rulesJson = JSON.stringify(template, (_k, v) =>
        typeof v === "bigint" ? `bigint:${v}` : v,
      );
      db.prepare("INSERT INTO policies (org_id, rules_json) VALUES (?, ?)").run(orgId, rulesJson);
      db.prepare(
        "INSERT INTO policy_versions (id, org_id, version, rules_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id("polver"), orgId, "v1", rulesJson, "initial", nowIso());
      const insertKc = db.prepare(
        "INSERT OR IGNORE INTO known_counterparties (org_id, value) VALUES (?, ?)",
      );
      for (const v of [...template.vendorAllowlist, ...template.domainAllowlist]) {
        insertKc.run(orgId, v.toLowerCase());
      }
      if (kind === "seller") {
        db.prepare(
          `INSERT INTO seller_profiles (org_id, display_name, network, status, website, description, updated_at)
           VALUES (?, ?, 'base-sepolia', 'draft', '', '', ?)`,
        ).run(orgId, name, nowIso());
      }
    });
    tx();
    return { id: orgId, name, status: "active", kind, guardianKey, settings: {} };
  },

  createDefaultWorkspace(orgId: string): void {
    if (db.prepare("SELECT 1 FROM abi_workspaces WHERE org_id=? AND is_default=1").get(orgId))
      return;
    const workspaceId = id("ws"),
      cardId = id("card"),
      created = nowIso();
    db.prepare(
      "INSERT INTO abi_workspaces(id,org_id,name,funding_scope,funding_id,is_default,created_at) VALUES (?,?,'General','org',?,1,?)",
    ).run(workspaceId, orgId, orgId, created);
    db.prepare(
      "INSERT INTO abi_workspace_cards(id,workspace_id,limit_micro,starts_at) VALUES (?,?,'0',?)",
    ).run(cardId, workspaceId, created);
    db.prepare(
      "INSERT OR IGNORE INTO accounts(id,org_id,kind,balance_micro) VALUES (?,?,'org_held','0')",
    ).run(`org:${orgId}:held`, orgId);
  },

  // ------------------------------------------------------------ partner accounts

  /**
   * Partner sign-up: one account owns exactly one seller org, created from the
   * company details. Partner accounts never appear in `users`/`memberships`.
   */
  createPartnerAccountWithOrg(input: {
    email: string;
    name: string;
    passwordHash: string;
    companyName: string;
    website?: string;
    description?: string;
    payoutAddress?: string;
    markEmailVerified?: boolean;
    verificationToken?: string;
    verificationTtlMs?: number;
  }): { account: PartnerAccountRow; org: OrgRow; profile: SellerProfileRow } {
    const email = input.email.trim().toLowerCase();
    return db.transaction(() => {
      const taken = db.prepare("SELECT 1 FROM partner_accounts WHERE email = ?").get(email);
      if (taken) throw new Error("PARTNER_EMAIL_TAKEN");
      const org = this.createOrg(input.companyName.trim(), 0n, { kind: "seller" });
      const profile = this.upsertSellerProfile(org.id, {
        displayName: input.companyName,
        website: input.website ?? "",
        description: input.description ?? "",
        payoutAddress: input.payoutAddress || null,
      });
      const accountId = id("pacct");
      const createdAt = nowIso();
      const emailVerifiedAt = input.markEmailVerified ? createdAt : null;
      db.prepare(
        `INSERT INTO partner_accounts (id, email, name, password_hash, org_id, created_at, email_verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        accountId,
        email,
        input.name.trim(),
        input.passwordHash,
        org.id,
        createdAt,
        emailVerifiedAt,
      );
      if (!input.markEmailVerified && input.verificationToken) {
        this.createPartnerEmailVerification(
          accountId,
          input.verificationToken,
          input.verificationTtlMs ?? 24 * 3600_000,
        );
      }
      return {
        account: {
          id: accountId,
          email,
          name: input.name.trim(),
          orgId: org.id,
          createdAt,
          ...(emailVerifiedAt ? { emailVerifiedAt } : {}),
        },
        org: this.getOrg(org.id) ?? org,
        profile,
      };
    })();
  },

  findPartnerCredentialsByEmail(
    email: string,
  ): { account: PartnerAccountRow; passwordHash: string } | undefined {
    const r = db
      .prepare("SELECT * FROM partner_accounts WHERE email = ? AND disabled_at IS NULL")
      .get(email.trim().toLowerCase()) as Row | undefined;
    if (!r) return undefined;
    return { account: rowToPartnerAccount(r), passwordHash: String(r.password_hash) };
  },

  createPartnerEmailVerification(accountId: string, token: string, ttlMs: number): void {
    db.prepare(
      `INSERT INTO partner_email_verifications (id, account_id, token_hash, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      id("pev"),
      accountId,
      hashSecret(token),
      nowIso(),
      new Date(Date.now() + ttlMs).toISOString(),
    );
  },

  revokePartnerEmailVerifications(accountId: string): void {
    db.prepare(
      "UPDATE partner_email_verifications SET used_at = COALESCE(used_at, ?) WHERE account_id = ?",
    ).run(nowIso(), accountId);
  },

  consumePartnerEmailVerification(token: string): PartnerAccountRow | undefined {
    return db.transaction(() => {
      const now = nowIso();
      const row = db
        .prepare(
          "SELECT id, account_id FROM partner_email_verifications WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
        )
        .get(hashSecret(token), now) as Row | undefined;
      if (!row) return undefined;
      const claimed = db
        .prepare(
          "UPDATE partner_email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL",
        )
        .run(now, row.id);
      if (claimed.changes !== 1) return undefined;
      db.prepare(
        "UPDATE partner_accounts SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?",
      ).run(now, row.account_id);
      const r = db
        .prepare("SELECT * FROM partner_accounts WHERE id = ? AND disabled_at IS NULL")
        .get(row.account_id) as Row | undefined;
      return r ? rowToPartnerAccount(r) : undefined;
    })();
  },

  markPartnerLogin(accountId: string): void {
    db.prepare("UPDATE partner_accounts SET last_login_at = ? WHERE id = ?").run(
      nowIso(),
      accountId,
    );
  },

  createPartnerSession(input: {
    accountId: string;
    token: string;
    ttlMs: number;
    userAgent?: string;
    ip?: string;
  }): {
    id: string;
    expiresAt: string;
  } {
    const sessionId = id("psess");
    const expiresAt = new Date(Date.now() + input.ttlMs).toISOString();
    db.prepare(
      `INSERT INTO partner_sessions (id, account_id, token_hash, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sessionId,
      input.accountId,
      hashSecret(input.token),
      nowIso(),
      expiresAt,
      input.userAgent?.slice(0, 300) ?? null,
      input.ip?.slice(0, 64) ?? null,
    );
    return { id: sessionId, expiresAt };
  },

  getPartnerBySessionToken(
    token: string,
  ): { account: PartnerAccountRow; sessionId: string } | undefined {
    const r = db
      .prepare(
        `SELECT a.*, s.id AS session_id FROM partner_sessions s
         JOIN partner_accounts a ON a.id = s.account_id
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
           AND a.disabled_at IS NULL`,
      )
      .get(hashSecret(token), nowIso()) as Row | undefined;
    if (!r) return undefined;
    return { account: rowToPartnerAccount(r), sessionId: String(r.session_id) };
  },

  revokePartnerSessionByToken(token: string): void {
    db.prepare(
      "UPDATE partner_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
    ).run(nowIso(), hashSecret(token));
  },

  getSellerProfile(orgId: string): SellerProfileRow | undefined {
    const r = db.prepare("SELECT * FROM seller_profiles WHERE org_id = ?").get(orgId) as
      Row | undefined;
    return r ? rowToSellerProfile(r) : undefined;
  },

  upsertSellerProfile(
    orgId: string,
    patch: {
      displayName?: string;
      payoutAddress?: string | null;
      network?: string;
      website?: string;
      description?: string;
      supportEmail?: string;
    },
  ): SellerProfileRow {
    const org = this.getOrg(orgId);
    if (!org || org.kind !== "seller") {
      throw new Error("SELLER_ORG_REQUIRED");
    }
    const existing = this.getSellerProfile(orgId);
    const displayName = (patch.displayName ?? existing?.displayName ?? org.name).trim();
    const payoutAddress =
      patch.payoutAddress === null
        ? undefined
        : patch.payoutAddress !== undefined
          ? patch.payoutAddress.trim() || undefined
          : existing?.payoutAddress;
    const network = (patch.network ?? existing?.network ?? "base-sepolia").trim() || "base-sepolia";
    const website = patch.website !== undefined ? patch.website : (existing?.website ?? "");
    const description =
      patch.description !== undefined ? patch.description : (existing?.description ?? "");
    const supportEmail =
      patch.supportEmail !== undefined ? patch.supportEmail : (existing?.supportEmail ?? "");
    const status: SellerProfileStatus = payoutAddress ? "ready" : "draft";
    const updatedAt = nowIso();
    db.prepare(
      `INSERT INTO seller_profiles (org_id, display_name, payout_address, network, status, website, description, support_email, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         display_name = excluded.display_name,
         payout_address = excluded.payout_address,
         network = excluded.network,
         status = excluded.status,
         website = excluded.website,
         description = excluded.description,
         support_email = excluded.support_email,
         updated_at = excluded.updated_at`,
    ).run(
      orgId,
      displayName,
      payoutAddress ?? null,
      network,
      status,
      website,
      description,
      supportEmail,
      updatedAt,
    );
    if (displayName && displayName !== org.name) {
      this.setOrgName(orgId, displayName);
    }
    const row = this.getSellerProfile(orgId);
    if (!row) throw new Error("SELLER_PROFILE_MISSING");
    return row;
  },

  listOffers(orgId: string): OfferRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM offers WHERE org_id = ? AND archived_at IS NULL ORDER BY created_at DESC",
        )
        .all(orgId) as Row[]
    ).map(rowToOffer);
  },

  getOffer(orgId: string, offerId: string): OfferRow | undefined {
    const r = db.prepare("SELECT * FROM offers WHERE id = ? AND org_id = ?").get(offerId, orgId) as
      Row | undefined;
    return r ? rowToOffer(r) : undefined;
  },

  createOffer(input: {
    orgId: string;
    slug: string;
    title: string;
    endpointUrl: string;
    priceUsdcMicro: string;
    network: string;
    description?: string;
    category?: string;
    familyId?: string;
    hosted?: boolean;
    hostedContent?: string;
    /** Builds the endpoint from the new id; used by hosted offers. */
    endpointFor?: (offerId: string) => string;
  }): OfferRow {
    const org = this.getOrg(input.orgId);
    if (!org || org.kind !== "seller") throw new Error("SELLER_ORG_REQUIRED");
    const offerId = id("offer");
    const endpointUrl = input.endpointFor ? input.endpointFor(offerId) : input.endpointUrl;
    const now = nowIso();
    try {
      db.prepare(
        `INSERT INTO offers (id, org_id, slug, title, endpoint_url, price_usdc_micro, network, status, created_at, updated_at, description, category, family_id, hosted, hosted_content)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        offerId,
        input.orgId,
        input.slug,
        input.title,
        endpointUrl,
        input.priceUsdcMicro,
        input.network,
        now,
        now,
        input.description ?? "",
        input.category ?? "",
        input.familyId ?? offerId,
        input.hosted ? 1 : 0,
        input.hostedContent ?? null,
      );
      db.prepare("INSERT INTO offer_integrations (offer_id) VALUES (?)").run(offerId);
    } catch (error) {
      if (error instanceof Error && /UNIQUE/i.test(error.message)) {
        throw new Error("OFFER_SLUG_TAKEN");
      }
      throw error;
    }
    const row = this.getOffer(input.orgId, offerId);
    if (!row) throw new Error("OFFER_MISSING");
    return row;
  },

  updateOffer(
    orgId: string,
    offerId: string,
    patch: {
      title?: string;
      endpointUrl?: string;
      priceUsdcMicro?: string;
      network?: string;
      slug?: string;
      status?: OfferStatus;
      directoryListed?: boolean;
      sandboxEnabled?: boolean;
      description?: string;
      category?: string;
      accessMode?: OfferAccessMode;
      hostedContent?: string;
      identityRequirement?: OfferIdentityRequirement;
    },
  ): OfferRow {
    const existing = this.getOffer(orgId, offerId);
    if (!existing) throw new Error("OFFER_NOT_FOUND");
    if (
      patch.description !== undefined ||
      patch.category !== undefined ||
      patch.accessMode !== undefined ||
      patch.hostedContent !== undefined
    ) {
      db.prepare(
        "UPDATE offers SET description = ?, category = ?, access_mode = ?, hosted_content = ? WHERE id = ? AND org_id = ?",
      ).run(
        patch.description ?? existing.description,
        patch.category ?? existing.category,
        patch.accessMode ?? existing.accessMode,
        patch.hostedContent ?? existing.hostedContent,
        offerId,
        orgId,
      );
    }
    if (patch.identityRequirement !== undefined) {
      db.prepare("UPDATE offers SET identity_requirement = ? WHERE id = ? AND org_id = ?").run(
        patch.identityRequirement,
        offerId,
        orgId,
      );
    }
    if (patch.directoryListed !== undefined || patch.sandboxEnabled !== undefined) {
      db.prepare(
        "UPDATE offers SET directory_listed = ?, sandbox_enabled = ? WHERE id = ? AND org_id = ?",
      ).run(
        (patch.directoryListed ?? existing.directoryListed) ? 1 : 0,
        (patch.sandboxEnabled ?? existing.sandboxEnabled) ? 1 : 0,
        offerId,
        orgId,
      );
    }
    const next = {
      title: patch.title ?? existing.title,
      endpointUrl: patch.endpointUrl ?? existing.endpointUrl,
      priceUsdcMicro: patch.priceUsdcMicro ?? existing.priceUsdcMicro,
      network: patch.network ?? existing.network,
      slug: patch.slug ?? existing.slug,
      status: patch.status ?? existing.status,
    };
    try {
      db.prepare(
        `UPDATE offers SET title = ?, endpoint_url = ?, price_usdc_micro = ?, network = ?, slug = ?, status = ?, updated_at = ?
         WHERE id = ? AND org_id = ?`,
      ).run(
        next.title,
        next.endpointUrl,
        next.priceUsdcMicro,
        next.network,
        next.slug,
        next.status,
        nowIso(),
        offerId,
        orgId,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE/i.test(error.message)) {
        throw new Error("OFFER_SLUG_TAKEN");
      }
      throw error;
    }
    const row = this.getOffer(orgId, offerId);
    if (!row) throw new Error("OFFER_NOT_FOUND");
    return row;
  },

  getOfferIntegration(offerId: string): OfferIntegrationRow | undefined {
    const r = db.prepare("SELECT * FROM offer_integrations WHERE offer_id = ?").get(offerId) as
      Row | undefined;
    return r ? rowToOfferIntegration(r) : undefined;
  },

  setOfferIntegration(
    offerId: string,
    patch: {
      lastChallengeJson?: string | null;
      snippetVersion?: string | null;
      lastVerifiedAt?: string | null;
      error?: string | null;
      ownershipVerifiedAt?: string | null;
      ownershipOrigin?: string | null;
    },
  ): OfferIntegrationRow {
    if (!this.getOfferIntegration(offerId)) {
      db.prepare("INSERT INTO offer_integrations (offer_id) VALUES (?)").run(offerId);
    }
    const current = this.getOfferIntegration(offerId)!;
    const next = {
      lastChallengeJson:
        patch.lastChallengeJson === undefined
          ? (current.lastChallengeJson ?? null)
          : patch.lastChallengeJson,
      snippetVersion:
        patch.snippetVersion === undefined
          ? (current.snippetVersion ?? null)
          : patch.snippetVersion,
      lastVerifiedAt:
        patch.lastVerifiedAt === undefined
          ? (current.lastVerifiedAt ?? null)
          : patch.lastVerifiedAt,
      error: patch.error === undefined ? (current.error ?? null) : patch.error,
      ownershipVerifiedAt:
        patch.ownershipVerifiedAt === undefined
          ? (current.ownershipVerifiedAt ?? null)
          : patch.ownershipVerifiedAt,
      ownershipOrigin:
        patch.ownershipOrigin === undefined
          ? (current.ownershipOrigin ?? null)
          : patch.ownershipOrigin,
    };
    db.prepare(
      `UPDATE offer_integrations SET last_challenge_json = ?, snippet_version = ?, last_verified_at = ?, error = ?,
         ownership_verified_at = ?, ownership_origin = ?
       WHERE offer_id = ?`,
    ).run(
      next.lastChallengeJson,
      next.snippetVersion,
      next.lastVerifiedAt,
      next.error,
      next.ownershipVerifiedAt,
      next.ownershipOrigin,
      offerId,
    );
    const row = this.getOfferIntegration(offerId);
    if (!row) throw new Error("OFFER_INTEGRATION_MISSING");
    return row;
  },

  listSellerSettlements(orgId: string): {
    id: string;
    offerId?: string;
    buyerOrgId?: string;
    amountMicro: string;
    txHash?: string;
    state: string;
    createdAt: string;
  }[] {
    return (
      db
        .prepare(
          `SELECT * FROM seller_settlements WHERE seller_org_id = ? ORDER BY created_at DESC LIMIT 100`,
        )
        .all(orgId) as Row[]
    ).map((r) => ({
      id: String(r.id),
      offerId: r.offer_id ? String(r.offer_id) : undefined,
      buyerOrgId: r.buyer_org_id ? String(r.buyer_org_id) : undefined,
      amountMicro: String(r.amount_micro),
      txHash: r.tx_hash ? String(r.tx_hash) : undefined,
      state: String(r.state),
      createdAt: String(r.created_at),
    }));
  },

  getOrg(orgId: string): OrgRow | undefined {
    const r = db.prepare("SELECT * FROM orgs WHERE id = ?").get(orgId) as Row | undefined;
    return r ? rowToOrg(r) : undefined;
  },

  findOrgByGuardianKey(key: string): OrgRow | undefined {
    const hashed = lookupHash(key);
    let r = db.prepare("SELECT * FROM orgs WHERE guardian_key = ?").get(hashed) as Row | undefined;
    if (!r) {
      r = db.prepare("SELECT * FROM orgs WHERE guardian_key = ?").get(key) as Row | undefined;
      if (r && !isHashedSecret(String(r.guardian_key))) {
        db.prepare("UPDATE orgs SET guardian_key = ? WHERE id = ?").run(hashed, r.id);
      }
    }
    return r ? rowToOrg(r) : undefined;
  },

  setOrgStatus(orgId: string, status: OrgStatus): void {
    db.prepare("UPDATE orgs SET status = ? WHERE id = ?").run(status, orgId);
  },

  // ---------------------------------------------------------------- agents
  createAgent(
    orgId: string,
    name: string,
    budgetId?: string,
    keyTtlHours: number | null = null,
  ): { agentId: string; apiKey: string } {
    const agentId = id("agt");
    const apiKey = `pv_agent_${randomBytes(12).toString("hex")}`;
    const apiKeyHash = hashSecret(apiKey);
    const tx = db.transaction(() => {
      db.prepare(
        "INSERT INTO agents (id, org_id, name, status, api_key, budget_id) VALUES (?, ?, ?, 'active', ?, ?)",
      ).run(agentId, orgId, name, apiKeyHash, budgetId ?? null);
      db.prepare(
        "INSERT INTO accounts (id, org_id, kind, agent_id, balance_micro) VALUES (?, ?, 'agent_available', ?, '0')",
      ).run(`agent:${agentId}:available`, orgId, agentId);
      db.prepare(
        "INSERT INTO accounts (id, org_id, kind, agent_id, balance_micro) VALUES (?, ?, 'agent_held', ?, '0')",
      ).run(`agent:${agentId}:held`, orgId, agentId);
      this.setAgentKeyMetadata(agentId, apiKey, keyTtlHours);
    });
    tx();
    return { agentId, apiKey };
  },

  getAgentAnyOrg(agentId: string): AgentRow | undefined {
    const r = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId) as Row | undefined;
    return r ? rowToAgent(r) : undefined;
  },

  getAgentByKey(apiKey: string): AgentRow | undefined {
    if (!agentApiKeyIsLive(apiKey)) return undefined;
    const hashed = lookupHash(apiKey);
    let r = db.prepare("SELECT * FROM agents WHERE api_key = ?").get(hashed) as Row | undefined;
    if (!r) {
      r = db.prepare("SELECT * FROM agents WHERE api_key = ?").get(apiKey) as Row | undefined;
      if (r && !isHashedSecret(String(r.api_key))) {
        db.prepare("UPDATE agents SET api_key = ? WHERE id = ?").run(hashed, r.id);
      }
    }
    if (r?.api_key_expires_at) {
      const expires = new Date(String(r.api_key_expires_at)).getTime();
      if (!Number.isFinite(expires) || expires <= Date.now()) return undefined;
    }
    return r ? rowToAgent(r) : undefined;
  },

  /** Resolve a live session token to agent + scopes (for scope enforcement). */
  getSessionByToken(
    token: string,
    workspaceId?: string,
  ):
    | { agent: AgentRow; scopes: string[]; sessionId: string; x402BudgetMicro?: MicroUsdc }
    | undefined {
    if (!token.startsWith("pv_sess_")) return undefined;
    const hashed = lookupHash(token);
    let r = db
      .prepare(
        `SELECT a.*, s.scopes_json AS scopes_json, s.id AS session_id, s.x402_budget_micro AS x402_budget_micro
         FROM session_keys s
         JOIN agents a ON a.id = s.agent_id
         WHERE s.token = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
      )
      .get(hashed, nowIso()) as (Row & { scopes_json?: string }) | undefined;
    if (!r) {
      r = db
        .prepare(
          `SELECT a.*, s.scopes_json AS scopes_json, s.id AS session_id, s.x402_budget_micro AS x402_budget_micro
           FROM session_keys s
           JOIN agents a ON a.id = s.agent_id
           WHERE s.token = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
        )
        .get(token, nowIso()) as (Row & { scopes_json?: string }) | undefined;
      if (r) {
        db.prepare("UPDATE session_keys SET token = ? WHERE token = ? AND revoked_at IS NULL").run(
          hashed,
          token,
        );
      }
    }
    if (!r) return undefined;
    // A wallet key may grant several immutable card connections. The parent
    // must remain live; a selector can only choose an explicitly granted wallet.
    const grants = db
      .prepare(
        "SELECT workspace_id,session_id FROM abi_key_wallet_grants WHERE parent_session_id=?",
      )
      .all(r.session_id) as Row[];
    if (grants.length) {
      const grant = workspaceId
        ? grants.find((g) => g.workspace_id === workspaceId)
        : grants.find((g) => g.session_id === r!.session_id);
      if (!grant) return undefined;
      r = db
        .prepare(
          `SELECT a.*,s.scopes_json,s.id AS session_id,s.x402_budget_micro FROM session_keys s JOIN agents a ON a.id=s.agent_id WHERE s.id=? AND s.revoked_at IS NULL AND s.expires_at>?`,
        )
        .get(grant.session_id, nowIso()) as Row | undefined;
      if (!r) return undefined;
    }
    // Fail CLOSED. This previously defaulted an empty or unparseable scope list
    // back to ["read","pay","escrow"] — so a session key created with no scopes
    // silently received full money authority. A key that grants nothing is a
    // configuration mistake; a key that grants everything by accident is a
    // breach. Callers surface the empty list as INSUFFICIENT_SCOPE.
    let scopes: string[] = [];
    try {
      const parsed = JSON.parse(String(r.scopes_json ?? "[]"));
      if (Array.isArray(parsed)) {
        scopes = parsed.filter((s): s is string => typeof s === "string");
      }
    } catch {
      scopes = [];
    }
    // Fail closed on the budget too: a value that cannot be read is a budget
    // of zero, never "no budget".
    let x402BudgetMicro: MicroUsdc | undefined;
    if (r.x402_budget_micro !== null && r.x402_budget_micro !== undefined) {
      try {
        x402BudgetMicro = parseMicroColumn(r.x402_budget_micro);
      } catch {
        x402BudgetMicro = 0n;
      }
    }
    return {
      agent: rowToAgent(r),
      scopes,
      sessionId: String(r.session_id),
      ...(x402BudgetMicro !== undefined && { x402BudgetMicro }),
    };
  },

  /**
   * pay_api spend counted against one session key's x402 budget.
   *
   * Counts every attempt that is not known to have failed — settled at what
   * was charged, everything else (pending, broadcast, needs_review) at the full
   * authorized amount. An outcome nobody knows yet stays counted, so a budget
   * can never be spent twice while a payment is uncertain.
   */
  /**
   * A session key's x402 budget by id, or undefined when it has none.
   * An unreadable stored value reads as zero (fail closed).
   */
  sessionX402BudgetMicro(sessionId: string): MicroUsdc | undefined {
    const r = db
      .prepare("SELECT x402_budget_micro FROM session_keys WHERE id = ?")
      .get(sessionId) as Row | undefined;
    if (!r || r.x402_budget_micro === null || r.x402_budget_micro === undefined) return undefined;
    try {
      return parseMicroColumn(r.x402_budget_micro);
    } catch {
      return 0n;
    }
  },

  sessionX402SpentMicro(sessionId: string): MicroUsdc {
    const rows = db
      .prepare(
        "SELECT state, COALESCE(signed_max_micro, amount_micro) AS amount_micro, charged_micro FROM settlement_attempts WHERE session_id = ? AND tool = 'pay_api' AND state != 'failed'",
      )
      .all(sessionId) as Row[];
    return rows.reduce(
      (acc, r) =>
        acc +
        parseMicroColumn(
          r.state === "settled" && r.charged_micro != null ? r.charged_micro : r.amount_micro,
        ),
      0n,
    );
  },

  /** Resolve a live (non-expired, non-revoked) session key to its agent. */
  getAgentBySessionToken(token: string): AgentRow | undefined {
    return this.getSessionByToken(token)?.agent;
  },

  listAgents(orgId: string): AgentRow[] {
    return (db.prepare("SELECT * FROM agents WHERE org_id = ?").all(orgId) as Row[]).map(
      rowToAgent,
    );
  },

  /**
   * Issue a fresh API key for an agent, invalidating the old one immediately.
   * Use when a key may have leaked — the agent keeps its identity, balance and
   * history, but anything holding the old key is locked out at once.
   */
  setAgentKeyMetadata(agentId: string, apiKey: string, ttlHours: number | null): void {
    if (ttlHours !== null && (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 24 * 365)) {
      throw new Error("Key expiration must be between 1 hour and 365 days");
    }
    const expiresAt =
      ttlHours === null ? null : new Date(Date.now() + ttlHours * 3600_000).toISOString();
    db.prepare("UPDATE agents SET api_key_expires_at = ?, api_key_hint = ? WHERE id = ?").run(
      expiresAt,
      `pv_agent_…${apiKey.slice(-4)}`,
      agentId,
    );
  },

  rotateAgentKey(agentId: string, keyTtlHours: number | null = 24 * 90): string {
    const apiKey = `pv_agent_${randomBytes(12).toString("hex")}`;
    db.transaction(() => {
      db.prepare("UPDATE agents SET api_key = ? WHERE id = ?").run(hashSecret(apiKey), agentId);
      this.setAgentKeyMetadata(agentId, apiKey, keyTtlHours);
    })();
    return apiKey;
  },

  /**
   * Kill the long-lived API key without issuing a replacement (O11 revoke-all
   * for the single-key model). Session keys are revoked separately.
   */
  revokeAgentKey(agentId: string): void {
    const dead = `revoked_${agentId}_${randomBytes(8).toString("hex")}`;
    db.prepare("UPDATE agents SET api_key = ? WHERE id = ?").run(dead, agentId);
  },

  renameAgent(agentId: string, name: string): void {
    db.prepare("UPDATE agents SET name = ? WHERE id = ?").run(name, agentId);
  },

  setAgentStatus(agentId: string, status: AgentStatus): void {
    const tx = db.transaction(() => {
      db.prepare("UPDATE agents SET status = ? WHERE id = ?").run(status, agentId);
      if (status === "frozen" || status === "archived") {
        db.prepare(
          "UPDATE session_keys SET revoked_at = COALESCE(revoked_at, ?) WHERE agent_id = ? AND revoked_at IS NULL",
        ).run(nowIso(), agentId);
      }
    });
    tx();
  },

  getVaultAddress(orgId: string): string | undefined {
    const r = db.prepare("SELECT address FROM vaults WHERE org_id = ?").get(orgId) as
      Row | undefined;
    return r?.address || undefined;
  },

  setVaultAddress(orgId: string, address: `0x${string}`): void {
    db.prepare("UPDATE vaults SET address = ? WHERE org_id = ?").run(address, orgId);
  },

  /** Dev-custody signing key. Never expose via any HTTP surface. */
  /**
   * Decrypt and return an org's signing key.
   *
   * Callers must treat the result as live secret material: never log it, never
   * put it in an error message, never return it over HTTP. The only legitimate
   * consumers are the custody provider and the chain transfer rail.
   */
  getVaultPrivateKey(orgId: string): `0x${string}` | undefined {
    const r = db.prepare("SELECT private_key FROM vaults WHERE org_id = ?").get(orgId) as
      Row | undefined;
    if (!r?.private_key) return undefined;
    return decryptSecret(String(r.private_key), orgId) as `0x${string}`;
  },

  hasLocalVaultKey(orgId: string): boolean {
    const r = db.prepare("SELECT private_key FROM vaults WHERE org_id = ?").get(orgId) as
      { private_key: string | null } | undefined;
    return Boolean(r?.private_key);
  },

  // -------------------------------------------------------------- accounts
  getAccountMap(orgId: string): Map<string, LedgerAccount> {
    const rows = db.prepare("SELECT * FROM accounts WHERE org_id = ?").all(orgId) as Row[];
    return new Map(rows.map((r) => [r.id as string, rowToAccount(r)]));
  },

  createAccount(account: LedgerAccount): void {
    db.prepare(
      "INSERT INTO accounts (id, org_id, kind, agent_id, balance_micro) VALUES (?, ?, ?, ?, ?)",
    ).run(
      account.id,
      account.orgId,
      account.kind,
      account.agentId ?? null,
      account.balanceMicro.toString(),
    );
  },

  /**
   * Validate + apply journal entries atomically. Uses the ledger package's
   * applyJournal for balance/zero-sum validation, then persists changed
   * balances and journal rows in one SQLite transaction. Optionally creates
   * new accounts (e.g. per-escrow accounts) inside the same transaction so a
   * failed validation leaves no orphans.
   */
  applyEntries(
    orgId: string,
    entries: JournalEntry[],
    opts: { createAccounts?: LedgerAccount[] } = {},
  ): void {
    const tx = db.transaction(() => {
      for (const account of opts.createAccounts ?? []) {
        this.createAccount(account);
      }
      let map = this.getAccountMap(orgId);
      for (const entry of entries) {
        map = applyJournal(map, entry); // throws LedgerError on violation
        db.prepare(
          "INSERT INTO journals (id, org_id, intent_id, memo, lines_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          entry.id,
          orgId,
          entry.intentId ?? null,
          entry.memo,
          JSON.stringify(entry.lines, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
          entry.createdAt,
        );
      }
      const update = db.prepare("UPDATE accounts SET balance_micro = ? WHERE id = ?");
      for (const account of map.values()) {
        update.run(account.balanceMicro.toString(), account.id);
      }
    });
    tx();
  },

  // ---------------------------------------------------------------- policy
  getPolicyTemplate(orgId: string): PolicyRulesTemplate {
    const r = db.prepare("SELECT rules_json FROM policies WHERE org_id = ?").get(orgId) as
      Row | undefined;
    if (!r) return templateSoloSwarm();
    // Monthly always follows daily (30 ×). Rows saved before that rule carry a
    // fixed template monthly (e.g. $500) that must not cap a raised daily max.
    return withDerivedMonthlyMax(
      JSON.parse(r.rules_json, (_k, v) =>
        typeof v === "string" && v.startsWith("bigint:") ? BigInt(v.slice(7)) : v,
      ) as PolicyRulesTemplate,
    );
  },

  setPolicyTemplate(orgId: string, template: PolicyRulesTemplate, note?: string): string {
    const version = `v${Date.now()}`;
    const rulesJson = JSON.stringify(withDerivedMonthlyMax(template), (_k, v) =>
      typeof v === "bigint" ? `bigint:${v}` : v,
    );
    const tx = db.transaction(() => {
      db.prepare("INSERT OR REPLACE INTO policies (org_id, rules_json) VALUES (?, ?)").run(
        orgId,
        rulesJson,
      );
      db.prepare(
        "INSERT INTO policy_versions (id, org_id, version, rules_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id("polver"), orgId, version, rulesJson, note ?? null, nowIso());
    });
    tx();
    notifyPolicyChange(orgId);
    return version;
  },

  /** Active policy pin used by handleIntent — latest version row, else demo-v0. */
  getPolicyVersion(orgId: string): string {
    const r = db
      .prepare(
        "SELECT version FROM policy_versions WHERE org_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(orgId) as Row | undefined;
    return (r?.version as string | undefined) ?? "demo-v0";
  },

  listPolicyVersions(orgId: string, limit = 20): PolicyVersionRow[] {
    return (
      db
        .prepare("SELECT * FROM policy_versions WHERE org_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      version: r.version as string,
      rules: JSON.parse(r.rules_json as string, (_k, v) =>
        typeof v === "string" && v.startsWith("bigint:") ? BigInt(v.slice(7)) : v,
      ) as PolicyRulesTemplate,
      createdAt: r.created_at as string,
      note: (r.note as string | null) ?? undefined,
    }));
  },

  setAgentProfile(agentId: string, profile: Record<string, unknown>): void {
    db.prepare("UPDATE agents SET profile_json = ? WHERE id = ?").run(
      JSON.stringify(profile),
      agentId,
    );
  },

  setOrgSettings(orgId: string, settings: OrgSettings): void {
    db.prepare("UPDATE orgs SET settings_json = ? WHERE id = ?").run(
      JSON.stringify(settings),
      orgId,
    );
  },

  setOrgName(orgId: string, name: string): void {
    db.prepare("UPDATE orgs SET name = ? WHERE id = ?").run(name, orgId);
  },

  setOrgProfile(orgId: string, name: string, settings: OrgSettings): void {
    db.transaction(() => {
      this.setOrgSettings(orgId, settings);
      this.setOrgName(orgId, name);
    })();
  },

  upsertMerchant(input: {
    orgId: string;
    key: string;
    label?: string;
    category?: string;
    meta?: Record<string, unknown>;
  }): MerchantRecord {
    const key = input.key.trim().toLowerCase();
    const existing = db
      .prepare("SELECT * FROM merchants WHERE org_id = ? AND key = ?")
      .get(input.orgId, key) as Row | undefined;
    if (existing) {
      const label = input.label ?? existing.label ?? undefined;
      const category = input.category ?? existing.category ?? undefined;
      const meta =
        input.meta ??
        (existing.meta_json
          ? (JSON.parse(existing.meta_json as string) as Record<string, unknown>)
          : undefined);
      db.prepare("UPDATE merchants SET label = ?, category = ?, meta_json = ? WHERE id = ?").run(
        label ?? null,
        category ?? null,
        meta ? JSON.stringify(meta) : null,
        existing.id,
      );
      return {
        id: existing.id as string,
        orgId: input.orgId,
        key,
        label,
        category,
        meta,
      };
    }
    const row: MerchantRecord = {
      id: id("mer"),
      orgId: input.orgId,
      key,
      label: input.label,
      category: input.category,
      meta: input.meta,
    };
    db.prepare(
      "INSERT INTO merchants (id, org_id, key, label, category, meta_json) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      row.id,
      row.orgId,
      row.key,
      row.label ?? null,
      row.category ?? null,
      row.meta ? JSON.stringify(row.meta) : null,
    );
    return row;
  },

  listMerchants(orgId: string): MerchantRecord[] {
    return (
      db.prepare("SELECT * FROM merchants WHERE org_id = ? ORDER BY key").all(orgId) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      key: r.key as string,
      label: (r.label as string | null) ?? undefined,
      category: (r.category as string | null) ?? undefined,
      meta: r.meta_json
        ? (JSON.parse(r.meta_json as string) as Record<string, unknown>)
        : undefined,
    }));
  },

  deleteMerchant(orgId: string, merchantIdOrKey: string): boolean {
    const row = db
      .prepare("SELECT key FROM merchants WHERE org_id = ? AND (id = ? OR key = ?)")
      .get(orgId, merchantIdOrKey, merchantIdOrKey.toLowerCase()) as Row | undefined;
    const info = db
      .prepare("DELETE FROM merchants WHERE org_id = ? AND (id = ? OR key = ?)")
      .run(orgId, merchantIdOrKey, merchantIdOrKey.toLowerCase());
    if (info.changes > 0 && row?.key) {
      db.prepare("DELETE FROM known_counterparties WHERE org_id = ? AND value = ?").run(
        orgId,
        String(row.key).toLowerCase(),
      );
    }
    return info.changes > 0;
  },

  // -------------------------------------------------------------- treasury
  listAssets(orgId: string): AssetRecord[] {
    const priority: Record<string, number> = {
      asset_usdc: 0,
      asset_usdt: 1,
      asset_eurc: 2,
      asset_eth: 3,
      asset_btc: 4,
      asset_sol: 5,
      asset_dai: 6,
    };
    // On a testnet deployment, platform assets pinned to a mainnet (USDT and
    // DAI on Ethereum) cannot be read or moved; hide them unless the org has
    // already recorded a balance, so no user data disappears.
    const onTestnet = ACTIVE_CHAIN_ID === "base-sepolia";
    const recorded = new Set(
      (
        db
          .prepare(
            "SELECT asset_id FROM org_asset_balances WHERE org_id = ? AND balance_micro != '0'",
          )
          .all(orgId) as Row[]
      ).map((r) => String(r.asset_id)),
    );
    return (
      db.prepare("SELECT * FROM assets WHERE org_id IS NULL OR org_id = ?").all(orgId) as Row[]
    )
      .filter(
        (r) =>
          !(
            onTestnet &&
            r.org_id == null &&
            MAINNET_EVM_CHAINS.has(String(r.chain)) &&
            !recorded.has(String(r.id))
          ),
      )
      .map((r) => ({
        id: r.id as string,
        symbol: r.symbol as string,
        decimals: r.decimals as number,
        chain: r.chain as string,
        contract: (r.contract as string | null) ?? null,
        orgId: (r.org_id as string | null) ?? undefined,
      }))
      .sort(
        (a, b) =>
          (priority[a.id] ?? 50) - (priority[b.id] ?? 50) || a.symbol.localeCompare(b.symbol),
      );
  },

  getAsset(assetId: string): AssetRecord | undefined {
    const r = db.prepare("SELECT * FROM assets WHERE id = ?").get(assetId) as Row | undefined;
    if (!r) return undefined;
    return {
      id: r.id as string,
      symbol: r.symbol as string,
      decimals: r.decimals as number,
      chain: r.chain as string,
      contract: (r.contract as string | null) ?? null,
      orgId: (r.org_id as string | null) ?? undefined,
    };
  },

  getOrgAssetBalance(orgId: string, assetId: string): bigint {
    if (assetId === "asset_usdc" || !assetId) {
      return this.getAccountMap(orgId).get(`org:${orgId}:available`)?.balanceMicro ?? 0n;
    }
    const r = db
      .prepare("SELECT balance_micro FROM org_asset_balances WHERE org_id = ? AND asset_id = ?")
      .get(orgId, assetId) as Row | undefined;
    return r ? BigInt(r.balance_micro as string) : 0n;
  },

  setOrgAssetBalance(orgId: string, assetId: string, balanceMicro: bigint): void {
    db.prepare(
      `INSERT INTO org_asset_balances (org_id, asset_id, balance_micro) VALUES (?, ?, ?)
       ON CONFLICT(org_id, asset_id) DO UPDATE SET balance_micro = excluded.balance_micro`,
    ).run(orgId, assetId, balanceMicro.toString());
  },

  creditOrgAsset(orgId: string, assetId: string, deltaMicro: bigint): bigint {
    const next = this.getOrgAssetBalance(orgId, assetId) + deltaMicro;
    if (next < 0n) throw new Error("insufficient asset balance");
    this.setOrgAssetBalance(orgId, assetId, next);
    return next;
  },

  addVaultAssetEvent(input: {
    orgId: string;
    assetId: string;
    kind: "in" | "out";
    amountMicro: bigint;
    memo?: string;
    counterparty?: string;
  }): { id: string; at: string } {
    const row = {
      id: id("vae"),
      at: nowIso(),
    };
    db.prepare(
      `INSERT INTO vault_asset_events (id, org_id, asset_id, kind, amount_micro, memo, counterparty, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      input.orgId,
      input.assetId,
      input.kind,
      input.amountMicro.toString(),
      input.memo ?? null,
      input.counterparty ?? null,
      row.at,
    );
    bumpRevision();
    return row;
  },

  listVaultAssetEvents(
    orgId: string,
    limit = 80,
  ): {
    id: string;
    orgId: string;
    assetId: string;
    kind: "in" | "out";
    amountMicro: string;
    memo?: string;
    counterparty?: string;
    at: string;
  }[] {
    return (
      db
        .prepare("SELECT * FROM vault_asset_events WHERE org_id = ? ORDER BY at DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      assetId: r.asset_id as string,
      kind: r.kind as "in" | "out",
      amountMicro: r.amount_micro as string,
      memo: (r.memo as string | null) ?? undefined,
      counterparty: (r.counterparty as string | null) ?? undefined,
      at: r.at as string,
    }));
  },

  listOrgAssetHoldings(orgId: string): { asset: AssetRecord; balanceMicro: bigint }[] {
    return this.listAssets(orgId).map((asset) => ({
      asset,
      balanceMicro: this.getOrgAssetBalance(orgId, asset.id),
    }));
  },

  createDepartment(orgId: string, name: string): DepartmentRow {
    const row: DepartmentRow = {
      id: id("dept"),
      orgId,
      name,
      status: "active",
      createdAt: nowIso(),
    };
    const tx = db.transaction(() => {
      db.prepare(
        "INSERT INTO departments (id, org_id, name, status, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(row.id, orgId, name, row.status, row.createdAt);
      this.createAccount({
        id: `dept:${row.id}:available`,
        orgId,
        kind: "dept_available",
        balanceMicro: 0n,
      });
      this.createAccount({
        id: `dept:${row.id}:held`,
        orgId,
        kind: "dept_held",
        balanceMicro: 0n,
      });
    });
    tx();
    bumpRevision();
    return row;
  },

  listDepartments(orgId: string): DepartmentRow[] {
    return (
      db
        .prepare("SELECT * FROM departments WHERE org_id = ? ORDER BY created_at")
        .all(orgId) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      name: r.name as string,
      status: r.status as DepartmentRow["status"],
      createdAt: r.created_at as string,
    }));
  },

  getDepartmentAnyOrg(deptId: string): DepartmentRow | undefined {
    const r = db.prepare("SELECT * FROM departments WHERE id = ?").get(deptId) as Row | undefined;
    if (!r) return undefined;
    return {
      id: r.id as string,
      orgId: r.org_id as string,
      name: r.name as string,
      status: r.status as DepartmentRow["status"],
      createdAt: r.created_at as string,
    };
  },

  createSharedWallet(orgId: string, name: string, memberAgentIds: string[] = []): SharedWalletRow {
    const rowId = id("shw");
    const createdAt = nowIso();
    const tx = db.transaction(() => {
      db.prepare(
        "INSERT INTO shared_wallets (id, org_id, name, status, created_at) VALUES (?, ?, ?, 'active', ?)",
      ).run(rowId, orgId, name, createdAt);
      this.createAccount({
        id: `shared:${rowId}:available`,
        orgId,
        kind: "shared_available",
        balanceMicro: 0n,
      });
      this.createAccount({
        id: `shared:${rowId}:held`,
        orgId,
        kind: "shared_held",
        balanceMicro: 0n,
      });
      const insert = db.prepare(
        "INSERT INTO shared_wallet_members (wallet_id, agent_id, can_spend) VALUES (?, ?, 1)",
      );
      for (const agentId of memberAgentIds) {
        insert.run(rowId, agentId);
      }
    });
    tx();
    bumpRevision();
    return {
      id: rowId,
      orgId,
      name,
      status: "active",
      createdAt,
      memberAgentIds: [...memberAgentIds],
    };
  },

  listSharedWallets(orgId: string): SharedWalletRow[] {
    const wallets = db
      .prepare("SELECT * FROM shared_wallets WHERE org_id = ? ORDER BY created_at")
      .all(orgId) as Row[];
    return wallets.map((r) => {
      const members = (
        db
          .prepare("SELECT agent_id FROM shared_wallet_members WHERE wallet_id = ?")
          .all(r.id) as Row[]
      ).map((m) => m.agent_id as string);
      return {
        id: r.id as string,
        orgId: r.org_id as string,
        name: r.name as string,
        status: r.status as SharedWalletRow["status"],
        createdAt: r.created_at as string,
        memberAgentIds: members,
      };
    });
  },

  getSharedWalletAnyOrg(walletId: string): SharedWalletRow | undefined {
    const r = db.prepare("SELECT * FROM shared_wallets WHERE id = ?").get(walletId) as
      Row | undefined;
    if (!r) return undefined;
    const members = (
      db
        .prepare("SELECT agent_id FROM shared_wallet_members WHERE wallet_id = ?")
        .all(walletId) as Row[]
    ).map((m) => m.agent_id as string);
    return {
      id: r.id as string,
      orgId: r.org_id as string,
      name: r.name as string,
      status: r.status as SharedWalletRow["status"],
      createdAt: r.created_at as string,
      memberAgentIds: members,
    };
  },

  setSharedWalletMembers(walletId: string, agentIds: string[]): void {
    const tx = db.transaction(() => {
      db.prepare("DELETE FROM shared_wallet_members WHERE wallet_id = ?").run(walletId);
      const insert = db.prepare(
        "INSERT INTO shared_wallet_members (wallet_id, agent_id, can_spend) VALUES (?, ?, 1)",
      );
      for (const agentId of agentIds) insert.run(walletId, agentId);
    });
    tx();
    bumpRevision();
  },

  createTreasuryMove(row: Omit<TreasuryMoveRow, "votes"> & { votes?: string[] }): TreasuryMoveRow {
    const full: TreasuryMoveRow = { ...row, votes: row.votes ?? [] };
    db.prepare(
      `INSERT INTO treasury_moves
        (id, org_id, from_scope, from_id, to_scope, to_id, amount_micro, asset_id, memo, status, votes_json, created_at, resolved_at, resolved_by, kind, destination)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      full.id,
      full.orgId,
      full.fromScope,
      full.fromId,
      full.toScope,
      full.toId,
      full.amountMicro.toString(),
      full.assetId,
      full.memo ?? null,
      full.status,
      JSON.stringify(full.votes),
      full.createdAt,
      full.resolvedAt ?? null,
      full.resolvedBy ?? null,
      full.kind ?? "move",
      full.destination ?? null,
    );
    bumpRevision();
    return { ...full, kind: full.kind ?? "move" };
  },

  /**
   * Atomically take a pending treasury move for execution. Returns false when
   * another resolve already took it, so two approvals racing on the same
   * parked withdrawal can never both send money.
   */
  claimPendingTreasuryMove(moveId: string, votes: string[], resolvedBy: string): boolean {
    const info = db
      .prepare(
        "UPDATE treasury_moves SET status = 'executed', votes_json = ?, resolved_at = ?, resolved_by = ? WHERE id = ? AND status = 'pending'",
      )
      .run(JSON.stringify(votes), nowIso(), resolvedBy, moveId);
    if (info.changes > 0) bumpRevision();
    return info.changes > 0;
  },

  getTreasuryMoveAnyOrg(moveId: string): TreasuryMoveRow | undefined {
    const r = db.prepare("SELECT * FROM treasury_moves WHERE id = ?").get(moveId) as
      Row | undefined;
    return r ? rowToTreasuryMove(r) : undefined;
  },

  listTreasuryMoves(orgId: string, status?: string): TreasuryMoveRow[] {
    const rows = status
      ? (db
          .prepare(
            "SELECT * FROM treasury_moves WHERE org_id = ? AND status = ? ORDER BY created_at DESC",
          )
          .all(orgId, status) as Row[])
      : (db
          .prepare(
            "SELECT * FROM treasury_moves WHERE org_id = ? ORDER BY created_at DESC LIMIT 100",
          )
          .all(orgId) as Row[]);
    return rows.map(rowToTreasuryMove);
  },

  updateTreasuryMove(
    moveId: string,
    patch: Partial<Pick<TreasuryMoveRow, "status" | "votes" | "resolvedAt" | "resolvedBy">>,
  ): void {
    const cur = this.getTreasuryMoveAnyOrg(moveId);
    if (!cur) return;
    const next = { ...cur, ...patch };
    db.prepare(
      "UPDATE treasury_moves SET status = ?, votes_json = ?, resolved_at = ?, resolved_by = ? WHERE id = ?",
    ).run(
      next.status,
      JSON.stringify(next.votes),
      next.resolvedAt ?? null,
      next.resolvedBy ?? null,
      moveId,
    );
    bumpRevision();
  },

  addRecoveryEvent(input: {
    orgId: string;
    kind: string;
    targetId?: string;
    note?: string;
    meta?: Record<string, unknown>;
  }): RecoveryEventRow {
    const row: RecoveryEventRow = {
      id: id("rcv"),
      orgId: input.orgId,
      kind: input.kind,
      targetId: input.targetId,
      note: input.note,
      meta: input.meta,
      at: nowIso(),
    };
    db.prepare(
      "INSERT INTO recovery_events (id, org_id, kind, target_id, note, meta_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      row.id,
      row.orgId,
      row.kind,
      row.targetId ?? null,
      row.note ?? null,
      row.meta ? JSON.stringify(row.meta) : null,
      row.at,
    );
    bumpRevision();
    return row;
  },

  listRecoveryEvents(orgId: string, limit = 50): RecoveryEventRow[] {
    return (
      db
        .prepare("SELECT * FROM recovery_events WHERE org_id = ? ORDER BY at DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      kind: r.kind as string,
      targetId: (r.target_id as string | null) ?? undefined,
      note: (r.note as string | null) ?? undefined,
      meta: r.meta_json
        ? (JSON.parse(r.meta_json as string) as Record<string, unknown>)
        : undefined,
      at: r.at as string,
    }));
  },

  hasOnchainDeposit(orgId: string, txHash: string, logIndex: number): boolean {
    const r = db
      .prepare("SELECT id FROM onchain_deposits WHERE org_id = ? AND tx_hash = ? AND log_index = ?")
      .get(orgId, txHash.toLowerCase(), logIndex);
    return Boolean(r);
  },

  listOnchainDeposits(
    orgId: string,
    limit = 40,
  ): {
    id: string;
    orgId: string;
    chain: string;
    txHash: string;
    logIndex: number;
    blockNumber: string;
    from: string;
    to: string;
    amountMicro: string;
    assetId: string;
    creditedAt: string;
  }[] {
    return (
      db
        .prepare(
          "SELECT * FROM onchain_deposits WHERE org_id = ? ORDER BY credited_at DESC LIMIT ?",
        )
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      chain: r.chain as string,
      txHash: r.tx_hash as string,
      logIndex: r.log_index as number,
      blockNumber: r.block_number as string,
      from: r.from_addr as string,
      to: r.to_addr as string,
      amountMicro: r.amount_micro as string,
      assetId: r.asset_id as string,
      creditedAt: r.credited_at as string,
    }));
  },

  /**
   * Idempotently credit a detected on-chain USDC Transfer into org_available.
   * Returns null if already credited.
   */
  /** Re-apply the idempotent asset fixes (startup runs them; tests call this). */
  runAssetMigrations(): void {
    runAssetMigrations();
  },

  /** Highest block already scanned for USDC Transfer-ins to this vault, if any. */
  getOnchainScanCursor(orgId: string, chain: string, vaultAddress: string): bigint | undefined {
    const r = db
      .prepare(
        "SELECT last_block FROM onchain_scan_cursors WHERE org_id = ? AND chain = ? AND vault_address = ?",
      )
      .get(orgId, chain, vaultAddress.toLowerCase()) as Row | undefined;
    if (!r) return undefined;
    const v = String(r.last_block);
    return /^\d+$/.test(v) ? BigInt(v) : undefined;
  },

  /** Advance (never rewind) the scan cursor. */
  setOnchainScanCursor(orgId: string, chain: string, vaultAddress: string, block: bigint): void {
    const prev = this.getOnchainScanCursor(orgId, chain, vaultAddress);
    if (prev !== undefined && prev >= block) return;
    db.prepare(
      `INSERT INTO onchain_scan_cursors (org_id, chain, vault_address, last_block, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(org_id, chain, vault_address) DO UPDATE SET last_block = excluded.last_block, updated_at = excluded.updated_at`,
    ).run(orgId, chain, vaultAddress.toLowerCase(), block.toString(), nowIso());
  },

  creditOnchainUsdcDeposit(input: {
    orgId: string;
    chain: string;
    txHash: string;
    logIndex: number;
    blockNumber: string;
    from: string;
    to: string;
    amountMicro: bigint;
  }): { credited: boolean; id: string; amountMicro: bigint } {
    const txHash = input.txHash.toLowerCase();
    if (this.hasOnchainDeposit(input.orgId, txHash, input.logIndex)) {
      const existing = db
        .prepare(
          "SELECT id, amount_micro FROM onchain_deposits WHERE org_id = ? AND tx_hash = ? AND log_index = ?",
        )
        .get(input.orgId, txHash, input.logIndex) as Row;
      return {
        credited: false,
        id: existing.id as string,
        amountMicro: BigInt(existing.amount_micro as string),
      };
    }
    if (input.amountMicro <= 0n) {
      throw new Error("amount must be positive");
    }
    const depId = id("odep");
    const stamp = nowIso();
    const externalId = `org:${input.orgId}:external`;
    const orgAvail = `org:${input.orgId}:available`;
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO onchain_deposits
          (id, org_id, chain, tx_hash, log_index, block_number, from_addr, to_addr, amount_micro, asset_id, credited_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'asset_usdc', ?)`,
      ).run(
        depId,
        input.orgId,
        input.chain,
        txHash,
        input.logIndex,
        input.blockNumber,
        input.from.toLowerCase(),
        input.to.toLowerCase(),
        input.amountMicro.toString(),
        stamp,
      );
      this.applyEntries(input.orgId, [
        {
          id: id("j"),
          orgId: input.orgId,
          memo: `onchain_deposit:${txHash}:${input.logIndex}`,
          createdAt: stamp,
          lines: [
            { accountId: externalId, deltaMicro: -input.amountMicro },
            { accountId: orgAvail, deltaMicro: input.amountMicro },
          ],
        },
      ]);
    });
    tx();
    bumpRevision();
    return { credited: true, id: depId, amountMicro: input.amountMicro };
  },

  /** Rotate org custody keypair — old address recorded in recovery_events.meta. */
  /**
   * Retire the current vault key and issue a new one.
   *
   * The previous key is **archived, not discarded**. It used to be overwritten
   * in place with the note "Old key is discarded from the store" — so a single
   * click in the Recovery tab permanently destroyed access to every USDC and
   * ETH still held at the old address. Callers must check the on-chain balance
   * before invoking this; the archive is the second line of defence.
   */
  rotateVaultKey(
    orgId: string,
    reason = "guardian_rotation",
  ): { address: `0x${string}`; previousAddress?: string; archivedKeyId?: string } {
    const previousAddress = this.getVaultAddress(orgId);
    const previousKey = this.getVaultPrivateKey(orgId);
    const privateKey = generatePrivateKey();
    const address = privateKeyToAccount(privateKey).address;
    const archiveId = previousKey ? id("vkey") : undefined;

    const tx = db.transaction(() => {
      if (previousKey && previousAddress && archiveId) {
        // Archived keys are still live secrets — a retired address may hold
        // funds — so they are encrypted exactly like the active one.
        db.prepare(
          "INSERT INTO vault_key_archive (id, org_id, address, private_key, retired_at, reason) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          archiveId,
          orgId,
          previousAddress,
          encryptSecret(previousKey, orgId),
          nowIso(),
          reason,
        );
      }
      db.prepare("UPDATE vaults SET address = ?, private_key = ? WHERE org_id = ?").run(
        address,
        encryptSecret(privateKey, orgId),
        orgId,
      );
    });
    tx();

    this.addRecoveryEvent({
      orgId,
      kind: "vault_key_rotated",
      note: "Org custody key rotated by guardian; previous key archived",
      meta: { previousAddress, newAddress: address, archivedKeyId: archiveId },
    });
    bumpRevision();
    return { address, previousAddress, archivedKeyId: archiveId };
  },

  // ----------------------------------------------------------------- identity

  createUser(input: {
    email: string;
    name: string;
    passwordHash: string;
  }): UserRow | { conflict: true } {
    const email = input.email.trim().toLowerCase();
    const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (existing) return { conflict: true };
    const row: UserRow = {
      id: id("usr"),
      email,
      name: input.name.trim(),
      createdAt: nowIso(),
    };
    db.prepare(
      "INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.id, row.email, row.name, input.passwordHash, row.createdAt);
    return row;
  },

  getAccountProfile(
    userId: string,
  ): { name: string; email: string; avatarUrl: string | null } | undefined {
    const row = db
      .prepare(
        "SELECT u.name,u.email,p.avatar_data_url FROM users u LEFT JOIN account_profiles p ON p.user_id=u.id WHERE u.id=?",
      )
      .get(userId) as Row | undefined;
    return row
      ? {
          name: String(row.name),
          email: String(row.email),
          avatarUrl: typeof row.avatar_data_url === "string" ? row.avatar_data_url : null,
        }
      : undefined;
  },
  saveAccountProfile(userId: string, name: string, avatarUrl: string | null | undefined): void {
    db.transaction(() => {
      db.prepare("UPDATE users SET name=? WHERE id=?").run(name, userId);
      if (avatarUrl !== undefined)
        db.prepare(
          "INSERT INTO account_profiles(user_id,avatar_data_url) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET avatar_data_url=excluded.avatar_data_url",
        ).run(userId, avatarUrl);
    })();
    bumpRevision();
  },
  changeMembershipRole(
    orgId: string,
    userId: string,
    role: GuardianRoleName,
  ): "ok" | "missing" | "last_owner" {
    return db.transaction(() => {
      const target = this.getMembership(userId, orgId);
      if (!target) return "missing" as const;
      if (target.role === "owner" && role !== "owner" && this.countOwners(orgId) <= 1)
        return "last_owner" as const;
      db.prepare(
        "UPDATE memberships SET role=? WHERE org_id=? AND user_id=? AND revoked_at IS NULL",
      ).run(role, orgId, userId);
      bumpRevision();
      return "ok" as const;
    })();
  },
  getNotificationPreferences(orgId: string): unknown {
    const r = db
      .prepare("SELECT preferences_json FROM notification_settings WHERE org_id=?")
      .get(orgId) as Row | undefined;
    try {
      return r?.preferences_json ? JSON.parse(String(r.preferences_json)) : {};
    } catch {
      return {};
    }
  },
  setNotificationPreferences(orgId: string, value: unknown): void {
    db.prepare(
      "INSERT INTO notification_settings(org_id,email_enabled,updated_at,preferences_json) VALUES(?,1,?,?) ON CONFLICT(org_id) DO UPDATE SET preferences_json=excluded.preferences_json,updated_at=excluded.updated_at",
    ).run(orgId, nowIso(), JSON.stringify(value));
  },
  transitionBalanceAlert(orgId: string, workspaceId: string, below: boolean): boolean {
    return db.transaction(() => {
      const r = db
        .prepare("SELECT below FROM notification_balance_state WHERE org_id=? AND workspace_id=?")
        .get(orgId, workspaceId) as Row | undefined;
      if (r && Boolean(r.below) === below) return false;
      db.prepare(
        "INSERT INTO notification_balance_state(org_id,workspace_id,below) VALUES(?,?,?) ON CONFLICT(org_id,workspace_id) DO UPDATE SET below=excluded.below",
      ).run(orgId, workspaceId, below ? 1 : 0);
      return below;
    })();
  },

  createEmailVerification(userId: string, token: string, ttlMs: number): void {
    db.prepare(
      "INSERT INTO email_verifications (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      id("ev"),
      userId,
      hashSecret(token),
      nowIso(),
      new Date(Date.now() + ttlMs).toISOString(),
    );
  },

  /** Create the account, org or invitation membership, and verification token atomically. */
  createAccountWithOrg(input: {
    email: string;
    name: string;
    orgName?: string;
    passwordHash: string;
    invitationToken?: string;
    verificationToken: string;
    verificationTtlMs: number;
    /** When true, mark the email verified immediately (testnet opt-in path). */
    markEmailVerified?: boolean;
  }):
    | { status: "created"; user: UserRow; orgId: string; role: GuardianRoleName }
    | { status: "conflict" }
    | { status: "invalid_invitation" }
    | { status: "email_mismatch" } {
    try {
      return db.transaction(() => {
        const user = this.createUser(input);
        if ("conflict" in user) return { status: "conflict" } as const;

        let orgId: string;
        let role: GuardianRoleName;
        if (input.invitationToken) {
          const invitation = this.findLiveInvitationByToken(input.invitationToken);
          if (!invitation) throw new Error("SIGNUP_INVALID_INVITATION");
          if (invitation.email !== user.email) throw new Error("SIGNUP_EMAIL_MISMATCH");
          orgId = invitation.orgId;
          role = invitation.role;
          const updated = db
            .prepare(
              "UPDATE invitations SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
            )
            .run(nowIso(), invitation.id, nowIso());
          if (updated.changes !== 1) throw new Error("SIGNUP_INVALID_INVITATION");
        } else {
          const org = this.createOrg(
            input.orgName?.trim() || `${input.name.trim()}'s organization`,
            0n,
          );
          orgId = org.id;
          this.createDefaultWorkspace(orgId);
          role = "owner";
        }
        this.addMembership(user.id, orgId, role);
        if (input.markEmailVerified) {
          db.prepare(
            "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?",
          ).run(nowIso(), user.id);
        } else {
          this.createEmailVerification(user.id, input.verificationToken, input.verificationTtlMs);
        }
        const fresh = this.getUser(user.id) ?? user;
        return { status: "created", user: fresh, orgId, role } as const;
      })();
    } catch (error) {
      if (error instanceof Error && error.message === "SIGNUP_INVALID_INVITATION") {
        return { status: "invalid_invitation" };
      }
      if (error instanceof Error && error.message === "SIGNUP_EMAIL_MISMATCH") {
        return { status: "email_mismatch" };
      }
      throw error;
    }
  },

  /** Add membership and consume an invitation as one atomic operation. */
  acceptInvitationForUser(
    userId: string,
    email: string,
    token: string,
  ):
    | { status: "accepted"; orgId: string; role: GuardianRoleName }
    | { status: "invalid" }
    | { status: "email_mismatch" } {
    return db.transaction(() => {
      const invitation = this.findLiveInvitationByToken(token);
      if (!invitation) return { status: "invalid" } as const;
      if (invitation.email !== email.trim().toLowerCase())
        return { status: "email_mismatch" } as const;
      const updated = db
        .prepare(
          "UPDATE invitations SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
        )
        .run(nowIso(), invitation.id, nowIso());
      if (updated.changes !== 1) return { status: "invalid" } as const;
      const existingMembership = this.getMembership(userId, invitation.orgId);
      if (!existingMembership) this.addMembership(userId, invitation.orgId, invitation.role);
      return {
        status: "accepted",
        orgId: invitation.orgId,
        role: existingMembership?.role ?? invitation.role,
      } as const;
    })();
  },

  consumeEmailVerification(token: string): UserRow | undefined {
    return db.transaction(() => {
      const now = nowIso();
      const row = db
        .prepare(
          "SELECT id, user_id FROM email_verifications WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
        )
        .get(hashSecret(token), now) as Row | undefined;
      if (!row) return undefined;
      const claimed = db
        .prepare("UPDATE email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL")
        .run(now, row.id);
      if (claimed.changes !== 1) return undefined;
      db.prepare(
        "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?",
      ).run(now, row.user_id);
      return this.getUser(String(row.user_id));
    })();
  },

  revokeEmailVerifications(userId: string): void {
    db.prepare(
      "UPDATE email_verifications SET used_at = COALESCE(used_at, ?) WHERE user_id = ?",
    ).run(nowIso(), userId);
  },

  getUser(userId: string): UserRow | undefined {
    const r = db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as Row | undefined;
    return r ? rowToUser(r) : undefined;
  },

  /** Returns the row *with* its hash — only the login path should call this. */
  findUserCredentialsByEmail(
    email: string,
  ): { user: UserRow; passwordHash: string; disabled: boolean } | undefined {
    const r = db.prepare("SELECT * FROM users WHERE email = ?").get(email.trim().toLowerCase()) as
      Row | undefined;
    if (!r) return undefined;
    return {
      user: rowToUser(r),
      passwordHash: String(r.password_hash),
      disabled: Boolean(r.disabled_at),
    };
  },

  setUserPassword(userId: string, passwordHash: string, opts?: { keepSessionId?: string }): void {
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, userId);
    // Changing a password invalidates every other session — otherwise a
    // stolen session survives the very action taken to contain it. Only the
    // session that proved the current password may be kept.
    if (opts?.keepSessionId) {
      db.prepare(
        "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?",
      ).run(nowIso(), userId, opts.keepSessionId);
    } else {
      db.prepare(
        "UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      ).run(nowIso(), userId);
    }
    bumpRevision();
  },

  /** Sign this user out everywhere. Returns how many live sessions were revoked. */
  revokeAllUserSessions(userId: string): number {
    const info = db
      .prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(nowIso(), userId);
    bumpRevision();
    return info.changes;
  },

  markUserLogin(userId: string): void {
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(nowIso(), userId);
  },

  // -------------------------------------------------------------- memberships

  addMembership(userId: string, orgId: string, role: GuardianRoleName): MembershipRow {
    const row: MembershipRow = {
      id: id("mem"),
      userId,
      orgId,
      role,
      createdAt: nowIso(),
    };
    db.prepare(
      `INSERT INTO memberships (id, user_id, org_id, role, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, org_id) DO UPDATE SET role = excluded.role, revoked_at = NULL`,
    ).run(row.id, userId, orgId, role, row.createdAt);
    bumpRevision();
    return row;
  },

  getMembership(userId: string, orgId: string): MembershipRow | undefined {
    const r = db
      .prepare("SELECT * FROM memberships WHERE user_id = ? AND org_id = ? AND revoked_at IS NULL")
      .get(userId, orgId) as Row | undefined;
    return r ? rowToMembership(r) : undefined;
  },

  listMembershipsForUser(
    userId: string,
  ): (MembershipRow & { orgName: string; orgKind: OrgKind })[] {
    return (
      db
        .prepare(
          `SELECT m.*, o.name AS org_name, o.kind AS org_kind FROM memberships m
           JOIN orgs o ON o.id = m.org_id
           WHERE m.user_id = ? AND m.revoked_at IS NULL
           ORDER BY m.created_at`,
        )
        .all(userId) as Row[]
    ).map((r) => ({
      ...rowToMembership(r),
      orgName: String(r.org_name),
      orgKind: r.org_kind === "seller" ? ("seller" as const) : ("buyer" as const),
    }));
  },

  listMembersOfOrg(orgId: string): (MembershipRow & { email: string; name: string })[] {
    return (
      db
        .prepare(
          `SELECT m.*, u.email, u.name FROM memberships m
           JOIN users u ON u.id = m.user_id
           WHERE m.org_id = ? AND m.revoked_at IS NULL
           ORDER BY m.created_at`,
        )
        .all(orgId) as Row[]
    ).map((r) => ({ ...rowToMembership(r), email: String(r.email), name: String(r.name) }));
  },

  revokeMembership(userId: string, orgId: string): boolean {
    const info = db
      .prepare(
        "UPDATE memberships SET revoked_at = ? WHERE user_id = ? AND org_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), userId, orgId);
    return info.changes > 0;
  },

  /** Owners of an org, used to refuse removing the last one. */
  countOwners(orgId: string): number {
    const r = db
      .prepare(
        "SELECT COUNT(*) AS c FROM memberships WHERE org_id = ? AND role = 'owner' AND revoked_at IS NULL",
      )
      .get(orgId) as Row;
    return Number(r.c);
  },

  // ------------------------------------------------------------------ sessions

  createUserSession(input: {
    userId: string;
    token: string;
    ttlMs: number;
    userAgent?: string;
    ip?: string;
  }): { id: string; expiresAt: string } {
    const sessionId = id("sess");
    const expiresAt = new Date(Date.now() + input.ttlMs).toISOString();
    db.prepare(
      `INSERT INTO user_sessions (id, user_id, token_hash, created_at, expires_at, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sessionId,
      input.userId,
      hashSecret(input.token),
      nowIso(),
      expiresAt,
      input.userAgent?.slice(0, 200) ?? null,
      input.ip ?? null,
    );
    return { id: sessionId, expiresAt };
  },

  /** Resolve a session cookie to its user. Expired and revoked rows never match. */
  getUserBySessionToken(token: string): { user: UserRow; sessionId: string } | undefined {
    const r = db
      .prepare(
        `SELECT u.*, s.id AS session_id FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
           AND u.disabled_at IS NULL`,
      )
      .get(hashSecret(token), nowIso()) as Row | undefined;
    if (!r) return undefined;
    return { user: rowToUser(r), sessionId: String(r.session_id) };
  },

  listUserSessions(userId: string): {
    id: string;
    createdAt: string;
    expiresAt: string;
    userAgent?: string;
  }[] {
    return (
      db
        .prepare(
          "SELECT id, created_at, expires_at, user_agent FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
        )
        .all(userId, nowIso()) as Row[]
    ).map((row) => ({
      id: String(row.id),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      ...(row.user_agent ? { userAgent: String(row.user_agent) } : {}),
    }));
  },

  revokeUserSession(userId: string, sessionId: string): boolean {
    const result = db
      .prepare(
        "UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), sessionId, userId);
    return result.changes === 1;
  },

  revokeUserSessionByToken(token: string): void {
    db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ?").run(
      nowIso(),
      hashSecret(token),
    );
  },

  // --------------------------------------------------------------- invitations

  createInvitation(input: {
    orgId: string;
    email: string;
    role: GuardianRoleName;
    token: string;
    invitedBy?: string;
    ttlMs: number;
  }): InvitationRow {
    const row: InvitationRow = {
      id: id("inv"),
      orgId: input.orgId,
      email: input.email.trim().toLowerCase(),
      role: input.role,
      invitedBy: input.invitedBy,
      createdAt: nowIso(),
      expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
    };
    db.prepare(
      `INSERT INTO invitations (id, org_id, email, role, token_hash, invited_by, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.orgId,
      row.email,
      row.role,
      hashSecret(input.token),
      input.invitedBy ?? null,
      row.createdAt,
      row.expiresAt,
    );
    return row;
  },

  findLiveInvitationByToken(token: string): InvitationRow | undefined {
    const r = db
      .prepare(
        `SELECT * FROM invitations
         WHERE token_hash = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(hashSecret(token), nowIso()) as Row | undefined;
    return r ? rowToInvitation(r) : undefined;
  },

  markInvitationAccepted(invitationId: string): void {
    db.prepare("UPDATE invitations SET accepted_at = ? WHERE id = ?").run(nowIso(), invitationId);
  },

  listInvitations(orgId: string): InvitationRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM invitations WHERE org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC",
        )
        .all(orgId) as Row[]
    ).map(rowToInvitation);
  },

  revokeInvitation(orgId: string, invitationId: string): boolean {
    const info = db
      .prepare("UPDATE invitations SET revoked_at = ? WHERE id = ? AND org_id = ?")
      .run(nowIso(), invitationId, orgId);
    return info.changes > 0;
  },

  // ------------------------------------------------- per-agent policy

  /**
   * The agent's own policy override, if it has one. A partial: any field it
   * omits inherits the organization default.
   */
  getAgentPolicyOverrideAnyOrg(agentId: string): PolicyOverride | null {
    const r = db
      .prepare("SELECT rules_json FROM agent_policies WHERE agent_id = ?")
      .get(agentId) as Row | undefined;
    if (!r?.rules_json) return null;
    try {
      return JSON.parse(String(r.rules_json), (_k, v) =>
        typeof v === "string" && v.startsWith("bigint:") ? BigInt(v.slice(7)) : v,
      ) as PolicyOverride;
    } catch {
      // Never silently widen an agent's authority. The override may have been
      // stricter than the organization default, so falling back can fail open.
      // Throwing makes all spend attempts fail closed until an owner repairs or
      // clears the corrupted policy row.
      throw new Error(`CORRUPT_AGENT_POLICY: ${agentId}`);
    }
  },

  setAgentPolicyOverride(
    orgId: string,
    agentId: string,
    override: PolicyOverride,
    updatedBy?: string,
  ): void {
    const json = JSON.stringify(override, (_k, v) => (typeof v === "bigint" ? `bigint:${v}` : v));
    db.prepare(
      `INSERT INTO agent_policies (agent_id, org_id, rules_json, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET rules_json = excluded.rules_json,
                                           updated_at = excluded.updated_at,
                                           updated_by = excluded.updated_by`,
    ).run(agentId, orgId, json, nowIso(), updatedBy ?? null);
    bumpRevision();
    notifyPolicyChange(orgId);
  },

  clearAgentPolicyOverride(agentId: string): boolean {
    const owner = db
      .prepare("SELECT org_id FROM agent_policies WHERE agent_id = ?")
      .get(agentId) as Row | undefined;
    const info = db.prepare("DELETE FROM agent_policies WHERE agent_id = ?").run(agentId);
    if (info.changes > 0) bumpRevision();
    if (info.changes > 0 && owner?.org_id) notifyPolicyChange(String(owner.org_id));
    return info.changes > 0;
  },

  /** Agents in this org that carry an override, for the policy screen. */
  listAgentPolicyOverrides(orgId: string): { agentId: string; updatedAt: string }[] {
    return (
      db
        .prepare("SELECT agent_id, updated_at FROM agent_policies WHERE org_id = ?")
        .all(orgId) as Row[]
    ).map((r) => ({ agentId: String(r.agent_id), updatedAt: String(r.updated_at) }));
  },

  /**
   * Spend by the WHOLE organization in a rolling 24h window.
   *
   * Backs the org-level cap. Rows written before Phase 6 have no org_id, so
   * they are attributed through the agent that made them.
   */
  orgSpentLast24h(orgId: string): MicroUsdc {
    return this.orgSpentSince(orgId, Date.now() - 24 * 60 * 60 * 1000);
  },
  /** Shared period usage from the same reservation-aware events as existing caps. */
  orgSpentSince(orgId: string, sinceMs: number): MicroUsdc {
    const rows = db
      .prepare(
        `SELECT p.amount_micro FROM pay_events p
         LEFT JOIN agents a ON a.id = p.agent_id
         WHERE COALESCE(p.org_id, a.org_id) = ? AND p.at_ms >= ?`,
      )
      .all(orgId, sinceMs) as Row[];
    return rows.reduce((acc, r) => acc + parseMicroColumn(r.amount_micro), 0n);
  },

  /** Settled spend at this exact pay_api destination by every agent in the org. */
  merchantSpentLast24h(orgId: string, destination: string): MicroUsdc {
    const row = db
      .prepare(
        `SELECT p.amount_micro FROM pay_events p
         LEFT JOIN agents a ON a.id = p.agent_id
         WHERE COALESCE(p.org_id, a.org_id) = ? AND p.destination = ? AND p.at_ms >= ?`,
      )
      .all(orgId, destination.trim().toLowerCase(), Date.now() - 24 * 60 * 60 * 1000) as Row[];
    return row.reduce((sum, entry) => sum + parseMicroColumn(entry.amount_micro), 0n);
  },

  merchantReservedMicro(orgId: string, destination: string): MicroUsdc {
    const pending = db
      .prepare(
        `SELECT COALESCE(signed_max_micro, amount_micro) AS amount_micro FROM settlement_attempts
         WHERE org_id = ? AND LOWER(destination) = ? AND tool = 'pay_api'
           AND state IN ('pending', 'broadcast', 'needs_review')`,
      )
      .all(orgId, destination.trim().toLowerCase()) as Row[];
    return pending.reduce((sum, row) => sum + parseMicroColumn(row.amount_micro), 0n);
  },

  /**
   * First-seen time for a payment destination, looked up under every key the
   * policy engine uses to call it "known".
   *
   * The engine treats a destination as known when either its exact value or,
   * for URLs, its hostname is in `known_counterparties`. The cooldown lookup
   * used to read only the exact value, so a URL whose HOST had just been added
   * (allowlisted a minute ago) found no row, fell into the "predates the
   * column" branch, and skipped the cooldown entirely. Reading the same keys
   * the known-check reads closes that gap.
   *
   * - no matching row          -> undefined (the engine already treats it as new)
   * - any matching legacy row  -> undefined (established before timestamps existed)
   * - otherwise                -> the EARLIEST first-seen among the matches, so
   *   a long-known host is not demoted by a brand-new path on it
   */
  counterpartyFirstSeenForDestination(orgId: string, destination: string): number | undefined {
    const raw = destination.trim().toLowerCase();
    if (!raw) return undefined;
    const keys = new Set([raw]);
    if (raw.startsWith("http")) {
      try {
        keys.add(new URL(raw).hostname);
      } catch {
        /* not a URL - the raw key is all there is */
      }
    }
    let earliest: number | undefined;
    let matched = false;
    for (const key of keys) {
      const r = db
        .prepare("SELECT first_seen_at FROM known_counterparties WHERE org_id = ? AND value = ?")
        .get(orgId, key) as Row | undefined;
      if (!r) continue;
      matched = true;
      const ms = r.first_seen_at ? Date.parse(String(r.first_seen_at)) : NaN;
      if (!Number.isFinite(ms)) return undefined;
      earliest = earliest === undefined ? ms : Math.min(earliest, ms);
    }
    return matched ? earliest : undefined;
  },

  /** Epoch ms this counterparty was first recorded, if known. */
  counterpartyFirstSeenMs(orgId: string, value: string): number | undefined {
    const r = db
      .prepare("SELECT first_seen_at FROM known_counterparties WHERE org_id = ? AND value = ?")
      .get(orgId, value.trim().toLowerCase()) as Row | undefined;
    if (!r?.first_seen_at) return undefined;
    const ms = Date.parse(String(r.first_seen_at));
    return Number.isFinite(ms) ? ms : undefined;
  },

  /**
   * Spend by one agent inside a window, optionally narrowed to a category.
   *
   * Time-boxed budgets and category caps both need history older than the
   * velocity window, which is why pay_events are now retained for
   * PAY_EVENT_RETENTION_MS rather than 24 hours.
   */
  spentSince(agentId: string, sinceMs: number, opts?: { category?: string }): MicroUsdc {
    const category = opts?.category?.trim().toLowerCase();
    const rows = category
      ? (db
          .prepare(
            "SELECT amount_micro FROM pay_events WHERE agent_id = ? AND at_ms >= ? AND category = ?",
          )
          .all(agentId, sinceMs, category) as Row[])
      : (db
          .prepare("SELECT amount_micro FROM pay_events WHERE agent_id = ? AND at_ms >= ?")
          .all(agentId, sinceMs) as Row[]);
    return rows.reduce((acc, r) => acc + parseMicroColumn(r.amount_micro), 0n);
  },

  /**
   * Payment history for one destination, for risk scoring.
   *
   * Bounded by pay-event retention, so `payCount` means "recently", not "ever".
   * That understates trust for a long-established vendor rather than
   * overstating it for a new one — the safe direction to be wrong in.
   */
  counterpartyStats(
    orgId: string,
    destination: string,
  ): { firstSeenMs?: number; payCount: number; totalPaidMicro: MicroUsdc } {
    const key = destination.trim().toLowerCase();
    const rows = db
      .prepare(
        `SELECT p.amount_micro FROM pay_events p
         LEFT JOIN agents a ON a.id = p.agent_id
         WHERE COALESCE(p.org_id, a.org_id) = ? AND p.destination = ?`,
      )
      .all(orgId, key) as Row[];
    return {
      firstSeenMs: this.counterpartyFirstSeenMs(orgId, key),
      payCount: rows.length,
      totalPaidMicro: rows.reduce((acc, r) => acc + parseMicroColumn(r.amount_micro), 0n),
    };
  },

  /** Category an org has assigned to a destination, if any. */
  categoryForDestination(orgId: string, destination: string): string | undefined {
    const key = destination.trim().toLowerCase();
    const row = db
      .prepare("SELECT category FROM merchants WHERE org_id = ? AND key = ?")
      .get(orgId, key) as Row | undefined;
    const category = row?.category as string | undefined;
    return category?.trim() ? category.trim().toLowerCase() : undefined;
  },

  // -------------------------------------------------------- settlements

  /** Record an intent as in-flight BEFORE the rail runs. */
  beginSettlement(input: {
    intentId: string;
    orgId: string;
    agentId: string;
    tool: string;
    destination: string;
    amountMicro: bigint;
    sessionId?: string;
  }): void {
    const now = nowIso();
    db.prepare(
      `INSERT INTO settlement_attempts
         (intent_id, org_id, agent_id, tool, destination, amount_micro, state, created_at, updated_at, session_id)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
       ON CONFLICT(intent_id) DO UPDATE SET state = 'pending', updated_at = excluded.updated_at`,
    ).run(
      input.intentId,
      input.orgId,
      input.agentId,
      input.tool,
      input.destination,
      input.amountMicro.toString(),
      now,
      now,
      input.sessionId ?? null,
    );
  },

  /**
   * Reserve spend against the caps that must hold across concurrent payments
   * — the shared merchant cap and the x402 session budget — and open the
   * settlement row in the same transaction. Nothing awaits between the check
   * and the write, so two payments cannot both pass on the same headroom.
   */
  reserveSpendCaps(input: {
    orgId: string;
    agentId: string;
    intentId: string;
    destination: string;
    amountMicro: bigint;
    tool: string;
    merchantCapMicro?: bigint;
    session?: { id: string; budgetMicro: bigint };
  }):
    { ok: true } | { ok: false; rule: "merchant_daily_max" | "session_budget"; usedMicro: bigint } {
    const claim = db.transaction(() => {
      if (this.getSettlement(input.intentId)) {
        return { ok: false as const, rule: "merchant_daily_max" as const, usedMicro: 0n };
      }
      if (input.session && input.tool === "pay_api") {
        const used = this.sessionX402SpentMicro(input.session.id);
        if (used + input.amountMicro > input.session.budgetMicro) {
          return { ok: false as const, rule: "session_budget" as const, usedMicro: used };
        }
      }
      if (input.merchantCapMicro !== undefined) {
        const settled = this.merchantSpentLast24h(input.orgId, input.destination);
        const reserved = this.merchantReservedMicro(input.orgId, input.destination);
        if (settled + reserved + input.amountMicro > input.merchantCapMicro) {
          return {
            ok: false as const,
            rule: "merchant_daily_max" as const,
            usedMicro: settled + reserved,
          };
        }
      }
      this.beginSettlement({
        intentId: input.intentId,
        orgId: input.orgId,
        agentId: input.agentId,
        tool: input.tool,
        destination: input.destination,
        amountMicro: input.amountMicro,
        sessionId: input.session?.id,
      });
      return { ok: true as const };
    });
    return claim.immediate();
  },

  /** Claim merchant headroom before an async rail can let another agent spend it. */
  reserveMerchantCap(input: {
    orgId: string;
    agentId: string;
    intentId: string;
    destination: string;
    amountMicro: bigint;
    capMicro: bigint;
  }): boolean {
    const claim = db.transaction(() => {
      if (this.getSettlement(input.intentId)) return false;
      const settled = this.merchantSpentLast24h(input.orgId, input.destination);
      const reserved = this.merchantReservedMicro(input.orgId, input.destination);
      if (settled + reserved + input.amountMicro > input.capMicro) return false;
      this.beginSettlement({ ...input, tool: "pay_api" });
      return true;
    });
    return claim.immediate();
  },

  /**
   * Record the transaction hash the instant it exists.
   *
   * This is the whole point of the table: between broadcast and confirmation
   * the money is already gone, so the hash must be durable before we start
   * waiting for a receipt.
   */
  markSettlementBroadcast(intentId: string, rail: string, txHash?: string): void {
    db.prepare(
      "UPDATE settlement_attempts SET state = 'broadcast', rail = ?, tx_hash = ?, updated_at = ? WHERE intent_id = ?",
    ).run(rail, txHash ?? null, nowIso(), intentId);
  },

  finishSettlement(
    intentId: string,
    outcome:
      | { state: "settled"; rail: string; chargedMicro: bigint; txHash?: string }
      | { state: "failed" | "needs_review"; error: string; rail?: string; txHash?: string },
  ): void {
    if (outcome.state === "settled") {
      db.prepare(
        "UPDATE settlement_attempts SET state = 'settled', rail = ?, charged_micro = ?, tx_hash = COALESCE(?, tx_hash), updated_at = ? WHERE intent_id = ?",
      ).run(
        outcome.rail,
        outcome.chargedMicro.toString(),
        outcome.txHash ?? null,
        nowIso(),
        intentId,
      );
      return;
    }
    db.prepare(
      "UPDATE settlement_attempts SET state = ?, error = ?, rail = COALESCE(?, rail), tx_hash = COALESCE(?, tx_hash), updated_at = ? WHERE intent_id = ?",
    ).run(
      outcome.state,
      outcome.error.slice(0, 500),
      outcome.rail ?? null,
      outcome.txHash ?? null,
      nowIso(),
      intentId,
    );
  },

  getSettlement(intentId: string): SettlementRow | undefined {
    const r = db.prepare("SELECT * FROM settlement_attempts WHERE intent_id = ?").get(intentId) as
      Row | undefined;
    return r ? rowToSettlement(r) : undefined;
  },

  /**
   * Attempts stuck mid-flight for longer than `olderThanMs`.
   *
   * A `broadcast` row here means the chain may already have moved money the
   * ledger does not know about — the loudest thing this system can report
   * short of reconciliation drift.
   */
  listStuckSettlements(olderThanMs: number): SettlementRow[] {
    const cutoff = new Date(storeNowMs() - olderThanMs).toISOString();
    return (
      db
        .prepare(
          "SELECT * FROM settlement_attempts WHERE state IN ('pending','broadcast') AND updated_at < ? ORDER BY updated_at",
        )
        .all(cutoff) as Row[]
    ).map(rowToSettlement);
  },

  listSettlements(orgId: string, limit = 100): SettlementRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM settlement_attempts WHERE org_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(orgId, limit) as Row[]
    ).map(rowToSettlement);
  },

  listMerchantSettlements(orgId: string, endpoint: string, limit = 100): SettlementRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM settlement_attempts WHERE org_id = ? AND destination = ? AND tool = 'pay_api' ORDER BY created_at DESC LIMIT ?",
        )
        .all(orgId, endpoint, Math.min(Math.max(1, limit), 100)) as Row[]
    ).map(rowToSettlement);
  },

  // ------------------------------------------- recheck / reconciliation

  /** Extra facts about a send, written as soon as they are known. */
  annotateSettlement(
    intentId: string,
    fields: {
      resolver?: string;
      escalateTo?: string;
      policyRevision?: string;
      heldAccountId?: string;
      availableAccountId?: string;
      idempotencyKey?: string;
      idempotencyExpiresAt?: string;
    },
  ): void {
    db.prepare(
      `UPDATE settlement_attempts SET
         resolver = COALESCE(?, resolver),
         escalate_to = COALESCE(?, escalate_to),
         policy_revision = COALESCE(?, policy_revision),
         held_account_id = COALESCE(?, held_account_id),
         available_account_id = COALESCE(?, available_account_id),
         idempotency_key = COALESCE(?, idempotency_key),
         idempotency_expires_at = COALESCE(?, idempotency_expires_at)
       WHERE intent_id = ?`,
    ).run(
      fields.resolver ?? null,
      fields.escalateTo ?? null,
      fields.policyRevision ?? null,
      fields.heldAccountId ?? null,
      fields.availableAccountId ?? null,
      fields.idempotencyKey ?? null,
      fields.idempotencyExpiresAt ?? null,
      intentId,
    );
  },

  /**
   * Record exactly what was signed, before it leaves the process. The hold
   * and every cap count this amount while the outcome is open.
   */
  recordSignedMax(
    intentId: string,
    signedMaxMicro: bigint,
    authorization?: SignedAuthorization,
  ): void {
    db.prepare(
      `UPDATE settlement_attempts SET signed_max_micro = ?, auth_json = COALESCE(?, auth_json),
         resolver = COALESCE(?, resolver), updated_at = ? WHERE intent_id = ?`,
    ).run(
      signedMaxMicro.toString(),
      authorization ? JSON.stringify(authorization) : null,
      authorization ? "x402:authorization_state" : null,
      nowIso(),
      intentId,
    );
  },

  /**
   * The outcome is not known. The amount stays held and counted; the recheck
   * job reads it again at `recheckAfter`; at `escalateAt` it goes to a named
   * human. The second deadline is set once and never moved by a later mark.
   */
  markOutcomeUnknown(
    intentId: string,
    input: { recheckAfter: string; escalateAt: string; error?: string },
  ): void {
    db.prepare(
      `UPDATE settlement_attempts SET state = 'needs_review', outcome = 'outcome_unknown',
         recheck_after = ?, escalate_at = COALESCE(escalate_at, ?),
         error = COALESCE(?, error), updated_at = ?
       WHERE intent_id = ? AND (outcome IS NULL OR outcome = 'outcome_unknown')`,
    ).run(
      input.recheckAfter,
      input.escalateAt,
      input.error?.slice(0, 500) ?? null,
      nowIso(),
      intentId,
    );
  },

  /** The recheck job read the outcome and it is still open. */
  scheduleRecheck(intentId: string, recheckAfter: string): void {
    db.prepare(
      "UPDATE settlement_attempts SET recheck_after = ?, checked_at = ? WHERE intent_id = ?",
    ).run(recheckAfter, nowIso(), intentId);
  },

  /** Second deadline passed: hand the unknown to a named person. */
  markEscalated(intentId: string, escalateTo: string): boolean {
    const r = db
      .prepare(
        `UPDATE settlement_attempts SET escalated_at = ?, escalate_to = ?, checked_at = ?
         WHERE intent_id = ? AND escalated_at IS NULL`,
      )
      .run(nowIso(), escalateTo, nowIso(), intentId);
    return r.changes > 0;
  },

  /**
   * Close an open outcome with evidence. Compare-and-set on the outcome still
   * being open, so two recheck workers cannot both release the same hold.
   */
  resolveSettlementOutcome(
    intentId: string,
    input: {
      outcome: SettlementOutcome;
      state: SettlementState;
      resolvedBy: string;
      error?: string;
    },
  ): boolean {
    const r = db
      .prepare(
        `UPDATE settlement_attempts SET outcome = ?, state = ?, resolved_by = ?, resolved_at = ?,
           checked_at = ?, error = COALESCE(?, error), updated_at = ?
         WHERE intent_id = ? AND (outcome IS NULL OR outcome IN ('outcome_unknown', 'unresolved_closed'))`,
      )
      .run(
        input.outcome,
        input.state,
        input.resolvedBy,
        nowIso(),
        nowIso(),
        input.error?.slice(0, 500) ?? null,
        nowIso(),
        intentId,
      );
    return r.changes > 0;
  },

  /** Where held money went back to. Adds to any earlier partial release. */
  recordHoldRelease(
    intentId: string,
    input: { amountMicro: bigint; to: string; reason: string },
  ): void {
    const prev = db
      .prepare("SELECT released_micro FROM settlement_attempts WHERE intent_id = ?")
      .get(intentId) as Row | undefined;
    const before = prev?.released_micro != null ? parseMicroColumn(prev.released_micro) : 0n;
    db.prepare(
      `UPDATE settlement_attempts SET released_micro = ?, released_to = ?,
         release_reason = CASE WHEN release_reason IS NULL THEN ? ELSE release_reason || '; ' || ? END
       WHERE intent_id = ?`,
    ).run((before + input.amountMicro).toString(), input.to, input.reason, input.reason, intentId);
  },

  /** Open outcomes whose first deadline has passed (store clock). */
  listDueRechecks(limit = 50): SettlementRow[] {
    return (
      db
        .prepare(
          `SELECT * FROM settlement_attempts
           WHERE outcome IN ('outcome_unknown', 'unresolved_closed')
             AND (recheck_after IS NULL OR recheck_after <= ?)
           ORDER BY recheck_after LIMIT ?`,
        )
        .all(nowIso(), limit) as Row[]
    ).map(rowToSettlement);
  },

  /**
   * A named human closes an unknown as "unresolved, closed by <name> at
   * <time>". Never "failed": the amount stays held and counted, and the
   * recheck job keeps watching.
   */
  closeUnknownSettlement(
    orgId: string,
    intentId: string,
    closedBy: string,
  ): SettlementRow | undefined {
    db.prepare(
      `UPDATE settlement_attempts SET outcome = 'unresolved_closed', resolved_by = ?, resolved_at = ?
       WHERE intent_id = ? AND org_id = ? AND outcome = 'outcome_unknown'`,
    ).run(closedBy, nowIso(), intentId, orgId);
    return this.getSettlementForOrg(orgId, intentId);
  },

  getSettlementForOrg(orgId: string, intentId: string): SettlementRow | undefined {
    const r = db
      .prepare("SELECT * FROM settlement_attempts WHERE intent_id = ? AND org_id = ?")
      .get(intentId, orgId) as Row | undefined;
    return r ? rowToSettlement(r) : undefined;
  },

  /** Every send that left (or may have left) the org, newest first. */
  listOutflows(orgId: string, limit = 100): SettlementRow[] {
    return (
      db
        .prepare(
          `SELECT * FROM settlement_attempts WHERE org_id = ?
             AND (tx_hash IS NOT NULL OR state IN ('broadcast', 'needs_review', 'settled'))
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(orgId, Math.min(Math.max(1, limit), 500)) as Row[]
    ).map(rowToSettlement);
  },

  /** Direct vault sends ABI recorded with a real tx hash (they move the vault nonce). */
  countDirectVaultSends(orgId: string): number {
    const r = db
      .prepare(
        `SELECT COUNT(*) AS n FROM settlement_attempts
         WHERE org_id = ? AND rail = 'evm-usdc-transfer' AND auth_json IS NULL
           AND tx_hash LIKE '0x%' AND LENGTH(tx_hash) = 66`,
      )
      .get(orgId) as Row | undefined;
    return Number(r?.n ?? 0);
  },

  /** Treasury withdrawals reserved but not yet booked (shared across processes). */
  treasuryWithdrawInFlightMicro(orgId: string, excludeIntentId?: string): bigint {
    const rows = db
      .prepare(
        `SELECT amount_micro FROM settlement_attempts
         WHERE org_id = ? AND tool = 'treasury_withdraw' AND state IN ('pending', 'broadcast')
           AND intent_id != ?`,
      )
      .all(orgId, excludeIntentId ?? "") as Row[];
    return rows.reduce((sum, r) => sum + parseMicroColumn(r.amount_micro), 0n);
  },

  /**
   * Withdrawal money that may already have left but is not booked: in flight,
   * plus withdrawals whose outcome is still open (unknown, closed-unresolved,
   * or claimed-but-unbooked). The org's booked balance does not reflect these,
   * so a new withdrawal must not spend them again.
   */
  treasuryWithdrawOpenMicro(orgId: string): bigint {
    const rows = db
      .prepare(
        `SELECT amount_micro FROM settlement_attempts
         WHERE org_id = ? AND tool = 'treasury_withdraw'
           AND (state IN ('pending', 'broadcast')
                OR (state = 'needs_review' AND (outcome IS NULL OR outcome IN ('outcome_unknown', 'unresolved_closed', 'claimed_unbooked'))))`,
      )
      .all(orgId) as Row[];
    return rows.reduce((sum, r) => sum + parseMicroColumn(r.amount_micro), 0n);
  },

  /**
   * Check-and-reserve a treasury withdrawal in one IMMEDIATE transaction, so
   * two processes cannot both fit under the same headroom. `check` sees the
   * amount already reserved by other in-flight withdrawals; returning a
   * string refuses with that rule id.
   */
  reserveTreasuryWithdraw(input: {
    intentId: string;
    orgId: string;
    agentId: string;
    destination: string;
    amountMicro: bigint;
    check: (inFlightMicro: bigint, openMicro: bigint) => string | null;
  }): { ok: true } | { ok: false; rule: string; inFlightMicro: bigint } {
    const claim = db.transaction(() => {
      const inFlight = this.treasuryWithdrawInFlightMicro(input.orgId);
      const rule = input.check(inFlight, this.treasuryWithdrawOpenMicro(input.orgId));
      if (rule) return { ok: false as const, rule, inFlightMicro: inFlight };
      this.beginSettlement({
        intentId: input.intentId,
        orgId: input.orgId,
        agentId: input.agentId,
        tool: "treasury_withdraw",
        destination: input.destination,
        amountMicro: input.amountMicro,
      });
      return { ok: true as const };
    });
    return claim.immediate();
  },

  // ---------------------------------------------------------------- MFA

  startMfaEnrolment(userId: string, secret: string): void {
    db.prepare(
      `INSERT INTO user_mfa (user_id, secret, created_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET secret = excluded.secret,
                                          confirmed_at = NULL,
                                          last_step = NULL,
                                          created_at = excluded.created_at`,
    ).run(userId, secret, nowIso());
    bumpRevision();
  },

  getMfa(userId: string): { secret: string; confirmed: boolean; lastStep?: number } | undefined {
    const r = db.prepare("SELECT * FROM user_mfa WHERE user_id = ?").get(userId) as Row | undefined;
    if (!r) return undefined;
    return {
      secret: String(r.secret),
      confirmed: Boolean(r.confirmed_at),
      lastStep: r.last_step === null || r.last_step === undefined ? undefined : Number(r.last_step),
    };
  },

  confirmMfa(userId: string, step: number): void {
    db.prepare("UPDATE user_mfa SET confirmed_at = ?, last_step = ? WHERE user_id = ?").run(
      nowIso(),
      step,
      userId,
    );
    bumpRevision();
  },

  /** Burn the TOTP window so the same code cannot be replayed inside it. */
  recordMfaStep(userId: string, step: number): void {
    db.prepare("UPDATE user_mfa SET last_step = ? WHERE user_id = ?").run(step, userId);
  },

  disableMfa(userId: string): void {
    const tx = db.transaction(() => {
      db.prepare("DELETE FROM user_mfa WHERE user_id = ?").run(userId);
      db.prepare("DELETE FROM user_recovery_codes WHERE user_id = ?").run(userId);
    });
    tx();
    bumpRevision();
  },

  replaceRecoveryCodes(userId: string, codes: string[]): void {
    const tx = db.transaction(() => {
      db.prepare("DELETE FROM user_recovery_codes WHERE user_id = ?").run(userId);
      const insert = db.prepare(
        "INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)",
      );
      for (const code of codes) insert.run(id("rcv"), userId, hashSecret(code), nowIso());
    });
    tx();
  },

  /** Consume a recovery code. Single use — returns false if already spent. */
  useRecoveryCode(userId: string, code: string): boolean {
    const hash = hashSecret(code.trim().toLowerCase());
    const info = db
      .prepare(
        "UPDATE user_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
      )
      .run(nowIso(), userId, hash);
    return info.changes > 0;
  },

  countUnusedRecoveryCodes(userId: string): number {
    const r = db
      .prepare(
        "SELECT COUNT(*) AS c FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL",
      )
      .get(userId) as Row;
    return Number(r.c);
  },

  // ------------------------------------------------------------- step-up

  grantStepUp(userId: string, sessionId: string, ttlMs: number): string {
    const grantId = id("step");
    db.prepare(
      "INSERT INTO step_up_grants (id, user_id, session_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(grantId, userId, sessionId, nowIso(), new Date(Date.now() + ttlMs).toISOString());
    return grantId;
  },

  hasLiveStepUp(sessionId: string): boolean {
    const r = db
      .prepare("SELECT id FROM step_up_grants WHERE session_id = ? AND expires_at > ? LIMIT 1")
      .get(sessionId, nowIso());
    return Boolean(r);
  },

  // ------------------------------------------------------ password reset

  createPasswordReset(userId: string, token: string, ttlMs: number): { expiresAt: string } {
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    // One live reset per user: issuing a new link invalidates the old one.
    const tx = db.transaction(() => {
      db.prepare(
        "UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL",
      ).run(nowIso(), userId);
      db.prepare(
        "INSERT INTO password_resets (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ).run(id("pwr"), userId, hashSecret(token), nowIso(), expiresAt);
    });
    tx();
    return { expiresAt };
  },

  /** Consume a reset token. Single use, and never matches an expired row. */
  consumePasswordReset(token: string): { userId: string } | undefined {
    const row = db
      .prepare(
        "SELECT id, user_id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
      )
      .get(hashSecret(token), nowIso()) as Row | undefined;
    if (!row) return undefined;
    const info = db
      .prepare("UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL")
      .run(nowIso(), row.id);
    if (info.changes === 0) return undefined; // lost a concurrent race
    return { userId: String(row.user_id) };
  },

  /**
   * Take a time-boxed lease on a named background job.
   *
   * Returns false when another holder's lease is still live, so exactly one
   * process runs a given sweep at a time. A lease expires rather than
   * unlocking, so a crashed holder cannot wedge the job forever.
   */
  acquireJobLock(name: string, holder: string, ttlMs: number): boolean {
    const now = new Date();
    const nowStr = now.toISOString();
    const expires = new Date(now.getTime() + ttlMs).toISOString();
    const tx = db.transaction(() => {
      const row = db
        .prepare("SELECT holder, expires_at FROM job_locks WHERE name = ?")
        .get(name) as Row | undefined;
      if (row && String(row.expires_at) > nowStr && String(row.holder) !== holder) return false;
      db.prepare(
        `INSERT INTO job_locks (name, holder, acquired_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET holder = excluded.holder,
                                         acquired_at = excluded.acquired_at,
                                         expires_at = excluded.expires_at`,
      ).run(name, holder, nowStr, expires);
      return true;
    });
    return tx() as boolean;
  },

  getJobState(name: string): string | undefined {
    const r = db.prepare("SELECT value FROM job_state WHERE name = ?").get(name) as Row | undefined;
    return r ? String(r.value) : undefined;
  },

  setJobState(name: string, value: string): void {
    db.prepare(
      `INSERT INTO job_state (name, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(name, value, nowIso());
  },

  /** Release a lease early so a peer can pick the job up without waiting it out. */
  releaseJobLock(name: string, holder: string): void {
    db.prepare("DELETE FROM job_locks WHERE name = ? AND holder = ?").run(name, holder);
  },

  /** Test-only: write a raw override so the corrupt-row path can be exercised. */
  setAgentPolicyRawForTests(agentId: string, rulesJson: string): void {
    db.prepare("UPDATE agent_policies SET rules_json = ? WHERE agent_id = ?").run(
      rulesJson,
      agentId,
    );
  },

  /** Test-only: re-open the database so boot migrations run again. */
  reloadForTests(): void {
    reloadDbFromDisk();
  },

  /**
   * Test-only: write a raw spent_micro value so the tolerant reader can be
   * exercised against rows an older build produced ("2000000.0").
   */
  setSubscriptionSpentForTests(subId: string, raw: string): void {
    db.prepare("UPDATE subscriptions SET spent_micro = ? WHERE id = ?").run(raw, subId);
  },

  /**
   * Test-only: write a raw scopes_json value so fail-closed resolution can be
   * exercised against rows a normal create path would never produce.
   */
  setSessionScopesForTests(sessionId: string, scopesJson: string): void {
    db.prepare("UPDATE session_keys SET scopes_json = ? WHERE id = ?").run(scopesJson, sessionId);
  },

  /** Retired vault keys for an org — addresses only; secrets never leave the store. */
  listArchivedVaultKeys(orgId: string): {
    id: string;
    address: string;
    retiredAt: string;
    reason?: string;
  }[] {
    return (
      db
        .prepare(
          "SELECT id, address, retired_at, reason FROM vault_key_archive WHERE org_id = ? ORDER BY retired_at DESC",
        )
        .all(orgId) as Row[]
    ).map((r) => ({
      id: String(r.id),
      address: String(r.address),
      retiredAt: String(r.retired_at),
      reason: r.reason ? String(r.reason) : undefined,
    }));
  },

  appendChatMessage(input: {
    orgId: string;
    role: ChatMessageRow["role"];
    kind: ChatMessageRow["kind"];
    body: string;
    approvalId?: string;
    meta?: Record<string, unknown>;
  }): ChatMessageRow {
    const row: ChatMessageRow = {
      id: id("chat"),
      orgId: input.orgId,
      role: input.role,
      kind: input.kind,
      body: input.body,
      approvalId: input.approvalId,
      meta: input.meta,
      createdAt: nowIso(),
    };
    db.prepare(
      "INSERT INTO chat_messages (id, org_id, role, kind, body, approval_id, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      row.id,
      row.orgId,
      row.role,
      row.kind,
      row.body,
      row.approvalId ?? null,
      row.meta ? JSON.stringify(row.meta) : null,
      row.createdAt,
    );
    const scope = workspaceRequest.getStore();
    if (scope?.orgId === input.orgId)
      db.prepare("INSERT INTO abi_workspace_chat(message_id,workspace_id) VALUES (?,?)").run(
        row.id,
        scope.workspaceId,
      );
    return row;
  },

  /**
   * The most recent `limit` chat messages, returned oldest → newest.
   *
   * This used to be `ORDER BY created_at ASC LIMIT ?`, which returned the
   * *oldest* rows: once an org passed 24 messages the assistant's follow-up
   * context was frozen on the first conversation, and past 100 the console
   * stopped showing new replies at all.
   */
  listChatMessages(orgId: string, limit = 100): ChatMessageRow[] {
    const scope = workspaceRequest.getStore();
    const wid = scope?.orgId === orgId ? scope.workspaceId : null;
    return (
      db
        .prepare(
          "SELECT * FROM (SELECT rowid AS _seq, * FROM chat_messages WHERE org_id = ? AND (? IS NULL OR id IN (SELECT message_id FROM abi_workspace_chat WHERE workspace_id=?) OR (? IN (SELECT id FROM abi_workspaces WHERE org_id=? AND is_default=1) AND id NOT IN (SELECT message_id FROM abi_workspace_chat))) ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at ASC, _seq ASC",
        )
        .all(orgId, wid, wid, wid, orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      role: r.role as ChatMessageRow["role"],
      kind: r.kind as ChatMessageRow["kind"],
      body: r.body as string,
      approvalId: (r.approval_id as string | null) ?? undefined,
      meta: r.meta_json
        ? (JSON.parse(r.meta_json as string) as Record<string, unknown>)
        : undefined,
      createdAt: r.created_at as string,
    }));
  },

  /** Merge keys into an existing chat message meta (same org). */
  patchChatMessageMeta(
    orgId: string,
    messageId: string,
    patch: Record<string, unknown>,
  ): ChatMessageRow | null {
    const row = db
      .prepare("SELECT * FROM chat_messages WHERE id = ? AND org_id = ?")
      .get(messageId, orgId) as Row | undefined;
    if (!row) return null;
    const prev = row.meta_json
      ? (JSON.parse(row.meta_json as string) as Record<string, unknown>)
      : {};
    const meta = { ...prev, ...patch };
    db.prepare("UPDATE chat_messages SET meta_json = ? WHERE id = ? AND org_id = ?").run(
      JSON.stringify(meta),
      messageId,
      orgId,
    );
    return {
      id: row.id as string,
      orgId: row.org_id as string,
      role: row.role as ChatMessageRow["role"],
      kind: row.kind as ChatMessageRow["kind"],
      body: row.body as string,
      approvalId: (row.approval_id as string | null) ?? undefined,
      meta,
      createdAt: row.created_at as string,
    };
  },

  /**
   * Save one org fact. Scoped by org_id on every read and write, so one org
   * can never see or delete another org's notes. Re-teaching the same fact
   * (case / spacing / trailing punctuation aside) returns the existing row
   * instead of piling up duplicates.
   */
  addAbiMemory(
    orgId: string,
    fact: string,
    source = "guardian",
  ): { id: string; fact: string; createdAt: string; duplicate?: boolean } {
    const scope = workspaceRequest.getStore();
    if (scope?.orgId === orgId) source = `workspace:${scope.workspaceId}`;
    const filter = memoryScope(orgId);
    const clean = fact.trim().replace(/\s+/g, " ").slice(0, 500);
    const norm = normalizeFact(clean);
    const existing = (
      db
        .prepare(`SELECT id, fact, created_at FROM abi_memories WHERE org_id = ?${filter.sql}`)
        .all(orgId, ...filter.args) as Row[]
    ).find((r) => normalizeFact(r.fact as string) === norm);
    if (existing) {
      return {
        id: existing.id as string,
        fact: existing.fact as string,
        createdAt: existing.created_at as string,
        duplicate: true,
      };
    }
    const row = { id: id("mem"), fact: clean, createdAt: nowIso() };
    db.prepare(
      "INSERT INTO abi_memories (id, org_id, fact, source, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.id, orgId, row.fact, source, row.createdAt);
    return row;
  },

  /** Newest first. */
  listAbiMemories(
    orgId: string,
    limit = 20,
  ): { id: string; fact: string; source?: string; createdAt: string }[] {
    const filter = memoryScope(orgId);
    return (
      db
        .prepare(
          `SELECT id, fact, source, created_at FROM abi_memories WHERE org_id = ?${filter.sql} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(orgId, ...filter.args, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      fact: r.fact as string,
      source: (r.source as string | null) ?? undefined,
      createdAt: r.created_at as string,
    }));
  },

  countAbiMemories(orgId: string): number {
    if (workspaceRequest.getStore()) return this.listAbiMemories(orgId, 10000).length;
    const r = db.prepare("SELECT COUNT(*) AS n FROM abi_memories WHERE org_id = ?").get(orgId) as
      Row | undefined;
    return Number(r?.n ?? 0);
  },

  /**
   * Notes relevant to a question: a note matches when it contains the whole
   * query, or shares at least one meaningful word with it (ranked by overlap).
   */
  searchAbiMemories(
    orgId: string,
    query: string,
    limit = 10,
  ): { id: string; fact: string; createdAt: string }[] {
    const q = query
      .trim()
      .toLowerCase()
      .replace(/[?!.]+$/g, "")
      .trim();
    const all = this.listAbiMemories(orgId, 200);
    if (!q || q.length < 2) return all.slice(0, limit);
    const words = factWords(q);
    return all
      .map((m) => {
        const f = m.fact.toLowerCase();
        const fw = new Set(factWords(f));
        const overlap = words.filter((w) => fw.has(w)).length;
        return { m, score: f.includes(q) ? 100 + overlap : overlap };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.m);
  },

  /** Delete one note by id (org-scoped). Returns true when a row was removed. */
  deleteAbiMemory(orgId: string, memoryId: string): boolean {
    if (
      workspaceRequest.getStore() &&
      !this.listAbiMemories(orgId, 10000).some((m) => m.id === memoryId)
    )
      return false;
    const r = db
      .prepare("DELETE FROM abi_memories WHERE id = ? AND org_id = ?")
      .run(memoryId, orgId) as { changes?: number };
    return Number(r?.changes ?? 0) > 0;
  },

  /** Delete every note for one org. Returns how many were removed. */
  clearAbiMemories(orgId: string): number {
    if (workspaceRequest.getStore()) {
      const rows = this.listAbiMemories(orgId, 10000);
      for (const row of rows) this.deleteAbiMemory(orgId, row.id);
      return rows.length;
    }
    const n = this.countAbiMemories(orgId);
    db.prepare("DELETE FROM abi_memories WHERE org_id = ?").run(orgId);
    return n;
  },

  knownCounterparties(orgId: string): string[] {
    return (
      db.prepare("SELECT value FROM known_counterparties WHERE org_id = ?").all(orgId) as Row[]
    ).map((r) => r.value as string);
  },

  addKnownCounterparty(orgId: string, value: string): void {
    const key = value.trim().toLowerCase();
    if (!key) return;
    // first_seen_at is what makes the cooldown a real time window rather than
    // a boolean. INSERT OR IGNORE keeps the original timestamp on re-adds.
    db.prepare(
      "INSERT OR IGNORE INTO known_counterparties (org_id, value, first_seen_at) VALUES (?, ?, ?)",
    ).run(orgId, key, nowIso());
    // Seed merchant directory metadata when first seen — label defaults to key.
    try {
      this.upsertMerchant({ orgId, key, label: value.trim() });
    } catch {
      /* merchants table may race on first boot; counterparty write already landed */
    }
  },

  /** Test hook: backdate a counterparty's first sighting. */
  __setCounterpartyFirstSeenForTests(orgId: string, value: string, iso: string): void {
    db.prepare(
      "UPDATE known_counterparties SET first_seen_at = ? WHERE org_id = ? AND value = ?",
    ).run(iso, orgId, value.trim().toLowerCase());
  },

  removeKnownCounterparty(orgId: string, value: string): void {
    const key = value.trim().toLowerCase();
    if (!key) return;
    db.prepare("DELETE FROM known_counterparties WHERE org_id = ? AND value = ?").run(orgId, key);
  },

  // ------------------------------------------------------------ pay events
  recordPay(
    agentId: string,
    amountMicro: MicroUsdc,
    orgId?: string,
    meta?: { category?: string; destination?: string; ref?: string },
  ): void {
    // org_id is denormalised so the org-wide cap does not need a join per
    // evaluation, and still resolves for agents deleted since.
    const org = orgId ?? this.getAgentAnyOrg(agentId)?.orgId ?? null;
    db.prepare(
      "INSERT INTO pay_events (agent_id, org_id, at_ms, amount_micro, category, destination, ref) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      agentId,
      org,
      Date.now(),
      amountMicro.toString(),
      meta?.category?.trim().toLowerCase() ?? null,
      meta?.destination?.trim().toLowerCase() ?? null,
      meta?.ref ?? null,
    );
    db.prepare("DELETE FROM pay_events WHERE agent_id = ? AND at_ms < ?").run(
      agentId,
      Date.now() - PAY_EVENT_RETENTION_MS,
    );
  },

  /**
   * Undo the spend recorded for a commitment that did not complete (L4).
   *
   * `escrow_lock` records a payment when funds are committed, which is right:
   * the money is unavailable and the cap should reflect that. But a refund
   * previously left that record in place, so a locked-then-refunded escrow
   * permanently consumed daily-cap headroom for money the agent got back.
   *
   * Deletes rather than writing a compensating negative row: `pay_events` is
   * the cap and velocity ledger, not the audit trail — decisions and journals
   * record what happened, and a negative row here would need special handling
   * in every reader.
   */
  reversePayByRef(ref: string): { removed: number; amountMicro: MicroUsdc } {
    const rows = db.prepare("SELECT amount_micro FROM pay_events WHERE ref = ?").all(ref) as Row[];
    if (!rows.length) return { removed: 0, amountMicro: 0n };
    db.prepare("DELETE FROM pay_events WHERE ref = ?").run(ref);
    return {
      removed: rows.length,
      amountMicro: rows.reduce((acc, r) => acc + parseMicroColumn(r.amount_micro), 0n),
    };
  },

  spentLast24h(agentId: string): MicroUsdc {
    const rows = db
      .prepare("SELECT amount_micro FROM pay_events WHERE agent_id = ? AND at_ms >= ?")
      .all(agentId, Date.now() - 24 * 60 * 60 * 1000) as Row[];
    return rows.reduce((a, r) => a + BigInt(r.amount_micro), 0n);
  },

  paysLastMinute(agentId: string): number {
    const r = db
      .prepare("SELECT COUNT(*) AS n FROM pay_events WHERE agent_id = ? AND at_ms >= ?")
      .get(agentId, Date.now() - 60 * 1000) as Row;
    return r.n as number;
  },

  paysSince(agentId: string, sinceMs: number): number {
    const r = db
      .prepare("SELECT COUNT(*) AS n FROM pay_events WHERE agent_id = ? AND at_ms >= ?")
      .get(agentId, sinceMs) as Row;
    return r.n as number;
  },

  // ------------------------------------------------------------- decisions
  addDecision(d: DecisionRow): void {
    db.prepare(
      `INSERT INTO decisions (intent_id, org_id, agent_id, outcome, rule_ids_json, reasons_json, tool, amount_usdc, destination, at, limits_json, supersedes, policy_version, receipt_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      d.intentId,
      d.orgId,
      d.agentId,
      d.outcome,
      JSON.stringify(d.ruleIds),
      JSON.stringify(d.reasons),
      d.tool,
      d.amountUsdc,
      d.destination,
      d.at,
      d.limits ? JSON.stringify(d.limits) : null,
      d.supersedes ?? null,
      d.policyVersion ?? null,
      d.receipt ? JSON.stringify(d.receipt) : null,
    );
  },

  listDecisions(orgId: string, limit = 100): DecisionRow[] {
    const rows = db
      .prepare("SELECT * FROM decisions WHERE org_id = ? ORDER BY id DESC LIMIT ?")
      .all(orgId, limit) as Row[];
    return rows.map(decisionFromRow);
  },

  /** Decisions for one tool since an ISO timestamp, oldest first. */
  listDecisionsByTool(orgId: string, tool: string, sinceIso: string): DecisionRow[] {
    const rows = db
      .prepare("SELECT * FROM decisions WHERE org_id = ? AND tool = ? AND at >= ? ORDER BY id ASC")
      .all(orgId, tool, sinceIso) as Row[];
    return rows.map(decisionFromRow);
  },

  getDecision(orgId: string, intentId: string): DecisionRow | undefined {
    const r = db
      .prepare(
        "SELECT * FROM decisions WHERE org_id = ? AND intent_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(orgId, intentId) as Row | undefined;
    if (!r) return undefined;
    return decisionFromRow(r);
  },

  // --------------------------------------------------------------- escrows
  createEscrow(e: EscrowRow): void {
    db.prepare(
      `INSERT INTO escrows (id, org_id, payer_agent_id, payee_agent_id, amount_micro, state, job_id, memo, created_at, timeout_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      e.id,
      e.orgId,
      e.payerAgentId,
      e.payeeAgentId,
      e.amountMicro.toString(),
      e.state,
      e.jobId ?? null,
      e.memo ?? null,
      e.createdAt,
      e.timeoutAt,
      e.resolvedAt ?? null,
    );
  },

  getEscrow(escrowId: string, orgId: string): EscrowRow | undefined {
    const r = db
      .prepare("SELECT * FROM escrows WHERE id = ? AND org_id = ?")
      .get(escrowId, orgId) as Row | undefined;
    return r ? rowToEscrow(r) : undefined;
  },

  listEscrows(orgId: string, limit = 100): EscrowRow[] {
    return (
      db
        .prepare("SELECT * FROM escrows WHERE org_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map(rowToEscrow);
  },

  listExpiredLockedEscrows(): EscrowRow[] {
    return (
      db
        .prepare("SELECT * FROM escrows WHERE state = 'locked' AND timeout_at < ?")
        .all(nowIso()) as Row[]
    ).map(rowToEscrow);
  },

  updateEscrowState(escrowId: string, state: EscrowState, resolvedAt: string): void {
    db.prepare("UPDATE escrows SET state = ?, resolved_at = ? WHERE id = ?").run(
      state,
      resolvedAt,
      escrowId,
    );
  },

  /** CAS: lock → settling so only one settler can proceed (A11). */
  claimEscrow(escrowId: string): boolean {
    const info = db
      .prepare("UPDATE escrows SET state = 'settling' WHERE id = ? AND state = 'locked'")
      .run(escrowId);
    return info.changes > 0;
  },

  /** Roll back a failed settle attempt. */
  unclaimEscrow(escrowId: string): void {
    db.prepare("UPDATE escrows SET state = 'locked' WHERE id = ? AND state = 'settling'").run(
      escrowId,
    );
  },

  // ------------------------------------------------------------- approvals
  createApproval(a: ApprovalRow): void {
    db.prepare(
      `INSERT INTO approvals (id, org_id, agent_id, intent_id, tool, amount_micro, amount_usdc, destination, job_id, memo,
        idempotency_key, payee_agent_id, timeout_minutes, subscription_id, rule_ids_json, reasons_json, status, created_at, expires_at,
        requested_by, session_id, rules_hash, policy_revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      a.id,
      a.orgId,
      a.agentId,
      a.intentId,
      a.tool,
      a.amountMicro.toString(),
      a.amountUsdc,
      a.destination,
      a.jobId ?? null,
      a.memo ?? null,
      a.idempotencyKey,
      a.payeeAgentId ?? null,
      a.timeoutMinutes ?? null,
      a.subscriptionId ?? null,
      JSON.stringify(a.ruleIds),
      JSON.stringify(a.reasons),
      a.status,
      a.createdAt,
      a.expiresAt,
      a.requestedBy ?? (a.agentId ? `agent:${a.agentId}` : null),
      a.sessionId ?? null,
      a.rulesHash ?? null,
      a.policyRevision ?? null,
    );
  },

  /** The approval (if any) a parked intent created. */
  getApprovalByIntent(orgId: string, intentId: string): ApprovalRow | undefined {
    const r = db
      .prepare(
        "SELECT * FROM approvals WHERE org_id = ? AND intent_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(orgId, intentId) as Row | undefined;
    return r ? rowToApproval(r) : undefined;
  },

  getApproval(approvalId: string, orgId: string): ApprovalRow | undefined {
    const r = db
      .prepare("SELECT * FROM approvals WHERE id = ? AND org_id = ?")
      .get(approvalId, orgId) as Row | undefined;
    return r ? rowToApproval(r) : undefined;
  },

  /** Cross-org lookup — used only by trusted internal surfaces (Telegram ops bot). */
  getApprovalAnyOrg(approvalId: string): ApprovalRow | undefined {
    const r = db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as Row | undefined;
    return r ? rowToApproval(r) : undefined;
  },

  listApprovals(orgId: string, status?: string, limit = 100): ApprovalRow[] {
    const rows = (
      status
        ? db
            .prepare(
              "SELECT * FROM approvals WHERE org_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?",
            )
            .all(orgId, status, limit)
        : db
            .prepare("SELECT * FROM approvals WHERE org_id = ? ORDER BY created_at DESC LIMIT ?")
            .all(orgId, limit)
    ) as Row[];
    return rows.map(rowToApproval);
  },

  listExpiredPendingApprovals(): ApprovalRow[] {
    return (
      db
        .prepare("SELECT * FROM approvals WHERE status = 'pending' AND expires_at < ?")
        .all(nowIso()) as Row[]
    ).map(rowToApproval);
  },

  /**
   * Atomically claim a pending approval for resolution. Returns false if
   * someone else already claimed it — two guardians hitting Approve at the
   * same moment (or console + Telegram) must not both execute the payment.
   */
  claimApproval(approvalId: string): boolean {
    const info = db
      .prepare("UPDATE approvals SET status = 'resolving' WHERE id = ? AND status = 'pending'")
      .run(approvalId);
    return info.changes > 0;
  },

  /**
   * Atomically move a still-pending approval to `expired`. Returns false when
   * a guardian claimed it first (or it was already resolved), so an expiry
   * can never overwrite an approval that is executing, and an approval can
   * never execute after it expired.
   */
  expireApproval(
    approvalId: string,
    fields: { resolvedAt: string; resolvedBy: string; result: unknown },
  ): boolean {
    const info = db
      .prepare(
        "UPDATE approvals SET status = 'expired', resolved_at = ?, resolved_by = ?, result_json = ? WHERE id = ? AND status = 'pending'",
      )
      .run(fields.resolvedAt, fields.resolvedBy, JSON.stringify(fields.result), approvalId);
    return info.changes > 0;
  },

  /** Pending approvals, optionally for one org (stale-approval sweep). */
  listPendingApprovals(orgId?: string): ApprovalRow[] {
    return (
      (orgId
        ? db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND org_id = ?").all(orgId)
        : db.prepare("SELECT * FROM approvals WHERE status = 'pending'").all()) as Row[]
    ).map(rowToApproval);
  },

  /**
   * Atomically cancel an approval whose rules changed under it. A
   * compare-and-set on `from` (`pending`, or `resolving` when a guardian's
   * claim found it stale at execution), so it can never overwrite an approval
   * that already resolved, and a cancelled approval can never be claimed.
   */
  cancelStaleApproval(
    approvalId: string,
    from: "pending" | "resolving",
    fields: { resolvedAt: string; resolvedBy: string; result: unknown; staleReasons: string[] },
  ): boolean {
    const info = db
      .prepare(
        "UPDATE approvals SET status = 'cancelled_stale', resolved_at = ?, resolved_by = ?, result_json = ?, stale_reasons_json = ? WHERE id = ? AND status = ?",
      )
      .run(
        fields.resolvedAt,
        fields.resolvedBy,
        JSON.stringify(fields.result),
        JSON.stringify(fields.staleReasons),
        approvalId,
        from,
      );
    return info.changes > 0;
  },

  /** Test-only: write a raw x402 budget value so fail-closed parsing can be exercised. */
  setSessionBudgetRawForTests(sessionId: string, raw: string): void {
    db.prepare("UPDATE session_keys SET x402_budget_micro = ? WHERE id = ?").run(raw, sessionId);
  },

  /**
   * Test-only: pretend an approval was parked under another revision (as if a
   * policy write slipped past the change hook), to exercise the sweep and the
   * vote-time check on their own.
   */
  setApprovalPolicyRevisionForTests(approvalId: string, revision: string): void {
    db.prepare("UPDATE approvals SET policy_revision = ? WHERE id = ?").run(revision, approvalId);
  },

  /** Test-only: move an approval's deadline (to simulate time passing). */
  setApprovalExpiresAtForTests(approvalId: string, iso: string): void {
    db.prepare("UPDATE approvals SET expires_at = ? WHERE id = ?").run(iso, approvalId);
  },

  /** Hand a claimed approval back to pending if execution could not proceed. */
  unclaimApproval(approvalId: string): void {
    db.prepare("UPDATE approvals SET status = 'pending' WHERE id = ? AND status = 'resolving'").run(
      approvalId,
    );
  },

  resolveApproval(
    approvalId: string,
    fields: { status: ApprovalStatus; resolvedAt: string; resolvedBy?: string; result?: unknown },
  ): void {
    db.prepare(
      "UPDATE approvals SET status = ?, resolved_at = ?, resolved_by = ?, result_json = ? WHERE id = ?",
    ).run(
      fields.status,
      fields.resolvedAt,
      fields.resolvedBy ?? null,
      fields.result !== undefined ? JSON.stringify(fields.result) : null,
      approvalId,
    );
  },

  // ----------------------------------------------------------- idempotency
  getIdempotent(orgId: string, key: string): unknown | undefined {
    const r = db
      .prepare("SELECT response_json FROM idempotency WHERE org_id = ? AND key = ?")
      .get(orgId, key) as Row | undefined;
    return r ? JSON.parse(r.response_json) : undefined;
  },

  /**
   * Atomically claim an idempotency key BEFORE doing any work.
   *
   * Returns false when the key is already taken, which means a duplicate
   * request is in flight or already settled. Reserving after execution (the
   * old behaviour) left a window where two concurrent retries of the same
   * payment both passed the cache check and both spent — the x402 rail awaits
   * network I/O for up to 25s, so that window was wide open.
   */
  reserveIdempotent(
    orgId: string,
    key: string,
    opts: { requestHash?: string; ttlMs?: number } = {},
  ): boolean {
    try {
      const now = storeNowMs();
      db.prepare(
        `INSERT INTO idempotency (org_id, key, response_json, request_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        orgId,
        key,
        JSON.stringify({ status: "in_flight", at: nowIso() }),
        opts.requestHash ?? null,
        new Date(now).toISOString(),
        new Date(now + (opts.ttlMs ?? idempotencyTtlMs())).toISOString(),
      );
      return true;
    } catch {
      return false; // UNIQUE(org_id, key) violated — someone else owns it
    }
  },

  /** Release a reservation so a genuinely failed attempt can be retried. */
  releaseIdempotent(orgId: string, key: string): void {
    db.prepare("DELETE FROM idempotency WHERE org_id = ? AND key = ?").run(orgId, key);
  },

  setIdempotent(orgId: string, key: string, response: unknown): void {
    // Upsert the response only: the request hash and retention expiry stamped
    // at reservation must survive the final write.
    const now = storeNowMs();
    db.prepare(
      `INSERT INTO idempotency (org_id, key, response_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(org_id, key) DO UPDATE SET response_json = excluded.response_json`,
    ).run(
      orgId,
      key,
      JSON.stringify(response),
      new Date(now).toISOString(),
      new Date(now + idempotencyTtlMs()).toISOString(),
    );
  },

  /** Request hash and retention expiry stored with an idempotency key. */
  getIdempotentMeta(
    orgId: string,
    key: string,
  ): { requestHash?: string; createdAt?: string; expiresAt?: string } | undefined {
    const r = db
      .prepare(
        "SELECT request_hash, created_at, expires_at FROM idempotency WHERE org_id = ? AND key = ?",
      )
      .get(orgId, key) as Row | undefined;
    if (!r) return undefined;
    return {
      ...(r.request_hash && { requestHash: String(r.request_hash) }),
      ...(r.created_at && { createdAt: String(r.created_at) }),
      ...(r.expires_at && { expiresAt: String(r.expires_at) }),
    };
  },

  // --------------------------------------------------------------- freezes
  addFreeze(orgId: string, agentId: string | undefined, reason: string): void {
    db.prepare("INSERT INTO freezes (org_id, agent_id, reason, at) VALUES (?, ?, ?, ?)").run(
      orgId,
      agentId ?? null,
      reason,
      nowIso(),
    );
  },

  listFreezes(orgId: string, limit = 50): FreezeRow[] {
    return (
      db
        .prepare("SELECT * FROM freezes WHERE org_id = ? ORDER BY id DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as number,
      orgId: r.org_id as string,
      agentId: (r.agent_id as string | null) ?? undefined,
      reason: r.reason as string,
      at: r.at as string,
    }));
  },

  listDecisionsForAgent(orgId: string, agentId: string, limit = 50): DecisionRow[] {
    const rows = db
      .prepare("SELECT * FROM decisions WHERE org_id = ? AND agent_id = ? ORDER BY id DESC LIMIT ?")
      .all(orgId, agentId, limit) as Row[];
    return rows.map(decisionFromRow);
  },

  listRunsForAgent(orgId: string, agentId: string, limit = 50): RunRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM runs WHERE org_id = ? AND agent_id = ? ORDER BY started_at DESC LIMIT ?",
        )
        .all(orgId, agentId, limit) as Row[]
    ).map(rowToRun);
  },

  // ---------------------------------------------------------- agent groups
  createAgentGroup(orgId: string, name: string, budgetId?: string): AgentGroupRecord {
    const row: AgentGroupRecord = {
      id: id("agrp"),
      orgId,
      name,
      status: "active",
      createdAt: nowIso(),
      budgetId,
    };
    db.prepare(
      "INSERT INTO agent_groups (id, org_id, name, status, created_at, budget_id) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(row.id, row.orgId, row.name, row.status, row.createdAt, budgetId ?? null);
    return row;
  },

  listAgentGroups(orgId: string): AgentGroupRecord[] {
    return (db.prepare("SELECT * FROM agent_groups WHERE org_id = ?").all(orgId) as Row[]).map(
      rowToAgentGroup,
    );
  },

  getAgentGroupAnyOrg(groupId: string): AgentGroupRecord | undefined {
    const r = db.prepare("SELECT * FROM agent_groups WHERE id = ?").get(groupId) as Row | undefined;
    return r ? rowToAgentGroup(r) : undefined;
  },

  setAgentGroupBudget(groupId: string, budgetId: string | null): void {
    db.prepare("UPDATE agent_groups SET budget_id = ? WHERE id = ?").run(budgetId, groupId);
  },

  /** Assign an agent to its one spending budget. Label membership is independent. */
  assignAgentBudget(orgId: string, agentId: string, budgetId: string): "ok" | "busy" | "invalid" {
    return db.transaction(() => {
      const agent = this.getAgentAnyOrg(agentId);
      const budget = this.getDepartmentAnyOrg(budgetId);
      if (
        !agent ||
        agent.orgId !== orgId ||
        !budget ||
        budget.orgId !== orgId ||
        budget.status !== "active"
      )
        return "invalid";
      if (agent.budgetId === budgetId) return "ok";
      // A card-bound connection cannot be retargeted by a legacy budget route.
      if (db.prepare("SELECT 1 FROM abi_workspace_connections WHERE agent_id=?").get(agentId))
        return "invalid";
      const pendingApproval = db
        .prepare(
          "SELECT 1 FROM approvals WHERE org_id = ? AND agent_id = ? AND status IN ('pending', 'resolving') LIMIT 1",
        )
        .get(orgId, agentId);
      const pendingEscrow = db
        .prepare(
          "SELECT 1 FROM escrows WHERE org_id = ? AND (payer_agent_id = ? OR payee_agent_id = ?) AND state IN ('locked', 'settling') LIMIT 1",
        )
        .get(orgId, agentId, agentId);
      const pendingSettlement = db
        .prepare(
          "SELECT 1 FROM settlement_attempts WHERE org_id = ? AND agent_id = ? AND state IN ('pending', 'broadcast', 'needs_review') LIMIT 1",
        )
        .get(orgId, agentId);
      const accounts = this.getAccountMap(orgId);
      const legacyHeld = accounts.get(accountId("agent", agentId, "held"))?.balanceMicro ?? 0n;
      if (pendingApproval || pendingEscrow || pendingSettlement || legacyHeld > 0n) return "busy";
      const legacyId = accountId("agent", agentId, "available");
      const legacyAvailable = accounts.get(legacyId)?.balanceMicro ?? 0n;
      if (legacyAvailable < 0n) return "busy";
      if (legacyAvailable > 0n)
        this.applyEntries(orgId, [
          {
            id: id("j"),
            orgId,
            memo: `migrate_agent_balance:${agentId}:${budgetId}`,
            createdAt: nowIso(),
            lines: [
              { accountId: legacyId, deltaMicro: -legacyAvailable },
              {
                accountId: accountId("department", budgetId, "available"),
                deltaMicro: legacyAvailable,
              },
            ],
          },
        ]);
      db.prepare("UPDATE agents SET budget_id = ? WHERE id = ? AND org_id = ?").run(
        budgetId,
        agentId,
        orgId,
      );
      return "ok";
    })();
  },

  findAgentGroupByBudget(orgId: string, budgetId: string): AgentGroupRecord | undefined {
    const r = db
      .prepare(
        "SELECT * FROM agent_groups WHERE org_id = ? AND budget_id = ? AND status = 'active' LIMIT 1",
      )
      .get(orgId, budgetId) as Row | undefined;
    return r ? rowToAgentGroup(r) : undefined;
  },

  setAgentGroupStatus(groupId: string, status: "active" | "archived"): void {
    db.prepare("UPDATE agent_groups SET status = ? WHERE id = ?").run(status, groupId);
  },

  setAgentGroupAutoFund(groupId: string, config: AutoFundConfig | null): void {
    db.prepare("UPDATE agent_groups SET auto_fund_json = ? WHERE id = ?").run(
      config ? JSON.stringify(config) : null,
      groupId,
    );
  },

  /** Agents that belong to this ops label (multi-membership). */
  listGroupMemberIdsAnyOrg(groupId: string): string[] {
    return (
      db.prepare("SELECT agent_id FROM agent_group_members WHERE group_id = ?").all(groupId) as {
        agent_id: string;
      }[]
    ).map((r) => r.agent_id);
  },

  listAgentGroupIdsAnyOrg(agentId: string): string[] {
    return (
      db.prepare("SELECT group_id FROM agent_group_members WHERE agent_id = ?").all(agentId) as {
        group_id: string;
      }[]
    ).map((r) => r.group_id);
  },

  /**
   * Ops-label membership. `agent_group_members` is the only source of truth.
   *
   * This used to also mirror the first label into `profile.groupId` as a "soft
   * primary" (P8-T1). Two places to read meant two places to disagree: an agent
   * in three labels had one of them silently privileged, and removing that one
   * promoted an arbitrary other. The join table alone answers "which labels",
   * and nothing needs to answer "which label first".
   */
  addAgentToGroup(orgId: string, agentId: string, groupId: string): void {
    db.prepare(
      `INSERT OR IGNORE INTO agent_group_members (org_id, agent_id, group_id, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(orgId, agentId, groupId, nowIso());
  },

  /** Add a descriptive group label without changing spending authority. */
  assignAgentGroupLabel(orgId: string, agentId: string, groupId: string): "ok" | "invalid" {
    const agent = this.getAgentAnyOrg(agentId);
    const group = this.getAgentGroupAnyOrg(groupId);
    if (
      !agent ||
      agent.orgId !== orgId ||
      !group ||
      group.orgId !== orgId ||
      group.status !== "active"
    )
      return "invalid";
    this.addAgentToGroup(orgId, agentId, groupId);
    return "ok";
  },

  removeAgentFromGroup(agentId: string, groupId: string): void {
    db.prepare("DELETE FROM agent_group_members WHERE agent_id = ? AND group_id = ?").run(
      agentId,
      groupId,
    );
  },

  clearGroupMembers(groupId: string): void {
    const memberIds = this.listGroupMemberIdsAnyOrg(groupId);
    db.prepare("DELETE FROM agent_group_members WHERE group_id = ?").run(groupId);
    for (const agentId of memberIds) {
      const agent = this.getAgentAnyOrg(agentId);
      if (!agent || agent.profile.groupId !== groupId) continue;
      const rest = this.listAgentGroupIdsAnyOrg(agentId);
      const { groupId: _, ...profile } = agent.profile;
      this.setAgentProfile(agentId, rest[0] ? { ...profile, groupId: rest[0] } : profile);
    }
  },

  listAutoFundEnabledGroups(): AgentGroupRecord[] {
    return (db.prepare("SELECT * FROM agent_groups WHERE status = 'active'").all() as Row[])
      .map(rowToAgentGroup)
      .filter((g) => g.autoFund?.enabled);
  },

  lastAutoFundAt(groupId: string, agentId: string): string | undefined {
    const r = db
      .prepare(
        "SELECT at FROM auto_fund_runs WHERE group_id = ? AND agent_id = ? ORDER BY at DESC LIMIT 1",
      )
      .get(groupId, agentId) as { at: string } | undefined;
    return r?.at;
  },

  recordAutoFundRun(input: {
    orgId: string;
    groupId: string;
    agentId: string;
    amountMicro: MicroUsdc;
  }): void {
    db.prepare(
      `INSERT INTO auto_fund_runs (id, org_id, group_id, agent_id, amount_micro, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      id("afr"),
      input.orgId,
      input.groupId,
      input.agentId,
      input.amountMicro.toString(),
      nowIso(),
    );
  },

  listAutoFundRuns(
    orgId: string,
    limit = 40,
  ): {
    id: string;
    groupId: string;
    agentId: string;
    amountUsdc: string;
    at: string;
  }[] {
    return (
      db
        .prepare("SELECT * FROM auto_fund_runs WHERE org_id = ? ORDER BY at DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: r.id as string,
      groupId: r.group_id as string,
      agentId: r.agent_id as string,
      amountUsdc: formatMicroToUsdc(BigInt(r.amount_micro as string)),
      at: r.at as string,
    }));
  },

  // ---------------------------------------------------------- session keys
  createSessionKey(input: {
    orgId: string;
    agentId: string;
    label?: string;
    scopes?: string[];
    ttlHours?: number;
    /** x402 session budget in micro-USDC. Omitted = no session budget. */
    x402BudgetMicro?: MicroUsdc;
  }): SessionKeyRecord {
    const ttl = Math.min(Math.max(input.ttlHours ?? 24, 1), 24 * 30);
    const token = `pv_sess_${randomBytes(16).toString("hex")}`;
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + ttl * 3600_000).toISOString();
    // Least privilege on omission (audit NEW-4). This defaulted to
    // ["read","pay","escrow"], so a caller that forgot the field minted a key
    // with full spend authority — the same fail-open shape that M5 fixed on
    // the read side. A caller who wants to spend has to say so.
    const scopes = input.scopes?.length ? input.scopes : ["read"];
    const row: SessionKeyRecord = {
      id: id("sess"),
      orgId: input.orgId,
      agentId: input.agentId,
      token,
      label: input.label,
      scopes,
      ...(input.x402BudgetMicro !== undefined && {
        x402BudgetUsdc: formatMicroToUsdc(input.x402BudgetMicro),
        x402SpentUsdc: "0",
      }),
      expiresAt,
      createdAt,
    };
    db.prepare(
      `INSERT INTO session_keys (id, org_id, agent_id, token, label, scopes_json, expires_at, created_at, x402_budget_micro)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.orgId,
      row.agentId,
      hashSecret(token),
      input.label ?? null,
      JSON.stringify(scopes),
      expiresAt,
      createdAt,
      input.x402BudgetMicro !== undefined ? input.x402BudgetMicro.toString() : null,
    );
    const connection = db
      .prepare("SELECT id FROM abi_workspace_connections WHERE agent_id=?")
      .get(input.agentId) as { id: string } | undefined;
    if (connection)
      db.prepare(
        "INSERT INTO abi_workspace_credentials(session_id,connection_id) VALUES (?,?)",
      ).run(row.id, connection.id);
    return row;
  },

  replaceSessionKey(orgId: string, id: string): { id: string; token: string } | undefined {
    const token = `pv_sess_${randomBytes(16).toString("hex")}`;
    const r = db
      .prepare(
        "UPDATE session_keys SET token=? WHERE org_id=? AND id=? AND revoked_at IS NULL AND expires_at>?",
      )
      .run(hashSecret(token), orgId, id, nowIso());
    if (r.changes)
      db.prepare(
        "UPDATE abi_workspace_connections SET verified_at=NULL WHERE id IN (SELECT connection_id FROM abi_workspace_credentials WHERE session_id=?)",
      ).run(id);
    return r.changes ? { id, token } : undefined;
  },

  listSessionKeys(orgId: string, agentId?: string): Omit<SessionKeyRecord, "token">[] {
    const rows = agentId
      ? (db
          .prepare(
            "SELECT * FROM session_keys WHERE org_id = ? AND agent_id = ? ORDER BY created_at DESC",
          )
          .all(orgId, agentId) as Row[])
      : (db
          .prepare("SELECT * FROM session_keys WHERE org_id = ? ORDER BY created_at DESC")
          .all(orgId) as Row[]);
    return rows.map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      agentId: r.agent_id as string,
      label: (r.label as string | null) ?? undefined,
      scopes: JSON.parse(r.scopes_json as string) as string[],
      ...(r.x402_budget_micro != null && {
        x402BudgetUsdc: formatMicroToUsdc(parseMicroColumn(r.x402_budget_micro)),
        x402SpentUsdc: formatMicroToUsdc(this.sessionX402SpentMicro(r.id as string)),
      }),
      expiresAt: r.expires_at as string,
      revokedAt: (r.revoked_at as string | null) ?? undefined,
      createdAt: r.created_at as string,
    }));
  },

  revokeSessionKey(orgId: string, sessionId: string): boolean {
    const info = db
      .prepare(
        "UPDATE session_keys SET revoked_at = ? WHERE id = ? AND org_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), sessionId, orgId);
    return info.changes > 0;
  },

  revokeAllSessionKeys(agentId: string): number {
    const info = db
      .prepare("UPDATE session_keys SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL")
      .run(nowIso(), agentId);
    return info.changes;
  },

  // -------------------------------------------------------------- webhooks
  createWebhook(orgId: string, url: string): WebhookRow {
    const row: WebhookRow = {
      id: id("wh"),
      orgId,
      url,
      secret: `pv_whsec_${randomBytes(16).toString("hex")}`,
      createdAt: nowIso(),
    };
    db.prepare(
      "INSERT INTO webhooks (id, org_id, url, secret, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.id, row.orgId, row.url, row.secret, row.createdAt);
    return row;
  },

  listWebhooks(orgId: string): WebhookRow[] {
    return (db.prepare("SELECT * FROM webhooks WHERE org_id = ?").all(orgId) as Row[]).map(
      rowToWebhook,
    );
  },

  deleteWebhook(webhookId: string, orgId: string): boolean {
    const info = db
      .prepare("DELETE FROM webhooks WHERE id = ? AND org_id = ?")
      .run(webhookId, orgId);
    return info.changes > 0;
  },

  /** Issue a new signing secret (shown once). Old secret stops verifying immediately. */
  rotateWebhookSecret(webhookId: string, orgId: string): string | null {
    const existing = this.getWebhookAnyOrg(webhookId);
    if (!existing || existing.orgId !== orgId) return null;
    const secret = `pv_whsec_${randomBytes(16).toString("hex")}`;
    const info = db
      .prepare("UPDATE webhooks SET secret = ? WHERE id = ? AND org_id = ?")
      .run(secret, webhookId, orgId);
    return info.changes > 0 ? secret : null;
  },

  createDelivery(args: {
    orgId: string;
    webhookId: string;
    event: string;
    payload: unknown;
    url: string;
  }): number {
    const info = db
      .prepare(
        `INSERT INTO webhook_deliveries (org_id, webhook_id, event, payload_json, url, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(
        args.orgId,
        args.webhookId,
        args.event,
        JSON.stringify(args.payload),
        args.url,
        nowIso(),
      );
    return Number(info.lastInsertRowid);
  },

  updateDelivery(
    deliveryId: number,
    fields: {
      status: string;
      attempts: number;
      lastError?: string;
      deliveredAt?: string;
      nextAttemptAt?: string;
    },
  ): void {
    db.prepare(
      "UPDATE webhook_deliveries SET status = ?, attempts = ?, last_error = ?, delivered_at = ?, next_attempt_at = ? WHERE id = ?",
    ).run(
      fields.status,
      fields.attempts,
      fields.lastError ?? null,
      fields.deliveredAt ?? null,
      fields.nextAttemptAt ?? null,
      deliveryId,
    );
  },

  /**
   * Expire in-flight deliveries whose retry timers were lost (process restart).
   * Without this the webhook log accumulates forever-pending "stale" rows.
   */
  expireStaleWebhookDeliveries(maxAgeMs = 60 * 60_000): number {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const info = db
      .prepare(
        `UPDATE webhook_deliveries
         SET status = 'failed',
             last_error = COALESCE(last_error, 'Delivery abandoned after process restart / timeout')
         WHERE status = 'pending' AND created_at < ?`,
      )
      .run(cutoff);
    return info.changes;
  },

  listDeliveries(orgId: string, limit = 50): WebhookDeliveryRow[] {
    this.expireStaleWebhookDeliveries();
    return (
      db
        .prepare("SELECT * FROM webhook_deliveries WHERE org_id = ? ORDER BY id DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map(rowToDelivery);
  },

  createNotification(args: {
    orgId: string;
    kind: string;
    title: string;
    body: string;
    link?: string | null;
    severity: NotificationSeverity;
    ref?: string | null;
  }): NotificationRow {
    const createdAt = nowIso();
    const info = db
      .prepare(
        `INSERT INTO notifications (org_id, kind, title, body, link, severity, ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.orgId,
        args.kind,
        args.title,
        args.body,
        args.link ?? null,
        args.severity,
        args.ref ?? null,
        createdAt,
      );
    return {
      id: Number(info.lastInsertRowid),
      orgId: args.orgId,
      kind: args.kind,
      title: args.title,
      body: args.body,
      link: args.link ?? null,
      severity: args.severity,
      ref: args.ref ?? null,
      createdAt,
      readAt: null,
    };
  },

  /** True when the same org/kind/title/body was recorded within `windowMs` (fan-out dedupe). */
  hasRecentNotification(
    args: { orgId: string; kind: string; title: string; body: string },
    windowMs = 10_000,
  ): boolean {
    const cutoff = new Date(Date.now() - windowMs).toISOString();
    const row = db
      .prepare(
        `SELECT 1 FROM notifications
         WHERE org_id = ? AND kind = ? AND title = ? AND body = ? AND created_at >= ? LIMIT 1`,
      )
      .get(args.orgId, args.kind, args.title, args.body, cutoff);
    return Boolean(row);
  },

  /** Newest first. `before` is an id cursor for the next page. */
  listNotifications(
    orgId: string,
    opts: { limit?: number; before?: number; unreadOnly?: boolean } = {},
  ): NotificationRow[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 30, 100));
    const clauses = ["org_id = ?"];
    const params: unknown[] = [orgId];
    if (opts.before) {
      clauses.push("id < ?");
      params.push(opts.before);
    }
    if (opts.unreadOnly) clauses.push("read_at IS NULL");
    params.push(limit);
    return (
      db
        .prepare(
          `SELECT * FROM notifications WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`,
        )
        .all(...params) as Row[]
    ).map(rowToNotification);
  },

  countUnreadNotifications(orgId: string): number {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE org_id = ? AND read_at IS NULL")
      .get(orgId) as { n: number };
    return Number(row.n);
  },

  markNotificationRead(orgId: string, notificationId: number): boolean {
    const info = db
      .prepare(
        "UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND org_id = ?",
      )
      .run(nowIso(), notificationId, orgId);
    return info.changes > 0;
  },

  markAllNotificationsRead(orgId: string): number {
    const info = db
      .prepare("UPDATE notifications SET read_at = ? WHERE org_id = ? AND read_at IS NULL")
      .run(nowIso(), orgId);
    return info.changes;
  },

  getNotificationSettings(orgId: string): { email: string | null; emailEnabled: boolean } {
    const row = db
      .prepare("SELECT email, email_enabled FROM notification_settings WHERE org_id = ?")
      .get(orgId) as { email: string | null; email_enabled: number } | undefined;
    return { email: row?.email ?? null, emailEnabled: row ? row.email_enabled === 1 : true };
  },

  setNotificationSettings(
    orgId: string,
    fields: { email?: string | null; emailEnabled?: boolean },
  ): { email: string | null; emailEnabled: boolean } {
    const cur = this.getNotificationSettings(orgId);
    const email = fields.email === undefined ? cur.email : fields.email;
    const enabled = fields.emailEnabled ?? cur.emailEnabled;
    db.prepare(
      `INSERT INTO notification_settings (org_id, email, email_enabled, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET email = excluded.email,
         email_enabled = excluded.email_enabled, updated_at = excluded.updated_at`,
    ).run(orgId, email, enabled ? 1 : 0, nowIso());
    return { email, emailEnabled: enabled };
  },

  /** Email of the org's first active owner membership, if any. */
  // -------------------------------------------------------------- waitlist
  /**
   * Add an email to the waitlist. Idempotent: a repeat join changes nothing
   * and reports `created: false`, so callers can answer both the same way.
   */
  joinWaitlist(entry: { email: string; source?: string; referrer?: string; ipHash?: string }): {
    created: boolean;
    id: number;
  } {
    const info = db
      .prepare(
        "INSERT OR IGNORE INTO waitlist (email, created_at, source, referrer, ip_hash) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        entry.email,
        nowIso(),
        entry.source ?? null,
        entry.referrer ?? null,
        entry.ipHash ?? null,
      );
    if (info.changes > 0) return { created: true, id: Number(info.lastInsertRowid) };
    const row = db.prepare("SELECT id FROM waitlist WHERE email = ?").get(entry.email) as Row;
    return { created: false, id: Number(row.id) };
  },

  countWaitlist(): number {
    return Number((db.prepare("SELECT COUNT(*) AS n FROM waitlist").get() as Row).n);
  },

  listWaitlist(opts: { limit?: number; offset?: number } = {}): WaitlistRow[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 10_000);
    const offset = Math.max(opts.offset ?? 0, 0);
    return (
      db
        .prepare("SELECT * FROM waitlist ORDER BY id DESC LIMIT ? OFFSET ?")
        .all(limit, offset) as Row[]
    ).map((r) => ({
      id: Number(r.id),
      email: String(r.email),
      createdAt: String(r.created_at),
      source: (r.source as string | null) ?? undefined,
      referrer: (r.referrer as string | null) ?? undefined,
      notifyStatus: (r.notify_status as string | null) ?? undefined,
      notifiedAt: (r.notified_at as string | null) ?? undefined,
    }));
  },

  /** Owner alerts sent since `sinceIso` (the flood cap counts these). */
  countWaitlistNotifiedSince(sinceIso: string): number {
    return Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM waitlist WHERE notify_status = 'sent' AND notified_at >= ?",
          )
          .get(sinceIso) as Row
      ).n,
    );
  },

  markWaitlistNotify(id: number, status: string): void {
    db.prepare("UPDATE waitlist SET notify_status = ?, notified_at = ? WHERE id = ?").run(
      status.slice(0, 120),
      nowIso(),
      id,
    );
  },

  // ---------------------------------------------------------- KYC / KYA

  // ----------------------------------------------------------- products
  createProduct(input: {
    orgId: string;
    name: string;
    description?: string;
    category?: string;
    priceMicro: string;
    currency?: string;
    stockLevel?: number;
    vendorId: string;
    images?: string[];
    attributes?: Record<string, unknown>;
  }): ProductRecord {
    const now = nowIso();
    const row: ProductRecord = {
      id: id("prod"),
      orgId: input.orgId,
      name: input.name,
      description: input.description ?? "",
      category: input.category ?? "",
      priceMicro: input.priceMicro,
      currency: (input.currency ?? "USDC").toUpperCase(),
      stockLevel: input.stockLevel ?? 0,
      vendorId: input.vendorId,
      images: input.images ?? [],
      attributes: input.attributes ?? {},
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      `INSERT INTO products (
         id, org_id, name, description, category, price_micro, currency,
         stock_level, vendor_id, images_json, attributes_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.orgId,
      row.name,
      row.description,
      row.category,
      row.priceMicro,
      row.currency,
      row.stockLevel,
      row.vendorId,
      JSON.stringify(row.images),
      JSON.stringify(row.attributes),
      row.createdAt,
      row.updatedAt,
    );
    return row;
  },

  /** Org-scoped read. Returns undefined when missing or owned by another org. */
  getProduct(orgId: string, productId: string): ProductRecord | undefined {
    const r = db
      .prepare("SELECT * FROM products WHERE id = ? AND org_id = ?")
      .get(productId, orgId) as Row | undefined;
    if (!r) return undefined;
    return rowToProduct(r);
  },

  isComplianceGrandfathered(orgId: string): boolean {
    const r = db
      .prepare("SELECT compliance_grandfathered AS g FROM orgs WHERE id = ?")
      .get(orgId) as Row | undefined;
    return Number(r?.g ?? 0) === 1;
  },

  __setComplianceGrandfatheredForTests(orgId: string): void {
    db.prepare("UPDATE orgs SET compliance_grandfathered = 1 WHERE id = ?").run(orgId);
  },

  getOrgKyc(orgId: string): KycRecord | undefined {
    const r = db.prepare("SELECT * FROM org_kyc WHERE org_id = ?").get(orgId) as Row | undefined;
    if (!r) return undefined;
    return {
      orgId: r.org_id,
      subjectUserId: r.subject_user_id ?? undefined,
      entityType: r.entity_type === "business" ? "business" : "individual",
      legalName: r.legal_name,
      businessName: r.business_name ?? undefined,
      registrationNumber: r.registration_number ?? undefined,
      country: r.country,
      ageAttested: Number(r.age_attested) === 1,
      sanctionsAttested: Number(r.sanctions_attested) === 1,
      pepDeclared: Number(r.pep_declared) === 1,
      intendedUse: r.intended_use,
      expectedMonthlyVolume: r.expected_volume,
      status: r.status,
      riskTier: r.risk_tier,
      statusReasons: JSON.parse(r.status_reasons_json || "[]") as string[],
      termsVersion: r.terms_version ?? undefined,
      termsAcceptedAt: r.terms_accepted_at ?? undefined,
      submittedAt: r.submitted_at ?? undefined,
      verifiedAt: r.verified_at ?? undefined,
      updatedAt: r.updated_at,
    };
  },

  upsertOrgKyc(rec: Omit<KycRecord, "updatedAt">): KycRecord {
    const now = nowIso();
    db.prepare(
      `INSERT INTO org_kyc (org_id, subject_user_id, entity_type, legal_name, business_name,
         registration_number, country, age_attested, sanctions_attested, pep_declared, intended_use,
         expected_volume, status, risk_tier, status_reasons_json, terms_version, terms_accepted_at,
         submitted_at, verified_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id) DO UPDATE SET subject_user_id = excluded.subject_user_id,
         entity_type = excluded.entity_type, legal_name = excluded.legal_name,
         business_name = excluded.business_name, registration_number = excluded.registration_number,
         country = excluded.country, age_attested = excluded.age_attested,
         sanctions_attested = excluded.sanctions_attested, pep_declared = excluded.pep_declared,
         intended_use = excluded.intended_use, expected_volume = excluded.expected_volume,
         status = excluded.status, risk_tier = excluded.risk_tier,
         status_reasons_json = excluded.status_reasons_json, terms_version = excluded.terms_version,
         terms_accepted_at = excluded.terms_accepted_at, submitted_at = excluded.submitted_at,
         verified_at = excluded.verified_at, updated_at = excluded.updated_at`,
    ).run(
      rec.orgId,
      rec.subjectUserId ?? null,
      rec.entityType,
      rec.legalName,
      rec.businessName ?? null,
      rec.registrationNumber ?? null,
      rec.country,
      rec.ageAttested ? 1 : 0,
      rec.sanctionsAttested ? 1 : 0,
      rec.pepDeclared ? 1 : 0,
      rec.intendedUse,
      rec.expectedMonthlyVolume,
      rec.status,
      rec.riskTier,
      JSON.stringify(rec.statusReasons),
      rec.termsVersion ?? null,
      rec.termsAcceptedAt ?? null,
      rec.submittedAt ?? null,
      rec.verifiedAt ?? null,
      now,
    );
    return this.getOrgKyc(rec.orgId)!;
  },

  getAgentKya(orgId: string, agentId: string): KyaRecord | undefined {
    const r = db
      .prepare("SELECT * FROM agent_kya WHERE agent_id = ? AND org_id = ?")
      .get(agentId, orgId) as Row | undefined;
    return r ? kyaFromRow(r) : undefined;
  },

  listAgentKya(orgId: string): KyaRecord[] {
    return (db.prepare("SELECT * FROM agent_kya WHERE org_id = ?").all(orgId) as Row[]).map(
      kyaFromRow,
    );
  },

  upsertAgentKya(rec: Omit<KyaRecord, "updatedAt">): KyaRecord {
    db.prepare(
      `INSERT INTO agent_kya (agent_id, org_id, purpose, operator, model, provider,
         allowed_categories_json, allowed_counterparties_json, status, attested_by_user_id,
         attested_by_name, attested_at, suspended_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET purpose = excluded.purpose, operator = excluded.operator,
         model = excluded.model, provider = excluded.provider,
         allowed_categories_json = excluded.allowed_categories_json,
         allowed_counterparties_json = excluded.allowed_counterparties_json,
         status = excluded.status, attested_by_user_id = excluded.attested_by_user_id,
         attested_by_name = excluded.attested_by_name, attested_at = excluded.attested_at,
         suspended_reason = excluded.suspended_reason, updated_at = excluded.updated_at
       WHERE agent_kya.org_id = excluded.org_id`,
    ).run(
      rec.agentId,
      rec.orgId,
      rec.purpose,
      rec.operator,
      rec.model ?? null,
      rec.provider ?? null,
      JSON.stringify(rec.allowedCategories),
      JSON.stringify(rec.allowedCounterparties),
      rec.status,
      rec.attestedByUserId ?? null,
      rec.attestedByName ?? null,
      rec.attestedAt ?? null,
      rec.suspendedReason ?? null,
      nowIso(),
    );
    return this.getAgentKya(rec.orgId, rec.agentId)!;
  },

  addComplianceEvent(e: {
    orgId: string;
    subjectKind: "org" | "agent";
    subjectId: string;
    action: string;
    actor?: string;
    detail?: Record<string, unknown>;
  }): void {
    db.prepare(
      `INSERT INTO compliance_events (org_id, subject_kind, subject_id, action, actor, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      e.orgId,
      e.subjectKind,
      e.subjectId,
      e.action,
      e.actor ?? null,
      JSON.stringify(e.detail ?? {}),
      nowIso(),
    );
  },

  listComplianceEvents(orgId: string, limit = 50): ComplianceEventRow[] {
    return (
      db
        .prepare("SELECT * FROM compliance_events WHERE org_id = ? ORDER BY id DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map((r) => ({
      id: Number(r.id),
      subjectKind: r.subject_kind,
      subjectId: r.subject_id,
      action: r.action,
      actor: r.actor ?? undefined,
      detail: JSON.parse(r.detail_json || "{}") as Record<string, unknown>,
      createdAt: r.created_at,
    }));
  },

  /** Recent-activity counters for KYA anomaly flags (read-only). */
  agentActivityStats(orgId: string, agentId: string): AgentActivityStats {
    const now = storeNowMs();
    const since24 = new Date(now - 24 * 3_600_000).toISOString();
    const d = db
      .prepare(
        `SELECT COUNT(*) AS n,
                SUM(CASE WHEN outcome = 'deny' THEN 1 ELSE 0 END) AS denies,
                SUM(CASE WHEN rule_ids_json LIKE '%kya_out_of_scope%' THEN 1 ELSE 0 END) AS oos
         FROM decisions WHERE org_id = ? AND agent_id = ? AND at >= ?`,
      )
      .get(orgId, agentId, since24) as Row;
    const pays = (sinceMs: number) =>
      Number(
        (
          db
            .prepare("SELECT COUNT(*) AS n FROM pay_events WHERE agent_id = ? AND at_ms >= ?")
            .get(agentId, sinceMs) as Row
        ).n,
      );
    const fresh = db
      .prepare(
        `SELECT COUNT(DISTINCT lower(destination)) AS n FROM pay_events p
         WHERE p.agent_id = ? AND p.at_ms >= ? AND p.destination IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM pay_events q WHERE q.agent_id = p.agent_id
             AND q.at_ms < ? AND lower(q.destination) = lower(p.destination))`,
      )
      .get(agentId, now - 24 * 3_600_000, now - 24 * 3_600_000) as Row;
    return {
      decisions24h: Number(d.n ?? 0),
      denials24h: Number(d.denies ?? 0),
      outOfScope24h: Number(d.oos ?? 0),
      pays1h: pays(now - 3_600_000),
      pays7d: pays(now - 7 * 24 * 3_600_000),
      newCounterparties24h: Number(fresh.n ?? 0),
    };
  },

  recordTermsAcceptance(userId: string, version: string): void {
    db.prepare("UPDATE users SET terms_version = ?, terms_accepted_at = ? WHERE id = ?").run(
      version,
      nowIso(),
      userId,
    );
  },

  userTermsAcceptance(userId: string): { version?: string; acceptedAt?: string } {
    const r = db
      .prepare("SELECT terms_version, terms_accepted_at FROM users WHERE id = ?")
      .get(userId) as Row | undefined;
    return {
      version: r?.terms_version ?? undefined,
      acceptedAt: r?.terms_accepted_at ?? undefined,
    };
  },

  /** Emails of this org's active owners whose address is verified. */
  orgVerifiedOwnerEmails(orgId: string): string[] {
    return (
      db
        .prepare(
          `SELECT u.email AS email FROM memberships m JOIN users u ON u.id = m.user_id
           WHERE m.org_id = ? AND m.role = 'owner' AND m.revoked_at IS NULL
             AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL`,
        )
        .all(orgId) as Row[]
    ).map((r) => String(r.email).toLowerCase());
  },

  /** True when a user with this email exists, is enabled and verified. */
  isVerifiedUserEmail(email: string): boolean {
    return Boolean(
      db
        .prepare(
          "SELECT 1 FROM users WHERE email = ? AND disabled_at IS NULL AND email_verified_at IS NOT NULL",
        )
        .get(email.toLowerCase()),
    );
  },

  getOrgOwnerEmail(orgId: string): string | null {
    const row = db
      .prepare(
        `SELECT u.email AS email FROM memberships m JOIN users u ON u.id = m.user_id
         WHERE m.org_id = ? AND m.role = 'owner' AND m.revoked_at IS NULL AND u.disabled_at IS NULL
         ORDER BY m.created_at ASC LIMIT 1`,
      )
      .get(orgId) as { email: string } | undefined;
    return row?.email ?? null;
  },

  /** Pending deliveries whose next_attempt_at is due (or null = immediately retryable). */
  listDueWebhookDeliveries(limit = 50): WebhookDeliveryRow[] {
    const now = nowIso();
    return (
      db
        .prepare(
          `SELECT * FROM webhook_deliveries
           WHERE status = 'pending'
             AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(now, limit) as Row[]
    ).map(rowToDelivery);
  },

  getWebhookAnyOrg(webhookId: string): WebhookRow | undefined {
    const r = db.prepare("SELECT * FROM webhooks WHERE id = ?").get(webhookId) as Row | undefined;
    return r ? rowToWebhook(r) : undefined;
  },

  /** Recent ledger journal entries, newest first, with parsed lines. */
  listJournals(
    orgId: string,
    limit = 100,
  ): {
    id: string;
    intentId?: string;
    memo: string;
    createdAt: string;
    lines: { accountId: string; deltaMicro: string }[];
  }[] {
    const rows = db
      .prepare(
        "SELECT * FROM journals WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(orgId, limit) as Row[];
    return rows.map((r) => ({
      id: r.id,
      intentId: r.intent_id ?? undefined,
      memo: r.memo,
      createdAt: r.created_at,
      lines: JSON.parse(r.lines_json),
    }));
  },

  // ------------------------------------------------------------- guardians
  createGuardian(orgId: string, name: string, role: GuardianRole): GuardianRow {
    const plaintext = `pv_guardian_${randomBytes(12).toString("hex")}`;
    const row: GuardianRow = {
      id: id("gdn"),
      orgId,
      name,
      role,
      guardianKey: plaintext,
      createdAt: nowIso(),
    };
    db.prepare(
      "INSERT INTO guardians (id, org_id, name, role, guardian_key, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(row.id, row.orgId, row.name, row.role, hashSecret(plaintext), row.createdAt);
    return row;
  },

  listGuardians(orgId: string): GuardianRow[] {
    return (
      db.prepare("SELECT * FROM guardians WHERE org_id = ? ORDER BY created_at").all(orgId) as Row[]
    ).map((r) => ({
      id: r.id as string,
      orgId: r.org_id as string,
      name: r.name as string,
      role: r.role as GuardianRole,
      guardianKey: r.guardian_key as string,
      createdAt: r.created_at as string,
      revokedAt: (r.revoked_at as string | null) ?? undefined,
      conditions: r.conditions_json
        ? (JSON.parse(r.conditions_json as string) as GuardianRow["conditions"])
        : undefined,
    }));
  },

  updateGuardian(
    orgId: string,
    guardianId: string,
    patch: {
      role?: GuardianRole;
      conditions?: GuardianRow["conditions"] | null;
    },
  ): GuardianRow | null {
    const row = this.listGuardians(orgId).find((g) => g.id === guardianId && !g.revokedAt);
    if (!row) return null;
    const role = patch.role ?? row.role;
    if (role === "owner") return null; // secondary guardians cannot become owner
    const conditions = patch.conditions === null ? undefined : (patch.conditions ?? row.conditions);
    db.prepare(
      "UPDATE guardians SET role = ?, conditions_json = ? WHERE id = ? AND org_id = ?",
    ).run(role, conditions ? JSON.stringify(conditions) : null, guardianId, orgId);
    return { ...row, role, conditions };
  },

  /** Resolve a Telegram user id to a guardian seat within one org. */
  findGuardianByTelegramUserId(orgId: string, telegramUserId: string): GuardianRow | undefined {
    const needle = telegramUserId.trim();
    if (!needle) return undefined;
    return this.listGuardians(orgId).find(
      (g) => !g.revokedAt && g.conditions?.telegramUserId?.trim() === needle,
    );
  },

  /** Secondary guardians authenticate here; the org's founding key is separate. */
  findGuardianByKey(key: string): GuardianRow | undefined {
    const hashed = lookupHash(key);
    let r = db
      .prepare("SELECT * FROM guardians WHERE guardian_key = ? AND revoked_at IS NULL")
      .get(hashed) as Row | undefined;
    if (!r) {
      r = db
        .prepare("SELECT * FROM guardians WHERE guardian_key = ? AND revoked_at IS NULL")
        .get(key) as Row | undefined;
      if (r && !isHashedSecret(String(r.guardian_key))) {
        db.prepare("UPDATE guardians SET guardian_key = ? WHERE id = ?").run(hashed, r.id);
      }
    }
    return r
      ? {
          id: r.id,
          orgId: r.org_id,
          name: r.name,
          role: r.role,
          guardianKey: r.guardian_key,
          createdAt: r.created_at,
        }
      : undefined;
  },

  revokeGuardian(guardianId: string, orgId: string): boolean {
    const info = db
      .prepare("UPDATE guardians SET revoked_at = ? WHERE id = ? AND org_id = ?")
      .run(nowIso(), guardianId, orgId);
    return info.changes > 0;
  },

  // ----------------------------------------------------------------- votes
  recordVote(v: VoteRow): void {
    db.prepare(
      `INSERT INTO approval_votes (approval_id, guardian_id, guardian_name, approve, at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(approval_id, guardian_id) DO UPDATE SET approve = excluded.approve, at = excluded.at`,
    ).run(v.approvalId, v.guardianId, v.guardianName, v.approve ? 1 : 0, v.at);
  },

  listVotes(approvalId: string): VoteRow[] {
    return (
      db.prepare("SELECT * FROM approval_votes WHERE approval_id = ?").all(approvalId) as Row[]
    ).map((r) => ({
      approvalId: r.approval_id,
      guardianId: r.guardian_id,
      guardianName: r.guardian_name,
      approve: !!r.approve,
      at: r.at,
    }));
  },

  // --------------------------------------------------------- subscriptions
  createSubscription(s: SubscriptionRow): void {
    db.prepare(
      `INSERT INTO subscriptions (id, org_id, agent_id, vendor, amount_micro, interval_hours, schedule_kind, status,
        created_at, next_run_at, runs, spent_micro, max_total_micro, memo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      s.id,
      s.orgId,
      s.agentId,
      s.vendor,
      s.amountMicro.toString(),
      s.intervalHours,
      s.kind,
      s.status,
      s.createdAt,
      s.nextRunAt,
      s.runs,
      s.spentMicro.toString(),
      s.maxTotalMicro?.toString() ?? null,
      s.memo ?? null,
    );
  },

  listSubscriptions(orgId: string): SubscriptionRow[] {
    return (
      db
        .prepare("SELECT * FROM subscriptions WHERE org_id = ? ORDER BY created_at DESC")
        .all(orgId) as Row[]
    ).map(rowToSub);
  },

  getSubscription(subId: string, orgId: string): SubscriptionRow | undefined {
    const r = db
      .prepare("SELECT * FROM subscriptions WHERE id = ? AND org_id = ?")
      .get(subId, orgId) as Row | undefined;
    return r ? rowToSub(r) : undefined;
  },

  /** Subscriptions whose next run is in the past. Driven by the sweep loop. */
  listDueSubscriptions(): SubscriptionRow[] {
    return (
      db
        .prepare("SELECT * FROM subscriptions WHERE status = 'active' AND next_run_at <= ?")
        .all(nowIso()) as Row[]
    ).map(rowToSub);
  },

  /**
   * Atomically move a due subscription to its next slot before charging it.
   * Without this claim, overlapping sweep ticks can see the same due row while
   * an x402 request is still awaiting network I/O and charge it twice.
   */
  claimSubscriptionRun(subId: string, expectedNextRunAt: string, nextRunAt: string): boolean {
    const info = db
      .prepare(
        "UPDATE subscriptions SET next_run_at = ? WHERE id = ? AND status = 'active' AND next_run_at = ?",
      )
      .run(nextRunAt, subId, expectedNextRunAt);
    return info.changes > 0;
  },

  setSubscriptionStatus(subId: string, status: SubscriptionStatus): void {
    db.prepare("UPDATE subscriptions SET status = ? WHERE id = ?").run(status, subId);
  },

  recordSubscriptionRun(args: {
    subId: string;
    chargedMicro: MicroUsdc;
    nextRunAt: string;
    error?: string;
    status?: SubscriptionStatus;
  }): void {
    // Accumulate in JS with bigints and write TEXT, the way every other money
    // column in this schema is handled.
    //
    // This used to do the arithmetic in SQL against a bound JS `number`, which
    // SQLite binds as REAL: `CAST(spent_micro AS INTEGER) + 2000000.0` yields
    // 2000000.0, stored as the string "2000000.0", and `BigInt("2000000.0")`
    // throws. Every subsequent read of the subscription list returned HTTP 500
    // — permanently, from the first successful charge onward. It stayed hidden
    // because the sweep that charges subscriptions never ran in production.
    const tx = db.transaction(() => {
      const row = db
        .prepare("SELECT spent_micro FROM subscriptions WHERE id = ?")
        .get(args.subId) as Row | undefined;
      if (!row) return;
      const spent = parseMicroColumn(row.spent_micro) + args.chargedMicro;
      db.prepare(
        `UPDATE subscriptions
         SET runs = runs + 1,
             spent_micro = ?,
             last_run_at = ?,
             next_run_at = ?,
             last_error = ?,
             status = COALESCE(?, status)
         WHERE id = ?`,
      ).run(
        spent.toString(),
        nowIso(),
        args.nextRunAt,
        args.error ?? null,
        args.status ?? null,
        args.subId,
      );
    });
    tx();
  },

  /** Finish a scheduler run that was parked for guardian approval. */
  resolveScheduledApproval(args: {
    subId: string;
    ok: boolean;
    chargedMicro: MicroUsdc;
    error?: string;
  }): SubscriptionRow | undefined {
    const tx = db.transaction(() => {
      const raw = db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(args.subId) as
        Row | undefined;
      if (!raw) return undefined;
      const sub = rowToSub(raw);
      const spent = sub.spentMicro + args.chargedMicro;
      const status: SubscriptionStatus = args.ok
        ? sub.kind === "one_shot"
          ? "completed"
          : sub.maxTotalMicro && spent >= sub.maxTotalMicro
            ? "exhausted"
            : "active"
        : sub.kind === "one_shot"
          ? "failed"
          : "active";
      db.prepare(
        `UPDATE subscriptions
         SET spent_micro = ?, last_error = ?, status = ?
         WHERE id = ?`,
      ).run(spent.toString(), args.error ?? null, status, sub.id);
      return rowToSub(db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(sub.id) as Row);
    });
    return tx();
  },

  // -------------------------------------------------------------- invoices
  createInvoice(row: Omit<InvoiceRow, "number"> & { number?: string }): InvoiceRow {
    const n =
      row.number ??
      `INV-${new Date().getFullYear()}-${String(
        (db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE org_id = ?").get(row.orgId) as Row)
          .n + 1,
      ).padStart(4, "0")}`;
    const full: InvoiceRow = { ...row, number: n };
    db.prepare(
      `INSERT INTO invoices (id, org_id, number, counterparty, amount_micro, status, issued_at, due_at, paid_at, job_id, run_id, memo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      full.id,
      full.orgId,
      full.number,
      full.counterparty,
      full.amountMicro.toString(),
      full.status,
      full.issuedAt,
      full.dueAt,
      full.paidAt ?? null,
      full.jobId ?? null,
      full.runId ?? null,
      full.memo ?? null,
    );
    return full;
  },

  listInvoices(orgId: string): InvoiceRow[] {
    return (
      db
        .prepare("SELECT * FROM invoices WHERE org_id = ? ORDER BY issued_at DESC")
        .all(orgId) as Row[]
    ).map(rowToInvoice);
  },

  getInvoice(id: string, orgId: string): InvoiceRow | undefined {
    const r = db.prepare("SELECT * FROM invoices WHERE id = ? AND org_id = ?").get(id, orgId) as
      Row | undefined;
    return r ? rowToInvoice(r) : undefined;
  },

  updateInvoiceStatus(id: string, status: InvoiceStatus, paidAt?: string): void {
    db.prepare("UPDATE invoices SET status = ?, paid_at = ? WHERE id = ?").run(
      status,
      paidAt ?? null,
      id,
    );
  },

  /** Marks overdue anything past its due date that is still unpaid. */
  sweepOverdueInvoices(orgId: string): void {
    db.prepare(
      "UPDATE invoices SET status = 'overdue' WHERE org_id = ? AND status = 'sent' AND due_at < ?",
    ).run(orgId, nowIso());
  },

  // ------------------------------------------------------------------ runs
  upsertRun(run: RunRow): void {
    db.prepare(
      `INSERT INTO runs (id, org_id, mission_id, title, agent_id, agent_name, status, started_at, finished_at, cost_micro, steps_json, deliverable_md)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         finished_at = excluded.finished_at,
         cost_micro = excluded.cost_micro,
         steps_json = excluded.steps_json,
         deliverable_md = excluded.deliverable_md`,
    ).run(
      run.id,
      run.orgId,
      run.missionId,
      run.title,
      run.agentId ?? null,
      run.agentName ?? null,
      run.status,
      run.startedAt,
      run.finishedAt ?? null,
      run.costMicro.toString(),
      JSON.stringify(run.steps),
      run.deliverableMd ?? null,
    );
  },

  listRuns(orgId: string, limit = 50): RunRow[] {
    return (
      db
        .prepare("SELECT * FROM runs WHERE org_id = ? ORDER BY started_at DESC LIMIT ?")
        .all(orgId, limit) as Row[]
    ).map(rowToRun);
  },

  /** Status + org of a run by id (ids are global primary keys). */
  getRunStatusAnyOrg(id: string): { orgId: string; status: string } | null {
    const row = db.prepare("SELECT org_id, status FROM runs WHERE id = ?").get(id) as
      { org_id: string; status: string } | undefined;
    return row ? { orgId: row.org_id, status: row.status } : null;
  },

  getRun(id: string, orgId: string): RunRow | undefined {
    const r = db.prepare("SELECT * FROM runs WHERE id = ? AND org_id = ?").get(id, orgId) as
      Row | undefined;
    return r ? rowToRun(r) : undefined;
  },

  // -------------------------------------------------------- reconciliation
  /**
   * Replay every journal from genesis and compare the derived balances to the
   * stored account balances. Any drift means a money bug — surface loudly.
   */
  reconcileOrg(orgId: string): {
    ok: boolean;
    accountsChecked: number;
    journalsReplayed: number;
    drift: { accountId: string; expectedMicro: string; actualMicro: string }[];
  } {
    return cached(`recon:${orgId}`, () => this.reconcileOrgUncached(orgId));
  },

  /** Full genesis replay. O(journals) — always go through reconcileOrg. */
  reconcileOrgUncached(orgId: string): {
    ok: boolean;
    accountsChecked: number;
    journalsReplayed: number;
    drift: { accountId: string; expectedMicro: string; actualMicro: string }[];
  } {
    const orgRow = db.prepare("SELECT deposit_micro FROM orgs WHERE id = ?").get(orgId) as
      Row | undefined;
    const expected = new Map<string, bigint>();
    for (const account of this.getAccountMap(orgId).values()) {
      expected.set(account.id, 0n);
    }
    if (orgRow?.deposit_micro) {
      expected.set(`org:${orgId}:available`, BigInt(orgRow.deposit_micro));
    }
    const journals = db
      .prepare("SELECT lines_json FROM journals WHERE org_id = ? ORDER BY created_at")
      .all(orgId) as Row[];
    for (const j of journals) {
      const lines = JSON.parse(j.lines_json) as { accountId: string; deltaMicro: string }[];
      for (const line of lines) {
        expected.set(
          line.accountId,
          (expected.get(line.accountId) ?? 0n) + BigInt(line.deltaMicro),
        );
      }
    }
    const drift: { accountId: string; expectedMicro: string; actualMicro: string }[] = [];
    for (const account of this.getAccountMap(orgId).values()) {
      const want = expected.get(account.id) ?? 0n;
      if (want !== account.balanceMicro) {
        drift.push({
          accountId: account.id,
          expectedMicro: want.toString(),
          actualMicro: account.balanceMicro.toString(),
        });
      }
    }
    return {
      ok: drift.length === 0,
      accountsChecked: expected.size,
      journalsReplayed: journals.length,
      drift,
    };
  },

  // ------------------------------------------------------- ledger backing

  /**
   * Retire the sandbox: put an org on live books in one atomic step.
   *
   * Sandbox mode let an org mint ledger balance ("Add simulated balance")
   * that never arrived on-chain, tracked in `unbacked_micro`. Live books may
   * only hold money that arrived at the vault, so this writes that simulated
   * money off instead of asking an owner to "send" it away by hand:
   *
   *  - USDC: one journal (memo `sandbox_writeoff:<reason>`) debits the
   *    simulated amount from org available first, then from agent / budget
   *    available balances, and credits the `external` contra account.
   *    `unbacked_micro` drops by the same amount, so the expected on-chain
   *    balance (-(external) - unbacked) does not move and reconciliation
   *    stays exact. Nothing is broadcast.
   *  - Other assets: while an org was in sandbox, every typed-in holding was
   *    a simulated top-up (on-chain detection only credits USDC), so each one
   *    is zeroed with a `sandbox_writeoff` vault event.
   *  - Money still locked in holds/escrows cannot be written off without
   *    breaking an in-flight payment; it stays counted in `unbacked_micro`
   *    (reported as `remainingUnbackedMicro`) so reconciliation still knows.
   *
   * Idempotent: an org already live with nothing simulated is a no-op.
   */
  retireSandbox(
    orgId: string,
    opts: { actor: string; reason: "go_live" | "migration" },
  ): {
    changed: boolean;
    previousMode: string;
    writtenOffMicro: bigint;
    remainingUnbackedMicro: bigint;
    journalId: string | null;
    assetsZeroed: { assetId: string; amountMicro: bigint }[];
  } {
    return db.transaction(() => {
      const row = db
        .prepare("SELECT ledger_mode, unbacked_micro FROM orgs WHERE id = ?")
        .get(orgId) as Row | undefined;
      if (!row) throw new Error("ORG_NOT_FOUND");
      const previousMode = (row.ledger_mode as string | null) ?? "sandbox";
      const wasSandbox = previousMode !== "live";
      const unbacked = BigInt((row.unbacked_micro as string | null) ?? "0");
      const memo = `sandbox_writeoff:${opts.reason}`;
      const createdAt = nowIso();

      let remaining = unbacked > 0n ? unbacked : 0n;
      let journalId: string | null = null;
      const accounts = [...this.getAccountMap(orgId).values()];
      const orgAvail = accounts.filter((a) => a.id === `org:${orgId}:available`);
      const others = accounts
        .filter(
          (a) =>
            a.id !== `org:${orgId}:available` &&
            (a.kind === "agent_available" ||
              a.kind === "dept_available" ||
              a.kind === "shared_available"),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      const lines: { accountId: string; deltaMicro: bigint }[] = [];
      for (const acct of [...orgAvail, ...others]) {
        if (remaining <= 0n) break;
        const take = acct.balanceMicro < remaining ? acct.balanceMicro : remaining;
        if (take <= 0n) continue;
        lines.push({ accountId: acct.id, deltaMicro: -take });
        remaining -= take;
      }
      const writtenOff = (unbacked > 0n ? unbacked : 0n) - remaining;
      if (writtenOff > 0n) {
        journalId = id("j");
        lines.push({ accountId: `org:${orgId}:external`, deltaMicro: writtenOff });
        this.applyEntries(orgId, [{ id: journalId, orgId, memo, createdAt, lines }]);
        db.prepare("UPDATE orgs SET unbacked_micro = ? WHERE id = ?").run(
          (unbacked - writtenOff).toString(),
          orgId,
        );
      }

      const assetsZeroed: { assetId: string; amountMicro: bigint }[] = [];
      if (wasSandbox) {
        const holdings = db
          .prepare(
            "SELECT asset_id, balance_micro FROM org_asset_balances WHERE org_id = ? AND asset_id != 'asset_usdc'",
          )
          .all(orgId) as Row[];
        for (const h of holdings) {
          const amount = BigInt((h.balance_micro as string | null) ?? "0");
          if (amount <= 0n) continue;
          const assetId = h.asset_id as string;
          this.setOrgAssetBalance(orgId, assetId, 0n);
          this.addVaultAssetEvent({
            orgId,
            assetId,
            kind: "out",
            amountMicro: amount,
            memo,
            counterparty: opts.actor,
          });
          assetsZeroed.push({ assetId, amountMicro: amount });
        }
      }

      if (wasSandbox) {
        db.prepare("UPDATE orgs SET ledger_mode = 'live' WHERE id = ?").run(orgId);
      }
      if (wasSandbox || writtenOff > 0n) bumpRevision();
      return {
        changed: wasSandbox || writtenOff > 0n || assetsZeroed.length > 0,
        previousMode,
        writtenOffMicro: writtenOff,
        remainingUnbackedMicro: unbacked - writtenOff,
        journalId,
        assetsZeroed,
      };
    })();
  },

  /** True for a pre-retirement row still flagged sandbox. */
  isLegacySandboxOrg(orgId: string): boolean {
    const r = db.prepare("SELECT ledger_mode FROM orgs WHERE id = ?").get(orgId) as Row | undefined;
    return Boolean(r) && r!.ledger_mode !== "live";
  },

  /** Org ids still on sandbox books (pre-retirement rows). */
  listSandboxOrgIds(): string[] {
    return (
      db
        .prepare("SELECT id FROM orgs WHERE ledger_mode IS NULL OR ledger_mode != 'live'")
        .all() as Row[]
    ).map((r) => r.id as string);
  },

  /** Ledger money not backed by vault funds. See `unbacked_micro` migration. */
  getUnbackedMicro(orgId: string): bigint {
    const r = db.prepare("SELECT unbacked_micro FROM orgs WHERE id = ?").get(orgId) as
      Row | undefined;
    return BigInt((r?.unbacked_micro as string | undefined) ?? "0");
  },

  /**
   * Record that ledger balance moved without a matching on-chain movement.
   * Positive for simulated credits (sandbox deposit), negative for simulated
   * debits (mock-rail settlement, book-only withdrawal).
   */
  addUnbackedMicro(orgId: string, deltaMicro: bigint): bigint {
    const next = this.getUnbackedMicro(orgId) + deltaMicro;
    db.prepare("UPDATE orgs SET unbacked_micro = ? WHERE id = ?").run(next.toString(), orgId);
    return next;
  },

  /**
   * What the vault's on-chain USDC balance should be if the books are true.
   *
   * Every internal credit is matched by a debit to the `external` contra
   * account, so `-(external)` is the net money the ledger believes it holds.
   * Subtracting the unbacked total leaves only money that really moved.
   */
  expectedOnchainMicro(orgId: string): bigint {
    const external = this.getAccountMap(orgId).get(`org:${orgId}:external`)?.balanceMicro ?? 0n;
    return -external - this.getUnbackedMicro(orgId);
  },

  listOrgIds(): string[] {
    return (db.prepare("SELECT id FROM orgs").all() as Row[]).map((r) => r.id as string);
  },

  // ---------------------------------------------------------------- metrics
  orgMetrics(orgId: string) {
    return cached(`metrics:${orgId}`, () => this.orgMetricsUncached(orgId));
  },

  orgMetricsUncached(orgId: string) {
    const one = (sql: string, ...params: unknown[]) =>
      (db.prepare(sql).get(...params) as Row).n as number;
    const decisionCounts = db
      .prepare("SELECT outcome, COUNT(*) AS n FROM decisions WHERE org_id = ? GROUP BY outcome")
      .all(orgId) as Row[];
    const balances = [...this.getAccountMap(orgId).values()];
    const sum = (kind: string) =>
      balances
        .filter((b) => b.kind === kind)
        .reduce((a, b) => a + b.balanceMicro, 0n)
        .toString();
    return {
      agents: one("SELECT COUNT(*) AS n FROM agents WHERE org_id = ?", orgId),
      decisions: Object.fromEntries(decisionCounts.map((r) => [r.outcome, r.n])),
      approvals: {
        pending: one(
          "SELECT COUNT(*) AS n FROM approvals WHERE org_id = ? AND status = 'pending'",
          orgId,
        ),
        total: one("SELECT COUNT(*) AS n FROM approvals WHERE org_id = ?", orgId),
      },
      escrows: {
        locked: one(
          "SELECT COUNT(*) AS n FROM escrows WHERE org_id = ? AND state = 'locked'",
          orgId,
        ),
        total: one("SELECT COUNT(*) AS n FROM escrows WHERE org_id = ?", orgId),
      },
      journals: one("SELECT COUNT(*) AS n FROM journals WHERE org_id = ?", orgId),
      webhookDeliveries: one(
        "SELECT COUNT(*) AS n FROM webhook_deliveries WHERE org_id = ?",
        orgId,
      ),
      balancesMicro: {
        orgAvailable: sum("org_available"),
        agentAvailable: sum("agent_available"),
        agentHeld: sum("agent_held"),
        deptAvailable: sum("dept_available"),
        sharedAvailable: sum("shared_available"),
        escrow: sum("escrow"),
        external: sum("external"),
      },
    };
  },

  // -------------------------------------------------------------- demo
  /** Dev-only: wipe everything and seed the Maya demo org. */
  /**
   * DESTRUCTIVE — deletes every organization in the database.
   *
   * Deliberately **not** reachable over HTTP. Until July 2026 this backed an
   * unauthenticated `POST /v1/demo/bootstrap`, which meant any anonymous
   * request could permanently erase every tenant's ledger, audit trail, agent
   * keys and vault private keys — making any on-chain funds unrecoverable.
   *
   * It survives only as a local-development affordance: `npm run db:reset`.
   * Do not export it through a route, a CLI flag, or an environment switch.
   */
  resetAllData() {
    const wipe = db.transaction(() => {
      for (const table of [
        // Child rows first — several of these carry FKs onto orgs/agents.
        "abi_external_sessions",
        "abi_managed_sends",
        "abi_managed_balances",
        "abi_managed_asset_wallets",
        "abi_managed_wallets",
        "abi_wallet_setup_attempts",
        "abi_customer_wallets",
        "abi_external_identities",
        "abi_key_wallet_grants",
        "abi_wallet_key_requests",
        "abi_account_token_activity",
        "abi_account_allocation_events",
        "abi_account_workspace_funds",
        "abi_card_period_limits",
        "abi_workspace_governance",
        "abi_workspace_member_controls",
        "abi_workspace_saved_vendors",
        "abi_card_services",
        "abi_workspace_chat",
        "abi_workspace_members",
        "abi_workspace_credentials",
        "abi_workspace_allocations",
        "abi_card_reservations",
        "abi_workspace_connections",
        "abi_workspace_cards",
        "abi_privy_test_wallets",
        "abi_workspaces",
        "webhook_deliveries",
        "webhooks",
        "approval_votes",
        "subscriptions",
        "guardians",
        "invoices",
        "runs",
        "freezes",
        "idempotency",
        "approvals",
        "escrows",
        "decisions",
        "pay_events",
        "known_counterparties",
        "merchants",
        "shared_wallet_members",
        "shared_wallets",
        "departments",
        "treasury_moves",
        "recovery_events",
        "session_keys",
        // Membership + auto-fund runs reference agent_groups/agents — wipe first
        // or FOREIGN KEY constraint fails and bootstrap returns opaque 500.
        "auto_fund_runs",
        "agent_group_members",
        "agent_groups",
        "chat_messages",
        "external_actions",
        "abi_memories",
        "agent_kya",
        "org_kyc",
        "compliance_events",
        "org_asset_balances",
        "onchain_deposits",
        "vault_asset_events",
        "policy_versions",
        "policies",
        "journals",
        "accounts",
        "vaults",
        "agents",
        "orgs",
      ]) {
        // assets are platform-seeded — do not wipe USDC registry
        db.prepare(`DELETE FROM ${table}`).run();
      }
    });
    wipe();
  },

  /**
   * Create a fresh, self-contained demo organization with two agents and a
   * seeded budget. **Non-destructive** — existing organizations are untouched,
   * so two people can try the demo without erasing each other.
   */
  seedDemoOrg() {
    const org = this.createOrg("Maya Research Desk", 100_000_000n); // $100 demo float
    // The bundled x402 seller runs on http://localhost:9402, so the "Buy
    // pricing report" mission needs localhost allowlisted. Only do that where
    // local sellers are permitted — in production it would be an SSRF primitive.
    if (localSellersAllowed()) {
      const t = this.getPolicyTemplate(org.id);
      this.setPolicyTemplate(org.id, {
        ...t,
        domainAllowlist: [...t.domainAllowlist, "localhost"],
      });
      this.addKnownCounterparty(org.id, "localhost");
    }
    const researchBudget = this.createDepartment(org.id, "Research");
    const researchGroup = this.createAgentGroup(org.id, "Research", researchBudget.id);
    const researcher = this.createAgent(org.id, "Researcher", researchBudget.id);
    const writer = this.createAgent(org.id, "Writer", researchBudget.id);
    this.addAgentToGroup(org.id, researcher.agentId, researchGroup.id);
    this.addAgentToGroup(org.id, writer.agentId, researchGroup.id);
    // Pre-fund the shared Research budget so the built-in "Research brief"
    // mission has spending capacity without an extra setup step.
    this.applyEntries(org.id, [
      {
        id: id("j"),
        orgId: org.id,
        memo: "seed_demo_budget",
        createdAt: new Date().toISOString(),
        lines: [
          { accountId: `org:${org.id}:available`, deltaMicro: -40_000_000n },
          {
            accountId: accountId("department", researchBudget.id, "available"),
            deltaMicro: 40_000_000n,
          },
        ],
      },
    ]);
    return {
      orgId: org.id,
      guardianKey: org.guardianKey,
      researcherAgentId: researcher.agentId,
      writerAgentId: writer.agentId,
      agentApiKey: researcher.apiKey,
      writerApiKey: writer.apiKey,
      vaultAddress: this.getVaultAddress(org.id)!,
      orgAvailableUsdc: "60",
    };
  },
};

/**
 * Tenant-scoped view of the store (roadmap P2-T4).
 *
 * Isolation used to be ~39 hand-written `row.orgId !== org.id` checks at call
 * sites. Every one I audited was correct, but the pattern is one forgotten
 * line away from a cross-tenant read, and nothing — not the compiler, not the
 * tests — would say so.
 *
 * This binds the organization once, at the point a request already knows it,
 * and returns readers that cannot be handed a different one. Deliberately NOT
 * `getAgent(orgId, agentId)`: those are two strings in a row, so a swapped
 * argument would type-check perfectly and fail at runtime, in production, on
 * the money path.
 *
 * Everything here returns `undefined`/`null`/`[]` for another org's row —
 * indistinguishable from "does not exist", which is also what a caller should
 * tell the client. Existence is itself information.
 *
 * Background jobs legitimately work across tenants. They keep the unscoped
 * readers, which are named `*AnyOrg` so the exceptions are greppable rather
 * than invisible.
 */
export function scopedStore(orgId: string) {
  const mine = <T extends { orgId: string }>(row: T | undefined | null): T | undefined =>
    row && row.orgId === orgId ? row : undefined;

  return {
    orgId,

    getAgent(agentId: string): AgentRow | undefined {
      return mine(store.getAgentAnyOrg(agentId));
    },
    getDepartment(deptId: string): DepartmentRow | undefined {
      return mine(store.getDepartmentAnyOrg(deptId));
    },
    getSharedWallet(walletId: string): SharedWalletRow | undefined {
      return mine(store.getSharedWalletAnyOrg(walletId));
    },
    getTreasuryMove(moveId: string): TreasuryMoveRow | undefined {
      return mine(store.getTreasuryMoveAnyOrg(moveId));
    },
    getAgentGroup(groupId: string): AgentGroupRecord | undefined {
      return mine(store.getAgentGroupAnyOrg(groupId));
    },
    getWebhook(webhookId: string): WebhookRow | undefined {
      return mine(store.getWebhookAnyOrg(webhookId));
    },

    /** Members of a group this org owns. Another org's group reads as empty. */
    listGroupMemberIds(groupId: string): string[] {
      return this.getAgentGroup(groupId) ? store.listGroupMemberIdsAnyOrg(groupId) : [];
    },

    /** Groups an agent of this org belongs to. */
    listAgentGroupIds(agentId: string): string[] {
      return this.getAgent(agentId) ? store.listAgentGroupIdsAnyOrg(agentId) : [];
    },

    /** Policy override for an agent of this org. */
    getAgentPolicyOverride(agentId: string): PolicyOverride | null {
      return this.getAgent(agentId) ? store.getAgentPolicyOverrideAnyOrg(agentId) : null;
    },
  };
}

export type ScopedStore = ReturnType<typeof scopedStore>;

// ------------------------------------------------------------ seller platform

export type SellerUsageMode = "paid" | "sandbox" | "denied";

export interface SellerUsageEventRow {
  id: string;
  sellerOrgId: string;
  offerId: string;
  buyerOrgId?: string;
  agentId?: string;
  mode: SellerUsageMode;
  amountMicro: string;
  settlementId?: string;
  createdAt: string;
}

export interface SellerAccessPolicyRow {
  id: string;
  sellerOrgId: string;
  offerId?: string;
  buyerOrgId?: string;
  agentId?: string;
  effect: "allow" | "deny";
  ratePerMinute?: number;
  ratePerDay?: number;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface SellerInvoiceLine {
  offerId: string;
  slug: string;
  title: string;
  version: string;
  calls: number;
  unitPriceMicro: string;
  amountMicro: string;
}

export interface SellerInvoiceRow {
  id: string;
  sellerOrgId: string;
  /** Human-facing statement number, unique per seller. */
  number: string;
  periodStart: string;
  periodEnd: string;
  totalMicro: string;
  /** ABI's platform fee for the period. Zero while pre-beta. */
  feeMicro: string;
  settlementCount: number;
  payoutAddress?: string;
  network?: string;
  lines: SellerInvoiceLine[];
  status: string;
  createdAt: string;
  emailedAt?: string;
}

export interface SellerSettlementRow {
  id: string;
  offerId?: string;
  buyerOrgId?: string;
  amountMicro: string;
  txHash?: string;
  state: string;
  createdAt: string;
}

export interface SellerUsageAlertRow {
  id: string;
  sellerOrgId: string;
  offerId?: string;
  thresholdCalls: number;
  lastFiredDay?: string;
  createdAt: string;
}

function optStr(v: unknown): string | undefined {
  return v === null || v === undefined || v === "" ? undefined : String(v);
}

function optNum(v: unknown): number | undefined {
  return v === null || v === undefined ? undefined : Number(v);
}

function rowToUsageEvent(r: Row): SellerUsageEventRow {
  return {
    id: String(r.id),
    sellerOrgId: String(r.seller_org_id),
    offerId: String(r.offer_id),
    buyerOrgId: optStr(r.buyer_org_id),
    agentId: optStr(r.agent_id),
    mode: String(r.mode) as SellerUsageMode,
    amountMicro: String(r.amount_micro),
    settlementId: optStr(r.settlement_id),
    createdAt: String(r.created_at),
  };
}

function rowToAccessPolicy(r: Row): SellerAccessPolicyRow {
  return {
    id: String(r.id),
    sellerOrgId: String(r.seller_org_id),
    offerId: optStr(r.offer_id),
    buyerOrgId: optStr(r.buyer_org_id),
    agentId: optStr(r.agent_id),
    effect: String(r.effect) === "deny" ? "deny" : "allow",
    ratePerMinute: optNum(r.rate_per_minute),
    ratePerDay: optNum(r.rate_per_day),
    note: String(r.note ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function rowToSellerInvoice(r: Row): SellerInvoiceRow {
  let lines: SellerInvoiceLine[] = [];
  try {
    lines = r.lines_json ? (JSON.parse(String(r.lines_json)) as SellerInvoiceLine[]) : [];
  } catch {
    lines = [];
  }
  return {
    id: String(r.id),
    sellerOrgId: String(r.seller_org_id),
    number: r.number ? String(r.number) : String(r.id),
    periodStart: String(r.period_start),
    periodEnd: String(r.period_end),
    totalMicro: String(r.total_micro),
    feeMicro: String(r.fee_micro ?? "0"),
    settlementCount: Number(r.settlement_count),
    payoutAddress: optStr(r.payout_address),
    network: optStr(r.network),
    lines,
    status: String(r.status),
    createdAt: String(r.created_at),
    emailedAt: optStr(r.emailed_at),
  };
}

function rowToSellerSettlement(r: Row): SellerSettlementRow {
  return {
    id: String(r.id),
    offerId: optStr(r.offer_id),
    buyerOrgId: optStr(r.buyer_org_id),
    amountMicro: String(r.amount_micro),
    txHash: optStr(r.tx_hash),
    state: String(r.state),
    createdAt: String(r.created_at),
  };
}

function rowToUsageAlert(r: Row): SellerUsageAlertRow {
  return {
    id: String(r.id),
    sellerOrgId: String(r.seller_org_id),
    offerId: optStr(r.offer_id),
    thresholdCalls: Number(r.threshold_calls),
    lastFiredDay: optStr(r.last_fired_day),
    createdAt: String(r.created_at),
  };
}

function normalizeEndpointUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return url.trim();
  }
}

/** `https://host:port` of a URL, lower-cased; "" when it does not parse. */
export function endpointOrigin(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch {
    return "";
  }
}

export const sellerStore = {
  /**
   * Offers that own a buyer pay destination (exact URL, normalized). Only an
   * offer from a verified owner counts: its endpoint passed verify at its
   * current terms AND the seller proved control of the URL's origin (or ABI
   * hosts it). The 402's payTo is public, so matching it proves nothing; an
   * unproven listing must never pause, gate, price or redirect payments to
   * someone else's URL.
   */
  findOffersByEndpoint(endpointUrl: string): OfferRow[] {
    const target = normalizeEndpointUrl(endpointUrl);
    return (
      db
        .prepare(
          `SELECT o.*, i.ownership_origin AS proof_origin FROM offers o
           JOIN offer_integrations i ON i.offer_id = o.id
           WHERE o.status IN ('verified', 'published', 'paused') AND i.last_verified_at IS NOT NULL
             AND (o.hosted = 1 OR i.ownership_verified_at IS NOT NULL)`,
        )
        .all() as Row[]
    )
      .filter(
        (r) =>
          Number(r.hosted) === 1 ||
          (typeof r.proof_origin === "string" &&
            r.proof_origin === endpointOrigin(String(r.endpoint_url))),
      )
      .map(rowToOffer)
      .filter((o) => normalizeEndpointUrl(o.endpointUrl) === target);
  },

  /** True when this offer is a verified owner of its endpoint (see findOffersByEndpoint). */
  isVerifiedOwnerOffer(offer: Pick<OfferRow, "id" | "endpointUrl">): boolean {
    return this.findOffersByEndpoint(offer.endpointUrl).some((o) => o.id === offer.id);
  },

  getOfferAnyOrg(offerId: string): OfferRow | undefined {
    const r = db.prepare("SELECT * FROM offers WHERE id = ?").get(offerId) as Row | undefined;
    return r ? rowToOffer(r) : undefined;
  },

  listDirectoryOffers(nowIsoStr = nowIso()): (OfferRow & {
    sellerName: string;
    website: string;
    payoutAddress?: string;
    supportEmail: string;
  })[] {
    return (
      (
        db
          .prepare(
            `SELECT o.*, i.ownership_origin, COALESCE(p.display_name, g.name) AS seller_name, COALESCE(p.website, '') AS seller_website,
                  p.payout_address AS seller_payout, COALESCE(p.support_email, '') AS seller_support
           FROM offers o
           JOIN orgs g ON g.id = o.org_id
           JOIN offer_integrations i ON i.offer_id = o.id
           LEFT JOIN seller_profiles p ON p.org_id = o.org_id
           WHERE o.status = 'published' AND o.directory_listed = 1
             AND o.archived_at IS NULL AND (o.sunset_at IS NULL OR o.sunset_at > ?)
             AND i.last_verified_at IS NOT NULL
             AND (o.hosted = 1 OR i.ownership_verified_at IS NOT NULL)
             AND p.payout_address IS NOT NULL AND p.payout_address != ''
           ORDER BY o.updated_at DESC`,
          )
          .all(nowIsoStr) as Row[]
      )
        // The directory and the pay resolver share one ownership rule: only a
        // verified owner of the endpoint is listed.
        .filter(
          (r) =>
            Number(r.hosted) === 1 ||
            (typeof r.ownership_origin === "string" &&
              r.ownership_origin === endpointOrigin(String(r.endpoint_url))),
        )
        .map((r) => ({
          ...rowToOffer(r),
          sellerName: String(r.seller_name),
          website: String(r.seller_website ?? ""),
          payoutAddress: optStr(r.seller_payout),
          supportEmail: String(r.seller_support ?? ""),
        }))
    );
  },

  listArchivedOffers(sellerOrgId: string): OfferRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM offers WHERE org_id = ? AND archived_at IS NOT NULL ORDER BY archived_at DESC",
        )
        .all(sellerOrgId) as Row[]
    ).map(rowToOffer);
  },

  recordUsage(input: {
    sellerOrgId: string;
    offerId: string;
    buyerOrgId?: string;
    agentId?: string;
    mode: SellerUsageMode;
    amountMicro?: string;
    settlementId?: string;
  }): SellerUsageEventRow {
    const row: SellerUsageEventRow = {
      id: id("susg"),
      sellerOrgId: input.sellerOrgId,
      offerId: input.offerId,
      buyerOrgId: input.buyerOrgId,
      agentId: input.agentId,
      mode: input.mode,
      amountMicro: input.amountMicro ?? "0",
      settlementId: input.settlementId,
      createdAt: nowIso(),
    };
    db.prepare(
      `INSERT INTO seller_usage_events (id, seller_org_id, offer_id, buyer_org_id, agent_id, mode, amount_micro, settlement_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.sellerOrgId,
      row.offerId,
      row.buyerOrgId ?? null,
      row.agentId ?? null,
      row.mode,
      row.amountMicro,
      row.settlementId ?? null,
      row.createdAt,
    );
    return row;
  },

  recordSettlement(input: {
    sellerOrgId: string;
    offerId: string;
    buyerOrgId?: string;
    amountMicro: string;
    txHash?: string;
  }): string {
    const settlementId = id("sset");
    db.prepare(
      `INSERT INTO seller_settlements (id, seller_org_id, offer_id, buyer_org_id, amount_micro, tx_hash, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'settled', ?)`,
    ).run(
      settlementId,
      input.sellerOrgId,
      input.offerId,
      input.buyerOrgId ?? null,
      input.amountMicro,
      input.txHash ?? null,
      nowIso(),
    );
    return settlementId;
  },

  settlementIdByTx(offerId: string, txHash: string): string | undefined {
    const r = db
      .prepare("SELECT id FROM seller_settlements WHERE offer_id = ? AND tx_hash = ? LIMIT 1")
      .get(offerId, txHash) as Row | undefined;
    return r ? String(r.id) : undefined;
  },

  /** Buyer merchant records created by connecting to this seller from the directory. */
  listBuyerConnections(
    sellerOrgId: string,
  ): { buyerOrgId: string; key: string; offerId?: string; pinnedPayTo?: string }[] {
    const rows = db
      .prepare("SELECT org_id, key, meta_json FROM merchants WHERE meta_json LIKE ?")
      .all(`%${sellerOrgId}%`) as Row[];
    const out: { buyerOrgId: string; key: string; offerId?: string; pinnedPayTo?: string }[] = [];
    for (const r of rows) {
      let meta: Record<string, unknown>;
      try {
        meta = JSON.parse(String(r.meta_json)) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (meta.sellerOrgId !== sellerOrgId || meta.source !== "abi-directory") continue;
      const gateway = meta.gateway as { payoutAddress?: unknown } | undefined;
      out.push({
        buyerOrgId: String(r.org_id),
        key: String(r.key),
        offerId: typeof meta.offerId === "string" ? meta.offerId : undefined,
        pinnedPayTo: typeof gateway?.payoutAddress === "string" ? gateway.payoutAddress : undefined,
      });
    }
    return out;
  },

  recordUnknownSettle(input: {
    offerId: string;
    sellerOrgId: string;
    buyerOrgId?: string;
    nonce: string;
    payer?: string;
    amountMicro: string;
    network: string;
    error: string;
  }): string {
    const rowId = id("hsu");
    db.prepare(
      `INSERT INTO hosted_settle_unknown (id, offer_id, seller_org_id, buyer_org_id, nonce, payer, amount_micro, network, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      rowId,
      input.offerId,
      input.sellerOrgId,
      input.buyerOrgId ?? null,
      input.nonce,
      input.payer ?? null,
      input.amountMicro,
      input.network,
      input.error,
      nowIso(),
    );
    return rowId;
  },

  listUnresolvedSettles(): { id: string; offerId: string; nonce: string; payer?: string }[] {
    return (
      db
        .prepare(
          "SELECT id, offer_id, nonce, payer FROM hosted_settle_unknown WHERE resolved_at IS NULL ORDER BY created_at ASC",
        )
        .all() as Row[]
    ).map((r) => ({
      id: String(r.id),
      offerId: String(r.offer_id),
      nonce: String(r.nonce),
      payer: r.payer ? String(r.payer) : undefined,
    }));
  },

  /** Fill in the buyer on a sale the resource server recorded before it knew who paid. */
  attachBuyer(settlementId: string, buyerOrgId: string, agentId?: string): void {
    db.prepare(
      "UPDATE seller_settlements SET buyer_org_id = COALESCE(buyer_org_id, ?) WHERE id = ?",
    ).run(buyerOrgId, settlementId);
    db.prepare(
      "UPDATE seller_usage_events SET buyer_org_id = COALESCE(buyer_org_id, ?), agent_id = COALESCE(agent_id, ?) WHERE settlement_id = ?",
    ).run(buyerOrgId, agentId ?? null, settlementId);
  },

  listUsage(sellerOrgId: string, sinceIso: string): SellerUsageEventRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM seller_usage_events WHERE seller_org_id = ? AND created_at >= ? ORDER BY created_at ASC",
        )
        .all(sellerOrgId, sinceIso) as Row[]
    ).map(rowToUsageEvent);
  },

  countCalls(input: {
    offerId?: string;
    sellerOrgId?: string;
    buyerOrgId?: string;
    agentId?: string;
    sinceIso: string;
    modes?: SellerUsageMode[];
  }): number {
    const where = ["created_at >= ?"];
    const args: unknown[] = [input.sinceIso];
    if (input.offerId) {
      where.push("offer_id = ?");
      args.push(input.offerId);
    }
    if (input.sellerOrgId) {
      where.push("seller_org_id = ?");
      args.push(input.sellerOrgId);
    }
    if (input.buyerOrgId) {
      where.push("buyer_org_id = ?");
      args.push(input.buyerOrgId);
    }
    if (input.agentId) {
      where.push("agent_id = ?");
      args.push(input.agentId);
    }
    const modes = input.modes ?? ["paid"];
    where.push(`mode IN (${modes.map(() => "?").join(",")})`);
    args.push(...modes);
    const r = db
      .prepare(`SELECT COUNT(*) AS c FROM seller_usage_events WHERE ${where.join(" AND ")}`)
      .get(...args) as Row;
    return Number(r.c);
  },

  listPolicies(sellerOrgId: string): SellerAccessPolicyRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM seller_access_policies WHERE seller_org_id = ? ORDER BY created_at ASC",
        )
        .all(sellerOrgId) as Row[]
    ).map(rowToAccessPolicy);
  },

  createPolicy(
    input: Omit<SellerAccessPolicyRow, "id" | "createdAt" | "updatedAt">,
  ): SellerAccessPolicyRow {
    const now = nowIso();
    const row: SellerAccessPolicyRow = { ...input, id: id("spol"), createdAt: now, updatedAt: now };
    db.prepare(
      `INSERT INTO seller_access_policies (id, seller_org_id, offer_id, buyer_org_id, agent_id, effect, rate_per_minute, rate_per_day, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.sellerOrgId,
      row.offerId ?? null,
      row.buyerOrgId ?? null,
      row.agentId ?? null,
      row.effect,
      row.ratePerMinute ?? null,
      row.ratePerDay ?? null,
      row.note,
      now,
      now,
    );
    return row;
  },

  deletePolicy(sellerOrgId: string, policyId: string): boolean {
    return (
      db
        .prepare("DELETE FROM seller_access_policies WHERE id = ? AND seller_org_id = ?")
        .run(policyId, sellerOrgId).changes === 1
    );
  },

  /** Idempotent per period: regenerating the same window returns the existing invoice. */
  generateInvoice(input: {
    sellerOrgId: string;
    periodStart: string;
    periodEnd: string;
    payoutAddress?: string;
    network?: string;
  }): { invoice: SellerInvoiceRow; created: boolean } {
    return db.transaction(() => {
      const existing = db
        .prepare(
          "SELECT * FROM seller_invoices WHERE seller_org_id = ? AND period_start = ? AND period_end = ?",
        )
        .get(input.sellerOrgId, input.periodStart, input.periodEnd) as Row | undefined;
      if (existing) return { invoice: rowToSellerInvoice(existing), created: false };
      const rows = db
        .prepare(
          `SELECT s.offer_id, s.amount_micro, o.slug, o.title, o.version, o.price_usdc_micro
           FROM seller_settlements s LEFT JOIN offers o ON o.id = s.offer_id
           WHERE s.seller_org_id = ? AND s.state = 'settled' AND s.created_at >= ? AND s.created_at < ?`,
        )
        .all(input.sellerOrgId, input.periodStart, input.periodEnd) as Row[];
      const byOffer = new Map<string, SellerInvoiceLine>();
      let total = 0n;
      for (const r of rows) {
        const amount = BigInt(String(r.amount_micro));
        total += amount;
        const offerId = String(r.offer_id ?? "unknown");
        const line = byOffer.get(offerId) ?? {
          offerId,
          slug: String(r.slug ?? offerId),
          title: String(r.title ?? ""),
          version: String(r.version ?? "v1"),
          calls: 0,
          unitPriceMicro: String(r.price_usdc_micro ?? "0"),
          amountMicro: "0",
        };
        line.calls += 1;
        line.amountMicro = (BigInt(line.amountMicro) + amount).toString();
        byOffer.set(offerId, line);
      }
      const seq =
        Number(
          (
            db
              .prepare("SELECT COUNT(*) AS c FROM seller_invoices WHERE seller_org_id = ?")
              .get(input.sellerOrgId) as Row
          ).c,
        ) + 1;
      const invoice: SellerInvoiceRow = {
        id: id("sinv"),
        sellerOrgId: input.sellerOrgId,
        number: `ABI-${input.periodStart.slice(0, 7).replace("-", "")}-${input.sellerOrgId
          .slice(-4)
          .toUpperCase()}-${String(seq).padStart(3, "0")}`,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        totalMicro: total.toString(),
        feeMicro: "0",
        settlementCount: rows.length,
        payoutAddress: input.payoutAddress,
        network: input.network,
        lines: [...byOffer.values()].sort((a, b) => a.slug.localeCompare(b.slug)),
        status: "issued",
        createdAt: nowIso(),
      };
      db.prepare(
        `INSERT INTO seller_invoices (id, seller_org_id, period_start, period_end, total_micro, settlement_count, payout_address, status, created_at, number, lines_json, fee_micro, network)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        invoice.id,
        invoice.sellerOrgId,
        invoice.periodStart,
        invoice.periodEnd,
        invoice.totalMicro,
        invoice.settlementCount,
        invoice.payoutAddress ?? null,
        invoice.status,
        invoice.createdAt,
        invoice.number,
        JSON.stringify(invoice.lines),
        invoice.feeMicro,
        invoice.network ?? null,
      );
      return { invoice, created: true };
    })();
  },

  getInvoice(sellerOrgId: string, invoiceId: string): SellerInvoiceRow | undefined {
    const r = db
      .prepare("SELECT * FROM seller_invoices WHERE id = ? AND seller_org_id = ?")
      .get(invoiceId, sellerOrgId) as Row | undefined;
    return r ? rowToSellerInvoice(r) : undefined;
  },

  markInvoiceEmailed(invoiceId: string): void {
    db.prepare("UPDATE seller_invoices SET emailed_at = ? WHERE id = ?").run(nowIso(), invoiceId);
  },

  listSettlements(
    sellerOrgId: string,
    opts: { sinceIso?: string; untilIso?: string; limit?: number } = {},
  ): SellerSettlementRow[] {
    return (
      db
        .prepare(
          `SELECT * FROM seller_settlements WHERE seller_org_id = ? AND created_at >= ? AND created_at < ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(
          sellerOrgId,
          opts.sinceIso ?? "0000",
          opts.untilIso ?? "9999",
          Math.min(opts.limit ?? 500, 5000),
        ) as Row[]
    ).map(rowToSellerSettlement);
  },

  listSellerOrgIds(): string[] {
    return (db.prepare("SELECT id FROM orgs WHERE kind = 'seller'").all() as Row[]).map((r) =>
      String(r.id),
    );
  },

  listInvoices(sellerOrgId: string): SellerInvoiceRow[] {
    return (
      db
        .prepare("SELECT * FROM seller_invoices WHERE seller_org_id = ? ORDER BY period_start DESC")
        .all(sellerOrgId) as Row[]
    ).map(rowToSellerInvoice);
  },

  payoutSummary(sellerOrgId: string): { settledMicro: string; count: number; lastTxHash?: string } {
    const r = db
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(CAST(amount_micro AS INTEGER)), 0) AS total,
                (SELECT tx_hash FROM seller_settlements WHERE seller_org_id = ? AND tx_hash IS NOT NULL ORDER BY created_at DESC LIMIT 1) AS last_tx
         FROM seller_settlements WHERE seller_org_id = ? AND state = 'settled'`,
      )
      .get(sellerOrgId, sellerOrgId) as Row;
    return {
      settledMicro: String(r.total ?? 0),
      count: Number(r.c),
      ...(r.last_tx ? { lastTxHash: String(r.last_tx) } : {}),
    };
  },

  deprecateOffer(input: {
    sellerOrgId: string;
    offerId: string;
    sunsetAt: string;
    successorOfferId?: string;
  }): void {
    db.prepare(
      `UPDATE offers SET deprecated_at = COALESCE(deprecated_at, ?), sunset_at = ?, successor_offer_id = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
    ).run(
      nowIso(),
      input.sunsetAt,
      input.successorOfferId ?? null,
      nowIso(),
      input.offerId,
      input.sellerOrgId,
    );
  },

  setOfferVersion(sellerOrgId: string, offerId: string, version: string): void {
    db.prepare("UPDATE offers SET version = ? WHERE id = ? AND org_id = ?").run(
      version,
      offerId,
      sellerOrgId,
    );
  },

  listAlerts(sellerOrgId: string): SellerUsageAlertRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM seller_usage_alerts WHERE seller_org_id = ? ORDER BY created_at ASC",
        )
        .all(sellerOrgId) as Row[]
    ).map(rowToUsageAlert);
  },

  createAlert(input: {
    sellerOrgId: string;
    offerId?: string;
    thresholdCalls: number;
  }): SellerUsageAlertRow {
    const row: SellerUsageAlertRow = {
      id: id("salrt"),
      sellerOrgId: input.sellerOrgId,
      offerId: input.offerId,
      thresholdCalls: input.thresholdCalls,
      createdAt: nowIso(),
    };
    db.prepare(
      "INSERT INTO seller_usage_alerts (id, seller_org_id, offer_id, threshold_calls, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(row.id, row.sellerOrgId, row.offerId ?? null, row.thresholdCalls, row.createdAt);
    return row;
  },

  deleteAlert(sellerOrgId: string, alertId: string): boolean {
    return (
      db
        .prepare("DELETE FROM seller_usage_alerts WHERE id = ? AND seller_org_id = ?")
        .run(alertId, sellerOrgId).changes === 1
    );
  },

  /** Marks the alert fired for `day`; false when it already fired that day. */
  claimAlertFiring(alertId: string, day: string): boolean {
    return (
      db
        .prepare(
          "UPDATE seller_usage_alerts SET last_fired_day = ? WHERE id = ? AND (last_fired_day IS NULL OR last_fired_day != ?)",
        )
        .run(day, alertId, day).changes === 1
    );
  },

  /** Other sellers' live offers on the same endpoint — a URL can only pay one seller. */
  endpointClaims(endpointUrl: string, exceptOrgId: string): OfferRow[] {
    return this.findOffersByEndpoint(endpointUrl).filter(
      (o) => o.orgId !== exceptOrgId && !o.archivedAt,
    );
  },

  /**
   * The one offer a buyer pay to `destination` is for. Several versions of a
   * product may share a URL; the newest live, non-deprecated one wins.
   */
  resolveOfferForPay(destination: string): OfferRow | undefined {
    const rank = (o: OfferRow) =>
      (o.status === "published" ? 4 : o.status === "verified" ? 2 : 0) + (o.deprecatedAt ? 0 : 1);
    let offers = this.findOffersByEndpoint(destination);
    if (!offers.length) {
      try {
        const url = new URL(destination),
          match = url.pathname.match(/^\/v1\/mpp\/offers\/([A-Za-z0-9_-]+)\/?$/);
        if (match) {
          url.pathname = `/v1/x402/offers/${match[1]}`;
          offers = this.findOffersByEndpoint(url.toString()).filter(
            (o) => o.hosted && o.id === match[1],
          );
        }
      } catch {
        /* Non-URL destinations retain the original lookup. */
      }
    }
    return offers
      .filter((o) => !o.archivedAt)
      .sort((a, b) => rank(b) - rank(a) || b.createdAt.localeCompare(a.createdAt))[0];
  },

  archiveOffer(sellerOrgId: string, offerId: string): void {
    db.prepare(
      "UPDATE offers SET archived_at = ?, status = 'paused', directory_listed = 0, updated_at = ? WHERE id = ? AND org_id = ?",
    ).run(nowIso(), nowIso(), offerId, sellerOrgId);
  },

  cancelDeprecation(sellerOrgId: string, offerId: string): void {
    db.prepare(
      "UPDATE offers SET deprecated_at = NULL, sunset_at = NULL, successor_offer_id = NULL, updated_at = ? WHERE id = ? AND org_id = ?",
    ).run(nowIso(), offerId, sellerOrgId);
  },

  setOfferFamily(sellerOrgId: string, offerId: string, familyId: string): void {
    db.prepare("UPDATE offers SET family_id = ? WHERE id = ? AND org_id = ?").run(
      familyId,
      offerId,
      sellerOrgId,
    );
  },

  /** Buyer orgs that paid or tried an offer since `sinceIso`. */
  recentBuyerOrgs(offerId: string, sinceIso: string): string[] {
    return (
      db
        .prepare(
          "SELECT DISTINCT buyer_org_id FROM seller_usage_events WHERE offer_id = ? AND created_at >= ? AND buyer_org_id IS NOT NULL",
        )
        .all(offerId, sinceIso) as Row[]
    ).map((r) => String(r.buyer_org_id));
  },

  recordPayoutAddressChange(input: {
    sellerOrgId: string;
    oldAddress?: string;
    newAddress?: string;
    changedBy: string;
  }): void {
    db.prepare(
      "INSERT INTO seller_payout_address_changes (id, seller_org_id, old_address, new_address, changed_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      id("spay"),
      input.sellerOrgId,
      input.oldAddress ?? null,
      input.newAddress ?? null,
      input.changedBy,
      nowIso(),
    );
  },

  listPayoutAddressChanges(sellerOrgId: string): {
    id: string;
    oldAddress: string | null;
    newAddress: string | null;
    changedBy: string;
    createdAt: string;
  }[] {
    return (
      db
        .prepare(
          "SELECT * FROM seller_payout_address_changes WHERE seller_org_id = ? ORDER BY created_at DESC LIMIT 50",
        )
        .all(sellerOrgId) as Row[]
    ).map((r) => ({
      id: String(r.id),
      oldAddress: optStr(r.old_address) ?? null,
      newAddress: optStr(r.new_address) ?? null,
      changedBy: String(r.changed_by ?? ""),
      createdAt: String(r.created_at),
    }));
  },
};

// ------------------------------------------------------------ partner account security

export const partnerStore = {
  accountsForOrg(orgId: string): PartnerAccountRow[] {
    return (
      db
        .prepare(
          "SELECT * FROM partner_accounts WHERE org_id = ? AND disabled_at IS NULL AND email_verified_at IS NOT NULL",
        )
        .all(orgId) as Row[]
    ).map(rowToPartnerAccount);
  },

  getAccount(accountId: string): PartnerAccountRow | undefined {
    const r = db
      .prepare("SELECT * FROM partner_accounts WHERE id = ? AND disabled_at IS NULL")
      .get(accountId) as Row | undefined;
    return r ? rowToPartnerAccount(r) : undefined;
  },

  passwordHash(accountId: string): string | undefined {
    const r = db
      .prepare("SELECT password_hash FROM partner_accounts WHERE id = ?")
      .get(accountId) as Row | undefined;
    return r ? String(r.password_hash) : undefined;
  },

  setName(accountId: string, name: string): void {
    db.prepare("UPDATE partner_accounts SET name = ? WHERE id = ?").run(name, accountId);
  },

  /** Revokes every other session; `keepSessionId` survives when given. */
  setPassword(accountId: string, passwordHash: string, keepSessionId?: string): void {
    db.transaction(() => {
      db.prepare(
        "UPDATE partner_accounts SET password_hash = ?, password_changed_at = ? WHERE id = ?",
      ).run(passwordHash, nowIso(), accountId);
      db.prepare(
        "UPDATE partner_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL AND id != ?",
      ).run(nowIso(), accountId, keepSessionId ?? "");
    })();
  },

  listSessions(accountId: string): {
    id: string;
    createdAt: string;
    expiresAt: string;
    userAgent?: string;
    ip?: string;
  }[] {
    return (
      db
        .prepare(
          "SELECT id, created_at, expires_at, user_agent, ip FROM partner_sessions WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
        )
        .all(accountId, nowIso()) as Row[]
    ).map((r) => ({
      id: String(r.id),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      ...(r.user_agent ? { userAgent: String(r.user_agent) } : {}),
      ...(r.ip ? { ip: String(r.ip) } : {}),
    }));
  },

  revokeSession(accountId: string, sessionId: string): boolean {
    return (
      db
        .prepare(
          "UPDATE partner_sessions SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL",
        )
        .run(nowIso(), sessionId, accountId).changes === 1
    );
  },

  revokeAllSessions(accountId: string): number {
    return db
      .prepare(
        "UPDATE partner_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), accountId).changes;
  },

  getMfa(accountId: string): { secret: string; confirmed: boolean; lastStep?: number } | undefined {
    const r = db.prepare("SELECT * FROM partner_mfa WHERE account_id = ?").get(accountId) as
      Row | undefined;
    if (!r) return undefined;
    return {
      secret: String(r.secret),
      confirmed: Boolean(r.confirmed_at),
      lastStep: optNum(r.last_step),
    };
  },

  startMfa(accountId: string, secret: string): void {
    db.prepare(
      `INSERT INTO partner_mfa (account_id, secret) VALUES (?, ?)
       ON CONFLICT(account_id) DO UPDATE SET secret = excluded.secret, confirmed_at = NULL, last_step = NULL`,
    ).run(accountId, secret);
  },

  confirmMfa(accountId: string, step: number, recoveryCodes: string[]): void {
    db.transaction(() => {
      db.prepare("UPDATE partner_mfa SET confirmed_at = ?, last_step = ? WHERE account_id = ?").run(
        nowIso(),
        step,
        accountId,
      );
      db.prepare("DELETE FROM partner_recovery_codes WHERE account_id = ?").run(accountId);
      const insert = db.prepare(
        "INSERT INTO partner_recovery_codes (id, account_id, code_hash) VALUES (?, ?, ?)",
      );
      for (const code of recoveryCodes) {
        insert.run(id("prcv"), accountId, hashSecret(code.trim().toLowerCase()));
      }
    })();
  },

  recordMfaStep(accountId: string, step: number): void {
    db.prepare("UPDATE partner_mfa SET last_step = ? WHERE account_id = ?").run(step, accountId);
  },

  disableMfa(accountId: string): void {
    db.transaction(() => {
      db.prepare("DELETE FROM partner_mfa WHERE account_id = ?").run(accountId);
      db.prepare("DELETE FROM partner_recovery_codes WHERE account_id = ?").run(accountId);
    })();
  },

  useRecoveryCode(accountId: string, code: string): boolean {
    return (
      db
        .prepare(
          "UPDATE partner_recovery_codes SET used_at = ? WHERE account_id = ? AND code_hash = ? AND used_at IS NULL",
        )
        .run(nowIso(), accountId, hashSecret(code.trim().toLowerCase())).changes > 0
    );
  },

  countRecoveryCodes(accountId: string): number {
    return Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS c FROM partner_recovery_codes WHERE account_id = ? AND used_at IS NULL",
          )
          .get(accountId) as Row
      ).c,
    );
  },

  createPasswordReset(accountId: string, token: string, ttlMs: number): void {
    db.transaction(() => {
      db.prepare(
        "UPDATE partner_password_resets SET used_at = ? WHERE account_id = ? AND used_at IS NULL",
      ).run(nowIso(), accountId);
      db.prepare(
        "INSERT INTO partner_password_resets (id, account_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
      ).run(
        id("prst"),
        accountId,
        hashSecret(token),
        nowIso(),
        new Date(Date.now() + ttlMs).toISOString(),
      );
    })();
  },

  consumePasswordReset(token: string): string | undefined {
    return db.transaction(() => {
      const r = db
        .prepare(
          "SELECT id, account_id FROM partner_password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
        )
        .get(hashSecret(token), nowIso()) as Row | undefined;
      if (!r) return undefined;
      const claimed = db
        .prepare("UPDATE partner_password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL")
        .run(nowIso(), r.id);
      return claimed.changes === 1 ? String(r.account_id) : undefined;
    })();
  },

  /** Close the account: sign out everywhere and stop every offer from selling. */
  closeAccount(accountId: string, orgId: string): void {
    db.transaction(() => {
      db.prepare("UPDATE partner_accounts SET disabled_at = ? WHERE id = ?").run(
        nowIso(),
        accountId,
      );
      db.prepare(
        "UPDATE partner_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL",
      ).run(nowIso(), accountId);
      db.prepare(
        "UPDATE offers SET status = 'paused', directory_listed = 0, updated_at = ? WHERE org_id = ? AND status != 'draft'",
      ).run(nowIso(), orgId);
    })();
  },
};

export interface X401ChallengeRow {
  nonceSha256: string;
  offerId: string;
  method: string;
  resource: string;
  callerOrgId?: string;
  callerAgentId?: string;
  clientId: string;
  createdAt: string;
  expiresAt: string;
  consumedAt?: string;
}

function rowToX401Challenge(r: Row): X401ChallengeRow {
  return {
    nonceSha256: String(r.nonce_sha256),
    offerId: String(r.offer_id),
    method: String(r.method),
    resource: String(r.resource),
    callerOrgId: r.caller_org_id ? String(r.caller_org_id) : undefined,
    callerAgentId: r.caller_agent_id ? String(r.caller_agent_id) : undefined,
    clientId: String(r.client_id),
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    consumedAt: r.consumed_at ? String(r.consumed_at) : undefined,
  };
}

export interface X401AuditEvent {
  offerId: string;
  sellerOrgId: string;
  callerOrgId?: string;
  callerAgentId?: string;
  stage: "challenge" | "precheck" | "checkout";
  outcome: "issued" | "verified" | "rejected" | "unavailable";
  errorCode?: string;
  issuer?: string;
  vct?: string;
  holderKeySha256?: string;
}

const X401_INSERT_CHALLENGE = `INSERT INTO x401_challenges
  (nonce_sha256, offer_id, method, resource, caller_org_id, caller_agent_id, client_id, created_at, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const X401_SELECT_CHALLENGE = "SELECT * FROM x401_challenges WHERE nonce_sha256 = ?";
const X401_CONSUME_CHALLENGE = `UPDATE x401_challenges SET consumed_at = ?
  WHERE nonce_sha256 = ? AND consumed_at IS NULL AND expires_at > ?`;
const X401_SWEEP_CHALLENGES = "DELETE FROM x401_challenges WHERE expires_at < ?";
const X401_INSERT_AUDIT = `INSERT INTO x401_audit_events
  (id, created_at, offer_id, seller_org_id, caller_org_id, caller_agent_id, stage, outcome, error_code, issuer, vct, holder_key_sha256)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const X401_LIST_AUDIT =
  "SELECT * FROM x401_audit_events WHERE offer_id = ? ORDER BY created_at DESC LIMIT ?";

/** Persistence for x401 challenges (replay protection) and its audit trail. */
export const x401Store = {
  createChallenge(row: Omit<X401ChallengeRow, "consumedAt">): void {
    db.prepare(X401_INSERT_CHALLENGE).run(
      row.nonceSha256,
      row.offerId,
      row.method,
      row.resource,
      row.callerOrgId ?? null,
      row.callerAgentId ?? null,
      row.clientId,
      row.createdAt,
      row.expiresAt,
    );
  },

  getChallenge(nonceSha256: string): X401ChallengeRow | undefined {
    const r = db.prepare(X401_SELECT_CHALLENGE).get(nonceSha256) as Row | undefined;
    return r ? rowToX401Challenge(r) : undefined;
  },

  /**
   * Single use: marks the challenge consumed only while it is unconsumed and
   * unexpired. False when another request already used it (replay) or it lapsed.
   */
  consumeChallenge(nonceSha256: string, at: string): boolean {
    return db.prepare(X401_CONSUME_CHALLENGE).run(at, nonceSha256, at).changes === 1;
  },

  /** Forget challenges that expired more than a day ago. */
  sweepChallenges(at: string): number {
    const cutoff = new Date(Date.parse(at) - 24 * 3600_000).toISOString();
    return db.prepare(X401_SWEEP_CHALLENGES).run(cutoff).changes;
  },

  recordAudit(event: X401AuditEvent): void {
    db.prepare(X401_INSERT_AUDIT).run(
      `x401a_${crypto.randomUUID().replace(/-/g, "")}`,
      nowIso(),
      event.offerId,
      event.sellerOrgId,
      event.callerOrgId ?? null,
      event.callerAgentId ?? null,
      event.stage,
      event.outcome,
      event.errorCode ?? null,
      event.issuer ?? null,
      event.vct ?? null,
      event.holderKeySha256 ?? null,
    );
  },

  listAudit(offerId: string, limit = 50): Record<string, unknown>[] {
    return db.prepare(X401_LIST_AUDIT).all(offerId, limit) as Record<string, unknown>[];
  },
};

/**
 * Sandbox mode was removed. Move every org still on sandbox books to live,
 * writing off its simulated (never on-chain) balance with an auditable
 * journal. Idempotent: once every row is live this does nothing.
 */
export function migrateSandboxOrgsToLive(): {
  orgId: string;
  writtenOffMicro: bigint;
  remainingUnbackedMicro: bigint;
}[] {
  const migrated: { orgId: string; writtenOffMicro: bigint; remainingUnbackedMicro: bigint }[] = [];
  for (const orgId of store.listSandboxOrgIds()) {
    try {
      const r = store.retireSandbox(orgId, { actor: "system:migration", reason: "migration" });
      migrated.push({
        orgId,
        writtenOffMicro: r.writtenOffMicro,
        remainingUnbackedMicro: r.remainingUnbackedMicro,
      });
      console.info(
        `[sandbox-retire] org=${orgId} from=${r.previousMode} writtenOff=${formatMicroToUsdc(r.writtenOffMicro)} USDC remainingUnbacked=${formatMicroToUsdc(r.remainingUnbackedMicro)} assetsZeroed=${r.assetsZeroed.length}`,
      );
    } catch (e) {
      // One bad row must not stop boot; it stays sandbox-flagged and is
      // retried on the next start (and on the owner go-live path).
      console.error(`[sandbox-retire] org=${orgId} failed:`, e);
    }
  }
  return migrated;
}

migrateSandboxOrgsToLive();

// Cross-process money locks (Oct 30 reliability): every withVaultLock caller
// also takes a lease in this database, so two processes sharing it can never
// send from the same vault, or run the same org's withdrawal, at once.
registerLeaseBackend({
  acquire: (name, holder, ttlMs) => store.acquireJobLock(name, holder, ttlMs),
  release: (name, holder) => store.releaseJobLock(name, holder),
});
