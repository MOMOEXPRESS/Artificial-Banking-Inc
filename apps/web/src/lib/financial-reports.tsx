"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDownToLine, FileText, Plus, RefreshCw, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { workspaceJson } from "./workspace-client";
import { FinancialActivity } from "./financial-activity";
import type { Journal } from "./console-types";
import type { Workspace, WorkspaceFetcher } from "./workspace-client";
type Invoice = {
  id: string;
  number: string;
  counterparty: string;
  amountUsdc: string;
  status: string;
  issuedAt: string;
  dueAt: string;
  memo?: string;
};
type Report = {
  asOf: string;
  start: string;
  days: number;
  spentUsdc: string;
  recordedIncomeUsdc: string;
  recordedResultUsdc: string;
  outstandingUsdc: string;
  paymentCount: number;
  pendingCount: number;
  excludedCount: number;
  vendors: { destination: string; amountUsdc: string; count: number }[];
  daily: { date: string; amountUsdc: string }[];
  invoices: Invoice[];
  journals: Journal[];
};
const money = (s: string) =>
  Number(s).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
function invoiceFile(i: Invoice) {
  const e = escapeHtml;
  download(
    `${i.number}.html`,
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>${e(i.number)}</title><style>body{font:16px/1.6 system-ui;max-width:760px;margin:64px auto;padding:24px;color:#292b2d}header{display:flex;justify-content:space-between;border-bottom:1px solid #ddd}h1{font-size:36px}strong{font-size:28px}small{color:#555}@media print{body{margin:0}}</style><header><p>ARTIFICIAL BANKING INCORPORATED</p><p>${e(i.status.toUpperCase())}</p></header><h1>Invoice ${e(i.number)}</h1><p>Bill to: ${e(i.counterparty)}</p><p>Issued: ${e(i.issuedAt.slice(0, 10))}<br>Due: ${e(i.dueAt.slice(0, 10))}</p><p>${e(i.memo ?? "Services")}</p><hr><p>Total <strong>${e(i.amountUsdc)} USDC</strong></p><small>Account invoice record. This document is not a payment confirmation. No payment instructions are included.</small></html>`,
    "text/html;charset=utf-8",
  );
}
export function FinancialReports({
  gFetch,
  workspaces,
  owner,
}: {
  gFetch: WorkspaceFetcher;
  workspaces: Workspace[];
  owner: boolean;
}) {
  const [days, setDays] = useState("30"),
    [tab, setTab] = useState("overview"),
    [data, setData] = useState<Report | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false),
    [open, setOpen] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    if (!owner) return;
    setLoading(true);
    setError("");
    try {
      const report = await workspaceJson(
        await gFetch(`/v1/guardian/reports/financial?days=${days}`),
      );
      if (request === latest.current) setData(report);
    } catch (e) {
      if (request === latest.current) setError((e as Error).message);
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [gFetch, days, owner]);
  useEffect(() => {
    void load();
  }, [load]);
  if (!owner)
    return (
      <section className="minimal-section">
        <h1>Reports</h1>
        <p>Account financial reports are available to the account owner.</p>
      </section>
    );
  const tabs = [
    ["overview", "Overview"],
    ["vendors", "Vendors"],
    ["transactions", "Transactions"],
    ["invoices", "Invoices"],
  ];
  const max = Math.max(0, ...(data?.daily.map((d) => Number(d.amountUsdc)) ?? []));
  function csv() {
    if (!data) return;
    const cell = (s: string) => `"${(/^[=+\-@\t\r]/.test(s) ? "'" : "") + s.replace(/"/g, '""')}"`;
    download(
      "abi-vendor-spend.csv",
      [
        ["Vendor", "Settled spend (USDC)", "Payments"],
        ...data.vendors.map((v) => [v.destination, v.amountUsdc, String(v.count)]),
      ]
        .map((row) => row.map(cell).join(","))
        .join("\r\n"),
      "text/csv;charset=utf-8",
    );
  }
  return (
    <div className="abi-reports">
      <header className="abi-reports-head">
        <div>
          <h1>Reports</h1>
          <p>Where your money goes, across every workspace.</p>
        </div>
        <div className="abi-report-actions">
          <Select value={days} onValueChange={setDays}>
            <SelectTrigger aria-label="Reporting period">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["7", "30", "90"].map((d) => (
                <SelectItem key={d} value={d}>
                  Last {d} days
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Refresh reports"
          >
            <RefreshCw size={16} />
          </Button>
        </div>
      </header>
      <nav className="abi-report-tabs" aria-label="Financial reports">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            aria-current={tab === key ? "page" : undefined}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </nav>
      {error && (
        <p role="alert">
          Couldn’t load reports. {error} <button onClick={() => void load()}>Try again</button>
        </p>
      )}
      {loading && <p role="status">Updating financial records…</p>}
      {data && !error && (
        <>
          {tab === "overview" && (
            <>
              <div className="abi-report-metrics">
                {[
                  ["Settled spending", data.spentUsdc, `${data.paymentCount} completed payments`],
                  ["Recorded invoice income", data.recordedIncomeUsdc, "Invoices recorded as paid"],
                  [
                    "Recorded result",
                    data.recordedResultUsdc,
                    "Recorded income less settled spending",
                  ],
                  [
                    "Outstanding invoices",
                    data.outstandingUsdc,
                    "All open invoices, including overdue",
                  ],
                ].map(([label, value, note]) => (
                  <article key={label}>
                    <span>{label}</span>
                    <strong>
                      {money(value)} <small>USDC</small>
                    </strong>
                    <p>{note}</p>
                  </article>
                ))}
              </div>
              <section className="abi-report-surface">
                <div className="abi-report-section-head">
                  <h2>Spending over time</h2>
                  <span>{data.pendingCount} pending / under review</span>
                </div>
                {max > 0 ? (
                  <>
                    <div
                      className="abi-spend-chart"
                      role="img"
                      aria-label={`Daily settled spending, ${data.spentUsdc} USDC in the selected period`}
                    >
                      {data.daily.map((d) => (
                        <div
                          key={d.date}
                          style={{ height: `${(Number(d.amountUsdc) / max) * 100}%` }}
                          title={`${d.date}: ${d.amountUsdc} USDC`}
                        />
                      ))}
                    </div>
                    <div className="abi-chart-dates">
                      <span>{data.start.slice(0, 10)}</span>
                      <span>{data.asOf.slice(0, 10)} · UTC</span>
                    </div>
                    <details>
                      <summary>Daily amounts</summary>
                      {data.daily.map((d) => (
                        <p key={d.date}>
                          {d.date} <b>{d.amountUsdc} USDC</b>
                        </p>
                      ))}
                    </details>
                  </>
                ) : (
                  <div className="abi-report-empty">
                    <TrendingUp size={26} />
                    <h3>No settled spending yet</h3>
                    <p>Completed on-chain and protocol payments will appear here.</p>
                  </div>
                )}
              </section>
              <p className="abi-report-footnote">
                Deposits and workspace allocations are excluded from income and spending. Invoice
                income reflects account records; this is not a verified accounting P&amp;L.{" "}
                {data.excludedCount > 0
                  ? `${data.excludedCount} simulated or unsupported settlements excluded.`
                  : ""}
              </p>
            </>
          )}
          {tab === "vendors" && (
            <section className="abi-report-surface">
              <div className="abi-report-section-head">
                <h2>Vendor spending</h2>
                <Button variant="ghost" onClick={csv} disabled={!data.vendors.length}>
                  <ArrowDownToLine size={15} /> Export CSV
                </Button>
              </div>
              {data.vendors.length ? (
                <div className="abi-report-table">
                  <div className="abi-report-table-head">
                    <span>Vendor / destination</span>
                    <span>Payments</span>
                    <span>Settled spend</span>
                  </div>
                  {data.vendors.map((v) => (
                    <div className="abi-report-table-row" key={v.destination}>
                      <span title={v.destination}>{v.destination}</span>
                      <span>
                        {v.count}
                        <span className="abi-report-mobile-label">
                          {" "}
                          {v.count === 1 ? "payment" : "payments"}
                        </span>
                      </span>
                      <strong>{money(v.amountUsdc)} USDC</strong>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="abi-report-empty">
                  <h3>No vendor spending in this period</h3>
                  <p>Vendors are grouped by their payment destination.</p>
                </div>
              )}
            </section>
          )}
          {tab === "transactions" && (
            <FinancialActivity
              journals={data.journals}
              workspaces={workspaces}
              network="base-sepolia"
            />
          )}
          {tab === "invoices" && (
            <section className="abi-report-surface">
              <div className="abi-report-section-head">
                <h2>Invoices</h2>
                <Button onClick={() => setOpen(true)}>
                  <Plus size={16} /> Create invoice
                </Button>
              </div>
              <p className="abi-report-footnote">
                Create a draft and download it. Invoices are not sent automatically.
              </p>
              {data.invoices.length ? (
                <div className="abi-invoice-list">
                  {data.invoices.map((i) => (
                    <article key={i.id}>
                      <FileText size={21} />
                      <div>
                        <strong>{i.counterparty}</strong>
                        <small>
                          {i.number} · Due {new Date(i.dueAt).toLocaleDateString()}
                        </small>
                      </div>
                      <span className="abi-invoice-status">{i.status}</span>
                      <b>{money(i.amountUsdc)} USDC</b>
                      <Button
                        variant="ghost"
                        onClick={() => invoiceFile(i)}
                        aria-label={`Download invoice ${i.number}`}
                      >
                        <ArrowDownToLine size={17} />
                      </Button>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="abi-report-empty">
                  <FileText size={26} />
                  <h3>Your invoices, in one place</h3>
                  <p>Create your first draft when you’re ready to bill a customer.</p>
                </div>
              )}
            </section>
          )}
          <p className="abi-report-asof">Updated {new Date(data.asOf).toLocaleString()}</p>
        </>
      )}
      {!data && !loading && !error && <p>No financial records available.</p>}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="reference-dialog">
          <DialogTitle>Create invoice</DialogTitle>
          <DialogDescription>
            Save a draft in USDC. No payment is requested or marked as received.
          </DialogDescription>
          <InvoiceForm
            gFetch={gFetch}
            onSaved={() => {
              setOpen(false);
              void load();
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
function InvoiceForm({ gFetch, onSaved }: { gFetch: WorkspaceFetcher; onSaved: () => void }) {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  return (
    <form
      className="abi-invoice-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const f = new FormData(e.currentTarget);
        setBusy(true);
        setError("");
        try {
          await workspaceJson(
            await gFetch("/v1/guardian/invoices", {
              method: "POST",
              body: JSON.stringify({
                counterparty: String(f.get("counterparty")).trim(),
                amountUsdc: String(f.get("amount")),
                dueInDays: Number(f.get("due")),
                memo: String(f.get("memo")),
                status: "draft",
              }),
            }),
          );
          onSaved();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label>
        Customer or company
        <input name="counterparty" required maxLength={80} />
      </label>
      <div className="abi-form-columns">
        <label>
          Amount · USDC
          <input name="amount" inputMode="decimal" required pattern="[0-9]+(\.[0-9]{1,6})?" />
        </label>
        <label>
          Due in days
          <input name="due" type="number" min="0" max="365" defaultValue="14" required />
        </label>
      </div>
      <label>
        Description
        <input name="memo" maxLength={200} />
      </label>
      {error && <p role="alert">{error}</p>}
      <Button type="submit" disabled={busy}>
        {busy ? "Saving…" : "Save draft invoice"}
      </Button>
    </form>
  );
}
