"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowUpRight, Braces, Command, Package } from "lucide-react";
import { ABMark } from "./brand";

const agents = [
  ["Claude Code", "claude-color"], ["Codex CLI", "codex"], ["Cursor", "cursor"],
] as const;
const destinations = [
  { title: "Tools & APIs", type: "service", Glyph: Braces },
  { title: "Software", type: "digital", Glyph: Command },
  { title: "Physical goods", type: "physical", Glyph: Package },
] as const;
const rows = [106, 192, 278];
const incoming = rows.map((y) => `M 193 ${y} H 266 C 350 ${y} 338 192 430 192 H 500`);
const outgoing = rows.map((y) => `M 500 192 H 578 C 662 192 662 ${y} 741 ${y} H 806`);

function Signal({ route, delay = 0, duration }: { route: string; delay?: number; duration: string }) {
  return (
    <circle className="abi-route-signal" r="4.25">
      <animateMotion path={route} begin="indefinite" data-abi-delay={delay} dur={duration} calcMode="spline" keyTimes="0;1" keySplines=".36 .05 .28 1" />
      <animate attributeName="opacity" values="0;1;1;0" keyTimes="0;.09;.85;1" begin="indefinite" data-abi-delay={delay} dur={duration} />
    </circle>
  );
}

export function HomeAgentFlow() {
  const section = useRef<HTMLDivElement>(null);
  const routes = useRef<SVGSVGElement>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const node = section.current;
    if (!node || typeof IntersectionObserver === "undefined" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setPlaying(true);
      visibility.disconnect();
    }, { threshold: 0.55 });
    visibility.observe(node);
    return () => visibility.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    routes.current?.querySelectorAll<SVGAnimationElement>("[data-abi-delay]").forEach((animation) => {
      animation.beginElementAt?.(Number(animation.getAttribute("data-abi-delay")));
    });
  }, [playing]);

  return (
    <section className="abi-connection" id="agent-connection" aria-labelledby="abi-connection-title">
      <header className="abi-connection-copy">
        <h2 id="abi-connection-title">One connection.<br /><span>Your rules.</span></h2>
        <p>Connect the agent you already use to tools, software and physical goods, with your spending rules built in.</p>
      </header>
      <div className="abi-route" ref={section} data-playing={playing}>
        <svg ref={routes} className="abi-route-wires" viewBox="0 0 1000 384" preserveAspectRatio="none" aria-hidden="true">
          <g className="abi-route-grid">
            <path d="M 193 56 V 328 M 806 56 V 328 M 500 39 V 345" />
            <path d="M 193 64 H 806 M 193 320 H 806" />
          </g>
          <g className="abi-route-base">
            {[...incoming, ...outgoing].map((d) => <path key={d} d={d} />)}
            {rows.flatMap((y) => [193, 806].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="3" />))}
          </g>
          {playing && <g>
            <Signal route={incoming[0]} duration="1.04s" />
            {outgoing.map((route, index) => <Signal key={route} route={route} delay={1.43 + index * 0.12} duration="0.98s" />)}
          </g>}
        </svg>
        <ol className="abi-route-origin" aria-label="Agent clients">
          {agents.map(([name, logo]) => (
            <li key={name}><Image src={`/agent-logos/${logo}.svg`} alt="" width={24} height={24} /><span>{name}</span></li>
          ))}
        </ol>
        <div className="abi-route-rail abi-route-rail-in" aria-hidden="true" />
        <div className="abi-route-center">
          <div className="abi-route-device">
            <div className="abi-route-ring" aria-hidden="true" />
            <div className="abi-route-hub"><ABMark size={62} /><span className="sr-only">ABI</span></div>
          </div>
          <p>Budget &amp; policy checks</p>
        </div>
        <div className="abi-route-rail abi-route-rail-out" aria-hidden="true" />
        <ul className="abi-route-destination" aria-label="ABI marketplace categories">
          {destinations.map(({ title, type, Glyph }) => (
            <li key={type}>
              <Link href={`/directory?kind=${type}`}><Glyph size={19} aria-hidden="true" /><span>{title}</span></Link>
            </li>
          ))}
        </ul>
      </div>
      <div className="abi-connection-actions">
        <Link href="/console?view=connect">Connect your agent <ArrowUpRight size={17} aria-hidden="true" /></Link>
        <Link href="/docs#chatgpt">MCP &amp; API setup</Link>
      </div>
    </section>
  );
}
