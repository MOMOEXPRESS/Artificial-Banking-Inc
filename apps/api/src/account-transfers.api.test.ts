/** Transfer reviews, account isolation, idempotency and guarded settlement. */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pv-tthr-"));
process.env.POLICYVAULT_DB = join(dir, "tthr.db");
process.env.ABI_KEY_PEPPER = "test-pepper";
process.env.ABI_NO_LISTEN = "1";
process.env.POLICYVAULT_MOCK_TRANSFER = "1";
process.env.ABI_CHAT_LLM = "0";
process.env.ABI_CHAT_AGENT = "0";
process.env.POLICYVAULT_ALLOW_BOOTSTRAP = "0";
process.env.CHAIN = "base-sepolia";
// Unreachable on purpose: any accidental real RPC read fails fast.
process.env.CHAIN_RPC_URL = "http://127.0.0.1:9";
process.env.ABI_TX_RECEIPT_TIMEOUT_MS = "50";

const { store } = await import("./store.js");
const { app } = await import("./index.js");
// TEST-ONLY: every org is live, so a guardian withdrawal broadcasts. The chain
// is a local fake; nothing touches Base Sepolia. The hash is synthetic.
const transfer = await import("./chain/transfer.js");
const { privateKeyToAccount } = await import("viem/accounts");
let broadcasts = 0;
let receiptFailure = false;
transfer.setVaultChainClientsForTests((_cfg, privateKey) => ({
  account: { address: privateKeyToAccount(privateKey).address },
  publicClient: {
    readContract: async () => 10_000_000_000_000n,
    getBalance: async () => 10n ** 16n,
    estimateContractGas: async () => 65_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000_000n }),
    waitForTransactionReceipt: async () => {
      if (receiptFailure) throw Error("Receipt timed out after broadcast");
      return { status: "success" };
    },
  },
  walletClient: {
    writeContract: async () => {
      broadcasts++;
      return `0x${"ab".repeat(32)}`;
    },
  },
}));
const transfers = await import("./account-transfers.js");
const { workspaceAuthorization } = await import("./workspace-context.js");
const { runTool } = await import("./abi-agent/tools.js");
let base = "";
let server: ReturnType<typeof app.listen>;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  transfer.setVaultChainClientsForTests(null);
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});
type Payload = {
  id?: string;
  requests: { incoming: { id: string; name: string }[]; outgoing: { id: string; name: string }[] };
  receivingCode: string;
  contacts: { id: string; label: string }[];
  recentRecipients: { address: string }[];
  review: import("./account-transfers.js").TransferReview;
  draft: unknown;
  error?: { message: string };
  txHash?: string;
  replayed?: boolean;
  outcome?: string;
};
async function call(key: string, method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Payload };
}
const route = "/v1/guardian/transfers";
const balance = (orgId: string) =>
  store.getAccountMap(orgId).get(`org:${orgId}:available`)?.balanceMicro;
