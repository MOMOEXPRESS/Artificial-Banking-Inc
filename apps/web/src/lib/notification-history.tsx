"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  collapseApprovals,
  linkView,
  parseFeed,
  type NotificationItem,
  type NotificationFeed,
} from "./notifications-feed";
import { Icon, relTime } from "./ui";
import { Button } from "@/components/ui/button";
type Fetcher = (p: string, i?: RequestInit) => Promise<Response>;
function merge(a: NotificationItem[], b: NotificationItem[]) {
  return [...new Map([...a, ...b].map((n) => [n.id, n])).values()].sort((x, y) => y.id - x.id);
}
export function NotificationHistory({
  gFetch,
  seed,
  onNavigate,
  onChanged,
}: {
  gFetch: Fetcher;
  seed: NotificationFeed;
  onNavigate: (view: string) => void;
  onChanged: () => void;
}) {
  const [items, setItems] = useState<NotificationItem[]>([]),
    [cursor, setCursor] = useState<number | null>(null),
    [filter, setFilter] = useState("all"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [unread, setUnread] = useState(seed.unreadCount);
  const gate = useRef(false),
    sequence = useRef(0),
    sentinel = useRef<HTMLDivElement>(null);
  const load = useCallback(
    async (before: number | null, reset = false) => {
      if (gate.current && !reset) return;
      const id = reset ? ++sequence.current : sequence.current;
      gate.current = true;
      setBusy(true);
      setError("");
      try {
        const r = await gFetch(
          `/v1/guardian/notifications?limit=30${before ? `&before=${before}` : ""}${filter === "unread" ? "&unread=1" : ""}`,
        );
        const d = await r.json();
        if (!r.ok) throw Error(d.error?.message ?? "Notifications could not be loaded.");
        if (id !== sequence.current) return;
        const next = parseFeed(d);
        setItems((old) => (reset ? next.notifications : merge(old, next.notifications)));
        setUnread(next.unreadCount);
        setCursor(typeof d.nextBefore === "number" ? d.nextBefore : null);
      } catch (e) {
        if (id === sequence.current) setError((e as Error).message);
      } finally {
        if (id === sequence.current) {
          gate.current = false;
          setBusy(false);
        }
      }
    },
    [gFetch, filter],
  );
  useEffect(() => {
    setItems([]);
    setCursor(null);
    void load(null, true);
    return () => {
      sequence.current++;
      gate.current = false;
    };
  }, [load]);
  useEffect(() => {
    setUnread(seed.unreadCount);
    setItems((old) =>
      merge(
        old,
        seed.notifications.filter((n) => filter === "all" || !n.readAt),
      ),
    );
  }, [seed, filter]);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !cursor || busy || error) return;
    const root = node.closest(".notif-scroll");
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void load(cursor);
      },
      { root, rootMargin: "60px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [cursor, busy, error, load]);
  async function mark(n?: NotificationItem) {
    setError("");
    try {
      const r = await gFetch(
        n ? `/v1/guardian/notifications/${n.id}/read` : "/v1/guardian/notifications/read-all",
        { method: "POST", body: "{}" },
      );
      const d = await r.json();
      if (!r.ok) throw Error(d.error?.message ?? "Read status could not be saved.");
      setUnread(d.unreadCount ?? 0);
      setItems((old) =>
        old.map((x) =>
          !n || x.id === n.id ? { ...x, readAt: x.readAt ?? new Date().toISOString() } : x,
        ),
      );
      onChanged();
      if (n) {
        const target = linkView(n.link);
        if (target) onNavigate(target);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const visible = collapseApprovals(items.filter((n) => filter === "all" || !n.readAt));
  return (
    <section aria-label="Notification history">
      <div className="notif-head notif-history-head">
        <span>History{unread ? ` · ${unread} unread` : ""}</span>
        {unread > 0 && (
          <Button variant="bare" size="sm" onClick={() => void mark()}>
            Mark all read
          </Button>
        )}
      </div>
      <div className="notif-history-filters" role="group" aria-label="Filter notifications">
        {[
          ["all", "All"],
          ["unread", "Unread"],
        ].map(([id, label]) => (
          <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>
            {label}
          </button>
        ))}
      </div>
      {visible.map((n) => (
        <button
          type="button"
          key={n.id}
          className={`notif-item${n.readAt ? " is-read" : " is-unread"}`}
          onClick={() => void mark(n)}
        >
          <span className="ico">
            <Icon
              name={
                n.kind.startsWith("approval") ? "check" : n.severity === "bad" ? "alert" : "bell"
              }
              size={15}
            />
          </span>
          <span className="body">
            <b>{n.title}</b>
            <span>
              {n.body ? `${n.body} · ` : ""}
              {relTime(n.createdAt)}
            </span>
          </span>
        </button>
      ))}
      {!visible.length && !busy && !error && (
        <p className="notif-history-status">
          {filter === "unread"
            ? "You’re up to date. No unread notifications."
            : "No notifications yet. Sign-ins, security and payment activity appear here."}
        </p>
      )}
      <div ref={sentinel} />
      {busy && (
        <p className="notif-history-status" role="status">
          Loading notifications…
        </p>
      )}
      {error && (
        <p role="alert" className="notif-history-status">
          {error}
        </p>
      )}
      {!busy && (cursor || error) && (
        <Button variant="ghost" onClick={() => void load(cursor, items.length === 0)}>
          {error ? "Retry" : "Load older notifications"}
        </Button>
      )}
    </section>
  );
}
