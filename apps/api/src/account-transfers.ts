/** Account recipients and signed, non-executing transfer reviews. Settlement stays in treasury. */
import { createHmac, createHash, timingSafeEqual, randomUUID } from "node:crypto";
import { z } from "zod";
import { getAddress } from "viem";
import { accountId, formatMicroToUsdc, parseUsdcToMicro } from "@policyvault/common";
import { commerceDatabase, store } from "./store.js";
import { recordNotification } from "./notifications.js";
import { activeChain } from "./chain/network.js";

const receiptSchema = z.object({
  kind: z.literal("receive"),
  orgId: z.string().min(1),
  chainId: z.literal(84532),
  expiresAt: z.number(),
});
const reviewSchema = z.object({
  kind: z.literal("review"),
  sourceOrgId: z.string(),
  recipientOrgId: z.string().optional(),
  receivingCode: z.string().optional(),
  recipientName: z.string(),
  address: z.string(),
  amountUsdc: z.string(),
  chainId: z.literal(84532),
  expiresAt: z.number(),
  id: z.string(),
});
export type TransferReview = z.infer<typeof reviewSchema> & {
  token: string;
  network: string;
  availableUsdc: string;
  testnet: true;
  pending?: boolean;
};
function testnet() {
  if (activeChain().chainId !== 84532)
    throw new Error("Account transfers are currently available on Base Sepolia testnet only.");
}
function seal(data: unknown) {
  const key = process.env.ABI_KEY_PEPPER;
  if (!key) throw new Error("Transfer signing is not configured.");
  const body = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `abi1.${body}.${createHmac("sha256", key).update(`account-transfer:${body}`).digest("base64url")}`;
}
function unseal(token: string, allowExpired = false): unknown {
  if (token.length > 3000) throw new Error("Invalid ABI receiving code or review.");
  const [version, body, signature, extra] = token.split(".");
  const key = process.env.ABI_KEY_PEPPER;
  if (!key || version !== "abi1" || !body || !signature || extra)
    throw new Error("Invalid ABI receiving code or review.");
  const expected = createHmac("sha256", key).update(`account-transfer:${body}`).digest();
  const supplied = Buffer.from(signature, "base64url");
  if (supplied.toString("base64url") !== signature)
    throw new Error("Invalid ABI receiving code or review.");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    throw new Error("Invalid ABI receiving code or review.");
  const data = JSON.parse(Buffer.from(body, "base64url").toString());
  if (typeof data.expiresAt !== "number" || (!allowExpired && data.expiresAt <= Date.now()))
    throw new Error("This code or review has expired. Request a fresh one.");
  return data;
}
export function receivingCode(orgId: string) {
  testnet();
  const org = store.getOrg(orgId);
  if (!org || org.status !== "active" || !store.getVaultAddress(orgId))
    throw new Error("Account receiving address is unavailable.");
  return seal({ kind: "receive", orgId, chainId: 84532, expiresAt: Date.now() + 30 * 86400000 });
}
export function resolveAbiRecipient(code: string) {
  testnet();
  const data = receiptSchema.parse(unseal(code.trim()));
  const org = store.getOrg(data.orgId);
  const address = store.getVaultAddress(data.orgId);
  if (!org || org.status !== "active" || !address)
    throw new Error("This ABI recipient is unavailable.");
  return { orgId: org.id, name: org.name, address: getAddress(address) };
}
export function contacts(orgId: string) {
  const rows = commerceDatabase()
    .prepare(
      "SELECT id,label,recipient_org_id AS recipientOrgId FROM account_transfer_contacts WHERE org_id=? ORDER BY label COLLATE NOCASE",
    )
    .all(orgId) as { id: string; label: string; recipientOrgId: string }[];
  return rows.flatMap((r) => {
    const recipient = store.getOrg(r.recipientOrgId);
    if (!recipient || recipient.status !== "active" || !store.getVaultAddress(recipient.id))
      return [];
    return [{ id: r.id, label: r.label, receivingCode: receivingCode(recipient.id) }];
  });
}
export function saveContact(orgId: string, label: string, code: string) {
  const recipient = resolveAbiRecipient(code);
  if (recipient.orgId === orgId) throw new Error("Choose another ABI account.");
  if (!label.trim() || label.trim().length > 80)
    throw new Error("Use a contact name of 1–80 characters.");
  const db = commerceDatabase();
  const existing = (
    db
      .prepare("SELECT id FROM account_transfer_contacts WHERE org_id=? AND recipient_org_id=?")
      .get(orgId, recipient.orgId) as { id: string } | undefined
  )?.id;
  if (!existing && contacts(orgId).length >= 100)
    throw new Error("You can save up to 100 contacts.");
  const id = existing ?? randomUUID();
  db.prepare(
    "INSERT INTO account_transfer_contacts(id,org_id,recipient_org_id,label,receiving_code) VALUES(?,?,?,?,?) ON CONFLICT(org_id,recipient_org_id) DO UPDATE SET label=excluded.label,receiving_code=excluded.receiving_code",
  ).run(id, orgId, recipient.orgId, label.trim(), code.trim());
  return { id, label: label.trim(), name: recipient.name };
}
export function removeContact(orgId: string, id: string) {
  commerceDatabase()
    .prepare("DELETE FROM account_transfer_contacts WHERE org_id=? AND id=?")
    .run(orgId, id);
}
type ContactRequest = {
  id: string;
  sourceOrgId: string;
  targetOrgId: string;
  status: string;
  createdAt: string;
};
function requestRows(orgId: string) {
  return commerceDatabase()
    .prepare(
      "SELECT id,source_org_id AS sourceOrgId,target_org_id AS targetOrgId,status,created_at AS createdAt FROM account_contact_requests WHERE (source_org_id=? OR target_org_id=?) AND status='pending' ORDER BY created_at DESC",
    )
    .all(orgId, orgId) as ContactRequest[];
}
export function contactRequests(orgId: string) {
  // Existing one-way contacts become requests too, so earlier additions reach their recipient.
  const db = commerceDatabase();
  const legacy = db
    .prepare(
      "SELECT c.org_id AS source,c.recipient_org_id AS target FROM account_transfer_contacts c JOIN orgs a ON a.id=c.org_id JOIN orgs b ON b.id=c.recipient_org_id LEFT JOIN account_contact_requests r ON r.source_org_id=c.org_id AND r.target_org_id=c.recipient_org_id WHERE (c.org_id=? OR c.recipient_org_id=?) AND r.id IS NULL AND a.status='active' AND b.status='active'",
    )
    .all(orgId, orgId) as { source: string; target: string }[];
  for (const row of legacy) {
    const mutual = !!db
      .prepare("SELECT id FROM account_transfer_contacts WHERE org_id=? AND recipient_org_id=?")
      .get(row.target, row.source);
    const id = randomUUID(),
      now = new Date().toISOString();
    const result = db
      .prepare(
        "INSERT OR IGNORE INTO account_contact_requests(id,source_org_id,target_org_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      )
      .run(id, row.source, row.target, mutual ? "accepted" : "pending", now, now);
    if (result.changes && !mutual)
      recordNotification(row.target, "social.contact_requested", {
        name: store.getOrg(row.source)?.name ?? "An ABI account",
        requestId: id,
      });
  }
  const rows = requestRows(orgId);
  const view = (r: ContactRequest, other: string) => ({
    id: r.id,
    name: store.getOrg(other)?.name ?? "ABI account",
    publicId: socialProfile(other).publicId,
    createdAt: r.createdAt,
  });
  return {
    incoming: rows.filter((r) => r.targetOrgId === orgId).map((r) => view(r, r.sourceOrgId)),
    outgoing: rows.filter((r) => r.sourceOrgId === orgId).map((r) => view(r, r.targetOrgId)),
  };
}
export function requestContact(orgId: string, label: string, code: string) {
  const recipient = resolveAbiRecipient(code);
  if (recipient.orgId === orgId) throw new Error("Choose another ABI account.");
  const db = commerceDatabase();
  const existing = db
    .prepare(
      "SELECT id,status FROM account_contact_requests WHERE source_org_id=? AND target_org_id=?",
    )
    .get(orgId, recipient.orgId) as { id: string; status: string } | undefined;
  if (existing?.status === "pending" || existing?.status === "accepted")
    return { id: existing.id, status: existing.status };
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const sent = db
    .prepare(
      "SELECT count(*) AS n FROM account_contact_requests WHERE source_org_id=? AND updated_at>?",
    )
    .get(orgId, dayAgo) as { n: number };
  const pending = db
    .prepare(
      "SELECT count(*) AS n FROM account_contact_requests WHERE target_org_id=? AND status='pending'",
    )
    .get(recipient.orgId) as { n: number };
  if (sent.n >= 20 || pending.n >= 100 || existing)
    throw new Error("Contact request unavailable. Please try again later.");
  const id = randomUUID(),
    now = new Date().toISOString();
  db.transaction(() => {
    saveContact(orgId, label, code);
    db.prepare(
      "INSERT INTO account_contact_requests(id,source_org_id,target_org_id,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)",
    ).run(id, orgId, recipient.orgId, now, now);
    recordNotification(recipient.orgId, "social.contact_requested", {
      name: store.getOrg(orgId)?.name ?? "An ABI account",
      requestId: id,
    });
  })();
  return { id, status: "pending" };
}
export function respondContact(orgId: string, id: string, accept: boolean) {
  const db = commerceDatabase();
  const r = db
    .prepare(
      "SELECT id,source_org_id AS sourceOrgId,target_org_id AS targetOrgId,status,created_at AS createdAt FROM account_contact_requests WHERE id=? AND target_org_id=?",
    )
    .get(id, orgId) as ContactRequest | undefined;
  if (!r) throw new Error("Contact request not found.");
  if (r.status !== "pending") return { ok: true, status: r.status };
  db.transaction(() => {
    if (accept) {
      const source = store.getOrg(r.sourceOrgId),
        target = store.getOrg(orgId);
      if (!source || !target) throw new Error("This ABI account is unavailable.");
      saveContact(orgId, source.name, receivingCode(source.id));
      saveContact(source.id, target.name, receivingCode(orgId));
    }
    db.prepare(
      "UPDATE account_contact_requests SET status=?,updated_at=? WHERE id=? AND target_org_id=? AND status='pending'",
    ).run(accept ? "accepted" : "declined", new Date().toISOString(), id, orgId);
    if (accept)
      recordNotification(r.sourceOrgId, "social.contact_accepted", {
        name: store.getOrg(orgId)?.name ?? "An ABI account",
        requestId: id,
      });
  })();
  return { ok: true, status: accept ? "accepted" : "declined" };
}
export function recentRecipients(orgId: string) {
  return commerceDatabase()
    .prepare(
      "SELECT address,label,receiving_code AS receivingCode,used_at AS usedAt FROM account_transfer_recent WHERE org_id=? ORDER BY used_at DESC LIMIT 10",
    )
    .all(orgId);
}
export function prepareTransfer(
  orgId: string,
  input: { amountUsdc: string; receivingCode?: string; address?: string; chainId: number },
  saveDraft = false,
): TransferReview {
  testnet();
  if (saveDraft && transferDraft(orgId)?.pending)
    throw new Error(
      "An earlier transfer is awaiting confirmation. Open Send USDC to check it before preparing another.",
    );
  if (input.chainId !== 84532)
    throw new Error("Choose Base Sepolia. Cross-chain transfers are not supported.");
  if (!!input.receivingCode === !!input.address)
    throw new Error("Choose one ABI recipient or one external address.");
  const amount = parseUsdcToMicro(input.amountUsdc);
  if (amount <= 0n) throw new Error("Enter a positive USDC amount.");
  const available = store.getAccountMap(orgId).get(accountId("org", orgId))?.balanceMicro ?? 0n;
  if (amount > available)
    throw new Error("This exceeds the account treasury's unallocated balance.");
  const recipient = input.receivingCode
    ? resolveAbiRecipient(input.receivingCode)
    : { name: "External wallet", address: getAddress(input.address!.trim()), orgId: undefined };
  if (
    recipient.address.toLowerCase() === "0x" + "0".repeat(40) ||
    recipient.orgId === orgId ||
    recipient.address.toLowerCase() === store.getVaultAddress(orgId)?.toLowerCase()
  )
    throw new Error("Choose another receiving wallet.");
  const value = {
    kind: "review" as const,
    sourceOrgId: orgId,
    recipientOrgId: recipient.orgId,
    receivingCode: input.receivingCode?.trim(),
    recipientName: recipient.name,
    address: recipient.address,
    amountUsdc: formatMicroToUsdc(amount),
    chainId: 84532 as const,
    expiresAt: Date.now() + 5 * 60000,
    id: randomUUID(),
  };
  const result = {
    ...value,
    token: seal(value),
    network: "Base Sepolia",
    availableUsdc: formatMicroToUsdc(available),
    testnet: true as const,
  };
  if (saveDraft)
    commerceDatabase()
      .prepare(
        "INSERT INTO account_transfer_drafts(org_id,review_json) VALUES(?,?) ON CONFLICT(org_id) DO UPDATE SET review_json=excluded.review_json",
      )
      .run(orgId, JSON.stringify(result));
  return result;
}
export function validateTransferReview(orgId: string, token: string, amountUsdc: string) {
  testnet();
  const review = reviewSchema.parse(unseal(token));
  if (
    review.sourceOrgId !== orgId ||
    parseUsdcToMicro(review.amountUsdc) !== parseUsdcToMicro(amountUsdc)
  )
    throw new Error("The transfer review does not match this account or amount.");
  if (review.recipientOrgId) {
    const recipient = store.getOrg(review.recipientOrgId);
    if (
      !recipient ||
      recipient.status !== "active" ||
      store.getVaultAddress(recipient.id)?.toLowerCase() !== review.address.toLowerCase()
    )
      throw new Error("The recipient changed. Review the transfer again.");
  }
  return review;
}
export function transferDraft(orgId: string): TransferReview | null {
  const row = commerceDatabase()
    .prepare("SELECT review_json FROM account_transfer_drafts WHERE org_id=?")
    .get(orgId) as { review_json: string } | undefined;
  if (!row) return null;
  const draft = JSON.parse(row.review_json) as TransferReview;
  const key = `withdraw:transfer-${createHash("sha256").update(draft.token).digest("hex").slice(0, 48)}`;
  const attempt = store.getIdempotent(orgId, key) as
    { status?: string; state?: string; outcome?: string; intentId?: string } | undefined;
  const settlement = attempt?.intentId
    ? store.getSettlementForOrg(orgId, attempt.intentId)
    : undefined;
  const pending =
    settlement?.state !== "settled" &&
    settlement?.state !== "failed" &&
    (attempt?.status === "in_flight" ||
      attempt?.state === "outcome_unknown" ||
      ["unknown", "pending_reconciliation"].includes(attempt?.outcome ?? ""));
  return pending ? { ...draft, pending: true } : draft.expiresAt > Date.now() ? draft : null;
}
export function recordTransferRecipient(orgId: string, token: string) {
  // Called only for a confirmed or policy-parked send. Never credits a recipient.
  const value = reviewSchema.parse(unseal(token, true));
  if (value.sourceOrgId !== orgId) return;
  const db = commerceDatabase();
  db.prepare(
    "INSERT INTO account_transfer_recent(org_id,address,label,receiving_code,used_at) VALUES(?,?,?,?,?) ON CONFLICT(org_id,address) DO UPDATE SET label=excluded.label,receiving_code=excluded.receiving_code,used_at=excluded.used_at",
  ).run(
    orgId,
    value.address,
    value.recipientName,
    value.receivingCode ?? null,
    new Date().toISOString(),
  );
  db.prepare("DELETE FROM account_transfer_drafts WHERE org_id=? AND review_json LIKE ?").run(
    orgId,
    `%${value.id}%`,
  );
}

/** Public references contain no email, balance, membership or custody information. */
export function socialProfile(orgId: string) {
  const db = commerceDatabase();
  const publicId =
    "abi_" + createHash("sha256").update(`abi-account:${orgId}`).digest("hex").slice(0, 24);
  db.prepare(
    "INSERT INTO account_social_profiles(org_id,public_id) VALUES(?,?) ON CONFLICT(org_id) DO NOTHING",
  ).run(orgId, publicId);
  const row = db
    .prepare(
      "SELECT public_id AS publicId,email_discoverable AS emailDiscoverable FROM account_social_profiles WHERE org_id=?",
    )
    .get(orgId) as { publicId: string; emailDiscoverable: number };
  return { publicId: row.publicId, emailDiscoverable: !!row.emailDiscoverable };
}
export function setEmailDiscoverable(orgId: string, value: boolean) {
  socialProfile(orgId);
  commerceDatabase()
    .prepare("UPDATE account_social_profiles SET email_discoverable=? WHERE org_id=?")
    .run(value ? 1 : 0, orgId);
  return socialProfile(orgId);
}
export function lookupSocialAccount(orgId: string, raw: string) {
  testnet();
  const db = commerceDatabase();
  const now = Date.now();
  db.prepare(
    `INSERT INTO account_social_lookup_limits(org_id,window_start,attempts) VALUES(?,?,1)
    ON CONFLICT(org_id) DO UPDATE SET
    attempts=CASE WHEN window_start<=? THEN 1 ELSE attempts+1 END,
    window_start=CASE WHEN window_start<=? THEN excluded.window_start ELSE window_start END`,
  ).run(orgId, now, now - 60000, now - 60000);
  const limit = db
    .prepare("SELECT attempts FROM account_social_lookup_limits WHERE org_id=?")
    .get(orgId) as { attempts: number };
  if (limit.attempts > 20) throw new Error("LOOKUP_RATE_LIMIT");
  const query = raw.trim().toLowerCase();
  let ids: { orgId: string }[] = [];
  if (/^abi_[a-f0-9]{24}$/.test(query)) {
    ids = db
      .prepare("SELECT org_id AS orgId FROM account_social_profiles WHERE public_id=?")
      .all(query) as { orgId: string }[];
  } else {
    const email = z.string().email().max(254).parse(query);
    ids = db
      .prepare(
        `SELECT DISTINCT p.org_id AS orgId FROM account_social_profiles p
      JOIN memberships m ON m.org_id=p.org_id AND m.role='owner' AND m.revoked_at IS NULL
      JOIN users u ON u.id=m.user_id
      WHERE p.email_discoverable=1 AND u.email=? AND u.email_verified_at IS NOT NULL AND u.disabled_at IS NULL
      ORDER BY p.org_id LIMIT 10`,
      )
      .all(email) as { orgId: string }[];
  }
  return ids
    .filter((x) => x.orgId !== orgId)
    .flatMap((x) => {
      const org = store.getOrg(x.orgId);
      if (!org || org.status !== "active" || !store.getVaultAddress(x.orgId)) return [];
      return [
        {
          name: org.name,
          publicId: socialProfile(x.orgId).publicId,
          receivingCode: receivingCode(x.orgId),
        },
      ];
    });
}
