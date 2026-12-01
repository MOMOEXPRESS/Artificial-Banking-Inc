"use client";
import { useState } from "react";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  LockKeyhole,
  Search,
  ExternalLink,
  ReceiptText,
} from "lucide-react";
import type { Journal } from "./console-types";
import type { Workspace } from "./workspace-client";
export function FinancialActivity({
  journals,
  workspaces = [],
  network,
}: {
  journals: Journal[];
  workspaces?: Workspace[];
  network?: "base-sepolia" | "base";
}) {
  const [query, setQuery] = useState("");
  const items = journals.map((j) => {
    const deposit = /^onchain_deposit:(0x[\da-fA-F]{64}):\d+$/.exec(j.memo);
    const allocation = /^Workspace allocation (\S+) to (\S+)$/.exec(j.memo);
    const name = (id: string) => {
      const w = workspaces.find((w) => w.id === id);
      return w ? (w.isDefault ? `Account treasury (${w.name})` : w.name) : "Workspace";
    };
    const label = deposit
      ? "USDC deposit received"
      : allocation
        ? "Workspace allocation"
        : j.memo === "hold_payment"
          ? "Payment funds reserved"
          : j.memo === "release_hold"
            ? "Reserved funds returned"
            : j.memo || "Ledger movement";
    const description = deposit
      ? "Account treasury"
      : allocation
        ? `${name(allocation[1]!)} → ${name(allocation[2]!)}`
        : j.intentId
          ? `Payment ${j.intentId}`
          : "Account ledger";
    const amount =
      deposit || allocation
        ? j.lines.find((l) => l.accountId.endsWith(":available") && /^\d+$/.test(l.deltaMicro))
            ?.deltaMicro
        : undefined;
    return { j, deposit, allocation, label, description, amount };
  });
  const rows = items.filter(({ j, label, description }) =>
    [j.id, j.memo, j.intentId, label, description, ...j.lines.map((l) => l.accountId)]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  return (
    <section className="minimal-section abi-transaction-page">
      <div className="abi-activity-heading">
        <div>
          <h2>Transactions</h2>
          <p>Deposits, allocations and payment ledger activity.</p>
        </div>
        <span>{journals.length} recent records</span>
      </div>
      <label className="abi-transaction-search">
        <Search size={18} aria-hidden="true" />
        <span className="sr-only">Search transactions</span>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search description, workspace or reference"
        />
      </label>
      <div className="abi-activity-columns" aria-hidden="true">
        <span>Activity</span>
        <span>Amount / movement</span>
        <span>Date</span>
      </div>
      <div className="abi-financial-activity">
        {rows.map(({ j, deposit, allocation, label, description, amount }) => (
          <article key={j.id} className="abi-financial-row">
            <div className="abi-activity-main">
              <span className="abi-activity-symbol" aria-hidden="true">
                {deposit ? (
                  <ArrowDownLeft size={20} />
                ) : allocation ? (
                  <ArrowLeftRight size={19} />
                ) : j.memo === "hold_payment" ? (
                  <LockKeyhole size={18} />
                ) : (
                  <ReceiptText size={19} />
                )}
              </span>
              <div>
                <strong>{label}</strong>
                <span>{description}</span>
              </div>
            </div>
            <div className="abi-activity-amount">
              {amount ? (
                <>
                  <b>
                    {formatDelta(amount, !allocation)} <small>USDC</small>
                  </b>
                  <small>{allocation ? "Internal allocation" : "Credited to treasury"}</small>
                </>
              ) : (
                <small>See ledger entries</small>
              )}
            </div>
            <time dateTime={j.createdAt}>
              {new Date(j.createdAt).toLocaleDateString(undefined, {
                day: "numeric",
                month: "short",
                year: "numeric",
              })}
              <small>
                {new Date(j.createdAt).toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </small>
            </time>
            <details className="abi-activity-details">
              <summary>Transaction details</summary>
              <div className="abi-activity-detail-body">
                <p className="abi-activity-reference">
                  Reference <code>{j.id}</code>
                </p>
                {deposit && network && (
                  <a
                    href={`https://${network === "base-sepolia" ? "sepolia." : ""}basescan.org/tx/${deposit[1]}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View deposit on explorer <ExternalLink size={13} />
                  </a>
                )}
                <p>Balanced ledger entries</p>
                {j.lines.map((l, i) => (
                  <div className="abi-entry-line" key={i}>
                    <code>{l.accountId}</code>
                    <span>{formatDelta(l.deltaMicro)} USDC</span>
                  </div>
                ))}
              </div>
            </details>
          </article>
        ))}
        {!rows.length && (
          <div className="abi-report-empty">
            <ReceiptText size={26} />
            <h3>{query ? "No matching transactions" : "No transactions yet"}</h3>
            <p>
              {query
                ? "Try a workspace name or transaction reference."
                : "New deposits and ledger movements will appear here."}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
function formatDelta(value: string, signed = true) {
  try {
    const n = BigInt(value),
      a = n < 0n ? -n : n;
    return `${n < 0n ? "−" : signed ? "+" : ""}${a / 1000000n}.${(a % 1000000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(2, "0")}`;
  } catch {
    return "Unavailable";
  }
}
