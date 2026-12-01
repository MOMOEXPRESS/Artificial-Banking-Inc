/** Real HTTP + SQLite loop. JSON-RPC is an isolated local fixture, never a live transfer. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { viewWorkspace } from "./workspaces.js";
const dir = mkdtempSync(join(tmpdir(), "abi-deposit-loop-"));
let vault = "";
let chainId = 84532;
let nativeGas = "0x100000000000000";
const head = 1_000_000;
const hash = `0x${"a1".repeat(32)}`;
const topic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const rpc = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const call = (c: {
    id: number;
    method: string;
    params: { fromBlock: string; toBlock: string }[];
  }) => {
    let result: unknown;
    switch (c.method) {
      case "eth_chainId":
        result = `0x${chainId.toString(16)}`;
        break;
      case "eth_blockNumber":
        result = `0x${head.toString(16)}`;
        break;
      case "eth_getBalance":
        result = nativeGas;
        break;
      case "eth_call":
        result = `0x${(20_000_000).toString(16).padStart(64, "0")}`;
        break;
      case "eth_getLogs": {
        const f = c.params[0]!;
        const height = head - 50;
        result =
          height >= Number(BigInt(f.fromBlock)) && height <= Number(BigInt(f.toBlock))
            ? [
                {
                  address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
                  topics: [
                    topic,
                    `0x${"11".repeat(20).padStart(64, "0")}`,
                    `0x${vault.slice(2).toLowerCase().padStart(64, "0")}`,
                  ],
                  data: `0x${(20_000_000).toString(16).padStart(64, "0")}`,
                  transactionHash: hash,
                  logIndex: "0x0",
                  transactionIndex: "0x0",
                  removed: false,
                  blockNumber: `0x${height.toString(16)}`,
                  blockHash: `0x${"22".repeat(32)}`,
                },
              ]
            : [];
        break;
      }
      default:
        throw Error(`Unexpected RPC method ${c.method}`);
    }
    return { jsonrpc: "2.0", id: c.id, result };
  };
  const data = JSON.parse(body);
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(Array.isArray(data) ? data.map(call) : call(data)));
});
rpc.listen(0, "127.0.0.1");
await new Promise((r) => rpc.once("listening", r));
Object.assign(process.env, {
  POLICYVAULT_DB: join(dir, "test.db"),
  ABI_KEY_PEPPER: "test-only",
  ABI_KEK: "test-only",
  ABI_NO_LISTEN: "1",
  ABI_PREVIEW_TESTNET: "1",
  ABI_CHAT_LLM: "0",
  ABI_CHAT_AGENT: "0",
  CHAIN: "base-sepolia",
  CHAIN_RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
});
const { store } = await import("./store.js");
const { app } = await import("./index.js");
const { clearVaultBalanceCache } = await import("./chain/deposits.js");
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(async () => {
  await Promise.all([
    new Promise<void>((r) => server.close(() => r())),
    new Promise<void>((r) => rpc.close(() => r())),
  ]);
  rmSync(dir, { recursive: true, force: true });
});
test("confirmed faucet deposit -> treasury -> allocation -> daily-limited card -> history, with replay and wrong-chain protection", async () => {
  const org = store.createOrg("Deposit loop", 0n);
  vault = store.getVaultAddress(org.id)!;
  store.setOnchainScanCursor(org.id, "base-sepolia", vault, 100n);
  const call = async (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const r = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${org.guardianKey}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await r.json()) as {
      availableUsdc: string;
      sync: {
        creditedCount: number;
        status: string;
        message: string;
        hasGas: boolean | null;
        nativeBalanceEth: string | null;
      };
      workspace: ReturnType<typeof viewWorkspace>;
      workspaces: ReturnType<typeof viewWorkspace>[];
      journals: ReturnType<typeof store.listJournals>;
    };
    assert(r.ok, JSON.stringify(data));
    return data;
  };
  const firstList = await call("/v1/guardian/workspaces");
  assert.equal(
    firstList.workspaces[0]!.balance.availableUsdc,
    "20",
    "ordinary balance polling detects deposits before opening Billing",
  );
  const profile = await call("/v1/guardian/preview/treasury");
  assert.equal(profile.availableUsdc, "20");
  assert.equal(profile.sync.hasGas, true);
  assert.equal(profile.sync.creditedCount, 0);
  assert.equal(profile.sync.status, "backfilling");
  assert.equal((await call("/v1/guardian/preview/treasury")).sync.creditedCount, 0);
  const general = (await call("/v1/guardian/workspaces")).workspaces[0];
  assert.equal(general.balance.availableUsdc, "20");
  const workspace = (
    await call("/v1/guardian/workspaces", {
      name: "Test budget",
      idempotencyKey: crypto.randomUUID(),
    })
  ).workspace;
  await call(
    `/v1/guardian/workspaces/${workspace.id}/card`,
    { limitUsdc: "100", periodLimits: { day: "5" } },
    "PATCH",
  );
  const allocation = {
    toWorkspaceId: workspace.id,
    amountUsdc: "8",
    idempotencyKey: crypto.randomUUID(),
  };
  await call(`/v1/guardian/workspaces/${general.id}/allocations`, allocation);
  await call(`/v1/guardian/workspaces/${general.id}/allocations`, allocation);
  const list = (await call("/v1/guardian/workspaces")).workspaces;
  const remainingGeneral = list.find((w) => w.id === general.id);
  assert(remainingGeneral);
  assert.equal(remainingGeneral.balance.availableUsdc, "12");
  const funded = list.find((w) => w.id === workspace.id);
  assert(funded);
  assert.equal(funded.balance.availableUsdc, "8");
  assert.equal(funded.card.remainingUsdc, "5");
  const journals = (await call("/v1/guardian/journals")).journals;
  assert.equal(journals.filter((j) => j.memo === `onchain_deposit:${hash}:0`).length, 1);
  assert.equal(journals.filter((j) => j.memo.startsWith("Workspace allocation")).length, 1);
  for (const journal of journals)
    assert.equal(
      journal.lines.reduce((s, l) => s + BigInt(l.deltaMicro), 0n),
      0n,
    );
  nativeGas = "0x0";
  clearVaultBalanceCache();
  const gasMissing = await call("/v1/guardian/preview/treasury");
  assert.equal(gasMissing.sync.hasGas, false);
  assert.equal(gasMissing.sync.nativeBalanceEth, "0");
  assert.equal(gasMissing.availableUsdc, "12");
  chainId = 80002;
  clearVaultBalanceCache();
  const wrong = await call("/v1/guardian/preview/treasury");
  assert.equal(wrong.sync.status, "unavailable");
  assert.equal(wrong.sync.hasGas, null);
  assert.match(wrong.sync.message, /network mismatch/);
  assert.equal(wrong.availableUsdc, "12");
  assert.equal(store.listOnchainDeposits(org.id).length, 1);
  const notices = store
    .listNotifications(org.id)
    .filter((n) => n.kind === "treasury.onchain_deposit");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.link, "billing");
});
