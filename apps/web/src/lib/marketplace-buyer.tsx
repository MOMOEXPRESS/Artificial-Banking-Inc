"use client";
import { useCallback, useEffect, useState } from "react";
import {
  MarketplaceCatalog,
  marketplaceJson,
  marketPrice,
  type MarketplaceProduct,
} from "./marketplace-catalog";
import type { Session } from "./console-types";
import type { GuardianFetch } from "./flows/client";
import { browserApiBase } from "./browser-api";
import { MarketplaceCases } from "./marketplace-cases";
import {
  deliveryChanged,
  deliveryJson,
  shippingDetails,
  type DeliveryProfile,
} from "./delivery-profile";
import { MarketplaceResources } from "./marketplace-resources";
export type MarketplaceTab = "shop" | "orders" | "resources";
type Item = {
  id: string;
  product: MarketplaceProduct;
  quantity: number;
  paymentState: string;
  fulfillmentState: string;
  shipping?: { carrier: string; tracking: string };
};
type Order = { id: string; items: Item[] };
type Quote = {
  id: string;
  totalMicro: string;
  expiresAt: string;
  items: (MarketplaceProduct & { quantity: number; lineTotalMicro: string })[];
  shippingAndTax?: string;
};
function LiveMarketplaceBuyer({
  session,
  gFetch,
  initialTab,
  onTabChange,
}: {
  session: Session;
  gFetch: GuardianFetch;
  initialTab: MarketplaceTab;
  onTabChange?: (tab: MarketplaceTab) => void;
}) {
  const [tab, setTab] = useState(initialTab);
  const [loadingOrders, setLoadingOrders] = useState(true);
  const [ordersError, setOrdersError] = useState("");
  const selectTab = (next: MarketplaceTab) => {
    setTab(next);
    onTabChange?.(next);
  };
  useEffect(() => setTab(initialTab), [initialTab]);
  const [agent, setAgent] = useState(session.agentKeys[0]?.agentId ?? ""),
    [shortlist, setShortlist] = useState<MarketplaceProduct[]>([]),
    [orders, setOrders] = useState<Order[]>([]),
    [quote, setQuote] = useState<Quote | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [delivery, setDelivery] = useState(""),
    [error, setError] = useState("");
  const [deliveryProfile, setDeliveryProfile] = useState<DeliveryProfile | null>(null);
  const [deliveryError, setDeliveryError] = useState("");
  const shippingAddress = deliveryProfile ? shippingDetails(deliveryProfile.details) : undefined;
  useEffect(() => {
    let live = true;
    const load = () =>
      gFetch("/v1/auth/delivery")
        .then(deliveryJson)
        .then((p) => {
          if (live) {
            setDeliveryProfile(p);
            setDeliveryError("");
            setQuote(null);
          }
        })
        .catch(() => {
          if (live) {
            setDeliveryProfile(null);
            setDeliveryError(
              "Couldn’t load your delivery details. Review them in Settings before purchasing.",
            );
          }
        });
    if (session.mode === "session") {
      void load();
      window.addEventListener(deliveryChanged, load);
    }
    return () => {
      live = false;
      window.removeEventListener(deliveryChanged, load);
    };
  }, [gFetch, session.mode]);
  const load = useCallback(async () => {
    setLoadingOrders(true);
    setOrdersError("");
    try {
      const data = await marketplaceJson(await gFetch("/v1/guardian/marketplace/orders"));
      if (!Array.isArray(data.orders))
        throw new Error("Invalid order response. Try refreshing again.");
      setOrders(data.orders);
    } catch (e) {
      setOrdersError(e instanceof Error ? e.message : "Orders are unavailable.");
      throw e;
    } finally {
      setLoadingOrders(false);
    }
  }, [gFetch]);
  const caseRequest = useCallback(
    async (method: string, path: string, body?: unknown) =>
      marketplaceJson(
        await gFetch(path, {
          method,
          ...(body !== undefined
            ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
            : {}),
        }),
      ),
    [gFetch],
  );
  useEffect(() => {
    setOrders([]);
    setDelivery("");
    void load().catch(() => {});
  }, [load]);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("product");
    if (!id) return;
    const c = new AbortController();
    fetch(`${browserApiBase()}/v1/marketplace/products/${encodeURIComponent(id)}`, {
      signal: c.signal,
    })
      .then(marketplaceJson)
      .then((v) => setShortlist([v.product]))
      .catch((e) => {
        if (e.name !== "AbortError") setError(e.message);
      });
    return () => c.abort();
  }, []);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      try {
        await load();
      } catch (e) {
        setError(
          (previous) => previous || (e instanceof Error ? e.message : "Order refresh failed"),
        );
      }
      setBusy(false);
    }
  }
  async function agentCall(path: string, body: unknown, method = "POST") {
    const key = session.agentKeys.find((k) => k.agentId === agent)?.key;
    if (!key)
      throw Error(
        "Connect an agent in Agents before preparing checkout. Its credential remains in this tab.",
      );
    return marketplaceJson(
      await fetch(`${browserApiBase()}/v1/agent/marketplace${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }
  async function prepare() {
    if (shortlist.some((p) => p.kind === "physical") && !deliveryProfile?.complete)
      throw Error("Complete delivery details and verify your phone in Settings → Account first.");
    const cart = await agentCall("/carts", {});
    let revision = cart.revision;
    for (const p of shortlist) {
      const updated = await agentCall(
        `/carts/${cart.id}/items`,
        { productId: p.id, quantity: 1, revision },
        "PUT",
      );
      revision = updated.revision;
    }
    setQuote(
      await agentCall(
        `/carts/${cart.id}/${shortlist.some((p) => p.kind === "physical") ? "shipping-quote" : "quote"}`,
        { shippingAddress },
      ),
    );
    setMessage("Review the items and total. Preparing a quote has not moved money.");
  }
  async function purchase() {
    if (!quote) return;
    if (quote.items.some((p) => p.kind === "physical") && !deliveryProfile?.complete)
      throw Error("Complete your account before purchasing physical products.");
    const order = await agentCall("/checkout", {
      quoteId: quote.id,
      idempotencyKey: `quote:${quote.id}`,
      shippingAddress,
    });
    setMessage(
      `Order ${order.id} created. If payment is interrupted, recheck this order below instead of creating another checkout.`,
    );
    await load();
    await agentCall(`/orders/${order.id}/pay`, {});
    setQuote(null);
    setShortlist([]);
    setMessage(
      "Payment requested under your agent’s policy. Check each item’s status below; an approval or uncertain result is not a completed purchase.",
    );
  }
  return (
    <div className="market-workspace">
      <nav className="reference-subnav" aria-label="Marketplace views">
        <button
          aria-current={tab === "shop" ? "page" : undefined}
          onClick={() => selectTab("shop")}
        >
          Catalog
        </button>
        <button
          aria-current={tab === "orders" ? "page" : undefined}
          onClick={() => selectTab("orders")}
        >
          Purchases
        </button>
        <button
          aria-current={tab === "resources" ? "page" : undefined}
          onClick={() => selectTab("resources")}
        >
          Resources
        </button>
      </nav>
      <h1 className="sr-only">Marketplace</h1>
      {error && (
        <p role="alert" className="market-notice">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {tab === "orders" && delivery && <pre className="market-delivery">{delivery}</pre>}
      <div hidden={tab !== "shop"}>
        <MarketplaceCatalog
          onSelect={(p) => {
            setShortlist((items) => (items.some((i) => i.id === p.id) ? items : [...items, p]));
            setQuote(null);
          }}
        />
        {shortlist.length > 0 && (
          <section className="market-shortlist">
            <h2>Your shortlist</h2>
            <label>
              Shopping agent
              <select
                value={agent}
                onChange={(e) => {
                  setAgent(e.target.value);
                  setQuote(null);
                }}
              >
                <option value="">Choose a connected agent</option>
                {session.agentKeys.map((k) => (
                  <option key={k.agentId} value={k.agentId}>
                    {k.name}
                  </option>
                ))}
              </select>
            </label>

            {shortlist.length ? (
              <>
                <ul>
                  {shortlist.map((p) => (
                    <li key={p.id}>
                      {p.name} · {marketPrice(p.priceMicro)}{" "}
                      <button
                        disabled={busy}
                        onClick={() => {
                          setShortlist((v) => v.filter((i) => i.id !== p.id));
                          setQuote(null);
                        }}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
                {shortlist.some((p) => p.kind === "physical") && (
                  <div className="market-delivery-summary">
                    <h3>Deliver to</h3>
                    {deliveryProfile?.complete && shippingAddress ? (
                      <p>
                        {shippingAddress.name}
                        <br />
                        {shippingAddress.line1}
                        {shippingAddress.line2 && (
                          <>
                            <br />
                            {shippingAddress.line2}
                          </>
                        )}
                        <br />
                        {shippingAddress.city}, {shippingAddress.region}{" "}
                        {shippingAddress.postalCode}
                        <br />
                        {shippingAddress.country}
                        <br />
                        {shippingAddress.phone}
                      </p>
                    ) : (
                      <p>
                        {deliveryError ||
                          "Complete your delivery details and verify your phone before purchasing physical products."}
                      </p>
                    )}
                    <a href="/console?view=settings&section=profile#delivery-details">
                      {deliveryProfile?.complete ? "Edit delivery details" : "Complete account"}
                    </a>
                  </div>
                )}
                <button
                  disabled={
                    busy ||
                    !agent ||
                    (shortlist.some((p) => p.kind === "physical") && !deliveryProfile?.complete)
                  }
                  onClick={() => void act(prepare)}
                >
                  Prepare a quote
                </button>
              </>
            ) : (
              <p>Add products from the catalog to compare a purchase before any payment.</p>
            )}
            {quote && (
              <div className="market-review">
                <h3>Review purchase</h3>
                <ul>
                  {quote.items.map((i) => (
                    <li key={i.id}>
                      <strong>{i.name}</strong> · {i.quantity} × {marketPrice(i.priceMicro)} · line
                      total {marketPrice(i.lineTotalMicro)} · seller {i.sellerName ?? i.vendorId}
                    </li>
                  ))}
                </ul>
                <p>
                  {quote.items.length} items · <strong>{marketPrice(quote.totalMicro)}</strong>
                </p>
                <p>
                  Quote expires {new Date(quote.expiresAt).toLocaleTimeString()}.{" "}
                  {quote.shippingAndTax}
                </p>
                <button
                  disabled={busy || Date.parse(quote.expiresAt) < Date.now()}
                  onClick={() => void act(purchase)}
                >
                  Confirm and request payment
                </button>
                <button disabled={busy} onClick={() => setQuote(null)}>
                  Keep browsing
                </button>
              </div>
            )}
          </section>
        )}
      </div>
      {tab === "resources" && (
        <MarketplaceResources
          orders={orders}
          gFetch={gFetch}
          refresh={load}
          loading={loadingOrders}
          loadError={ordersError}
        />
      )}
      <section hidden={tab !== "orders"}>
        {ordersError && <p role="alert">Orders could not be refreshed. {ordersError}</p>}
        <div className="market-section-heading">
          <h2>Your orders</h2>
          <button disabled={busy} onClick={() => void act(load)}>
            Refresh order status
          </button>
        </div>
        {orders.length ? (
          orders.map((o) => (
            <article key={o.id} className="market-order">
              <h3>Order {o.id.slice(-8)}</h3>
              {o.items.map((i) => (
                <div key={i.id} className="market-order-item">
                  <div>
                    <strong>{i.product.name}</strong>
                    <p>
                      Payment: {i.paymentState} · Delivery: {i.fulfillmentState}
                    </p>
                    {i.shipping && (
                      <p>
                        {i.shipping.carrier} · {i.shipping.tracking}
                      </p>
                    )}
                  </div>
                  <div className="market-actions">
                    {["unpaid", "unknown", "awaiting_approval", "paying"].includes(
                      i.paymentState,
                    ) && (
                      <button
                        disabled={busy || !agent}
                        onClick={() =>
                          void act(async () => {
                            await agentCall(`/orders/${o.id}/pay`, {});
                          })
                        }
                      >
                        Recheck governed payment
                      </button>
                    )}
                    {i.paymentState === "unpaid" && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            await agentCall(`/orders/${o.id}/cancel`, {});
                          })
                        }
                      >
                        Cancel unpaid items
                      </button>
                    )}
                    {i.fulfillmentState === "shipped" && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            await marketplaceJson(
                              await gFetch(`/v1/guardian/marketplace/items/${i.id}/confirm`, {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: "{}",
                              }),
                            );
                          })
                        }
                      >
                        Confirm received
                      </button>
                    )}
                    {i.product.kind === "digital" &&
                      i.paymentState === "paid" &&
                      i.fulfillmentState === "delivered" && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            void act(async () => {
                              const data = await marketplaceJson(
                                await gFetch(`/v1/guardian/marketplace/items/${i.id}/delivery`),
                              );
                              setDelivery(
                                typeof data.content === "string"
                                  ? data.content
                                  : JSON.stringify(data.content, null, 2),
                              );
                            })
                          }
                        >
                          Retrieve digital delivery
                        </button>
                      )}
                  </div>
                  <MarketplaceItemFeedback item={i} gFetch={gFetch} />
                </div>
              ))}
            </article>
          ))
        ) : (
          <p>No orders yet. Your purchases will stay here across sessions.</p>
        )}
      </section>
      {tab === "orders" && <MarketplaceCases request={caseRequest} />}
    </div>
  );
}

function MarketplaceItemFeedback({ item, gFetch }: { item: Item; gFetch: GuardianFetch }) {
  const [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  if (!["paid", "escrowed"].includes(item.paymentState)) return null;
  const submit = async (path: string, body: unknown) => {
    setBusy(true);
    try {
      await marketplaceJson(
        await gFetch(`/v1/guardian/marketplace/items/${item.id}/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      setMessage("Saved. The record stays linked to this purchase.");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="market-feedback">
      <summary>Review or get help with this item</summary>
      {message && <p role="status">{message}</p>}
      {item.fulfillmentState === "delivered" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const d = new FormData(e.currentTarget);
            void submit("review", { score: Number(d.get("score")), body: d.get("body") });
          }}
        >
          <label>
            Purchase rating
            <select name="score">
              <option value="5">5 / 5</option>
              <option value="4">4 / 5</option>
              <option value="3">3 / 5</option>
              <option value="2">2 / 5</option>
              <option value="1">1 / 5</option>
            </select>
          </label>
          <label>
            Your review
            <textarea name="body" required maxLength={2000} />
          </label>
          <button disabled={busy}>Save human review</button>
        </form>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const d = new FormData(e.currentTarget);
          void submit("cases", { kind: d.get("kind"), reason: d.get("reason") });
        }}
      >
        <label>
          Help needed
          <select name="kind">
            <option value="dispute">Open a dispute</option>
            <option value="return">Request a return</option>
          </select>
        </label>
        <label>
          What happened?
          <textarea name="reason" required maxLength={2000} />
        </label>
        <button disabled={busy}>Open a case</button>
      </form>
    </details>
  );
}

export function MarketplaceBuyer({
  session,
  gFetch,
  initialTab = "shop",
  onTabChange,
}: {
  session: Session;
  gFetch: GuardianFetch;
  initialTab?: MarketplaceTab;
  onTabChange?: (tab: MarketplaceTab) => void;
}) {
  return (
    <div className="studio-marketplace">
      <LiveMarketplaceBuyer
        session={session}
        gFetch={gFetch}
        initialTab={initialTab}
        onTabChange={onTabChange}
      />
    </div>
  );
}
