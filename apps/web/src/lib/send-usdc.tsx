"use client";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ArrowUpRight, UserRound, Wallet, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { workspaceJson, type WorkspaceFetcher } from "./workspace-client";

const reviewSchema = z.object({
  token: z.string().min(1),
  pending: z.boolean().optional(),
  address: z.string().regex(/^0x[\da-fA-F]{40}$/),
  recipientName: z.string(),
  recipientOrgId: z.string().optional(),
  amountUsdc: z.string(),
  network: z.literal("Base Sepolia"),
  chainId: z.literal(84532),
  testnet: z.literal(true),
  expiresAt: z.number(),
  availableUsdc: z.string(),
});
type Review = z.infer<typeof reviewSchema>;
const profileSchema = z.object({
  receivingCode: z.string(),
  contacts: z.array(z.object({ id: z.string(), label: z.string(), receivingCode: z.string() })),
  recentRecipients: z.array(
    z.object({
      address: z.string(),
      label: z.string(),
      receivingCode: z.string().nullable().optional(),
      usedAt: z.string(),
    }),
  ),
  confirmingTransfers: z
    .array(
      z.object({
        id: z.string(),
        address: z.string(),
        amountUsdc: z.string(),
        state: z.string(),
        txHash: z.string().optional(),
      }),
    )
    .default([]),
  draft: reviewSchema.nullable(),
  pendingTransfers: z
    .array(
      z.object({ id: z.string(), address: z.string(), amountUsdc: z.string(), votes: z.number() }),
    )
    .default([]),
});
type Profile = z.infer<typeof profileSchema>;
export function SendUsdc({
  gFetch,
  onChanged,
  selectedRecipient,
  compact = false,
  hideTrigger = false,
  allowedMode,
}: {
  gFetch: WorkspaceFetcher;
  onChanged: () => Promise<void>;
  selectedRecipient?: {
    recipient: string;
    label: string;
    mode: "friend" | "external";
    requestId: string;
  };
  compact?: boolean;
  hideTrigger?: boolean;
  allowedMode?: "friend" | "external";
}) {
  const [open, setOpen] = useState(false),
    [profile, setProfile] = useState<Profile | null>(null),
    [mode, setMode] = useState<"friend" | "external">(allowedMode ?? "friend"),
    [recipient, setRecipient] = useState(""),
    [amount, setAmount] = useState(""),
    [label, setLabel] = useState(""),
    [review, setReview] = useState<Review | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [uncertain, setUncertain] = useState(false),
    [complete, setComplete] = useState(false);
  const flight = useRef(false),
    proof = useRef<Review | null>(null);
  async function load() {
    const data = profileSchema.parse(await workspaceJson(await gFetch("/v1/guardian/transfers")));
    setProfile(data);
    return data;
  }
  useEffect(() => {
    if (!selectedRecipient) return;
    setRecipient(selectedRecipient.recipient);
    setLabel(selectedRecipient.label);
    setMode(selectedRecipient.mode);
    setAmount("");
    void launch(true);
    // A new explicit Send click opens one review flow for this recipient.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRecipient?.requestId]);
  async function launch(prefilled = false) {
    setOpen(true);
    setError("");
    setNotice("");
    setComplete(false);
    setApproval(null);
    if (proof.current) {
      setReview(proof.current);
      return;
    }
    setReview(null);
    setProfile(null);
    setBusy(true);
    try {
      const data = await load();
      if (data.draft && (data.draft.pending || !prefilled)) {
        setReview(data.draft);
        setAmount(data.draft.amountUsdc);
        if (data.draft.pending) {
          proof.current = data.draft;
          setUncertain(true);
          setError(
            "An earlier transfer is still awaiting confirmation. Check this transfer before starting another.",
          );
        }
      }
    } catch {
      setError("Couldn’t load transfer details. Try again.");
    } finally {
      setBusy(false);
    }
  }
  async function prepare() {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      const data = await workspaceJson(
        await gFetch("/v1/guardian/transfers/preview", {
          method: "POST",
          body: JSON.stringify({
            amountUsdc: amount,
            chainId: 84532,
            ...(mode === "friend"
              ? { receivingCode: recipient.trim() }
              : { address: recipient.trim() }),
          }),
        }),
      );
      setReview(reviewSchema.parse(data.review));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      flight.current = false;
      setBusy(false);
    }
  }
  async function confirm() {
    const chosen = proof.current ?? review;
    if (!chosen || flight.current) return;
    flight.current = true;
    proof.current = chosen;
    setBusy(true);
    setError("");
    try {
      const response = await gFetch("/v1/guardian/treasury/withdraw", {
        method: "POST",
        body: JSON.stringify({
          amountUsdc: chosen.amountUsdc,
          assetId: "asset_usdc",
          transferReview: chosen.token,
        }),
      });
      const value = await response.json();
      const unknown =
        value.state === "outcome_unknown" ||
        ["unknown", "pending_reconciliation"].includes(value.outcome);
      if (unknown || response.status >= 500) {
        setUncertain(true);
        setError(
          value.error?.message ??
            "Confirmation is pending. Check this transfer again; do not start a new one.",
        );
        return;
      }
      if (!response.ok) {
        proof.current = null;
        setUncertain(false);
        throw Error(value.error?.message ?? "Transfer was not sent.");
      }
      if (value.recordedOnly || (!value.txHash && value.outcome !== "review")) {
        setUncertain(true);
        setError(
          "The transfer has no confirmed transaction yet. Check its status before trying another send.",
        );
        return;
      }
      proof.current = null;
      setUncertain(false);
      setComplete(true);
      setNotice(
        value.outcome === "review"
          ? "Waiting for the required account approval. Funds have not been sent yet."
          : chosen.recipientOrgId
            ? `Transfer confirmed on Base Sepolia. ${chosen.recipientName} will see the deposit when their treasury sync completes.`
            : "Transfer confirmed on Base Sepolia.",
      );
      await onChanged().catch(() => {});
      await load().catch(() => {});
    } catch (e) {
      if (proof.current) {
        setUncertain(true);
        setError(
          "The outcome is not confirmed. Check this same transfer again before starting another.",
        );
      } else setError((e as Error).message);
    } finally {
      flight.current = false;
      setBusy(false);
    }
  }
  async function remove(id: string) {
    setBusy(true);
    setError("");
    try {
      await workspaceJson(
        await gFetch(`/v1/guardian/transfers/contacts/${encodeURIComponent(id)}`, {
          method: "DELETE",
        }),
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const [approval, setApproval] = useState<Profile["pendingTransfers"][number] | null>(null);
  async function resolveApproval(approve: boolean) {
    if (!approval || flight.current) return;
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      const data = await workspaceJson(
        await gFetch(`/v1/guardian/treasury/moves/${encodeURIComponent(approval.id)}/resolve`, {
          method: "POST",
          body: JSON.stringify({ approve }),
        }),
      );
      setNotice(
        data.move?.status === "executed"
          ? data.withdrawal?.txHash
            ? "Approved transfer confirmed on chain."
            : "Approval processed. Check transfer activity for settlement confirmation."
          : data.move?.status === "denied"
            ? "Transfer declined. No funds sent."
            : "Approval recorded. Waiting for the remaining approvals.",
      );
      setApproval(null);
      await load();
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      flight.current = false;
      setBusy(false);
    }
  }
  return (
    <section
      className={`abi-send-entry ${compact ? "abi-send-entry--compact" : ""} ${hideTrigger ? "abi-send-entry--headless" : ""}`}
    >
      {!hideTrigger && (
        <>
          <div>
            <h3>Send USDC</h3>
            <p>
              {allowedMode === "external"
                ? "To an external wallet on Base Sepolia."
                : "To an ABI friend or an external wallet on Base Sepolia."}
            </p>
          </div>
          <Button onClick={() => void launch()}>
            <ArrowUpRight size={16} /> Send
          </Button>
        </>
      )}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next);
        }}
      >
        <DialogContent className="abi-send-dialog abi-finance-dialog">
          <DialogTitle>{review ? "Review transfer" : "Send USDC"}</DialogTitle>
          <DialogDescription>
            {mode === "friend"
              ? "Send to your ABI contact."
              : "Send from your account treasury to an external wallet."}
          </DialogDescription>
          {error && (
            <p role="alert" className="abi-send-feedback">
              {error}
              {!review && !approval && !profile && (
                <Button variant="ghost" disabled={busy} onClick={() => void launch(true)}>
                  Try again
                </Button>
              )}
            </p>
          )}
          {notice && (
            <p role="status" className="abi-send-feedback">
              {notice}
            </p>
          )}
          {approval ? (
            <>
              <dl className="abi-send-review">
                <div>
                  <dt>Pending transfer</dt>
                  <dd>{approval.amountUsdc} test USDC</dd>
                </div>
                <div>
                  <dt>Recipient address</dt>
                  <dd className="abi-send-address">{approval.address}</dd>
                </div>
                <div>
                  <dt>Network</dt>
                  <dd>Base Sepolia</dd>
                </div>
              </dl>
              <div className="minimal-actions">
                <Button variant="ghost" disabled={busy} onClick={() => setApproval(null)}>
                  Back
                </Button>
                <Button variant="ghost" disabled={busy} onClick={() => void resolveApproval(false)}>
                  Decline transfer
                </Button>
                <Button disabled={busy} onClick={() => void resolveApproval(true)}>
                  Approve transfer
                </Button>
              </div>
            </>
          ) : review ? (
            <>
              <dl className="abi-send-review">
                <div>
                  <dt>Recipient</dt>
                  <dd>{review.recipientName}</dd>
                </div>
                <div>
                  <dt>Receiving address</dt>
                  <dd className="abi-send-address">{review.address}</dd>
                </div>
                <div>
                  <dt>Amount</dt>
                  <dd>{review.amountUsdc} test USDC</dd>
                </div>
                <div>
                  <dt>Network</dt>
                  <dd>Base Sepolia</dd>
                </div>
                <div>
                  <dt>Network fee</dt>
                  <dd>Paid in test ETH from treasury</dd>
                </div>
              </dl>
              <p>
                Spending rules and any additional approvals are checked when you confirm. Confirmed
                transfers cannot be recalled.
              </p>
              <div className="minimal-actions">
                {!uncertain && !complete && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setReview(null);
                      setError("");
                    }}
                  >
                    Edit transfer
                  </Button>
                )}
                {!complete && (
                  <Button disabled={busy} onClick={() => void confirm()}>
                    {busy ? "Checking…" : uncertain ? "Check this transfer" : "Confirm transfer"}
                  </Button>
                )}
                {complete && <Button onClick={() => setOpen(false)}>Done</Button>}
              </div>
            </>
          ) : (
            <>
              {!!profile?.confirmingTransfers.length && (
                <div className="abi-send-recents">
                  <h4>Transfers confirming</h4>
                  {profile.confirmingTransfers.map((t) => (
                    <p key={t.id}>
                      {t.amountUsdc} test USDC · {t.state.replaceAll("_", " ")}
                      {t.txHash && (
                        <>
                          {" "}
                          ·{" "}
                          <a
                            href={`https://sepolia.basescan.org/tx/${t.txHash}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            View transaction
                          </a>
                        </>
                      )}
                    </p>
                  ))}
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void load().catch((e) => setError(e.message))}
                  >
                    Refresh transfer status
                  </Button>
                </div>
              )}
              {!!profile?.pendingTransfers.length && (
                <div className="abi-send-recents">
                  <h4>Transfers awaiting approval</h4>
                  {profile.pendingTransfers.map((move) => (
                    <button key={move.id} disabled={busy} onClick={() => setApproval(move)}>
                      <span>{move.amountUsdc} test USDC</span>
                      <small>Review approval</small>
                    </button>
                  ))}
                </div>
              )}
              {!allowedMode && (
                <div className="abi-send-modes">
                  <Button
                    variant={mode === "friend" ? "default" : "ghost"}
                    aria-pressed={mode === "friend"}
                    disabled={busy}
                    onClick={() => {
                      setMode("friend");
                      setRecipient("");
                      setError("");
                    }}
                  >
                    <UserRound size={16} />
                    ABI friend
                  </Button>
                  <Button
                    variant={mode === "external" ? "default" : "ghost"}
                    aria-pressed={mode === "external"}
                    disabled={busy}
                    onClick={() => {
                      setMode("external");
                      setRecipient("");
                      setError("");
                    }}
                  >
                    <Wallet size={16} />
                    External wallet
                  </Button>
                </div>
              )}
              {mode === "friend" ? (
                <div className="abi-send-friend-recipient">
                  <span>To</span>
                  <strong>
                    {label ||
                      profile?.contacts.find((c) => c.receivingCode === recipient)?.label ||
                      "ABI contact"}
                  </strong>
                </div>
              ) : (
                <label>
                  Recipient address
                  <input
                    value={recipient}
                    onChange={(e) => setRecipient(e.target.value)}
                    maxLength={42}
                    placeholder="0x…"
                    disabled={busy}
                  />
                </label>
              )}
              <label>
                Amount (USDC)
                <input
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  maxLength={40}
                  placeholder="30.00"
                  disabled={busy}
                />
              </label>
              <p className="abi-send-network">USDC · Base Sepolia · Test network</p>
              <Button
                disabled={busy || !profile || !recipient.trim() || !amount.trim()}
                onClick={() => void prepare()}
              >
                {busy ? "Checking…" : "Review transfer"}
              </Button>
              {!allowedMode && !!profile?.recentRecipients.length && (
                <div className="abi-send-recents">
                  <h4>Recent recipients</h4>
                  {profile.recentRecipients.map((r) => (
                    <button
                      key={r.address}
                      disabled={busy}
                      onClick={() => {
                        setMode(r.receivingCode ? "friend" : "external");
                        setRecipient(r.receivingCode ?? r.address);
                        setError("");
                      }}
                    >
                      <span>{r.label}</span>
                      <small>
                        {r.address.slice(0, 8)}…{r.address.slice(-6)}
                      </small>
                    </button>
                  ))}
                </div>
              )}
              {!allowedMode && !!profile?.contacts.length && (
                <details>
                  <summary>Manage contacts</summary>
                  {profile.contacts.map((c) => (
                    <div className="abi-send-contact" key={c.id}>
                      <span>{c.label}</span>
                      <Button
                        variant="ghost"
                        aria-label={`Remove ${c.label}`}
                        disabled={busy}
                        onClick={() => void remove(c.id)}
                      >
                        <Trash2 size={15} />
                      </Button>
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
