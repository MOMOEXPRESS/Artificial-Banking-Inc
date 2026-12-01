"use client";
import { useState } from "react";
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
  const rows = journals.filter((j) =>
    [j.id, j.memo, j.intentId, ...j.lines.map((l) => l.accountId)]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  return (
    <section className="minimal-section abi-transaction-page">
      <h2>Transactions</h2>
      <p>
        Deposits, workspace allocations, payment reservations and completed ledger movements. An
        allocation moves existing funds within the account; it is not another deposit.
      </p>
      <label className="abi-transaction-search">
        Search transactions
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Reference, account or description"
        />
      </label>
      <div className="abi-financial-activity">
        {rows.map((j) => {
          const deposit = /^onchain_deposit:(0x[\da-fA-F]{64}):\d+$/.exec(j.memo);
          const allocation = /^Workspace allocation (\S+) to (\S+)$/.exec(j.memo);
          const amount =
            deposit || allocation
              ? j.lines.find(
                  (l) => l.accountId.endsWith(":available") && /^\d+$/.test(l.deltaMicro),
                )
              : undefined;
          const name = (id: string) => {
            const w = workspaces.find((w) => w.id === id);
            return w ? (w.isDefault ? `Account treasury (${w.name})` : w.name) : "Workspace";
          };
          return (
            <article key={j.id}>
              <div>
                <strong>
                  {deposit
                    ? "USDC deposit received"
                    : allocation
                      ? "Workspace allocation"
                      : j.memo === "hold_payment"
                        ? "Payment funds reserved"
                        : j.memo === "release_hold"
                          ? "Reserved funds returned"
                          : j.memo || "Ledger movement"}
                </strong>
                {amount && (
                  <span>
                    {formatDelta(amount.deltaMicro)} USDC{" "}
                    {allocation ? "moved internally" : "credited to treasury"}
                  </span>
                )}
                {allocation && (
                  <span>
                    {name(allocation[1]!)} → {name(allocation[2]!)}
                  </span>
                )}
                <small>Posted {new Date(j.createdAt).toLocaleString()}</small>
                {deposit && network && (
                  <a
                    href={`https://${network === "base-sepolia" ? "sepolia." : ""}basescan.org/tx/${deposit[1]}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View deposit on explorer
                  </a>
                )}
                <span className="abi-activity-reference">{j.id}</span>
              </div>
              <details>
                <summary>View balanced entries</summary>
                {j.lines.map((l, i) => (
                  <p key={i}>
                    <code>{l.accountId}</code>
                    <span>{formatDelta(l.deltaMicro)} USDC</span>
                  </p>
                ))}
              </details>
            </article>
          );
        })}
        {rows.length === 0 && <p>No matching transactions in the loaded history.</p>}
      </div>
    </section>
  );
}
function formatDelta(value: string) {
  try {
    const n = BigInt(value),
      a = n < 0n ? -n : n;
    return `${n < 0n ? "−" : "+"}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "") || "00"}`;
  } catch {
    return "Unavailable";
  }
}
