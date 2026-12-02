"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowDown, ArrowRight, Check, Clock3, Code2, Layers, Package, ShieldCheck } from "lucide-react";
import { ABMark } from "./brand";

const agents = [
  ["Claude Code", "claude-color"],
  ["Codex CLI", "codex"],
  ["Cursor", "cursor"],
  ["ChatGPT", "openai"],
  ["GitHub Copilot", "githubcopilot"],
  ["Gemini CLI", "gemini-color"],
] as const;

const categories = [
  { title: "Tools & APIs", type: "service", Glyph: Code2 },
  { title: "Software", type: "digital", Glyph: Layers },
  { title: "Physical goods", type: "physical", Glyph: Package },
] as const;

const examples = {
  within: { label: "Within policy", result: "Purchase can be prepared", detail: "No further approval in this example." },
  review: { label: "Approval required", result: "Waiting for your approval", detail: "The request pauses here." },
} as const;

function Connector({ active = true }: { active?: boolean }) {
  return (
    <div className="agent-flow-connector" data-active={active} aria-hidden="true">
      <span />
      <ArrowRight className="agent-flow-arrow-right" size={16} />
      <ArrowDown className="agent-flow-arrow-down" size={16} />
    </div>
  );
}

export function HomeAgentFlow() {
  const [example, setExample] = useState<keyof typeof examples>("within");
  const [revision, setRevision] = useState(0);
  const review = example === "review";
  const { result, detail } = examples[example];

  function choose(next: keyof typeof examples) {
    setExample(next);
    setRevision((value) => value + 1);
  }

  return (
    <section className="agent-flow" id="agent-connection" aria-labelledby="agent-flow-title">
      <div className="agent-flow-intro">
        <h2 id="agent-flow-title">One connection.<br />Your rules.</h2>
        <div>
          <p>Connect the agent you already use. It can find tools, software and physical goods through ABI. Your budget and approval rules decide what happens next.</p>
          <div className="agent-flow-actions">
            <Link href="/console?view=connect">Connect your agent <ArrowRight size={15} aria-hidden="true" /></Link>
            <Link href="/docs#chatgpt">MCP &amp; API setup</Link>
          </div>
        </div>
      </div>
      <figure className="agent-flow-figure" data-review={review}>
        <div className="agent-flow-demo">
          <span>Try a sample request</span>
          <div role="group" aria-label="Sample request outcome">
            {(Object.keys(examples) as Array<keyof typeof examples>).map((key) => (
              <button key={key} type="button" aria-pressed={example === key} onClick={() => choose(key)}>
                {examples[key].label}
              </button>
            ))}
          </div>
        </div>
        <div className="agent-flow-map" key={revision} data-replay={revision > 0}>
          <div className="agent-flow-node">
            <h3>Agent clients</h3>
            <ul className="agent-flow-clients">
              {agents.map(([name, logo]) => (
                <li key={name}>
                  <Image src={`/agent-logos/${logo}.svg`} alt="" width={18} height={18} />
                  <span>{name}</span>
                </li>
              ))}
            </ul>
          </div>
          <Connector />
          <div className="agent-flow-node agent-flow-gate">
            <div className="agent-flow-brand"><ABMark size={24} /><h3>ABI</h3></div>
            <div className="agent-flow-policy"><ShieldCheck size={17} aria-hidden="true" /> Budget &amp; approval checks</div>
            <div className="agent-flow-result">
              {review ? <Clock3 size={15} aria-hidden="true" /> : <Check size={15} aria-hidden="true" />}
              <span>{result}</span>
            </div>
          </div>
          <Connector active={!review} />
          <div className="agent-flow-node">
            <h3>ABI Marketplace</h3>
            <ul className="agent-flow-categories">
              {categories.map(({ title, type, Glyph }) => (
                <li key={type}>
                  <Link href={`/directory?kind=${type}`}><Glyph size={16} aria-hidden="true" /> {title}<ArrowRight size={14} aria-hidden="true" /></Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <figcaption className="agent-flow-note">
          <span role="status">{detail}</span>
          <span>Illustrative only. No payment is made.</span>
        </figcaption>
      </figure>
    </section>
  );
}
