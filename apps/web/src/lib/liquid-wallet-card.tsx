"use client";

import { ABMark } from "./brand";
import { cardholderName } from "./vault-card-format";
import type { PointerEvent } from "react";

/** A workspace wallet, with semantic content over the approved optical-glass material. */
export function LiquidWalletCard({
  name,
  network,
  currency = "USDC",
  onOpen,
  minimal = false,
  tint,
  interactiveTilt = false,
}: {
  name?: string | null;
  network: string;
  currency?: string;
  onOpen?: () => void;
  minimal?: boolean;
  tint?: "red" | "green" | "yellow" | "blue";
  interactiveTilt?: boolean;
}) {
  const content = (
    <>
      <span className="liquid-card-material" aria-hidden="true" />
      <span className="liquid-card-watermark" aria-hidden="true">
        <ABMark size={112} tone="#262626" />
      </span>
      {!minimal && (
        <>
          <span className="liquid-card-top">
            <span className="liquid-card-brand">
              <ABMark size={25} tone="#262626" /> ABI VAULT
            </span>
            <span className="liquid-card-token">{currency}</span>
          </span>
          <span className="liquid-card-purpose">Workspace wallet</span>
          <span className="liquid-card-bottom">
            <span>{cardholderName(name)}</span>
            <span>{network.toUpperCase()}</span>
          </span>
        </>
      )}
      {minimal && <span className="liquid-card-token liquid-card-minimal-token">{currency}</span>}
    </>
  );
  function highlight(e: PointerEvent<HTMLElement>) {
    if (e.pointerType !== "mouse" || window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      return;
    const r = e.currentTarget.getBoundingClientRect();
    if (interactiveTilt) {
      e.currentTarget.style.setProperty(
        "--card-rotate-y",
        `${((e.clientX - r.left) / r.width - 0.5) * 10}deg`,
      );
      e.currentTarget.style.setProperty(
        "--card-rotate-x",
        `${(0.5 - (e.clientY - r.top) / r.height) * 8}deg`,
      );
    }
    e.currentTarget.style.setProperty("--glass-x", `${((e.clientX - r.left) / r.width) * 100}%`);
    e.currentTarget.style.setProperty("--glass-y", `${((e.clientY - r.top) / r.height) * 100}%`);
  }
  function reset(e: PointerEvent<HTMLElement>) {
    e.currentTarget.style.removeProperty("--card-rotate-x");
    e.currentTarget.style.removeProperty("--card-rotate-y");
    e.currentTarget.style.removeProperty("--glass-x");
    e.currentTarget.style.removeProperty("--glass-y");
  }
  return onOpen ? (
    <button
      type="button"
      className="liquid-wallet-card"
      data-tint={tint}
      data-tilt={interactiveTilt || undefined}
      onPointerLeave={reset}
      onPointerCancel={reset}
      onClick={onOpen}
      onPointerMove={highlight}
      aria-label={`Open ${name || "workspace"} wallet`}
    >
      {content}
    </button>
  ) : (
    <div
      className="liquid-wallet-card"
      data-tint={tint}
      data-tilt={interactiveTilt || undefined}
      onPointerLeave={reset}
      onPointerCancel={reset}
      onPointerMove={highlight}
      role="group"
      aria-label={`${name || "Workspace"} wallet, ${currency} on ${network}`}
    >
      {content}
    </div>
  );
}
