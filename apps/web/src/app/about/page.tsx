"use client";

import Image from "next/image";
import Link from "next/link";
import { MarketingShell, SectionHead } from "../../lib/marketing-shell";
import { LandingMotion } from "../../lib/landing-motion";
import { Icon } from "../../lib/ui";
import "../home-request.css";

/**
 * About — alternating copy/visual pans with clean generated illustrations
 * (not console chrome, not sketch SVGs).
 */
export default function AboutPage() {
  return (
    <MarketingShell active="about">
      <LandingMotion />
      <section className="mkt-page about-page">
        <div className="mkt-page-inner mkt-about-hero">
          <SectionHead
            level={1}
            title="A little help with the things you need."
            sub="ABI is a marketplace built for shopping with an AI agent. You explain what you need. Your agent helps find the options. You stay in charge of the purchase."
          />
          <div className="mkt-prose mkt-prose-wide about-lede">
            <p>
              Think about the time spent comparing products, checking prices and signing up for
              services. Our aim is to let your AI do more of that work, whether you’re planning a
              weekly shop or finding a tool for your next project.
            </p>
            <p>
              You set a budget and decide what your agent can do. It can help explore the
              marketplace and prepare a purchase, while spending rules and required approvals keep
              the decisions with you.
            </p>
          </div>
        </div>

        <div className="pane-stack about-panes">
          <AboutPane
            n="01"
            title="For everyday life"
            lead="Tell your agent what you’re looking for, not which website to visit."
            body="We want to make everyday shopping easier: compare the price, quality, what’s included and delivery options before choosing. Groceries, useful products and digital services all belong in that picture. Today, our preview lets you explore provider catalogues; real-world ordering and delivery are not yet generally available."
            flip={false}
            src="/marketplace/still-life.webp"
            alt="Illustrative everyday essentials: headphones, a notebook, a lamp and a bag"
          />
          <AboutPane
            n="02"
            title="For the things you build"
            lead="Your agent needs tools too."
            body="Developers and teams can discover APIs, data services and software, then connect agents with limited permissions. Set a spending allowance, choose which services an agent may use, and keep a record of its activity. Our goal is useful access without paying for more than the task needs."
            flip
            src="/about/how-we-build.webp"
            alt="Illustration of a person building a project at a laptop"
          />
          <AboutPane
            n="03"
            title="For businesses with something to offer"
            lead="Make your products and services easier for agents to discover."
            body="ABI brings buyers and providers together. Businesses can share clear product information, pricing and availability so an agent has something useful to compare. Providers keep their own capabilities and fulfillment requirements; a catalogue listing does not mean every item can already be ordered through ABI."
            flip={false}
            src="/about/who-for.webp"
            alt="Illustration of people reviewing information together"
          />
        </div>

        <div className="mkt-page-inner">
          <section className="about-preview-status" aria-labelledby="about-preview-title">
            <h2 id="about-preview-title">Where we are today</h2>
            <p>
              ABI is a working testnet preview. You can browse the marketplace, connect agents and
              try account budgets and supported payment flows with test funds. Test USDC has no cash
              value. We’re validating the full experience before a broader launch with real
              purchases.
            </p>
            <p>
              ABI is software for discovery and spending control, not a bank. If you want the
              technical details, they’re in our documentation.
            </p>
          </section>
          <div className="mkt-doc-cta">
            <Link className="btn-primary" href="/console">
              Try the preview <Icon name="arrowRight" size={14} />
            </Link>
            <Link className="btn-ghost" href="/directory">
              Explore the marketplace
            </Link>
          </div>
        </div>
      </section>
    </MarketingShell>
  );
}

function AboutPane({
  n,
  title,
  lead,
  body,
  flip,
  src,
  alt,
}: {
  n: string;
  title: string;
  lead: string;
  body: string;
  flip?: boolean;
  src: string;
  alt: string;
}) {
  return (
    <section
      className={`pane-block about-pane ${flip ? "pane-flip" : ""}`}
      aria-labelledby={`about-${n}`}
    >
      <div className="pane-inner">
        <div className="pane-copy">
          <h3 id={`about-${n}`}>{title}</h3>
          <p className="pane-lead">{lead}</p>
          <p className="pane-body">{body}</p>
        </div>
        <div className="pane-visual about-visual">
          <div className="about-art">
            <Image
              src={src}
              alt={alt}
              width={1536}
              height={1024}
              className="about-art-img"
              sizes="(max-width: 860px) 100vw, 520px"
              priority={n === "01"}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
