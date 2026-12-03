"use client";
import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy, ExternalLink, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { managedWalletReady, type ManagedWallet } from "./managed-wallet-client";

/** Receiving uses only the server-verified current asset binding. QR bytes never leave the browser. */
export function CryptoDeposit({
  data,
  busy,
  error,
  onAssetChange,
  onRefresh,
  compact = false,
}: {
  data: Pick<
    ManagedWallet,
    | "status"
    | "receiveEnabled"
    | "address"
    | "accountSymbol"
    | "asset"
    | "selectedAssetId"
    | "assets"
    | "explorerAddress"
  >;
  compact?: boolean;
  busy: boolean;
  error: string;
  onAssetChange: (id: string) => void;
  onRefresh: () => void;
}) {
  const [copied, setCopied] = useState(false),
    [copyError, setCopyError] = useState("");
  const assets = data.assets;
  const symbols = [...new Set(assets.map((a) => a.symbol))];
  const networks = assets.filter((a) => a.symbol === data.asset.symbol);
  const verified = managedWalletReady(data) && !busy && !error;
  const refresh = (
    <Button
      className="abi-refresh-compact"
      variant="ghost"
      aria-label="Refresh balance"
      disabled={busy}
      onClick={onRefresh}
    >
      <RefreshCw size={14} /> Refresh
    </Button>
  );
  return (
    <div className={`abi-deposit-flow ${compact ? "abi-deposit-flow--compact" : ""}`}>
      <div className="abi-deposit-choices">
        <label>
          Asset
          <Select
            value={data.asset.symbol}
            disabled={busy}
            onValueChange={(symbol) => {
              const next =
                assets.find((a) => a.symbol === symbol && a.chainId === data.asset.chainId) ??
                assets.find((a) => a.symbol === symbol);
              if (next) onAssetChange(next.id);
            }}
          >
            <SelectTrigger aria-label="Deposit asset">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="abi-access-select">
              {symbols.map((symbol) => (
                <SelectItem key={symbol} value={symbol}>
                  {symbol === "ETH" ? "Ethereum (ETH)" : "USD Coin (USDC)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label>
          Network
          <Select value={data.selectedAssetId} disabled={busy} onValueChange={onAssetChange}>
            <SelectTrigger aria-label="Deposit network">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="abi-access-select">
              {networks.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {a.network}
                  {a.testnet ? " · Testnet" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      </div>
      <p className="abi-deposit-network-note">
        <ShieldCheck size={18} aria-hidden="true" />
        <span>
          {data.asset.id === "base-sepolia:usdc"
            ? "To fund your USDC balance, send "
            : "Send only "}
          <strong>{data.asset.symbol}</strong> on <strong>{data.asset.network}</strong>. The network
          must match in your sending wallet.
          {data.asset.symbol === "USDC" && " Use native USDC."}
        </span>
      </p>
      <div className="abi-deposit-destination" aria-busy={busy}>
        {verified ? (
          <>
            <div className="abi-deposit-qr">
              <QRCodeSVG
                value={data.address!}
                size={compact ? 128 : 184}
                level="M"
                marginSize={4}
                title={`${data.asset.symbol} deposit address on ${data.asset.network}`}
              />
              <div className="abi-qr-actions">
                {!compact && data.explorerAddress && (
                  <a
                    className="abi-qr-explorer"
                    href={data.explorerAddress}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View on explorer <ExternalLink size={13} />
                  </a>
                )}
                {refresh}
              </div>
            </div>
            <div className="abi-deposit-address">
              <span>Deposit address</span>
              <code>{data.address}</code>
              <Button
                className="minimal-primary"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(data.address!)
                    .then(() => {
                      setCopied(true);
                      setCopyError("");
                    })
                    .catch(() =>
                      setCopyError("Clipboard unavailable. Select and copy the address above."),
                    );
                }}
              >
                {copied ? <Check size={16} /> : <Copy size={16} />}{" "}
                {copied ? "Address copied" : "Copy address"}
              </Button>
              <p>Scan the QR code or paste this address into your sending wallet.</p>
            </div>
          </>
        ) : (
          <p role="status" className="abi-deposit-verifying">
            {busy
              ? "Checking the receiving address…"
              : "A verified deposit address is not available. Refresh to check again before sending."}
          </p>
        )}
      </div>
      {copyError && <p role="alert">{copyError}</p>}
      {copied && verified && (
        <span role="status" className="sr-only">
          Address copied
        </span>
      )}
      {!verified && <div className="abi-deposit-footer">{refresh}</div>}
    </div>
  );
}
