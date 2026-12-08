"use client";

import { useEffect, useState } from "react";

/**
 * A small Christmas wreath that hangs on a gold cord from the top edge of the
 * nav card beside the logo, December only (Lusaka time, UTC+2). Decided on the
 * client, so pages prerendered in another month still pick it up. Decorative.
 */

const C = { x: 20, y: 31 }; // wreath centre in the viewBox
const ring = (count: number, r: number, offset: number) =>
  Array.from({ length: count }, (_, i) => ({ a: offset + (360 / count) * i, r }));

// Three rings of tilted leaves give the wreath depth: dark outer, mid, light inner.
const leaves = [
  ...ring(18, 15.5, 0).map((l) => ({ ...l, fill: "#2f5a3c" })),
  ...ring(18, 13.5, 10).map((l) => ({ ...l, fill: "#3f7049" })),
  ...ring(16, 11.5, 5).map((l) => ({ ...l, fill: "#5f8f5c" })),
];
// Berry clusters, kept clear of the bow at the top.
const berries = [70, 150, 215, 290].flatMap((a) => [a - 7, a, a + 7].map((b, i) => ({ a: b, r: i === 1 ? 14.8 : 13 })));
const golds = [110, 180, 250].map((a) => ({ a, r: 12.2 }));

const at = (a: number, r: number) => {
  const rad = ((a - 90) * Math.PI) / 180;
  return { x: C.x + r * Math.cos(rad), y: C.y + r * Math.sin(rad) };
};

export default function ChristmasWreath() {
  const [december, setDecember] = useState(false);

  useEffect(() => {
    setDecember(new Date(Date.now() + 2 * 3600_000).getUTCMonth() === 11);
  }, []);

  if (!december) return null;

  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute left-full top-[-10px] ml-3 block w-10 origin-top motion-safe:animate-[wreath-sway_5s_ease-in-out_infinite_alternate]"
    >
      <style>{`@keyframes wreath-sway{from{transform:rotate(-4deg)}to{transform:rotate(4deg)}}`}</style>
      <svg viewBox="0 0 40 52" className="block h-auto w-full drop-shadow-[0_2px_2px_rgba(30,50,40,0.2)]">
        <defs>
          <radialGradient id="wr-berry" cx="0.35" cy="0.3" r="0.8">
            <stop offset="0" stopColor="#e2475f" />
            <stop offset="1" stopColor="#8f1a2e" />
          </radialGradient>
          <linearGradient id="wr-bow" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#c0334d" />
            <stop offset="1" stopColor="#7c1a2d" />
          </linearGradient>
        </defs>

        {/* gold cord */}
        <line x1="20" y1="0" x2="20" y2="14" stroke="#c4a46a" strokeWidth="1" />

        {/* evergreen ring */}
        {leaves.map((l, i) => (
          <path
            key={i}
            d="M-4.2 0 C-2 -2.5 2 -2.5 4.2 0 C2 2.5 -2 2.5 -4.2 0 Z"
            fill={l.fill}
            transform={`rotate(${l.a} ${C.x} ${C.y}) translate(${C.x} ${C.y - l.r}) rotate(-28)`}
          />
        ))}

        {/* gold beads and red berries */}
        {golds.map((g, i) => {
          const p = at(g.a, g.r);
          return <circle key={`g${i}`} cx={p.x} cy={p.y} r="1.3" fill="#d8b56a" stroke="#a8863e" strokeWidth="0.3" />;
        })}
        {berries.map((b, i) => {
          const p = at(b.a, b.r);
          return <circle key={`b${i}`} cx={p.x} cy={p.y} r="1.7" fill="url(#wr-berry)" />;
        })}

        {/* velvet bow where the cord ties on */}
        <g fill="url(#wr-bow)">
          <path d="M20 16 C14.5 10.5 9 11.5 10 16 C11 19.5 15.5 18.5 20 16 Z" />
          <path d="M20 16 C25.5 10.5 31 11.5 30 16 C29 19.5 24.5 18.5 20 16 Z" />
          <path d="M19.4 16.5 L15.5 24.5 L17.6 23.4 L18.7 25.6 Z" />
          <path d="M20.6 16.5 L24.5 24.5 L22.4 23.4 L21.3 25.6 Z" />
        </g>
        <circle cx="20" cy="16" r="2" fill="#8f2036" />
      </svg>
    </span>
  );
}
