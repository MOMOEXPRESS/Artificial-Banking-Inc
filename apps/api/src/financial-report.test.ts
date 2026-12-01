import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const dir = mkdtempSync(join(tmpdir(), "abi-report-"));
process.env.POLICYVAULT_DB = join(dir, "test.db");
const { commerceDatabase, store } = await import("./store.js");
const { financialReport } = await import("./financial-report.js");
after(() => rmSync(dir, { recursive: true, force: true }));
test("reports isolate accounts, count charged settlements, and exclude mock, pending and funding movements", () => {
  const org = store.createOrg("Report account", 500000000n);
  const db = commerceDatabase(),
    stamp = "2026-12-01T10:00:00.000Z";
  const add = (
    id: string,
    org: string,
    state: string,
    rail: string,
    charged: string | null,
    time = stamp,
  ) =>
    db
      .prepare(
        "INSERT INTO settlement_attempts(intent_id,org_id,agent_id,tool,destination,amount_micro,rail,state,charged_micro,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        org,
        "a",
        "pay_api",
        "https://vendor.test/api",
        "9000000",
        rail,
        state,
        charged,
        time,
        time,
      );
  add("one", org.id, "settled", "x402-v2", "2000000");
  add("two", org.id, "settled", "mpp-evm", "3000000");
  add("mock", org.id, "settled", "transfer-mock", "9000000");
  add("pending", org.id, "broadcast", "x402-v2", null);
  add("failed", org.id, "failed", "x402-v2", null);
  add("other", "org-b", "settled", "x402-v2", "9000000");
  add("old", org.id, "settled", "x402-v2", "9000000", "2025-01-01T00:00:00.000Z");
  store.createInvoice({
    id: "invoice",
    orgId: org.id,
    counterparty: "Customer",
    amountMicro: 12000000n,
    status: "paid",
    issuedAt: stamp,
    dueAt: stamp,
    paidAt: stamp,
  });
  const r = financialReport(org.id, 30, new Date("2026-12-01T12:00:00.000Z"));
  assert.equal(r.spentUsdc, "5");
  assert.equal(r.recordedIncomeUsdc, "12");
  assert.equal(r.recordedResultUsdc, "7");
  assert.equal(r.paymentCount, 2);
  assert.equal(r.pendingCount, 1);
  assert.equal(r.excludedCount, 1);
  assert.equal(r.vendors[0]?.amountUsdc, "5");
  assert.equal(r.daily.at(-1)?.amountUsdc, "5");
  assert.equal(financialReport("empty", 7).spentUsdc, "0");
});
