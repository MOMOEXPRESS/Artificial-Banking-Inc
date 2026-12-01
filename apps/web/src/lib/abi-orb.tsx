"use client";

export function AbiOrb({ active = false }: { active?: boolean }) {
  return (
    <span className={`abi-voice-orb${active ? " is-active" : ""}`} aria-hidden="true">
      <span />
      <span />
    </span>
  );
}