const org = () => store.createOrg("Transfer account", 100_000_000n);
describe("ABI account transfers", () => {
  it("finds exact public IDs, protects email lookup and limits repeated searches", async () => {
    const sender = org();
    const account = store.createAccountWithOrg({
      email: "social-friend@example.com",
      name: "Social Friend",
      orgName: "Friend account",
      passwordHash: "test-only",
      verificationToken: "social-token",
      verificationTtlMs: 60000,
      markEmailVerified: true,
    });
    assert.equal(account.status, "created");
    if (account.status !== "created") throw Error("fixture");
    const profile = transfers.socialProfile(account.orgId);
    assert.match(profile.publicId, /^abi_[a-f0-9]{24}$/);
    assert.deepEqual(transfers.lookupSocialAccount(sender.id, "social-friend@example.com"), []);
    const byId = transfers.lookupSocialAccount(sender.id, profile.publicId);
    assert.equal(byId.length, 1);
    assert.equal(transfers.resolveAbiRecipient(byId[0].receivingCode).orgId, account.orgId);
    assert.deepEqual(Object.keys(byId[0]).sort(), ["name", "publicId", "receivingCode"]);
    transfers.setEmailDiscoverable(account.orgId, true);
    assert.equal(
      transfers.lookupSocialAccount(sender.id, "SOCIAL-FRIEND@example.com")[0].publicId,
      profile.publicId,
    );
    transfers.setEmailDiscoverable(account.orgId, false);
    assert.deepEqual(transfers.lookupSocialAccount(sender.id, "social-friend@example.com"), []);
    assert.throws(() => transfers.lookupSocialAccount(sender.id, "social-friend"));
    const before = broadcasts;
    for (let i = 0; i < 20; i++)
      await call(sender.guardianKey, "POST", route + "/lookup", { query: profile.publicId });
    const limited = await call(sender.guardianKey, "POST", route + "/lookup", {
      query: profile.publicId,
    });
    assert.equal(limited.status, 429);
    assert.equal(broadcasts, before);
    const stranger = org();
    assert.equal((await call(stranger.guardianKey, "GET", route)).body.contacts.length, 0);
  });
  it("delivers contact requests to the recipient and accepts into both accounts exactly once", async () => {
    const a = org(),
      b = org(),
      stranger = org();
    const sent = await call(a.guardianKey, "POST", route + "/contacts", {
      label: "Friend",
      receivingCode: transfers.receivingCode(b.id),
    });
    assert.equal(sent.status, 200);
    const incoming = (await call(b.guardianKey, "GET", route)).body.requests.incoming;
    assert.equal(incoming.length, 1);
    assert.equal((await call(a.guardianKey, "GET", route)).body.requests.outgoing.length, 1);
    assert.equal((await call(stranger.guardianKey, "GET", route)).body.requests.incoming.length, 0);
    assert.equal(
      (
        await call(
          stranger.guardianKey,
          "POST",
          route + "/contact-requests/" + incoming[0].id + "/respond",
          { accept: true },
        )
      ).status,
      400,
    );
    await call(a.guardianKey, "POST", route + "/contacts", {
      label: "Friend",
      receivingCode: transfers.receivingCode(b.id),
    });
    assert.equal((await call(b.guardianKey, "GET", route)).body.requests.incoming.length, 1);
    const accepted = await call(
      b.guardianKey,
      "POST",
      route + "/contact-requests/" + incoming[0].id + "/respond",
      { accept: true },
    );
    assert.equal(accepted.status, 200);
    assert.equal(transfers.contacts(a.id).length, 1);
    assert.equal(transfers.contacts(b.id).length, 1);
    assert.equal(
      transfers.resolveAbiRecipient(transfers.contacts(b.id)[0].receivingCode).orgId,
      a.id,
    );
    await call(b.guardianKey, "POST", route + "/contact-requests/" + incoming[0].id + "/respond", {
      accept: true,
    });
    assert.equal(transfers.contacts(b.id).length, 1);
    assert.equal((await call(b.guardianKey, "GET", route)).body.requests.incoming.length, 0);
    const notices = (await fetch(base + "/v1/guardian/notifications", {
      headers: { authorization: `Bearer ${b.guardianKey}` },
    }).then((r) => r.json())) as { notifications: { kind: string }[] };
    assert.ok(notices.notifications.some((n) => n.kind === "social.contact_requested"));
    assert.equal(broadcasts, 0);
  });
  it("declining a contact request does not create reciprocal contact or transfer funds", async () => {
    const a = org(),
      b = org();
    await call(a.guardianKey, "POST", route + "/contacts", {
      label: "Friend",
      receivingCode: transfers.receivingCode(b.id),
    });
    const id = (await call(b.guardianKey, "GET", route)).body.requests.incoming[0].id;
    assert.equal(
      (
        await call(b.guardianKey, "POST", route + "/contact-requests/" + id + "/respond", {
          accept: false,
        })
      ).status,
      200,
    );
    assert.equal(transfers.contacts(b.id).length, 0);
    assert.equal((await call(b.guardianKey, "GET", route)).body.requests.incoming.length, 0);
    assert.equal(
      (
        await call(a.guardianKey, "POST", route + "/contacts", {
          label: "Friend",
          receivingCode: transfers.receivingCode(b.id),
        })
      ).status,
      400,
    );
  });
  it("surfaces earlier one-way contacts as recipient requests without duplicating notifications", async () => {
    const a = org(),
      b = org();
    transfers.saveContact(a.id, "Earlier friend", transfers.receivingCode(b.id));
    const first = (await call(b.guardianKey, "GET", route)).body.requests.incoming;
    const second = (await call(b.guardianKey, "GET", route)).body.requests.incoming;
    assert.equal(first.length, 1);
    assert.equal(second[0].id, first[0].id);
    await call(b.guardianKey, "POST", route + "/contact-requests/" + first[0].id + "/respond", {
      accept: true,
    });
    assert.equal(transfers.contacts(b.id).length, 1);
  });
  it("refreshes a saved account proof after its original receiving code expires", () => {
    const a = org(),
      b = org();
    transfers.saveContact(a.id, "Long-time friend", transfers.receivingCode(b.id));
    const originalNow = Date.now,
      future = Date.now() + 31 * 86400000;
    try {
      Date.now = () => future;
      assert.equal(
        transfers.resolveAbiRecipient(transfers.contacts(a.id)[0].receivingCode).orgId,
        b.id,
      );
    } finally {
      Date.now = originalNow;
    }
  });
  it("keeps contacts private and makes review non-executing", async () => {
    const a = org(),
      b = org(),
      c = org();
    const code = transfers.receivingCode(b.id);
    const start = broadcasts;
    const saved = await call(a.guardianKey, "POST", route + "/contacts", {
      label: "Friend",
      receivingCode: code,
    });
    assert.equal(saved.status, 200);
    const list = await call(a.guardianKey, "GET", route);
    assert.equal(list.body.contacts.length, 1);
    assert.equal((await call(c.guardianKey, "GET", route)).body.contacts.length, 0);
    await call(c.guardianKey, "DELETE", route + "/contacts/" + list.body.contacts[0].id);
    assert.equal(transfers.contacts(a.id).length, 1);
    const preview = await call(a.guardianKey, "POST", route + "/preview", {
      receivingCode: code,
      amountUsdc: "10",
      chainId: 84532,
    });
    assert.equal(preview.status, 200);
    assert.equal(
      preview.body.review.address.toLowerCase(),
      store.getVaultAddress(b.id)?.toLowerCase(),
    );
    assert.equal(balance(a.id), 100_000_000n);
    assert.equal(balance(b.id), 100_000_000n);
    assert.equal(broadcasts, start);
  });
  it("refuses forged codes, self transfers, unsupported networks, overspending and zero amounts", async () => {
    const a = org(),
      b = org();
    const code = transfers.receivingCode(b.id);
    for (const body of [
      { receivingCode: code + "a", amountUsdc: "1", chainId: 84532 },
      { receivingCode: code + "=", amountUsdc: "1", chainId: 84532 },
      { receivingCode: transfers.receivingCode(a.id), amountUsdc: "1", chainId: 84532 },
      { receivingCode: code, amountUsdc: "1", chainId: 1 },
      { receivingCode: code, amountUsdc: "101", chainId: 84532 },
      { receivingCode: code, amountUsdc: "0", chainId: 84532 },
      { address: "0x" + "0".repeat(40), amountUsdc: "1", chainId: 84532 },
    ])
      assert.equal((await call(a.guardianKey, "POST", route + "/preview", body)).status, 400);
    const now = Date.now;
    try {
      Date.now = () => now() + 31 * 86400000;
      assert.throws(() => transfers.resolveAbiRecipient(code), /expired/);
    } finally {
      Date.now = now;
    }
  });
  it("binds the review to account and amount, enforces one broadcast even across retries and expiry", async () => {
    const a = org(),
      b = org(),
      c = org();
    const r = transfers.prepareTransfer(a.id, {
      receivingCode: transfers.receivingCode(b.id),
      amountUsdc: "10",
      chainId: 84532,
    });
    const start = broadcasts;
    const send = (key: string, amountUsdc = "10", extra = {}) =>
      call(key, "POST", "/v1/guardian/treasury/withdraw", {
        amountUsdc,
        assetId: "asset_usdc",
        transferReview: r.token,
        ...extra,
      });
    assert.equal((await send(c.guardianKey)).status, 400);
    assert.equal((await send(a.guardianKey, "11")).status, 400);
    assert.equal(broadcasts, start);
    const sent = await send(a.guardianKey);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.ok(sent.body.txHash);
    assert.equal(broadcasts, start + 1);
    assert.equal(balance(a.id), 90_000_000n);
    assert.equal(
      balance(b.id),
      100_000_000n,
      "recipient credit must come from chain deposit reconciliation, never speculative bookkeeping",
    );
    const observed = {
      orgId: b.id,
      chain: "base-sepolia",
      txHash: sent.body.txHash!,
      logIndex: 0,
      blockNumber: "100",
      from: store.getVaultAddress(a.id)!,
      to: store.getVaultAddress(b.id)!,
      amountMicro: 10_000_000n,
    };
    assert.equal(store.creditOnchainUsdcDeposit(observed).credited, true);
    assert.equal(store.creditOnchainUsdcDeposit(observed).credited, false);
    assert.equal(balance(b.id), 110_000_000n, "confirmed deposit is credited exactly once");
    const retry = await send(a.guardianKey);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.replayed, true);
    assert.equal(broadcasts, start + 1);
    assert.equal(transfers.recentRecipients(a.id).length, 1);
    const now = Date.now;
    try {
      Date.now = () => now() + 10 * 60000;
      const afterExpiry = await send(a.guardianKey);
      assert.equal(afterExpiry.body.replayed, true);
      assert.equal(broadcasts, start + 1);
    } finally {
      Date.now = now;
    }
  });
  it("prepares an owner agent draft but cannot send, and denies other roles", () => {
    const a = org(),
      b = org();
    transfers.saveContact(a.id, "Friend", transfers.receivingCode(b.id));
    const start = broadcasts;
    const result = workspaceAuthorization.run({ orgId: a.id, role: "owner" }, () =>
      runTool(a.id, "prepare_transfer", { recipient: "Friend", amountUsdc: "7", chainId: 84532 }),
    );
    assert.equal(result.title, "Transfer ready to review");
    assert.ok(transfers.transferDraft(a.id));
    assert.equal(balance(a.id), 100_000_000n);
    assert.equal(broadcasts, start);
    for (const role of ["member", "admin", "viewer", "approver"]) {
      const denied = workspaceAuthorization.run({ orgId: a.id, role }, () =>
        runTool(a.id, "prepare_transfer", { recipient: "Friend", amountUsdc: "8", chainId: 84532 }),
      );
      assert.equal(denied.title, "Owner confirmation required");
    }
  });
  it("holds an uncertain broadcast and replays its outcome without sending again", async () => {
    const a = org(),
      b = org();
    const r = transfers.prepareTransfer(
      a.id,
      {
        receivingCode: transfers.receivingCode(b.id),
        amountUsdc: "3",
        chainId: 84532,
      },
      true,
    );
    const start = broadcasts;
    receiptFailure = true;
    try {
      const body = { amountUsdc: "3", assetId: "asset_usdc", transferReview: r.token };
      const first = await call(a.guardianKey, "POST", "/v1/guardian/treasury/withdraw", body);
      assert.equal(first.status, 409);
      assert.equal(first.body.outcome, "pending_reconciliation");
      assert.equal(transfers.transferDraft(a.id)?.pending, true);
      const clock = Date.now;
      try {
        Date.now = () => clock() + 10 * 60000;
        assert.equal(transfers.transferDraft(a.id)?.pending, true);
        assert.throws(
          () =>
            transfers.prepareTransfer(
              a.id,
              { amountUsdc: "1", address: "0x" + "55".repeat(20), chainId: 84532 },
              true,
            ),
          /earlier transfer/,
        );
      } finally {
        Date.now = clock;
      }
      const retry = await call(a.guardianKey, "POST", "/v1/guardian/treasury/withdraw", body);
      assert.equal(retry.body.replayed, true);
      assert.equal(broadcasts, start + 1);
      assert.equal(balance(b.id), 100_000_000n);
    } finally {
      receiptFailure = false;
    }
  });
  it("routes an owner's natural-language request to a draft without sending", async () => {
    const a = org(),
      b = org();
    transfers.saveContact(a.id, "Friend", transfers.receivingCode(b.id));
    const start = broadcasts;
    const { runAbiAgent } = await import("./abi-agent/index.js");
    const result = await workspaceAuthorization.run({ orgId: a.id, role: "owner" }, () =>
      runAbiAgent(a.id, "Send 6 USDC to Friend"),
    );
    assert.equal(result.goto, "billing");
    assert.ok(result.toolsUsed.includes("prepare_transfer"));
    assert.equal(transfers.transferDraft(a.id)?.amountUsdc, "6");
    assert.equal(broadcasts, start);
  });
  it("keeps above-threshold transfers pending until the existing approval path resolves them", async () => {
    const a = org(),
      b = org();
    const r = transfers.prepareTransfer(
      a.id,
      { receivingCode: transfers.receivingCode(b.id), amountUsdc: "60", chainId: 84532 },
      true,
    );
    const start = broadcasts;
    const parked = await call(a.guardianKey, "POST", "/v1/guardian/treasury/withdraw", {
      amountUsdc: "60",
      assetId: "asset_usdc",
      transferReview: r.token,
    });
    assert.equal(parked.status, 202);
    assert.equal(parked.body.outcome, "review");
    assert.equal(broadcasts, start);
    assert.equal(balance(a.id), 100_000_000n);
    const profile = await call(a.guardianKey, "GET", route);
    const pending = (profile.body as unknown as { pendingTransfers: { id: string }[] })
      .pendingTransfers;
    assert.equal(pending.length, 1);
    const approved = await call(
      a.guardianKey,
      "POST",
      `/v1/guardian/treasury/moves/${pending[0].id}/resolve`,
      { approve: true },
    );
    assert.equal(approved.status, 200);
    assert.equal(broadcasts, start + 1);
    assert.equal(balance(a.id), 40_000_000n);
    await call(a.guardianKey, "POST", `/v1/guardian/treasury/moves/${pending[0].id}/resolve`, {
      approve: true,
    });
    assert.equal(broadcasts, start + 1);
  });
  it("requires authentication for recipient records", async () => {
    assert.equal((await call("invalid", "GET", route)).status, 401);
  });
});
