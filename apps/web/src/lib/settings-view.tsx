"use client";
import { useEffect, useState, type ComponentProps } from "react";
import { LegacySettingsView } from "./legacy-settings-view";
import { AccountProfilePanel } from "./account-profile-panel";
import { AccountNotificationsPanel } from "./account-notifications-panel";
import { TeamSettingsPanel } from "./team-settings-panel";
import { AccountAccessPanel } from "./account-access-panel";
export type { Setup, Recon } from "./legacy-settings-view";
export function SettingsView(props: ComponentProps<typeof LegacySettingsView>) {
  const [tab, setTab] = useState("account");
  const [securityOpen, setSecurityOpen] = useState(false);
  useEffect(() => {
    const section = props.initialSection ?? new URLSearchParams(location.search).get("section");
    setSecurityOpen(section === "security");
    setTab(section === "team" ? "team" : section === "compliance" ? "compliance" : "account");
  }, [props.initialSection]);
  const tabs = [
    ["account", "Account"],
    ["team", "Team"],
    ["compliance", "Compliance"],
  ];
  function choose(next: string) {
    setTab(next);
    const u = new URL(location.href);
    u.searchParams.set("section", next === "account" ? "profile" : next);
    history.replaceState(null, "", u);
    document.querySelector(".studio-console .scroll")?.scrollTo({ top: 0, behavior: "instant" });
  }
  return (
    <div className="abi-settings-new">
      <header>
        <h1>Settings</h1>
      </header>
      <div className="account-primary-tabs" role="tablist" aria-label="Settings">
        {tabs.map(([key, label], i) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`account-page-tab-${key}`}
            aria-selected={tab === key}
            aria-controls="account-page-panel"
            tabIndex={tab === key ? 0 : -1}
            onClick={() => choose(key)}
            onKeyDown={(e) => {
              if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
                e.preventDefault();
                const n =
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? 2
                      : (i + (e.key === "ArrowLeft" ? 2 : 1)) % 3;
                choose(tabs[n][0]);
                document.getElementById(`account-page-tab-${tabs[n][0]}`)?.focus();
              }
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        key={tab}
        id="account-page-panel"
        role="tabpanel"
        aria-labelledby={`account-page-tab-${tab}`}
      >
        {tab === "account" && (
          <>
            <AccountProfilePanel
              gFetch={props.gFetch}
              isSessionUser={props.session.mode === "session"}
            />
            <AccountAccessPanel
              gFetch={props.gFetch}
              act={props.act}
              locked={props.busy}
              isSessionUser={props.session.mode === "session"}
              onSignOut={props.onSignOut}
            />
            <AccountNotificationsPanel
              gFetch={props.gFetch}
              canEdit={(props.actorRole ?? "owner") === "owner"}
            />
            <details
              className="account-advanced"
              open={securityOpen}
              onToggle={(e) => setSecurityOpen(e.currentTarget.open)}
            >
              <summary>Security & active sessions</summary>
              <div className="abi-settings-legacy">
                <LegacySettingsView {...props} initialSection="security" />
              </div>
            </details>
            {(props.actorRole ?? "owner") === "owner" && (
              <details className="account-advanced">
                <summary>Organisation details</summary>
                <div className="abi-settings-legacy abi-org-details">
                  <LegacySettingsView {...props} initialSection="profile" />
                </div>
              </details>
            )}
          </>
        )}
        {tab === "team" && (
          <>
            <TeamSettingsPanel
              gFetch={props.gFetch}
              actorRole={props.actorRole ?? "owner"}
              isSessionUser={props.session.mode === "session"}
            />
            {(props.actorRole ?? "owner") === "owner" && (
              <details className="account-advanced">
                <summary>Legacy guardians & payment approval governance</summary>
                <p className="settings-note">
                  Team administration and payment approval rights are separate. Existing approver
                  and viewer grants are preserved.
                </p>
                <div className="abi-settings-legacy">
                  <LegacySettingsView {...props} initialSection="team" />
                </div>
              </details>
            )}
          </>
        )}
        {tab === "compliance" && (
          <div className="abi-settings-legacy">
            <LegacySettingsView {...props} initialSection="compliance" />
          </div>
        )}
      </div>
    </div>
  );
}
