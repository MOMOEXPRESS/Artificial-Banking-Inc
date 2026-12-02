"use client";
import Link from "next/link";
import { MarketingShell } from "../lib/marketing-shell";
import { HomeRequest } from "../lib/home-request";
import { HomeCatalogue } from "../lib/home-catalogue";
import { ABMark } from "../lib/brand";
import { MessageSquareText, ListChecks, ShoppingCart } from "lucide-react";
import { Icon } from "../lib/ui";
import { HomeAgentFlow } from "../lib/home-agent-flow";
import "./home-agent-flow.css";
import "./home-request.css";

export default function HomePage() {
  return (
    <MarketingShell active="home">
      <div className="minimal-home">
        <HomeRequest />
        <HomeAgentFlow />
        <section className="minimal-home-categories" aria-label="Marketplace categories">
          {[
            [
              "service",
              "Tools & APIs",
              "Data, services and capabilities for your next task.",
              "zap",
            ],
            ["digital", "Software", "Digital products, downloads and software.", "layers"],
            [
              "physical",
              "Physical goods",
              "Real products, with stock and delivery details.",
              "layers",
            ],
          ].map(([kind, title, description, icon]) => (
            <Link key={kind} href={`/directory?kind=${kind}`}>
              <Icon name={icon} size={26} />
              <div>
                <h2>{title}</h2>
                <p>{description}</p>
              </div>
              <Icon name="arrowRight" size={20} />
            </Link>
          ))}
        </section>
        <section className="minimal-home-section">
          <HomeCatalogue />
        </section>
        <section className="minimal-home-section home-request-journey" id="features">
          <div>
            <h2>
              From a request
              <br />
              to a receipt.
            </h2>
            <p>Your agent does the legwork. You decide what it can spend.</p>
            <Link href="/docs">
              See how ABI works <Icon name="arrowRight" size={16} />
            </Link>
          </div>
          <ol>
            <li>
              <span className="home-journey-symbol">
                <MessageSquareText size={22} aria-hidden="true" />
              </span>
              <div>
                <h3>Start with what you need</h3>
                <p>
                  A weekly shop, a tool for your project, or data for your research. Give your agent
                  a clear request and a budget.
                </p>
              </div>
            </li>
            <li>
              <span className="home-journey-symbol">
                <ListChecks size={22} aria-hidden="true" />
              </span>
              <div>
                <h3>Find the right fit</h3>
                <p>
                  Compare the price, what’s included, who’s selling it and any delivery details.
                  Your agent helps with the legwork.
                </p>
              </div>
            </li>
            <li>
              <span className="home-journey-symbol">
                <ShoppingCart size={22} aria-hidden="true" />
              </span>
              <div>
                <h3>You decide what happens next</h3>
                <p>
                  Review the proposed purchase and the rules you’ve set. Supported payments are
                  recorded in your account; real-world ordering depends on the provider.
                </p>
              </div>
            </li>
          </ol>
          <div className="home-journey-signoff">
            <ABMark size={22} />
            <span>A clear request. A checked budget. A record you can inspect.</span>
          </div>
        </section>
        <section className="minimal-home-section minimal-home-control">
          <div className="home-control-story">
            <h2>
              A little autonomy.
              <br />
              Clear boundaries.
            </h2>
            <div className="home-control-route" aria-label="You remain in control">
              <ABMark size={36} />
              <ol>
                <li>
                  <strong>Your request</strong>
                  <span>Tell your agent what you need.</span>
                </li>
                <li>
                  <strong>Your rules</strong>
                  <span>Set its budget and permissions.</span>
                </li>
                <li>
                  <strong>Your approval</strong>
                  <span>Check the purchase before payment.</span>
                </li>
              </ol>
            </div>
          </div>
          <div>
            <p>
              Give each agent an allowance, define its permissions and keep a record of what it
              does. Purchases remain subject to policy checks and required approvals.
            </p>
            <div className="minimal-link-rows">
              <Link href="/console?view=connect">
                <span>Scoped API keys</span>
                <Icon name="arrowRight" size={18} />
              </Link>
              <Link href="/console?view=agents">
                <span>Agent budgets & spending rules</span>
                <Icon name="arrowRight" size={18} />
              </Link>
              <Link href="/console?view=billing">
                <span>Billing & settlement balances</span>
                <Icon name="arrowRight" size={18} />
              </Link>
            </div>
            <p className="minimal-note">
              USDC settlement currently runs on Base Sepolia. Card-funded USD credits are a separate
              account and require payment-provider configuration.
            </p>
          </div>
        </section>
        <section className="minimal-home-section minimal-seller">
          <div>
            <h2>Something worth finding?</h2>
            <p>
              Publish your tools, software or physical products. Manage listings, inventory and
              fulfillment in your seller workspace.
            </p>
          </div>
          <Link className="minimal-primary" href="/partners/login">
            Sell on ABI <Icon name="arrowRight" size={18} />
          </Link>
        </section>
      </div>
    </MarketingShell>
  );
}
