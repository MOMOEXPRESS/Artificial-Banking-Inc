"use client";
import { ArrowLeft, Check, CreditCard, Plus } from "lucide-react";
import { useCallback, useEffect, useState, useRef, useId, type ReactNode } from "react";
import type { AgentKey, OrgView, View } from "./console-types";
import { marketplaceJson } from "./marketplace-catalog";
import { Icon } from "./ui";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandItem,
  CommandGroup,
} from "@/components/ui/command";
import { LiquidWalletCard } from "./liquid-wallet-card";
import { AgentLogoCluster } from "./agent-logo-cluster";
type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;
type Props = {
  org: OrgView | null | undefined;
  onNavigate: (view: View, tab?: string) => void;
  workspace?: import("./workspace-client").Workspace | null;
  walletPicker?: ReactNode;
  workspaces?: import("./workspace-client").Workspace[];
  onChooseWorkspace?: (id: string) => void;
  gFetch?: Fetcher;
  testnetPreview?: boolean;
  balanceError?: string;
  onWorkspacesChanged?: () => Promise<void>;
  renderWorkspaceDetails?: (
    workspace: import("./workspace-client").Workspace,
    tab: string,
    onTabChange: (tab: string) => void,
  ) => ReactNode;
};
const usd = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
function usdc(value?: string) {
  return value ?? "0.00";
}
function LeatherWalletFront({
  width,
  id,
  className,
}: {
  width: number;
  id: string;
  className: string;
}) {
  const center = width / 2;
  const body = `M0 24 Q0 0 24 0 H${center - 66} C${center - 34} 0 ${center - 34} 36 ${center} 36 C${center + 34} 36 ${center + 34} 0 ${center + 66} 0 H${width - 24} Q${width} 0 ${width} 24 V182 Q${width} 210 ${width - 28} 210 H28 Q0 210 0 182 Z`;
  const seam = `M10 26 Q10 10 26 10 H${center - 66} C${center - 38} 10 ${center - 30} 46 ${center} 46 C${center + 30} 46 ${center + 38} 10 ${center + 66} 10 H${width - 26} Q${width - 10} 10 ${width - 10} 26 V182 Q${width - 10} 200 ${width - 28} 200 H28 Q10 200 10 182 Z`;
  return (
    <svg className={className} viewBox={`0 0 ${width} 210`} preserveAspectRatio="xMidYMid meet">
      <defs>
        <pattern id={`${id}-grain`} patternUnits="userSpaceOnUse" width="320" height="320">
          <image
            href="/materials/brown-leather.webp"
            width="320"
            height="320"
            preserveAspectRatio="xMidYMid slice"
          />
        </pattern>
        <linearGradient id={`${id}-light`} x1="0" y1="0" x2="0.75" y2="1">
          <stop offset="0" stopColor="#f2c99a" stopOpacity="0.14" />
          <stop offset="0.45" stopColor="#b8763d" stopOpacity="0.03" />
          <stop offset="1" stopColor="#140904" stopOpacity="0.32" />
        </linearGradient>
      </defs>
      <path className="abi-wallet-leather-body" fill={`url(#${id}-grain)`} d={body} />
      <path className="abi-wallet-leather-light" fill={`url(#${id}-light)`} d={body} />
      <path className="abi-wallet-seam" d={seam} />
      <path className="abi-wallet-stitch" d={seam} />
    </svg>
  );
}
export function MinimalOverview({
  onNavigate,
  workspaces = [],
  onChooseWorkspace,
  testnetPreview = false,
  balanceError,
  gFetch,
  onWorkspacesChanged,
  workspace,
  renderWorkspaceDetails,
}: Props) {
  const leatherId = useId().replace(/:/g, "");
  const [walletOpen, setWalletOpen] = useState(false);
  const [activeId, setActiveId] = useState("");
  const [detailsTab, setDetailsTab] = useState("keys");
  const detailsPanel = useRef<HTMLElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [createMode, setCreateMode] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const createKey = useRef("");
  const activeIndex = Math.max(
    0,
    workspaces.findIndex((w) => w.id === (activeId || workspace?.id)),
  );
  const activeWorkspace = workspaces[activeIndex];
  const activeWorkspaceId = activeWorkspace?.id;
  useEffect(() => {
    if (walletOpen && activeWorkspaceId && activeWorkspaceId !== workspace?.id) {
      onChooseWorkspace?.(activeWorkspaceId);
    }
  }, [walletOpen, activeWorkspaceId, workspace?.id, onChooseWorkspace]);
  const cardTrack = useRef<HTMLDivElement>(null);
  const selectedCard = useRef("");
  useEffect(() => {
    const track = cardTrack.current;
    if (!track || !walletOpen) return;
    const index = Math.max(
      0,
      workspaces.findIndex((w) => w.id === (selectedCard.current || workspace?.id)),
    );
    track.scrollTo({ left: index * track.clientWidth, behavior: "instant" });
    // Preserve the selected card when reopening or adding a workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletOpen, workspaces.length]);
  function scrollCards(direction: number) {
    const track = cardTrack.current;
    track?.scrollBy({
      left: direction * track.clientWidth,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }
  async function createWorkspace() {
    if (!gFetch || creating || !name.trim()) return;
    setCreating(true);
    setCreateError("");
    try {
      const data = await marketplaceJson(
        await gFetch("/v1/guardian/workspaces", {
          method: "POST",
          body: JSON.stringify({ name: name.trim(), idempotencyKey: createKey.current }),
        }),
      );
      selectedCard.current = data.workspace.id;
      setActiveId(data.workspace.id);
      await onWorkspacesChanged?.();
      setWalletOpen(true);
      setCreateOpen(false);
      setName("");
    } catch (e) {
      setCreateError((e as Error).message);
    } finally {
      setCreating(false);
    }
  }
  return (
    <section className="minimal-page reference-overview">
      {balanceError && (
        <p role="status" className="minimal-note">
          {balanceError}
        </p>
      )}
      <div className="reference-overview-grid">
        <section className="reference-start">
          <ol className="minimal-checklist">
            {[
              [
                "Connect your agent",
                "Link an agent to your workspace.",
                "Connect",
                "connect",
                "key",
              ],
              [
                "Find your first product",
                "Tools, software and physical goods.",
                "Browse",
                "marketplace",
                "search",
              ],
              [
                "Set a spending limit",
                "Decide what your agents can spend.",
                "Add limit",
                "billing",
                "shield",
              ],
            ].map(([title, description, action, view, icon]) => (
              <li key={title}>
                <span className="reference-step-icon">
                  <Icon name={icon} size={21} />
                </span>
                <div>
                  <strong>{title}</strong>
                  <span>{description}</span>
                </div>
                <button
                  className={view === "connect" ? "agent-connect-action" : undefined}
                  onClick={() => {
                    if (view === "billing") {
                      setDetailsTab("settings");
                      setWalletOpen(true);
                    } else onNavigate(view as View);
                  }}
                >
                  {action}
                  {view === "connect" && <AgentLogoCluster />}
                </button>
              </li>
            ))}
          </ol>
          <section
            className="abi-wallet-home abi-wallet-gallery"
            data-open={walletOpen}
            aria-label="Workspace cards"
          >
            <div className="abi-wallet-reveal" inert={!walletOpen} aria-hidden={!walletOpen}>
              <div className="abi-wallet-gallery-inner">
                <div className="abi-wallet-gallery-heading">
                  <span>Workspace cards</span>
                </div>
                <div
                  className="abi-wallet-cards"
                  role="region"
                  aria-label="Workspace carousel"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                      e.preventDefault();
                      scrollCards(e.key === "ArrowLeft" ? -1 : 1);
                    }
                  }}
                >
                  <div
                    className="abi-wallet-track"
                    ref={cardTrack}
                    onScroll={(e) => {
                      const track = e.currentTarget;
                      const index = Math.max(
                        0,
                        Math.min(
                          workspaces.length - 1,
                          Math.round(track.scrollLeft / track.clientWidth),
                        ),
                      );
                      if (workspaces[index]) {
                        selectedCard.current = workspaces[index].id;
                        setActiveId(workspaces[index].id);
                      }
                    }}
                  >
                    {workspaces.map((item, index) => (
                      <div
                        key={item.id}
                        className="abi-wallet-choice"
                        aria-hidden={index !== activeIndex}
                        inert={index !== activeIndex}
                      >
                        <LiquidWalletCard
                          minimal
                          tint={(["red", "green", "yellow", "blue"] as const)[index % 4]}
                          interactiveTilt
                          name={item.name}
                          network={
                            testnetPreview
                              ? "Base Sepolia testnet"
                              : (item.wallet?.asset.network ?? "Account treasury")
                          }
                          currency={item.wallet?.asset.symbol ?? "USDC"}
                          onOpen={() => {
                            setActiveId(item.id);
                            selectedCard.current = item.id;
                            onChooseWorkspace?.(item.id);
                            detailsPanel.current?.focus({ preventScroll: true });
                            detailsPanel.current?.scrollIntoView({
                              block: "nearest",
                              behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
                                ? "auto"
                                : "smooth",
                            });
                          }}
                        />
                      </div>
                    ))}
                  </div>
                  <p className="abi-wallet-page" aria-live="polite">
                    {workspaces.length
                      ? `${activeIndex + 1} of ${workspaces.length}`
                      : "Your workspaces are loading."}
                  </p>
                </div>
              </div>
            </div>
          </section>
        </section>
        <section
          className="reference-vault abi-wallet-home"
          data-open={walletOpen}
          aria-label="Workspace wallet"
        >
          <div className="abi-wallet-home abi-wallet-pocket-host" data-open={walletOpen}>
            {gFetch && walletOpen && (
              <Popover
                open={createOpen}
                onOpenChange={(v) => {
                  if (!creating) {
                    setCreateOpen(v);
                    if (v) {
                      createKey.current = crypto.randomUUID();
                      setCreateError("");
                      setCreateMode(false);
                    }
                  }
                }}
              >
                <PopoverTrigger asChild>
                  <button type="button" className="abi-wallet-add" aria-label="Manage workspaces">
                    <Plus size={21} />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  className="abi-workspace-picker"
                  align="center"
                  side="bottom"
                  sideOffset={10}
                >
                  {!createMode ? (
                    <Command label="Workspaces">
                      <CommandInput placeholder="Find a workspace…" aria-label="Find workspace" />
                      <CommandList>
                        <CommandEmpty>No workspaces found.</CommandEmpty>
                        <CommandGroup heading="Workspaces">
                          {workspaces.map((w) => (
                            <CommandItem
                              key={w.id}
                              value={w.id}
                              keywords={[w.name]}
                              onSelect={() => {
                                selectedCard.current = w.id;
                                setActiveId(w.id);
                                onChooseWorkspace?.(w.id);
                                cardTrack.current?.scrollTo({
                                  left:
                                    workspaces.findIndex((x) => x.id === w.id) *
                                    (cardTrack.current?.clientWidth ?? 0),
                                  behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
                                    ? "auto"
                                    : "smooth",
                                });
                                setCreateOpen(false);
                              }}
                            >
                              <CreditCard size={16} aria-hidden="true" />
                              <span>{w.name}</span>
                              {w.id === activeWorkspaceId && (
                                <Check size={16} aria-label="Current workspace" />
                              )}
                            </CommandItem>
                          ))}
                        </CommandGroup>
                        <CommandGroup className="abi-workspace-picker-footer">
                          <CommandItem
                            value="Create workspace"
                            onSelect={() => setCreateMode(true)}
                          >
                            <Plus size={16} aria-hidden="true" /> Create workspace…
                          </CommandItem>
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  ) : (
                    <form
                      className="abi-workspace-create-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void createWorkspace();
                      }}
                    >
                      <button
                        className="abi-workspace-picker-back"
                        type="button"
                        onClick={() => setCreateMode(false)}
                      >
                        <ArrowLeft size={14} /> Workspaces
                      </button>
                      <label>
                        Workspace name
                        <input
                          autoFocus
                          maxLength={80}
                          required
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder="Workspace name"
                        />
                      </label>
                      {createError && <p role="alert">{createError}</p>}
                      <button disabled={creating || !name.trim()} type="submit">
                        {creating ? "Creating…" : "Create workspace"}
                      </button>
                    </form>
                  )}
                </PopoverContent>
              </Popover>
            )}
            <button
              className="abi-wallet-cover"
              aria-expanded={walletOpen}
              onClick={() => setWalletOpen(!walletOpen)}
            >
              <span className="abi-wallet-object" aria-hidden="true">
                <span className="abi-wallet-back" />
                <span className="abi-wallet-tucked abi-wallet-tucked-one" />
                <span className="abi-wallet-tucked abi-wallet-tucked-two" />
                <span className="abi-wallet-tucked abi-wallet-tucked-three" />
                <span className="abi-wallet-tucked abi-wallet-tucked-four" />
                <span className="abi-wallet-front">
                  <LeatherWalletFront
                    width={320}
                    id={`${leatherId}-regular`}
                    className="abi-wallet-shape-regular"
                  />
                  <span className="abi-wallet-monogram">ABI</span>
                </span>
              </span>
              <span className="abi-wallet-label">
                <strong>Your wallet</strong>
                <span>
                  {workspaces.length} workspace{workspaces.length === 1 ? "" : "s"} ·{" "}
                  {walletOpen ? "Close wallet" : "Open wallet"}
                </span>
              </span>
            </button>
          </div>
          {walletOpen &&
            activeWorkspace &&
            activeWorkspace.id === workspace?.id &&
            renderWorkspaceDetails && (
              <section
                className="abi-overview-card-details"
                ref={detailsPanel}
                tabIndex={-1}
                aria-label={`${activeWorkspace.name} workspace details`}
              >
                {renderWorkspaceDetails(activeWorkspace, detailsTab, setDetailsTab)}
              </section>
            )}
        </section>
      </div>
    </section>
  );
}
type KeyRow = {
  id: string;
  agentId: string;
  label?: string;
  scopes: string[];
  expiresAt: string;
  revokedAt?: string;
  x402BudgetUsdc?: string;
  x402SpentUsdc?: string;
};
export function MinimalConnect({
  org,
  gFetch,
  readOnly,
  onNavigate,
  onKeyRevealed,
}: Props & { gFetch: Fetcher; readOnly: boolean; onKeyRevealed?: (entry: AgentKey) => void }) {
  const [keyDialog, setKeyDialog] = useState(false);
  const [keys, setKeys] = useState<KeyRow[]>([]),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [secret, setSecret] = useState(""),
    [tab, setTab] = useState("setup"),
    [agent, setAgent] = useState(""),
    [label, setLabel] = useState("Shopping agent"),
    [pay, setPay] = useState(false),
    [ttl, setTtl] = useState("24");
  const load = useCallback(async () => {
    try {
      const data = await marketplaceJson(await gFetch("/v1/guardian/session-keys"));
      setKeys(data.sessionKeys);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load keys. Refresh to retry.");
    }
  }, [gFetch]);
  useEffect(() => {
    void load();
  }, [load]);
  const agents = (org?.agents ?? []).filter((a) => a.status === "active");
  async function action(path: string, body: unknown = {}) {
    setBusy(true);
    setError("");
    setNotice("");
    setSecret("");
    try {
      const data = await marketplaceJson(
        await gFetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      if (data.sessionKey?.token) {
        setSecret(data.sessionKey.token);
        setKeyDialog(false);
        const metadata = data.sessionKey.agentId
          ? data.sessionKey
          : keys.find((k) => k.id === data.sessionKey.id);
        if (metadata?.scopes?.includes("pay"))
          onKeyRevealed?.({
            agentId: metadata.agentId,
            name: org?.agents.find((a) => a.id === metadata.agentId)?.name ?? "Shopping agent",
            key: data.sessionKey.token,
          });
      } else setNotice("Key revoked. It can no longer authorize requests.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Copied to clipboard.");
    } catch {
      setError("Clipboard access failed. Select the text and copy it manually.");
    }
  }
  const endpoint =
    typeof window !== "undefined" ? window.location.origin + "/abi-api/mcp" : "/abi-api/mcp";
  return (
    <section className="minimal-page">
      <header className="minimal-page-heading">
        <div>
          <h1>Connect</h1>
          <p>Give your agent access. Keep its permissions precise.</p>
        </div>
        <button onClick={() => onNavigate("agents")}>Agents & allowances</button>
      </header>
      <div className="minimal-tabs" role="group" aria-label="Connection views">
        {[
          ["setup", "Setup"],
          ["keys", "API keys"],
        ].map(([v, l]) => (
          <button key={v} aria-pressed={tab === v} onClick={() => setTab(v)}>
            {l}
          </button>
        ))}
      </div>
      {error && (
        <p className="minimal-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {secret && (
        <section className="minimal-secret" aria-label="New API key">
          <h2>Save your key now</h2>
          <p>
            This secret is shown once. Store it privately; anyone holding it can use its
            permissions.
          </p>
          <code>{secret}</code>
          <div className="minimal-actions">
            <button onClick={() => void copy(secret)}>Copy key</button>
            <button onClick={() => setSecret("")}>I’ve saved it</button>
          </div>
        </section>
      )}
      {tab === "setup" ? (
        <>
          <section className="minimal-section">
            <h2>Set up your shopping agent</h2>
            <p>
              Create an agent and allowance, issue a key below, then add ABI to its tools. ABI
              checks the key’s scope, spending rules and approvals before payment.
            </p>
            <button className="minimal-primary" onClick={() => setTab("keys")}>
              Create an API key
            </button>
            <button
              onClick={() =>
                void copy(
                  `Connect this agent to ABI at ${endpoint}. Use an owner-issued scoped session key in the Authorization: Bearer header, stored in your secret manager. Start with read access. Search the catalog and inspect stock and attributes before preparing a quote. Request payment only with explicit pay permission and an owner-approved allowance. Never raise a spending limit yourself; reconcile uncertain orders before retrying.`,
                )
              }
            >
              Copy setup instructions
            </button>
          </section>
          <section className="minimal-section">
            <h2>Manual setup</h2>
            <h3>MCP</h3>
            <p>
              Add the server URL to your agent’s MCP settings. Send the key in the Authorization
              header.
            </p>
            <div className="minimal-copy-row">
              <code>{endpoint}</code>
              <button onClick={() => void copy(endpoint)}>Copy URL</button>
            </div>
            <pre>Authorization: Bearer &lt;your-session-key&gt;</pre>
            <p className="minimal-note">
              Developer bearer access depends on the deployment’s MCP configuration. This MCP
              endpoint is currently testnet-only. Use the API for supported deployment workflows.
            </p>
            <a href="/docs">Read the connection guide</a>
            <h3>Shopping workflow</h3>
            <p>
              Search the catalog, inspect product details and current stock, prepare a quote, then
              request a purchase within the owner’s limits. Confirm the existing order before
              retrying an uncertain payment.
            </p>
            <button onClick={() => onNavigate("chat")}>Open Ask ABI</button>
          </section>
        </>
      ) : (
        <>
          <button
            className="minimal-primary"
            disabled={readOnly}
            onClick={() => setKeyDialog(true)}
          >
            Create key
          </button>
          <Dialog
            open={keyDialog}
            onOpenChange={(v) => {
              if (!busy) setKeyDialog(v);
            }}
          >
            <DialogContent className="reference-dialog reference-key-dialog">
              {" "}
              <form
                className="minimal-section minimal-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void action(
                    `/v1/guardian/agents/${encodeURIComponent(agent || agents[0]?.id || "")}/session-keys`,
                    {
                      label,
                      scopes: pay ? ["read", "pay"] : ["read"],
                      ttlHours: Number(ttl),
                    },
                  );
                }}
              >
                <DialogTitle>Create API key</DialogTitle>
                <DialogDescription>
                  Choose an agent, permissions and an expiry. Its existing allowance still applies.
                </DialogDescription>
                {error && (
                  <p role="alert" className="minimal-error">
                    {error}
                  </p>
                )}
                <p>
                  Read-only by default. Payment access uses the agent’s existing policy and
                  allowance.
                </p>
                <div className="minimal-form-grid">
                  <label>
                    Agent
                    <select
                      required
                      value={agent || agents[0]?.id || ""}
                      onChange={(e) => setAgent(e.target.value)}
                    >
                      <option value="" disabled>
                        Select an active agent
                      </option>
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Key name
                    <input
                      required
                      maxLength={80}
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                    />
                  </label>
                  <label>
                    Expires in
                    <select value={ttl} onChange={(e) => setTtl(e.target.value)}>
                      <option value="1">1 hour</option>
                      <option value="24">24 hours</option>
                      <option value="168">7 days</option>
                      <option value="720">30 days</option>
                    </select>
                  </label>
                  <label className="minimal-checkbox">
                    <input
                      type="checkbox"
                      checked={pay}
                      onChange={(e) => setPay(e.target.checked)}
                    />
                    Allow payments
                  </label>
                  {pay && (
                    <p className="wallet-permission-note">
                      <Icon name="shield" size={18} /> Uses this agent’s existing allowance,
                      spending limits and approval rules. Manage them in Billing → Spending limits.
                    </p>
                  )}
                </div>
                {!agents.length && <p>Create an active agent before issuing a key.</p>}
                <button className="minimal-primary" disabled={busy || readOnly || !agents.length}>
                  Create key
                </button>
              </form>
            </DialogContent>
          </Dialog>
          <section className="minimal-section">
            <div className="minimal-section-heading">
              <h2>API keys</h2>
              <button disabled={busy} onClick={() => void load()}>
                Refresh
              </button>
            </div>
            {keys.length ? (
              keys.map((k) => {
                const active = !k.revokedAt && Date.parse(k.expiresAt) > Date.now();
                return (
                  <article className="minimal-key-row" key={k.id}>
                    <div>
                      <h3>{k.label || "Session key"}</h3>
                      <p>
                        {k.scopes.join(", ")} ·{" "}
                        {k.revokedAt
                          ? "Revoked"
                          : active
                            ? `Expires ${new Date(k.expiresAt).toLocaleString()}`
                            : "Expired"}
                      </p>
                      {k.x402BudgetUsdc && (
                        <p>
                          Existing key-specific cap: {k.x402SpentUsdc ?? "0"} / {k.x402BudgetUsdc}{" "}
                          USDC used
                        </p>
                      )}
                    </div>
                    <div className="minimal-actions">
                      <button
                        disabled={!active || busy || readOnly}
                        onClick={() =>
                          void action(
                            `/v1/guardian/session-keys/${encodeURIComponent(k.id)}/replace`,
                          )
                        }
                      >
                        Replace
                      </button>
                      <button
                        disabled={!active || busy || readOnly}
                        onClick={() =>
                          void action(
                            `/v1/guardian/session-keys/${encodeURIComponent(k.id)}/revoke`,
                          )
                        }
                      >
                        Revoke
                      </button>
                    </div>
                  </article>
                );
              })
            ) : (
              <p>No keys yet. Create a scoped key to connect your first agent.</p>
            )}
            <p className="minimal-note">
              Replacing a key invalidates its old secret immediately and preserves its permissions,
              expiry and spending history.
            </p>
          </section>
        </>
      )}
    </section>
  );
}
type Billing = {
  creditCents: number;
  debtCents: number;
  cardFundingAvailable: boolean;
  method: { label: string } | null;
  autoTopup: {
    enabled: boolean;
    thresholdCents: number;
    amountCents: number;
    monthlyCapCents: number;
  };
  activity: { id: string; kind: string; amountCents: number; status: string; createdAt: string }[];
};
export function MinimalBilling({
  org,
  gFetch,
  readOnly,
  initialTab,
  onTabChange,
  sections,
  fundingContent,
  testnetPreview = false,
}: Props & {
  gFetch: Fetcher;
  readOnly: boolean;
  initialTab?: string | null;
  onTabChange?: (tab: string) => void;
  sections?: Record<string, ReactNode>;
  fundingContent?: ReactNode | ((cardPayment: ReactNode) => ReactNode);
  testnetPreview?: boolean;
}) {
  const [tab, setTab] = useState(
    initialTab && ["transactions", "team", "social"].includes(initialTab) ? initialTab : "overview",
  );
  function chooseTab(next: string) {
    setTab(next);
    onTabChange?.(next);
  }
  useEffect(() => {
    setTab(
      initialTab && ["transactions", "team", "social"].includes(initialTab)
        ? initialTab
        : "overview",
    );
  }, [initialTab]);
  const [data, setData] = useState<Billing | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [amount, setAmount] = useState("20"),
    [settings, setSettings] = useState<Billing["autoTopup"] | null>(null),
    [attempt, setAttempt] = useState<{ kind: string; amount: number; key: string } | null>(null);
  const load = useCallback(async () => {
    setError("");
    try {
      const v = await marketplaceJson(await gFetch("/v1/guardian/billing"));
      setData(v);
      setSettings(v.autoTopup);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Billing could not load. Refresh to retry.");
    }
  }, [gFetch]);
  useEffect(() => {
    void load();
  }, [load]);
  async function checkout(setup: boolean) {
    const cents = Math.round(Number(amount) * 100);
    if (!setup && (!/^\d+(\.\d{1,2})?$/.test(amount) || cents < 500 || cents > 100000)) {
      setError("Enter an amount between $5 and $1,000, with at most two decimal places.");
      return;
    }
    const kind = setup ? "payment-method" : "checkout",
      key = attempt?.kind === kind && attempt.amount === cents ? attempt.key : crypto.randomUUID();
    setAttempt({ kind, amount: cents, key });
    setBusy(true);
    setError("");
    try {
      const v = await marketplaceJson(
        await gFetch(`/v1/guardian/billing/${kind}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requestKey: key, ...(!setup ? { amountCents: cents } : {}) }),
        }),
      );
      const url = new URL(v.url);
      if (
        url.protocol !== "https:" ||
        !["checkout.stripe.com", "billing.stripe.com"].includes(url.hostname)
      )
        throw Error("Invalid checkout address. Refresh activity before trying again.");
      window.location.assign(url.href);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Checkout could not open. Refresh activity before retrying.",
      );
      setBusy(false);
    }
  }
  async function save() {
    if (!settings) return;
    setBusy(true);
    setError("");
    try {
      await marketplaceJson(
        await gFetch("/v1/guardian/billing/auto-topup", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(settings),
        }),
      );
      setNotice("Auto top-up preferences saved.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Settings could not be saved.");
    } finally {
      setBusy(false);
    }
  }
  const cardPayment = data && testnetPreview && (
    <section
      id="billing-card-payment"
      className="abi-card-funding"
      aria-label="Stripe card payments"
    >
      <header className="abi-funding-heading">
        <CreditCard size={22} />
        <div>
          <h2>Top up by card</h2>
          <p>Add USD credits with Stripe Checkout.</p>
        </div>
      </header>
      <div className="abi-card-funding-body">
        <div>
          <p>USD credit balance</p>
          <strong>{usd(data.creditCents)}</strong>
          {data.debtCents > 0 && <p>Amount to resolve: {usd(data.debtCents)}</p>}
          <div className="minimal-actions">
            <label>
              Amount (USD)
              <input
                inputMode="decimal"
                aria-label="Card credit amount"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                disabled={busy || readOnly || !data.cardFundingAvailable}
              />
            </label>
            <button
              className="minimal-primary"
              disabled={busy || readOnly || !data.cardFundingAvailable}
              onClick={() => void checkout(false)}
            >
              Add USD credits
            </button>
          </div>
          <p className="minimal-note">
            USD credits are separate from test USDC. Card payments do not convert into crypto or
            fund agent allowances.
          </p>
        </div>
        <div>
          <p>Payment method</p>
          <p>{data.method?.label ?? "No saved card"}</p>
          <button
            disabled={busy || readOnly || !data.cardFundingAvailable}
            onClick={() => void checkout(true)}
          >
            {data.method ? "Replace card" : "Add card"}
          </button>
          {!data.cardFundingAvailable && (
            <p className="minimal-note">
              Card top-ups aren’t available yet. Stripe setup must be completed before you can add
              money.
            </p>
          )}
        </div>
      </div>
    </section>
  );
  return (
    <section className="minimal-page">
      <header className="minimal-page-heading">
        <div>
          <h1>Billing</h1>
          <p>Clear balances. Explicit spending limits.</p>
        </div>
        <button disabled={busy} onClick={() => void load()}>
          Refresh activity
        </button>
      </header>
      <div className="minimal-tabs reference-billing-tabs" role="group" aria-label="Billing views">
        <button aria-pressed={tab === "overview"} onClick={() => chooseTab("overview")}>
          Overview
        </button>
        {Object.keys(sections ?? {}).map((key) => (
          <button key={key} aria-pressed={tab === key} onClick={() => chooseTab(key)}>
            {(
              {
                transactions: "Transactions",
                social: "Social",
                team: "Workspace team",
              } as Record<string, string>
            )[key] ?? key}
          </button>
        ))}
      </div>
      {sections?.[tab]}
      <div hidden={tab !== "overview"}>
        {error && (
          <p role="alert" className="minimal-error">
            {error}
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        {!data && !error && <p role="status">Loading billing…</p>}
        {tab === "overview" && fundingContent && (
          <div
            id="billing-crypto-deposits"
            className={testnetPreview ? "abi-preview-deposits" : "abi-crypto-deposits"}
          >
            {typeof fundingContent === "function" ? fundingContent(cardPayment) : fundingContent}
          </div>
        )}
        {data && !testnetPreview && (
          <>
            {!data.cardFundingAvailable && (
              <p className="minimal-notice">
                Card funding is not configured for this deployment. Your existing USDC wallet and
                settlement controls remain available.
              </p>
            )}
            <section className="minimal-balances">
              <div>
                <p>Card-funded credits · USD</p>
                <strong>{usd(data.creditCents)}</strong>
                {data.debtCents > 0 && <p>Amount to resolve: {usd(data.debtCents)}</p>}
                <p className="minimal-note">
                  Separate credit account. These credits do not fund USDC purchases.
                </p>
              </div>
              <div>
                <p>Settlement funds · USDC</p>
                <strong>{usdc(org?.balances.find((b) => b.kind === "org_available")?.usdc)}</strong>
                <button
                  onClick={() =>
                    document.getElementById("billing-crypto-deposits")?.scrollIntoView({
                      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
                        ? "instant"
                        : "smooth",
                      block: "start",
                    })
                  }
                >
                  Manage USDC wallet
                </button>
              </div>
            </section>
            <section className="minimal-section">
              <h2>Add credits</h2>
              <p>
                Credits appear only after a verified payment. Card details are entered on the
                payment provider’s hosted page.
              </p>
              <div className="minimal-actions">
                <label>
                  Amount (USD)
                  <input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    disabled={busy || !data.cardFundingAvailable || readOnly}
                  />
                </label>
                <button
                  className="minimal-primary"
                  disabled={busy || readOnly || !data.cardFundingAvailable}
                  onClick={() => void checkout(false)}
                >
                  Add credits
                </button>
              </div>
            </section>
            <section className="minimal-section">
              <div className="minimal-section-heading">
                <h2>Auto top-up</h2>
                <label className="minimal-checkbox">
                  <input
                    type="checkbox"
                    checked={settings?.enabled ?? false}
                    disabled={
                      busy ||
                      readOnly ||
                      (!settings?.enabled && (!data.cardFundingAvailable || !data.method))
                    }
                    onChange={(e) =>
                      settings && setSettings({ ...settings, enabled: e.target.checked })
                    }
                  />
                  Enabled
                </label>
              </div>
              <p>
                Charge your saved card when credits fall below your threshold. Pending payments
                count toward the monthly cap.
              </p>
              {settings && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void save();
                  }}
                >
                  <div className="minimal-form-grid">
                    {[
                      ["thresholdCents", "When below (USD)", 1],
                      ["amountCents", "Add (USD)", 5],
                      ["monthlyCapCents", "Monthly cap (USD)", 5],
                    ].map(([k, l, min]) => (
                      <label key={String(k)}>
                        {l}
                        <input
                          type="number"
                          min={Number(min)}
                          max={k === "monthlyCapCents" ? 10000 : 1000}
                          step="0.01"
                          value={(settings[k as keyof typeof settings] as number) / 100}
                          disabled={busy || readOnly || !data.cardFundingAvailable}
                          onChange={(e) =>
                            setSettings({
                              ...settings,
                              [k]: Math.round(Number(e.target.value) * 100),
                            })
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <button
                    disabled={
                      busy || readOnly || (!data.cardFundingAvailable && !data.autoTopup.enabled)
                    }
                  >
                    Save auto top-up
                  </button>
                </form>
              )}
              <p className="minimal-note">
                Add a verified card before enabling. Additional authentication or a failed payment
                pauses auto top-up.
              </p>
            </section>
            <section className="minimal-section">
              <div className="minimal-section-heading">
                <h2>Payment method</h2>
                <button
                  disabled={busy || readOnly || !data.cardFundingAvailable}
                  onClick={() => void checkout(true)}
                >
                  {data.method ? "Replace card" : "Add card"}
                </button>
              </div>
              <div className="minimal-empty">{data.method?.label ?? "No saved card."}</div>
            </section>
            <section className="minimal-section">
              <h2>Funding activity</h2>
              {data.activity.length ? (
                <div className="minimal-activity">
                  {data.activity.map((a) => (
                    <div key={a.id}>
                      <span>
                        {a.kind === "auto"
                          ? "Auto top-up"
                          : a.kind === "setup"
                            ? "Card verification"
                            : "Card funding"}
                        <small>{new Date(a.createdAt).toLocaleString()}</small>
                      </span>
                      <span>{a.kind === "setup" ? "—" : usd(a.amountCents)}</span>
                      <span>{a.status}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p>No funding activity yet.</p>
              )}
              <p className="minimal-note">
                An uncertain payment stays pending until confirmed. Refresh activity before starting
                another payment.
              </p>
            </section>
          </>
        )}
      </div>
    </section>
  );
}
