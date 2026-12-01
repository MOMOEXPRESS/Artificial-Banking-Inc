"use client";

import { useEffect, useRef, useState } from "react";
import { preload } from "react-dom";
import Link from "next/link";
import { ArrowUpRight, Check, Minus, Plus, ShieldCheck, ShoppingCart } from "lucide-react";
import { ABMark } from "./brand";
import { AgentLogoCluster } from "./agent-logo-cluster";

type Item = { name: string; size: string; cents: number; quantity: number };
type Example = {
  label: string;
  title: string;
  request: string;
  budget: number;
  delivery: number;
  items: Item[];
};
const EXAMPLES: Record<string, Example> = {
  pantry: {
    label: "Everyday shopping",
    title: "Pantry essentials",
    request: "Find pantry essentials for the week. Keep it under $40.",
    budget: 4000,
    delivery: 500,
    items: [
      { name: "Rolled oats", size: "500 g", cents: 320, quantity: 1 },
      { name: "Pasta", size: "500 g", cents: 450, quantity: 1 },
      { name: "Chopped tomatoes", size: "400 g can", cents: 210, quantity: 2 },
      { name: "Chickpeas", size: "400 g can", cents: 160, quantity: 2 },
      { name: "Long-grain rice", size: "1 kg", cents: 480, quantity: 1 },
      { name: "Extra-virgin olive oil", size: "500 ml", cents: 1150, quantity: 1 },
    ],
  },
  api: {
    label: "Tools & APIs",
    title: "Tools for your next task",
    request: "Find a web scraping API for my research agent. Keep it under $5.",
    budget: 500,
    delivery: 0,
    items: [{ name: "Page extraction credits", size: "100 pages", cents: 200, quantity: 1 }],
  },
  software: {
    label: "Software",
    title: "Software for your project",
    request: "Find software for my next project. No annual subscription.",
    budget: 3000,
    delivery: 0,
    items: [
      { name: "Design asset", size: "One-time license", cents: 1200, quantity: 1 },
      { name: "Export utility", size: "One-time access", cents: 900, quantity: 1 },
    ],
  },
};
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** A local, explicitly illustrative walkthrough. It never creates an order or touches a wallet. */
export function HomeRequest() {
  // Keep the first greeting/walk from flashing while its sprite sheet loads.
  preload("/agents/companion-idle-six.webp", { as: "image" });
  preload("/agents/companion-walk.webp", { as: "image" });
  preload("/agents/companion-cheer-six.webp", { as: "image" });
  const [selected, setSelected] = useState("pantry");
  const [request, setRequest] = useState(EXAMPLES.pantry.request);
  const [items, setItems] = useState<Item[]>(() => EXAMPLES.pantry.items.map((i) => ({ ...i })));
  const [stage, setStage] = useState<"request" | "review" | "paying" | "paid">("request");
  const [active, setActive] = useState(false);
  const surface = useRef<HTMLElement>(null);
  const paymentTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function reset() {
    if (paymentTimer.current) clearTimeout(paymentTimer.current);
    paymentTimer.current = null;
    setStage("request");
  }
  useEffect(() => {
    const node = surface.current;
    if (!node) return;
    let visible = false;
    const update = () => setActive(visible && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(node);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
      if (paymentTimer.current) clearTimeout(paymentTimer.current);
    };
  }, []);
  function advance() {
    if (!canReview || stage === "paying" || stage === "paid") return;
    if (stage === "request") {
      setStage("review");
      return;
    }
    setStage("paying");
    // Presentation only: approval never calls an order, payment or wallet API.
    paymentTimer.current = setTimeout(
      () => {
        setStage("paid");
        paymentTimer.current = null;
      },
      matchMedia("(prefers-reduced-motion: reduce)").matches ? 180 : 4200,
    );
  }
  const input = useRef<HTMLTextAreaElement>(null);
  const example = EXAMPLES[selected];
  const subtotal = items.reduce((sum, item) => sum + item.cents * item.quantity, 0);
  const count = items.reduce((sum, item) => sum + item.quantity, 0);
  const delivery = count ? example.delivery : 0;
  const total = subtotal + delivery;
  const remaining = example.budget - total;
  const canReview = count > 0 && remaining >= 0 && !!request.trim();
  function choose(id: string) {
    setSelected(id);
    setRequest(EXAMPLES[id].request);
    setItems(EXAMPLES[id].items.map((item) => ({ ...item })));
    reset();
  }
  function quantity(index: number, amount: number) {
    setItems((old) =>
      old.map((item, i) =>
        i === index
          ? { ...item, quantity: Math.max(0, Math.min(9, item.quantity + amount)) }
          : item,
      ),
    );
    reset();
  }
  return (
    <section
      ref={surface}
      className={`home-request home-payment-${stage}${active ? " home-motion-active" : ""}`}
      aria-labelledby="home-request-title"
      aria-describedby="home-example-note"
    >
      <div className="home-request-intro">
        <h1 id="home-request-title">
          Tell your agent
          <br />
          what you need.
        </h1>
        <p>
          From everyday essentials to the tools behind your next project. Find the options, compare
          the details, and decide what your agent can buy.
        </p>
        <div className="home-request-actions">
          <button
            type="button"
            className="minimal-primary"
            onClick={() => {
              input.current?.focus();
              input.current?.scrollIntoView({
                block: "center",
                behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
                  ? "instant"
                  : "smooth",
              });
            }}
          >
            Start with a request <ArrowUpRight size={18} aria-hidden="true" />
          </button>
          <Link href="/console?view=connect">Building an agent? Connect it.</Link>
        </div>
        <div className="home-request-agents">
          <AgentLogoCluster />
          <span>Built for the agent you already use.</span>
        </div>
      </div>
      <div className="home-request-workbench">
        <label htmlFor="home-request-input">What would you like to find?</label>
        <textarea
          id="home-request-input"
          ref={input}
          value={request}
          maxLength={500}
          onChange={(e) => {
            setRequest(e.target.value);
            reset();
          }}
          aria-describedby="home-example-note"
        />
        <div className="home-request-examples" role="group" aria-label="Choose a request">
          {Object.entries(EXAMPLES).map(([id, value]) => (
            <button
              type="button"
              key={id}
              aria-pressed={selected === id}
              onClick={() => choose(id)}
            >
              {value.label}
            </button>
          ))}
        </div>
        <section className="home-shopping-slip" aria-labelledby="home-slip-title">
          <div className="home-slip-paper">
            <header className="home-slip-header">
              <div className="home-slip-wordmark">
                <ABMark size={23} />
                <strong>ABI</strong>
              </div>
              <div className="home-slip-cart" aria-label={`${count} items in your basket`}>
                <ShoppingCart size={30} strokeWidth={1.5} aria-hidden="true" />
                <span>{count}</span>
              </div>
            </header>
            <div className="home-slip-title">
              <span>Your agent’s shopping slip</span>
              <h2 id="home-slip-title">{example.title}</h2>
              <p>Picked by your agent. Checked by you.</p>
            </div>
            <div className="home-slip-columns" aria-hidden="true">
              <span>Your basket</span>
              <span>Amount</span>
            </div>
            <ul className="home-slip-items">
              {items.map((item, index) => (
                <li key={item.name}>
                  <div>
                    <strong>{item.name}</strong>
                    <small>
                      {item.size} · {dollars(item.cents)} each
                    </small>
                  </div>
                  <div className="home-slip-quantity">
                    <button
                      type="button"
                      aria-label={`Decrease ${item.name} quantity`}
                      disabled={!item.quantity}
                      onClick={() => quantity(index, -1)}
                    >
                      <Minus size={12} aria-hidden="true" />
                    </button>
                    <span aria-label={`${item.name} quantity`}>{item.quantity}</span>
                    <button
                      type="button"
                      aria-label={`Increase ${item.name} quantity`}
                      disabled={item.quantity >= 9}
                      onClick={() => quantity(index, 1)}
                    >
                      <Plus size={12} aria-hidden="true" />
                    </button>
                  </div>
                  <span className="home-slip-money">{dollars(item.cents * item.quantity)}</span>
                </li>
              ))}
            </ul>
            <div className="home-slip-paid-stamp" aria-hidden="true">
              PAID
              <Check size={20} />
            </div>
          </div>
          <div className="home-slip-tear-region">
            <div className="home-slip-pet-runway">
              <div className="home-slip-pet-carrier">
                <button
                  type="button"
                  className="home-slip-pet"
                  aria-label="Say hello to your agent"
                  disabled={stage === "paying"}
                >
                  <span className="home-slip-pet-sprite" aria-hidden="true" />
                </button>
              </div>
            </div>
            <div className="home-slip-stub">
              <dl className="home-slip-totals">
                <div>
                  <dt>Subtotal</dt>
                  <dd>{dollars(subtotal)}</dd>
                </div>
                {example.delivery > 0 && (
                  <div>
                    <dt>Delivery</dt>
                    <dd>{dollars(delivery)}</dd>
                  </div>
                )}
                <div className="home-slip-total">
                  <dt>Total</dt>
                  <dd data-testid="home-example-total">{dollars(total)}</dd>
                </div>
              </dl>
              <div className="home-slip-budget">
                <ShieldCheck size={16} aria-hidden="true" />
                <div>
                  <span>
                    {remaining >= 0
                      ? `${dollars(remaining)} inside your ${dollars(example.budget)} budget`
                      : `${dollars(-remaining)} over your ${dollars(example.budget)} budget`}
                  </span>
                  <p>
                    {stage === "paid"
                      ? "Approved by you. Paid by your agent."
                      : "Your approval comes before payment."}
                  </p>
                </div>
              </div>
              <div className="home-slip-signature">
                <span>Prepared by your agent</span>
                <span>
                  {stage === "paid"
                    ? "Payment confirmed"
                    : stage === "paying"
                      ? "Your agent is paying"
                      : stage === "review"
                        ? "Ready for your approval"
                        : "Awaiting review"}
                </span>
              </div>
            </div>
          </div>
        </section>
        <div className="home-slip-actions">
          {stage === "paid" ? (
            <div className="home-slip-paid-confirmation">
              <Check size={20} aria-hidden="true" />
              <strong>Paid</strong>
              <span>Your agent took care of it.</span>
            </div>
          ) : (
            <button
              type="button"
              className="minimal-primary"
              disabled={!canReview || stage === "paying"}
              onClick={advance}
            >
              {stage === "paying"
                ? "Your agent is paying…"
                : stage === "review"
                  ? `Approve · ${dollars(total)}`
                  : "Review order"}
              {stage === "review" && <Check size={16} aria-hidden="true" />}
            </button>
          )}
          {stage !== "paid" && <span>One purchase. No recurring charges.</span>}
        </div>
        <p className="home-request-status" role="status">
          {remaining < 0
            ? "Over your budget. Reduce a quantity to continue."
            : !count
              ? "Your basket is empty. Add an item to continue."
              : !request.trim()
                ? "Describe a request to continue."
                : stage === "paying"
                  ? "Approved. Your agent has it from here."
                  : stage === "paid"
                    ? "Payment confirmed."
                    : stage === "review"
                      ? "Ready for your approval."
                      : "Try the quantities. The total and budget update together."}
        </p>
        <p className="sr-only" id="home-example-note">
          Interactive product walkthrough with illustrative items and prices. No order is placed and
          no money moves.
        </p>
        {(stage === "review" || stage === "paid") && (
          <Link className="home-request-browse" href="/directory">
            Browse the marketplace <ArrowUpRight size={15} aria-hidden="true" />
          </Link>
        )}
      </div>
      <section className="home-marketplace-inset" aria-labelledby="home-marketplace-title">
        <h2 id="home-marketplace-title">
          Everything your agents need.
          <br />
          <span>One marketplace.</span>
        </h2>
        <p>
          Find tools, software and physical goods. Let your agent compare the options and prepare a
          purchase, with your budget and approval rules built in.
        </p>
        <div className="minimal-actions">
          <Link className="minimal-primary" href="/console?view=connect">
            Connect your agent <AgentLogoCluster />
          </Link>
          <Link href="/directory">Explore the catalog</Link>
        </div>
      </section>
    </section>
  );
}
