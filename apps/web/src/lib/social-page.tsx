"use client";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";
import { Search, ArrowUpRight, Copy, Trash2, Users, Plus } from "lucide-react";
import { SendUsdc } from "./send-usdc";
import { workspaceJson, type WorkspaceFetcher } from "./workspace-client";
const contactSchema = z.object({ id: z.string(), label: z.string(), receivingCode: z.string() });
const accountSchema = z.object({
  name: z.string(),
  publicId: z.string(),
  receivingCode: z.string(),
});
const requestSchema = z.object({
  id: z.string(),
  name: z.string(),
  publicId: z.string(),
  createdAt: z.string(),
});
const profileSchema = z.object({
  requests: z
    .object({ incoming: z.array(requestSchema), outgoing: z.array(requestSchema) })
    .default({ incoming: [], outgoing: [] }),
  publicId: z.string(),
  emailDiscoverable: z.boolean(),
  receivingCode: z.string(),
  contacts: z.array(contactSchema),
  recentRecipients: z.array(
    z.object({
      address: z.string(),
      label: z.string(),
      receivingCode: z.string().nullable().optional(),
    }),
  ),
});
type Profile = z.infer<typeof profileSchema>;
export function SocialPage({
  gFetch,
  onChanged,
}: {
  gFetch: WorkspaceFetcher;
  onChanged: () => Promise<void>;
}) {
  const [profile, setProfile] = useState<Profile | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [query, setQuery] = useState(""),
    [results, setResults] = useState<z.infer<typeof accountSchema>[] | null>(null),
    [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<{
    recipient: string;
    label: string;
    mode: "friend" | "external";
    requestId: string;
  }>();
  const load = useCallback(async () => {
    const data = profileSchema.parse(await workspaceJson(await gFetch("/v1/guardian/transfers")));
    setProfile(data);
  }, [gFetch]);
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) void load().catch((e) => setError(e.message));
    };
    refresh();
    const timer = window.setInterval(refresh, 15000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);
  async function search() {
    setBusy(true);
    setError("");
    setResults(null);
    try {
      const data = z.object({ accounts: z.array(accountSchema) }).parse(
        await workspaceJson(
          await gFetch("/v1/guardian/transfers/lookup", {
            method: "POST",
            body: JSON.stringify({ query: query.trim() }),
          }),
        ),
      );
      setResults(data.accounts);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function save(receivingCode: string, name: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await workspaceJson(
        await gFetch("/v1/guardian/transfers/contacts", {
          method: "POST",
          body: JSON.stringify({ receivingCode, label: name.trim() }),
        }),
      );
      await load();
      setNotice("Contact request sent. They can accept it in Social.");
      setResults(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function respond(id: string, accept: boolean) {
    setBusy(true);
    setError("");
    try {
      await workspaceJson(
        await gFetch(`/v1/guardian/transfers/contact-requests/${encodeURIComponent(id)}/respond`, {
          method: "POST",
          body: JSON.stringify({ accept }),
        }),
      );
      await load();
      setNotice(accept ? "Contact added to both accounts." : "Contact request declined.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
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
  async function discovery(value: boolean) {
    const previous = profile;
    setProfile((p) => (p ? { ...p, emailDiscoverable: value } : p));
    setBusy(true);
    setError("");
    try {
      await workspaceJson(
        await gFetch("/v1/guardian/transfers/discovery", {
          method: "PUT",
          body: JSON.stringify({ emailDiscoverable: value }),
        }),
      );
      await load();
    } catch (e) {
      setProfile(previous);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function copyId() {
    try {
      await navigator.clipboard.writeText(profile!.publicId);
      setNotice("ABI account ID copied.");
    } catch {
      setNotice("Select and copy your ABI account ID below.");
    }
  }
  function send(recipient: string, name: string, mode: "friend" | "external" = "friend") {
    setSelected({ recipient, label: name, mode, requestId: crypto.randomUUID() });
  }
  return (
    <section className="abi-social" aria-label="Social">
      <header className="abi-social-heading">
        <div>
          <h2>Your contacts</h2>
          <p>Find an ABI account. Send directly from your contacts.</p>
        </div>
        <SendUsdc
          gFetch={gFetch}
          onChanged={async () => {
            await onChanged();
            await load();
          }}
          hideTrigger
          allowedMode="friend"
          selectedRecipient={selected}
        />
      </header>
      {error && (
        <p role="alert" className="abi-social-feedback">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="abi-social-feedback">
          {notice}
        </p>
      )}
      {!profile ? (
        <div>
          <p role="status">Loading contacts…</p>
          {error && (
            <button onClick={() => void load().catch((e) => setError(e.message))}>
              Retry contacts
            </button>
          )}
        </div>
      ) : (
        <>
          <section className="abi-social-identity">
            <div>
              <span>Your ABI account ID</span>
              <div className="abi-social-id">
                <input aria-label="Your ABI account ID" readOnly value={profile.publicId} />
                <button aria-label="Copy ABI account ID" onClick={() => void copyId()}>
                  <Copy size={17} />
                </button>
              </div>
            </div>
            <label className="abi-social-discovery">
              <input
                type="checkbox"
                checked={profile.emailDiscoverable}
                disabled={busy}
                onChange={(e) => void discovery(e.target.checked)}
              />
              <span>
                Allow exact email lookup
                <small>Others can find this account using a verified owner’s complete email.</small>
              </span>
            </label>
          </section>
          {!!profile.requests.incoming.length && (
            <section className="abi-social-requests" aria-label="Contact requests">
              <h3>Contact requests</h3>
              {profile.requests.incoming.map((r) => (
                <div className="abi-social-person" key={r.id}>
                  <span className="abi-social-avatar">
                    <Users size={20} />
                  </span>
                  <div>
                    <strong>{r.name}</strong>
                    <small>{r.publicId}</small>
                  </div>
                  <button disabled={busy} onClick={() => void respond(r.id, true)}>
                    Accept
                  </button>
                  <button disabled={busy} onClick={() => void respond(r.id, false)}>
                    Decline
                  </button>
                </div>
              ))}
            </section>
          )}
          {!!profile.requests.outgoing.length && (
            <section className="abi-social-pending" aria-label="Sent requests">
              <h3>Sent requests</h3>
              {profile.requests.outgoing.map((r) => (
                <p key={r.id}>{r.name} · Awaiting response</p>
              ))}
            </section>
          )}
          <form
            className="abi-social-search"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <label htmlFor="abi-contact-search">Find an account</label>
            <div>
              <Search size={18} />
              <input
                id="abi-contact-search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setResults(null);
                }}
                placeholder="ABI account ID or complete email"
                maxLength={254}
                required
              />
              <button disabled={busy || !query.trim()} type="submit">
                {busy ? "Working…" : "Search"}
              </button>
            </div>
          </form>
          {results !== null && (
            <div className="abi-social-results">
              {results.length ? (
                results.map((account) => (
                  <div className="abi-social-person" key={account.publicId}>
                    <span className="abi-social-avatar">
                      <Users size={20} />
                    </span>
                    <div>
                      <strong>{account.name}</strong>
                      <small>{account.publicId}</small>
                    </div>
                    <button
                      disabled={busy}
                      onClick={() => void save(account.receivingCode, account.name)}
                    >
                      <Plus size={16} /> Add contact
                    </button>
                  </div>
                ))
              ) : (
                <p role="status">
                  No matching account. Check the ID, or ask your contact to enable exact email
                  lookup.
                </p>
              )}
            </div>
          )}
          <div className="abi-social-list" aria-label="Saved contacts">
            {profile.contacts.length ? (
              profile.contacts.map((contact) => (
                <div className="abi-social-person" key={contact.id}>
                  <span className="abi-social-avatar">
                    {contact.label.slice(0, 2).toUpperCase()}
                  </span>
                  <div>
                    <strong>{contact.label}</strong>
                    <small>ABI account</small>
                  </div>
                  <button onClick={() => send(contact.receivingCode, contact.label)}>
                    <ArrowUpRight size={16} /> Send
                  </button>
                  <button
                    aria-label={`Remove ${contact.label}`}
                    disabled={busy}
                    onClick={() => void remove(contact.id)}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))
            ) : (
              <p className="abi-social-empty">
                Your contacts will appear here. Search by ABI account ID to add your first contact.
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
