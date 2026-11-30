"use client";

import { useRef, useState } from "react";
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
    request: "Find a web scraping API for my research agent. Keep the example under $5.",
    budget: 500,
    delivery: 0,
    items: [{ name: "Page extraction credits", size: "100-page example", cents: 200, quantity: 1 }],
  },
  software: {
    label: "Software",
    title: "Software for your project",
    request: "Find software for my next project. No annual subscription.",
    budget: 3000,
    delivery: 0,
    items: [
      { name: "Sample design asset", size: "Example one-time license", cents: 1200, quantity: 1 },
      { name: "Sample export utility", size: "Example one-time access", cents: 900, quantity: 1 },
    ],
  },
};
const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** A local, explicitly illustrative walkthrough. It never creates an order or touches a wallet. */
export function HomeRequest() {
  const [selected, setSelected] = useState("pantry");
  const [request, setRequest] = useState(EXAMPLES.pantry.request);
  const [items, setItems] = useState<Item[]>(() => EXAMPLES.pantry.items.map((i) => ({ ...i })));
  const [reviewing, setReviewing] = useState(false);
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
    setReviewing(false);
  }
  function quantity(index: number, amount: number) {
    setItems((old) =>
      old.map((item, i) =>
        i === index
          ? { ...item, quantity: Math.max(0, Math.min(9, item.quantity + amount)) }
          : item,
      ),
    );
    setReviewing(false);
  }
  return (
    <section className="home-request" aria-labelledby="home-request-title">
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
            Try an example <ArrowUpRight size={18} aria-hidden="true" />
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
            setReviewing(false);
          }}
          aria-describedby="home-example-note"
        />
        <div className="home-request-examples" role="group" aria-label="Try an example request">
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
          <header className="home-slip-header">
            <div className="home-slip-wordmark">
              <ABMark size={23} />
              <strong>ABI</strong>
            </div>
            <div className="home-slip-cart" aria-label={`${count} items in example cart`}>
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
          <dl className="home-slip-totals">
            <div>
              <dt>Subtotal</dt>
              <dd>{dollars(subtotal)}</dd>
            </div>
            {example.delivery > 0 && (
              <div>
                <dt>Example delivery</dt>
                <dd>{dollars(delivery)}</dd>
              </div>
            )}
            <div className="home-slip-total">
              <dt>Total to review</dt>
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
              <p>Your approval comes before payment.</p>
            </div>
          </div>
          <div className="home-slip-signature">
            <span>Prepared by your agent</span>
            <span>{reviewing ? "Ready for your review" : "Awaiting your approval"}</span>
          </div>
          <p className="home-slip-example" id="home-example-note">
            Illustrative items and prices. No live order or payment.
          </p>
        </section>
        <div className="home-slip-actions">
          <button
            type="button"
            className="minimal-primary"
            disabled={!canReview}
            onClick={() => setReviewing(true)}
          >
            {reviewing ? (
              <>
                <Check size={16} aria-hidden="true" /> Ready for your approval
              </>
            ) : (
              "Review this example"
            )}
          </button>
          <span>One purchase. No recurring charges.</span>
        </div>
        <p className="home-request-status" role="status">
          {remaining < 0
            ? "Over your example budget. Reduce a quantity to continue."
            : !count
              ? "Your example basket is empty. Add an item to continue."
              : !request.trim()
                ? "Describe a request to continue the example."
                : reviewing
                  ? "Example ready to review. To explore real listings, open the marketplace."
                  : "Try the quantities. The total and budget update together."}
        </p>
        {reviewing && (
          <Link className="home-request-browse" href="/directory">
            Browse the marketplace <ArrowUpRight size={15} aria-hidden="true" />
          </Link>
        )}
      </div>
    </section>
  );
}
