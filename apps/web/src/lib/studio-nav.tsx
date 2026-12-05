"use client";
import Link from "next/link";
import { useEffect } from "react";
import { Icon } from "./ui";
import { AgentLogoCluster } from "./agent-logo-cluster";
import { AbiOrb } from "./abi-orb";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
export function StudioNav({
  seller = false,
  active,
  onNavigate,
}: {
  seller?: boolean;
  active: string;
  onNavigate: (view: string, tab?: string) => void;
}) {
  useEffect(() => {
    document
      .querySelector<HTMLElement>(".studio-console .scroll")
      ?.scrollTo({ top: 0, behavior: "instant" });
  }, [active]);
  const links = seller
    ? [
        ["overview", "Overview", "home"],
        ["catalog", "Inventory", "layers"],
        ["integrations", "Connect", "key"],
        ["billing", "Payouts", "wallet"],
        ["settings", "Settings", "gear"],
      ]
    : [
        ["marketplace", "Marketplace", "storefront"],
        ["overview", "Wallet", "wallet"],
        ["connect", "Connect", "key"],
        ["billing", "Billing", "creditCard"],
        ["insights", "Reports", "chart"],
        ["settings", "Settings", "gear"],
      ];
  const controls = links.map(([view, label, icon]) => (
    <button
      key={view}
      className={
        !seller && ["connect", "insights", "settings"].includes(view)
          ? "abi-dock-secondary"
          : undefined
      }
      aria-current={
        active === view || (view === "overview" && active === "treasury") ? "page" : undefined
      }
      onClick={() => onNavigate(view)}
    >
      {view === "connect" || view === "integrations" ? (
        <AgentLogoCluster />
      ) : (
        <Icon name={icon} size={20} />
      )}
      <span>{label}</span>
    </button>
  ));
  return (
    <>
      {seller && (
        <nav className="studio-workspace-nav" aria-label="Workspace navigation">
          <Link className="studio-wordmark" href="/">
            ABI
          </Link>
          <div className="studio-workspace-links">{controls}</div>
          {seller && (
            <div className="minimal-nav-end">
              <Link href="/console">Buyer workspace</Link>
            </div>
          )}
        </nav>
      )}
      <nav className="minimal-dock" aria-label="Workspace dock">
        {seller ? (
          controls
        ) : (
          <>
            {controls.slice(0, 3)}
            <button
              type="button"
              className="abi-dock-orb"
              aria-label="Ask ABI"
              aria-current={active === "chat" ? "page" : undefined}
              onClick={() => onNavigate("chat")}
            >
              <AbiOrb />
              <span className="sr-only">Ask ABI</span>
            </button>
            {controls.slice(3)}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="abi-dock-more" aria-label="More pages">
                  <Icon name="list" size={20} />
                  <span>More</span>
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" className="abi-dock-menu">
                {links
                  .filter(([view]) => ["connect", "insights", "settings"].includes(view))
                  .map(([view, label]) => (
                    <DropdownMenuItem key={view} onSelect={() => onNavigate(view)}>
                      {label}
                    </DropdownMenuItem>
                  ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </nav>
    </>
  );
}
