"use client";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
function Switch({
  checked,
  disabled,
  onCheckedChange,
  ...props
}: {
  checked: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  "aria-label"?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      className="account-preference-switch"
      onClick={() => onCheckedChange?.(!checked)}
      {...props}
    >
      <span />
    </button>
  );
}
type Fetcher = (p: string, i?: RequestInit) => Promise<Response>;
type Prefs = {
  balanceAlerts: boolean;
  productUpdates: boolean;
  wallets: Record<string, { enabled: boolean; thresholdUsdc: string }>;
};
async function read(r: Response) {
  const d = await r.json();
  if (!r.ok) throw Error(d.error?.message ?? "Notification settings could not be loaded.");
  return d;
}
export function AccountNotificationsPanel({
  gFetch,
  canEdit,
}: {
  gFetch: Fetcher;
  canEdit: boolean;
}) {
  const [prefs, setPrefs] = useState<Prefs>({
      balanceAlerts: true,
      productUpdates: false,
      wallets: {},
    }),
    [settings, setSettings] = useState<{
      emailEnabled: boolean;
      effectiveRecipient: string | null;
    } | null>(null),
    [wallets, setWallets] = useState<{ id: string; name: string; isDefault: boolean }[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const load = useCallback(async () => {
    setError("");
    try {
      const [s, w] = await Promise.all([
        gFetch("/v1/guardian/notification-settings").then(read),
        gFetch("/v1/guardian/workspaces").then(read),
      ]);
      setSettings(s.settings);
      setPrefs(
        s.settings.preferences ?? { balanceAlerts: true, productUpdates: false, wallets: {} },
      );
      setWallets(w.workspaces ?? []);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [gFetch]);
  useEffect(() => {
    void load();
  }, [load]);
  async function save(enable = false) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const d = await read(
        await gFetch("/v1/guardian/notification-settings", {
          method: "PUT",
          body: JSON.stringify({ preferences: prefs, ...(enable ? { emailEnabled: true } : {}) }),
        }),
      );
      setSettings(d.settings);
      setNotice("Notification preferences saved.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const toggle = (key: "balanceAlerts" | "productUpdates") =>
    setPrefs((p) => ({ ...p, [key]: !p[key] }));
  return (
    <section className="account-notifications" aria-labelledby="account-notification-title">
      <h2 id="account-notification-title">Notifications</h2>
      <div className="settings-preference-row">
        <div>
          <strong>Billing</strong>
          <p>Receipts and payment issues</p>
        </div>
        <span className="settings-required">Required</span>
        <Switch checked disabled aria-label="Billing notifications required" />
      </div>
      <div className="settings-preference-row">
        <div>
          <strong>Security</strong>
          <p>Sign-ins, new keys, agents and cards</p>
        </div>
        <span className="settings-required">Required</span>
        <Switch checked disabled aria-label="Security notifications required" />
      </div>
      <div className="settings-preference-row">
        <div>
          <strong>Balance and budget alerts</strong>
          <p>Low balances and budget limits</p>
        </div>
        <Switch
          checked={prefs.balanceAlerts}
          disabled={busy || !settings || !canEdit}
          onCheckedChange={() => toggle("balanceAlerts")}
          aria-label="Balance and budget alerts"
        />
      </div>
      <div className="settings-preference-row">
        <div>
          <strong>Product updates</strong>
          <p>New tools and features</p>
        </div>
        <Switch
          checked={prefs.productUpdates}
          disabled={busy || !settings || !canEdit}
          onCheckedChange={() => toggle("productUpdates")}
          aria-label="Product updates"
        />
      </div>
      <p className="settings-note">
        Account email notices go to {settings?.effectiveRecipient ?? "the account owner"}. Your
        notification bell keeps the full available account history.
      </p>
      {settings && !settings.emailEnabled && (
        <div className="settings-note">
          Email delivery is currently disabled for this account.
          {canEdit && (
            <Button disabled={busy} onClick={() => void save(true)}>
              Enable email delivery
            </Button>
          )}
        </div>
      )}
      <h3>Balance alerts</h3>
      <p className="settings-note">
        Set a threshold for each workspace’s available Base Sepolia USDC allocation.
      </p>
      {wallets.map((w) => {
        const value = prefs.wallets[w.id] ?? { enabled: false, thresholdUsdc: "5" };
        return (
          <div className="account-wallet-alert" key={w.id}>
            <div className="settings-preference-row">
              <strong>{w.isDefault ? "Account treasury" : w.name}</strong>
              <Switch
                aria-label={`Balance alert for ${w.name}`}
                checked={value.enabled}
                disabled={busy || !canEdit || !prefs.balanceAlerts}
                onCheckedChange={(enabled) =>
                  setPrefs((p) => ({
                    ...p,
                    wallets: { ...p.wallets, [w.id]: { ...value, enabled } },
                  }))
                }
              />
            </div>
            {value.enabled && (
              <label>
                Email me when the available balance drops below
                <div className="settings-money-input">
                  <input
                    aria-label={`Low balance threshold for ${w.name}`}
                    inputMode="decimal"
                    value={value.thresholdUsdc}
                    maxLength={16}
                    disabled={busy || !canEdit || !prefs.balanceAlerts}
                    onChange={(e) => {
                      const thresholdUsdc = e.target.value;
                      setPrefs((p) => ({
                        ...p,
                        wallets: { ...p.wallets, [w.id]: { ...value, thresholdUsdc } },
                      }));
                    }}
                  />
                  <span>USDC</span>
                </div>
              </label>
            )}
          </div>
        );
      })}
      {canEdit ? (
        <Button disabled={busy || !settings} onClick={() => void save()}>
          Save notification preferences
        </Button>
      ) : (
        <p className="settings-note">
          An account owner manages these account-wide email preferences.
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p role="alert">
          {error}
          <button className="settings-text-button" onClick={() => void load()}>
            Retry
          </button>
        </p>
      )}
    </section>
  );
}
