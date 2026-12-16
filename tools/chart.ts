// Draws the headline from results/summary.json: the hanging-outage timeline, per second, for the three
// modes, as two panels on one time axis (success, and the median time to a stream's first token).
//   node tools/chart.ts
// Writes docs/timeline-light.svg and docs/timeline-dark.svg for the README. No dependencies.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

interface Point { outage: string; mode: string; second: number; success: number | null; ttftP50: number | null }
interface Phase { phase: string; ttftP50: number | null; success: number | null }
const summary = JSON.parse(readFileSync(join(ROOT, "results", "summary.json"), "utf8")) as {
  perSecond: Point[];
  timeline: { outage: string; mode: string; phases: Phase[]; perRun: { openedAtS: number | null }[] }[];
};

// The reference categorical palette's first three slots, validated against these surfaces in both
// modes (all pairs). Light orange and aqua sit under 3:1 contrast, so every line is labelled directly.
const THEMES = {
  light: { surface: "#fcfcfb", ink: "#0b0b0b", ink2: "#52514e", muted: "#898781", grid: "#e1e0d9", axis: "#c3c2b7", band: "#f1f0ec",
    series: { "no-fallback": "#f47230", fallback: "#257de0", "fallback-breaker": "#00b894" } },
  dark: { surface: "#1a1a19", ink: "#f0efec", ink2: "#c3c2b7", muted: "#898781", grid: "#2c2c2a", axis: "#383835", band: "#242422",
    series: { "no-fallback": "#e76624", fallback: "#338ced", "fallback-breaker": "#00a888" } },
} as const;
type Theme = (typeof THEMES)[keyof typeof THEMES];

const MODES = [
  { key: "no-fallback", label: "No fallback" },
  { key: "fallback", label: "Fallback" },
  { key: "fallback-breaker", label: "Fallback and breaker" },
] as const;

const W = 820, H = 580;
const LEFT = 78, RIGHT = 790;
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const NUM = 'style="font-variant-numeric: tabular-nums"';
const PANELS = {
  success: { top: 172, bottom: 316, max: 1, ticks: [0, 0.5, 1], fmt: (v: number) => `${Math.round(v * 100)}%`, title: "Requests that succeeded, each second" },
  ttft: { top: 378, bottom: 516, max: 1400, ticks: [0, 500, 1000], fmt: (v: number) => `${v.toLocaleString("en-US")} ms`, title: "Median time to a stream's first token, each second" },
};
const OUTAGE = [30, 60];
const x = (s: number) => LEFT + (s / 90) * (RIGHT - LEFT);

