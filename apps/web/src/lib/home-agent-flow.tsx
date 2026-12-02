"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowRight, Check, Clock3, Code2, Layers, Package, RotateCcw } from "lucide-react";
import { ABMark } from "./brand";

const agents = [
  ["Claude Code", "claude-color"],
  ["Codex CLI", "codex"],
  ["Cursor", "cursor"],
] as const;

const categories = [
  { title: "Tools & APIs", type: "service", Glyph: Code2 },
  { title: "Software", type: "digital", Glyph: Layers },
  { title: "Physical goods", type: "physical", Glyph: Package },
] as const;

const examples = {
  within: { label: "Within policy", result: "Purchase can be prepared", detail: "The request moves on to purchase preparation." },
  review: { label: "Approval required", result: "Waiting for your approval", detail: "The request stops at ABI until you approve it." },
} as const;

function FlowWiring({ play, review }: { play: boolean; review: boolean }) {
  const wiring = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (!play || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    wiring.current?.querySelectorAll<SVGAnimationElement>("[data-start]").forEach((animation) => {
      animation.beginElementAt?.(Number(animation.getAttribute("data-start")));
    });
  }, [play]);
  const pathsIn = [100, 150, 200].map((y) => `M 209 ${y} H 266 C 330 ${y} 338 150 416 150 H 500`);
  const pathsOut = [100, 150, 200].map((y) => `M 500 150 H 581 C 668 150 667 ${y} 735 ${y} H 790`);
  return (
    <svg ref={wiring} className="agent-flow-wiring" viewBox="0 0 1000 300" preserveAspectRatio="none" aria-hidden="true">
      <g className="agent-flow-inbound">
        {pathsIn.map((d, index) => <path key={d} d={d} className={index === 1 ? "agent-flow-main-wire" : undefined} />)}
      </g>
      <g className="agent-flow-outbound">
        {pathsOut.map((d) => <path key={d} d={d} />)}
      </g>
      {[100, 150, 200].map((y) => <circle key={y} className="agent-flow-port" cx="209" cy={y} r="3" />)}
      {[100, 150, 200].map((y) => <circle key={y} className="agent-flow-port agent-flow-port-out" cx="790" cy={y} r="3" />)}
      {play && (
        <g className="agent-flow-packets">
          <circle r="5" className="agent-flow-packet">
            <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.12;0.88;1" begin="indefinite" data-start="0" dur="0.76s" />
            <animateMotion path={pathsIn[0]} begin="indefinite" data-start="0" dur="0.76s" />
          </circle>
          {!review && pathsOut.map((d, index) => (
            <circle key={d} r="4" className="agent-flow-packet">
              <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.15;0.85;1" begin="indefinite" data-start={0.87 + index * 0.1} dur="0.68s" />
              <animateMotion path={d} begin="indefinite" data-start={0.87 + index * 0.1} dur="0.68s" />
            </circle>
          ))}
        </g>
      )}
    </svg>
  );
}

export function HomeAgentFlow() {
  const [example, setExample] = useState<keyof typeof examples>("within");
  const [revision, setRevision] = useState(0);
  const stage = useRef<HTMLDivElement>(null);
  const review = example === "review";
  const { result, detail } = examples[example];

  useEffect(() => {
    const node = stage.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setRevision((value) => value || 1);
      observer.disconnect();
    }, { threshold: 0.38 });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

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
        <div ref={stage} className="agent-flow-stage">
          <FlowWiring key={revision} play={revision > 0} review={review} />
          <div className="agent-flow-end agent-flow-origin">
            <h3>Agent clients</h3>
            <ul>
              {agents.map(([name, logo]) => (
                <li key={name}><Image src={`/agent-logos/${logo}.svg`} alt="" width={21} height={21} /><span>{name}</span></li>
              ))}
            </ul>
            <p>Also: ChatGPT, Copilot, Gemini CLI</p>
          </div>
          <div className="agent-flow-mobile-wire" data-run={revision > 0} key={`incoming-${revision}`} aria-hidden="true" />
          <div className="agent-flow-center">
            <h3>Budget &amp; approval checks</h3>
            <div className="agent-flow-emblem" data-run={revision > 0} key={`abi-${revision}`}>
              <ABMark size={45} />
            </div>
            <div className="agent-flow-result">
              {review ? <Clock3 size={15} aria-hidden="true" /> : <Check size={15} aria-hidden="true" />}
              <span>{result}</span>
            </div>
          </div>
          <div className="agent-flow-mobile-wire agent-flow-mobile-wire-out" data-run={revision > 0 && !review} key={`outgoing-${revision}`} aria-hidden="true" />
          <div className="agent-flow-end agent-flow-destination">
            <h3>ABI Marketplace</h3>
            <ul>
              {categories.map(({ title, type, Glyph }) => (
                <li key={type}>
                  <Link href={`/directory?kind=${type}`}><Glyph size={19} aria-hidden="true" /><span>{title}</span><ArrowRight size={14} aria-hidden="true" /></Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <figcaption className="agent-flow-note">
          <div className="agent-flow-demo">
            <div role="group" aria-label="Sample request outcome">
              {(Object.keys(examples) as Array<keyof typeof examples>).map((key) => (
                <button key={key} type="button" aria-pressed={example === key} onClick={() => choose(key)}>{examples[key].label}</button>
              ))}
            </div>
            <button type="button" className="agent-flow-replay" onClick={() => choose(example)}><RotateCcw size={14} aria-hidden="true" /> Replay</button>
          </div>
          <p role="status">{detail} <span>Illustration only; no payment is made.</span></p>
        </figcaption>
      </figure>
    </section>
  );
}
