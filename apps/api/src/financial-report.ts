import { formatMicroToUsdc } from "@policyvault/common";
import { commerceDatabase, store } from "./store.js";

/** Account-wide reports use settlement outcomes, never policy allow decisions. */
export function financialReport(orgId: string, days: 7 | 30 | 90, clock = new Date()) {
  const end = clock.toISOString();
  const start = new Date(clock.getTime() - days * 86400000).toISOString();
  type Payment = {
    destination: string;
    rail: string | null;
    state: string;
    charged_micro: string | null;
    updated_at: string;
  };
  const attempts = commerceDatabase()
    .prepare(
      "SELECT destination,rail,state,charged_micro,updated_at FROM settlement_attempts WHERE org_id=? AND updated_at>=? AND updated_at<=?",
    )
    .all(orgId, start, end) as Payment[];
  const supported = new Set(["evm-usdc-transfer", "x402-v2", "mpp-evm"]);
  const settled = attempts.filter(
    (p) => p.state === "settled" && supported.has(p.rail ?? "") && p.charged_micro !== null,
  );
  const vendors = new Map<string, { amount: bigint; count: number }>();
  const daily = new Map<string, bigint>();
  for (let d = new Date(start.slice(0, 10)); d <= clock; d.setUTCDate(d.getUTCDate() + 1))
    daily.set(d.toISOString().slice(0, 10), 0n);
  let spent = 0n;
  for (const p of settled) {
    const amount = BigInt(p.charged_micro!);
    spent += amount;
    const v = vendors.get(p.destination) ?? { amount: 0n, count: 0 };
    v.amount += amount;
    v.count++;
    vendors.set(p.destination, v);
    const day = p.updated_at.slice(0, 10);
    daily.set(day, (daily.get(day) ?? 0n) + amount);
  }
  const invoices = store.listInvoices(orgId);
  const income = invoices
    .filter((i) => i.status === "paid" && i.paidAt && i.paidAt >= start && i.paidAt <= end)
    .reduce((sum, i) => sum + i.amountMicro, 0n);
  const outstanding = invoices
    .filter((i) => ["sent", "overdue"].includes(i.status))
    .reduce((sum, i) => sum + i.amountMicro, 0n);
  return {
    asOf: end,
    start,
    days,
    spentUsdc: formatMicroToUsdc(spent),
    recordedIncomeUsdc: formatMicroToUsdc(income),
    recordedResultUsdc: formatMicroToUsdc(income - spent),
    outstandingUsdc: formatMicroToUsdc(outstanding),
    paymentCount: settled.length,
    pendingCount: attempts.filter((p) => ["pending", "broadcast", "needs_review"].includes(p.state))
      .length,
    excludedCount: attempts.filter((p) => p.state === "settled" && !settled.includes(p)).length,
    vendors: [...vendors]
      .sort((a, b) => (a[1].amount > b[1].amount ? -1 : a[1].amount < b[1].amount ? 1 : 0))
      .map(([destination, v]) => ({
        destination,
        amountUsdc: formatMicroToUsdc(v.amount),
        count: v.count,
      })),
    daily: [...daily].map(([date, amount]) => ({ date, amountUsdc: formatMicroToUsdc(amount) })),
    invoices: invoices.map(({ amountMicro, ...i }) => ({
      ...i,
      amountUsdc: formatMicroToUsdc(amountMicro),
    })),
  };
}