function path(points: [number, number | null][], y: (v: number) => number): string {
  let d = "";
  let pen = false;
  for (const [s, v] of points) {
    if (v === null) { pen = false; continue; }
    d += `${pen ? "L" : "M"}${x(s + 0.5).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  }
  return d;
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function draw(t: Theme): string {
  const series = (mode: string) => summary.perSecond.filter((p) => p.outage === "hang" && p.mode === mode).sort((a, b) => a.second - b.second);
  const phase = (mode: string, name: string) => summary.timeline.find((r) => r.outage === "hang" && r.mode === mode)!.phases.find((p) => p.phase === name)!;
  const opened = summary.timeline.find((r) => r.outage === "hang" && r.mode === "fallback-breaker")!.perRun.map((r) => r.openedAtS!);
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family='${FONT}' role="img">`);
  out.push(`<rect width="${W}" height="${H}" fill="${t.surface}"/>`);
  out.push(`<text x="24" y="38" font-size="17" font-weight="600" fill="${t.ink}">When the primary provider hangs, fallback keeps requests succeeding;</text>`);
  out.push(`<text x="24" y="60" font-size="17" font-weight="600" fill="${t.ink}">the circuit breaker gives back the second every one of them waited</text>`);
  out.push(`<text x="24" y="84" font-size="13" fill="${t.ink2}">20 requests a second, half of them streamed; the primary accepts requests and never answers from 30 to 60 s.</text>`);
  out.push(`<text x="24" y="102" font-size="13" fill="${t.ink2}">Three runs pooled, so each point is about 60 requests (30 streams).</text>`);

  // Legend: always present for three series; the lines are also labelled where they separate.
  let lx = 24;
  for (const m of MODES) {
    out.push(`<line x1="${lx}" y1="124" x2="${lx + 18}" y2="124" stroke="${t.series[m.key]}" stroke-width="2.5" stroke-linecap="round"/>`);
    out.push(`<text x="${lx + 24}" y="128" font-size="13" fill="${t.ink2}">${m.label}</text>`);
    lx += 24 + m.label.length * 7.2 + 26;
  }

  for (const [key, p] of Object.entries(PANELS)) {
    const y = (v: number) => p.bottom - (v / p.max) * (p.bottom - p.top);
    out.push(`<rect x="${x(OUTAGE[0]!)}" y="${p.top}" width="${x(OUTAGE[1]!) - x(OUTAGE[0]!)}" height="${p.bottom - p.top}" fill="${t.band}"/>`);
    out.push(`<text x="${LEFT}" y="${p.top - 12}" font-size="13" font-weight="600" fill="${t.ink}">${p.title}</text>`);
    for (const v of p.ticks) {
      out.push(`<line x1="${LEFT}" y1="${y(v)}" x2="${RIGHT}" y2="${y(v)}" stroke="${v === 0 ? t.axis : t.grid}" stroke-width="1"/>`);
      out.push(`<text x="${LEFT - 8}" y="${y(v) + 4}" font-size="12" text-anchor="end" fill="${t.muted}" ${NUM}>${p.fmt(v)}</text>`);
    }
    for (const m of MODES) {
      const pts = series(m.key).map((s) => [s.second, key === "success" ? s.success : s.ttftP50 === null ? null : Math.min(s.ttftP50, p.max)] as [number, number | null]);
      const d = path(pts, y);
      // A ring in the surface colour under each line keeps crossings readable.
      out.push(`<path d="${d}" fill="none" stroke="${t.surface}" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>`);
      out.push(`<path d="${d}" fill="none" stroke="${t.series[m.key]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    }
  }
  const ys = (v: number) => PANELS.success.bottom - (v / PANELS.success.max) * (PANELS.success.bottom - PANELS.success.top);
  const yt = (v: number) => PANELS.ttft.bottom - (v / PANELS.ttft.max) * (PANELS.ttft.bottom - PANELS.ttft.top);
  const label = (xx: number, yy: number, text: string, anchor = "middle") =>
    out.push(`<text x="${xx}" y="${yy}" font-size="12.5" text-anchor="${anchor}" fill="${t.ink2}" ${NUM} paint-order="stroke" stroke="${t.band}" stroke-width="4" stroke-linejoin="round">${esc(text)}</text>`);

  const mid = x(45);
  const fb = phase("fallback", "outage, rest");
  label(mid, ys(fb.success!) + 18, `Fallback, either way: ${Math.round(fb.success! * 100)}%`);
  label(mid, ys(0) - 8, "No fallback: 0%");
  label(mid, yt(fb.ttftP50!) - 10, `Fallback alone: ${Math.round(fb.ttftP50! / 10) * 10} ms (a 1 s timeout first)`);
  const br = phase("fallback-breaker", "outage, rest");
  label(mid, yt(br.ttftP50!) - 26, `With the breaker: ${Math.round(br.ttftP50! / 10) * 10} ms`);
  label(mid, yt(br.ttftP50!) - 10, `once it opens, ${Math.min(...opened).toFixed(2)} s in`);
  label(x(45), yt(760), "No fallback: no stream starts");

  // The shared time axis.
  for (let s = 0; s <= 90; s += 10) {
    out.push(`<text x="${x(s)}" y="${PANELS.ttft.bottom + 20}" font-size="12" text-anchor="middle" fill="${t.muted}" ${NUM}>${s} s</text>`);
  }
  out.push(`<text x="${(x(OUTAGE[0]!) + x(OUTAGE[1]!)) / 2}" y="${ys(0.5) + 4}" font-size="12" text-anchor="middle" fill="${t.muted}">primary hanging</text>`);
  out.push(`<text x="${RIGHT}" y="${H - 14}" font-size="11.5" text-anchor="end" fill="${t.muted}">Mock providers on one laptop. Seconds 0 to 10 are warm-up. Source: results/summary.json</text>`);
  out.push("</svg>");
  return out.join("\n");
}

for (const [name, theme] of Object.entries(THEMES)) {
  writeFileSync(join(ROOT, "docs", `timeline-${name}.svg`), draw(theme) + "\n");
}
console.log("wrote docs/timeline-light.svg and docs/timeline-dark.svg");
