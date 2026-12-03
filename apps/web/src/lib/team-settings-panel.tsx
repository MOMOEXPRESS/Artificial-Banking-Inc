"use client";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { AllocationSelect } from "./allocation-select";
type Fetcher = (p: string, i?: RequestInit) => Promise<Response>;
type Member = { userId: string; name: string; email: string; role: string };
async function read(r: Response) {
  const d = await r.json();
  if (!r.ok) throw Error(d.error?.message ?? "The team change could not be completed.");
  return d;
}
const descriptions = {
  owner: "Full control, including billing and ownership.",
  admin: "Manage people, workspaces and cards. No billing, custody recovery or payment approvals.",
  member: "View and use the workspaces shared with them; no account administration.",
};
export function TeamSettingsPanel({
  gFetch,
  actorRole,
  isSessionUser,
}: {
  gFetch: Fetcher;
  actorRole: string;
  isSessionUser: boolean;
}) {
  const [orgId, setOrgId] = useState(""),
    [profile, setProfile] = useState<Record<string, unknown>>({}),
    [name, setName] = useState(""),
    [members, setMembers] = useState<Member[]>([]),
    [invites, setInvites] = useState<
      { id: string; email: string; role: string; expiresAt: string }[]
    >([]),
    [dialog, setDialog] = useState(false),
    [joining, setJoining] = useState(false),
    [email, setEmail] = useState(""),
    [role, setRole] = useState("member"),
    [sendEmail, setSendEmail] = useState(true),
    [createLink, setCreateLink] = useState(false),
    [link, setLink] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const manager = actorRole === "owner" || actorRole === "admin";
  const load = useCallback(async () => {
    setError("");
    try {
      const p = await read(await gFetch("/v1/guardian/organization-profile"));
      setOrgId(p.orgId);
      setProfile(p.profile);
      setName(p.profile.displayName);
      if (!isSessionUser) return;
      const m = await read(await gFetch(`/v1/auth/orgs/${p.orgId}/members`));
      setMembers(m.members);
      if (manager) {
        const i = await read(await gFetch(`/v1/auth/orgs/${p.orgId}/invitations`));
        setInvites(i.invitations ?? []);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [gFetch, isSessionUser, manager]);
  useEffect(() => {
    void load();
  }, [load]);
  async function act(fn: () => Promise<string | void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const message = await fn();
      if (message) setNotice(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function clearInviteResult() {
    setLink("");
    setError("");
    setNotice("");
  }
  async function invite() {
    if (!sendEmail && !createLink) throw Error("Choose at least one delivery option.");
    const delivery = sendEmail ? (createLink ? "both" : "email") : "link";
    const d = await read(
      await gFetch(`/v1/auth/orgs/${orgId}/invitations`, {
        method: "POST",
        body: JSON.stringify({ email, role, delivery }),
      }),
    );
    setLink(
      createLink
        ? (d.invitationLink ??
            (d.invitationToken
              ? `${location.origin}/console?invite=${encodeURIComponent(d.invitationToken)}`
              : ""))
        : "",
    );
    await load();
    if (sendEmail && !d.emailSent) {
      setError(d.emailError ?? "The invitation email could not be sent. Please try again.");
      return createLink ? "Personal link created. The email was not sent." : undefined;
    }
    return sendEmail
      ? `Invitation email sent to ${d.invitation.email}.${createLink ? " Your personal link is also ready." : ""}`
      : "Personal invitation link created.";
  }
  return (
    <section className="account-team">
      <form
        className="team-name-form"
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await read(
              await gFetch("/v1/guardian/organization-profile", {
                method: "PATCH",
                body: JSON.stringify({ ...profile, displayName: name.trim() }),
              }),
            );
            await load();
            return "Team name saved.";
          });
        }}
      >
        <label>
          Team name
          <input
            aria-label="Team name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
            disabled={busy || actorRole !== "owner"}
          />
        </label>
        {actorRole === "owner" && (
          <Button disabled={busy || !name.trim() || name === profile.displayName} type="submit">
            Save team name
          </Button>
        )}
      </form>
      <section className="team-people">
        <header>
          <h2>People</h2>
          {manager && isSessionUser && (
            <div>
              <Button variant="ghost" onClick={() => setJoining(true)}>
                Joining options
              </Button>
              <Button
                onClick={() => {
                  clearInviteResult();
                  setDialog(true);
                }}
              >
                Invite someone
              </Button>
            </div>
          )}
        </header>
        {members.map((m) => (
          <div className="team-member-row" key={m.userId}>
            <span className="team-member-avatar" aria-hidden="true">
              {m.name.slice(0, 1).toUpperCase()}
            </span>
            <div>
              <strong>{m.name}</strong>
              <p>{m.email}</p>
            </div>
            {manager &&
            m.role !== "owner" &&
            (actorRole === "owner" || ["admin", "member"].includes(m.role)) ? (
              <AllocationSelect
                label={`Role for ${m.name}`}
                value={m.role}
                disabled={busy}
                onChange={(next) => {
                  if (
                    next === "owner" &&
                    !window.confirm("Give this person full account control, including billing?")
                  )
                    return;
                  void act(async () => {
                    await read(
                      await gFetch(`/v1/auth/orgs/${orgId}/members/${m.userId}`, {
                        method: "PATCH",
                        body: JSON.stringify({ role: next }),
                      }),
                    );
                    await load();
                    return "Team role updated.";
                  });
                }}
                options={[
                  ...(actorRole === "owner" ? [{ value: "owner", label: "Owner" }] : []),
                  { value: "admin", label: "Admin" },
                  { value: "member", label: "Member" },
                  ...(["approver", "viewer"].includes(m.role)
                    ? [
                        {
                          value: m.role,
                          label:
                            m.role === "approver" ? "Approver (existing)" : "Viewer (existing)",
                        },
                      ]
                    : []),
                ]}
              />
            ) : (
              <span
                className="team-role-label"
                aria-label={`${m.role === "owner" ? "Owner (read-only)" : m.role} for ${m.name}`}
              >
                {m.role === "owner" ? "Owner" : m.role}
              </span>
            )}
            {manager &&
              m.role !== "owner" &&
              (actorRole === "owner" || ["admin", "member"].includes(m.role)) && (
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Remove ${m.name} from this team?`))
                      void act(async () => {
                        await read(
                          await gFetch(`/v1/auth/orgs/${orgId}/members/${m.userId}`, {
                            method: "DELETE",
                          }),
                        );
                        await load();
                        return "Person removed from this team.";
                      });
                  }}
                >
                  Remove
                </Button>
              )}
          </div>
        ))}
        {!isSessionUser && (
          <p className="settings-note">
            Sign in with a personal account to invite people to the team.
          </p>
        )}
      </section>
      {manager && invites.length > 0 && (
        <section className="team-invitations">
          <h3>Pending invitations</h3>
          {invites.map((i) => (
            <div key={i.id}>
              <span>
                {i.email}
                <small>
                  {i.role} · expires {new Date(i.expiresAt).toLocaleDateString()}
                </small>
              </span>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await read(
                      await gFetch(`/v1/auth/orgs/${orgId}/invitations/${i.id}`, {
                        method: "DELETE",
                      }),
                    );
                    await load();
                    return "Invitation revoked.";
                  })
                }
              >
                Revoke
              </Button>
            </div>
          ))}
        </section>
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
      <Dialog open={dialog} onOpenChange={setDialog}>
        <DialogContent className="reference-dialog">
          <DialogTitle>Invite someone</DialogTitle>
          <DialogDescription>
            Each person signs in with their own account. Invitations are tied to their email, expire
            in seven days and can be revoked.
          </DialogDescription>
          <form
            className="team-invite-form"
            onSubmit={(e) => {
              e.preventDefault();
              void act(invite);
            }}
          >
            <label>
              Email
              <input
                type="email"
                required
                value={email}
                disabled={busy}
                onChange={(e) => {
                  setEmail(e.target.value);
                  clearInviteResult();
                }}
              />
            </label>
            <AllocationSelect
              label="Role"
              value={role}
              onChange={(value) => {
                setRole(value);
                clearInviteResult();
              }}
              disabled={busy}
              options={[
                { value: "member", label: "Member" },
                { value: "admin", label: "Admin" },
                ...(actorRole === "owner" ? [{ value: "owner", label: "Owner" }] : []),
              ]}
            />
            <p className="settings-note">{descriptions[role as keyof typeof descriptions]}</p>
            <fieldset className="team-delivery-options" aria-describedby="team-delivery-help">
              <legend>Delivery</legend>
              <p id="team-delivery-help">Choose either option or both.</p>
              <label className="team-delivery-choice">
                <input
                  type="checkbox"
                  checked={sendEmail}
                  disabled={busy}
                  onChange={(e) => {
                    setSendEmail(e.target.checked);
                    clearInviteResult();
                  }}
                />
                <span>Send email</span>
              </label>
              <label className="team-delivery-choice">
                <input
                  type="checkbox"
                  checked={createLink}
                  disabled={busy}
                  onChange={(e) => {
                    setCreateLink(e.target.checked);
                    clearInviteResult();
                  }}
                />
                <span>Create a personal link</span>
              </label>
            </fieldset>
            <Button
              disabled={busy || !email || !orgId || (!sendEmail && !createLink)}
              type="submit"
            >
              {busy
                ? "Preparing invitation…"
                : sendEmail
                  ? createLink
                    ? "Send email & create link"
                    : "Send invitation email"
                  : createLink
                    ? "Create personal link"
                    : "Choose a delivery option"}
            </Button>
          </form>
          {link && (
            <div className="team-invite-link">
              <label>
                Invitation link
                <input readOnly value={link} />
              </label>
              <Button
                onClick={() =>
                  void act(async () => {
                    await navigator.clipboard.writeText(link);
                    return "Invitation link copied.";
                  })
                }
              >
                Copy link
              </Button>
            </div>
          )}
          {error && <p role="alert">{error}</p>}
          {notice && <p role="status">{notice}</p>}
        </DialogContent>
      </Dialog>
      <Dialog open={joining} onOpenChange={setJoining}>
        <DialogContent className="reference-dialog">
          <DialogTitle>Joining options</DialogTitle>
          <DialogDescription>
            Send an email, create a personal link, or choose both. Each invitation is tied to one
            email address.
          </DialogDescription>
          <p className="settings-note">
            Owners control billing and ownership. Admins manage people, workspaces and cards.
            Members access only shared workspaces. Payment approval rights remain separate.
          </p>
          <Button
            onClick={() => {
              setJoining(false);
              clearInviteResult();
              setDialog(true);
            }}
          >
            Create an invitation
          </Button>
        </DialogContent>
      </Dialog>
    </section>
  );
}
