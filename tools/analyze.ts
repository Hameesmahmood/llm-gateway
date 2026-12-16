// Summarises the experiment's results into results/summary.json, and prints the headline tables.
//   node tools/analyze.ts [results dir]
// Only runs marked valid are used; invalid ones are listed with their problems.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { inputTokens, planRequest } from "../mock/provider.ts";
import type { RequestResult } from "./load.ts";

const dir = process.argv[2] ?? join(import.meta.dirname, "..", "results");

interface MockRecord { fault: string; inputTokensBilled: number; outputTokensBilled: number; completed: boolean; disconnected: boolean }
interface AttemptRecord { requestId: string; provider: string; outcome: string; charged: number; seen: number; committed: boolean }
interface Transition { provider: string; from: string; to: string; at: number }
interface TimelineRun {
  config: { seed: string; mode: string; outage: string; outageFromMs: number; outageToMs: number; durationMs: number; startAt: number };
  requests: RequestResult[];
  stats: Record<string, Record<string, MockRecord>>;
  attempts: AttemptRecord[];
  transitions: Transition[];
  budget: { spent: number; reserved: number };
}

const load = <T>(file: string): T => JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as T;
const index = readFileSync(join(dir, "index.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; name: string; file?: string; valid: boolean; problems: string[] });

function q(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]! * 10) / 10;
}
const share = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 1000 : null);

// A run that was rerun counts by its latest attempt; earlier ones are listed as superseded, never dropped.
const latest = new Map<string, (typeof index)[number]>();
for (const r of index) latest.set(`${r.kind}/${r.name}`, r);
const current = [...latest.values()];
const superseded = index.filter((r) => latest.get(`${r.kind}/${r.name}`) !== r);
const invalid = current.filter((r) => !r.valid);
const valid = (kind: string) => current.filter((r) => r.kind === kind && r.valid && r.file);

// ---------- timeline ----------

const PHASES = [
  { name: "before", from: 10_000, to: 30_000 },
  { name: "outage, first 2 s", from: 30_000, to: 32_000 },
  { name: "outage, rest", from: 32_000, to: 60_000 },
  { name: "after, first 7 s", from: 60_000, to: 67_000 },
  { name: "after, rest", from: 67_000, to: 90_000 },
];

const timeline: Record<string, unknown>[] = [];
const perSecond: Record<string, unknown>[] = [];
const groups = new Map<string, TimelineRun[]>();
for (const entry of valid("timeline")) {
  const run = load<TimelineRun>(join(dir, "..", entry.file!));
  const key = `${run.config.outage}|${run.config.mode}`;
  groups.set(key, [...(groups.get(key) ?? []), run]);
}

for (const [key, runs] of [...groups].sort()) {
  const [outage, mode] = key.split("|");
  const all = runs.flatMap((run) => run.requests.map((r) => ({ ...r, seed: run.config.seed })));
  const phases = PHASES.map((ph) => {
    const rs = all.filter((r) => r.scheduledMs >= ph.from && r.scheduledMs < ph.to);
    const streams = rs.filter((r) => r.stream && r.ok && r.ttftMs !== null);
    const json = rs.filter((r) => !r.stream && r.ok);
    // The spread across seeds: each seed's success rate in this phase.
    const bySeed = runs.map((run) => {
      const x = run.requests.filter((r) => r.scheduledMs >= ph.from && r.scheduledMs < ph.to);
      return share(x.filter((r) => r.ok).length, x.length);
    });
    return {
      phase: ph.name, requests: rs.length,
      success: share(rs.filter((r) => r.ok).length, rs.length), successBySeed: bySeed,
      streamSuccess: share(rs.filter((r) => r.stream && r.ok).length, rs.filter((r) => r.stream).length),
      jsonSuccess: share(rs.filter((r) => !r.stream && r.ok).length, rs.filter((r) => !r.stream).length),
      ttftP50: q(streams.map((r) => r.ttftMs!), 0.5), ttftP95: q(streams.map((r) => r.ttftMs!), 0.95),
      jsonP50: q(json.map((r) => r.totalMs), 0.5), jsonP95: q(json.map((r) => r.totalMs), 0.95),
      // A healthy non-streamed answer takes at most about 1.85 s (250 ms to the first token, 40 chunks of
      // up to 40 ms), so a share over 2 s counts the requests a fault or a timeout slowed. Steadier than a
      // p95 when slow requests are about 4% of the total.
      jsonOver2s: share(json.filter((r) => r.totalMs > 2000).length, json.length),
    };
  });

  const perRun = runs.map((run) => {
    const sched = new Map(run.requests.map((r) => [r.id, r.scheduledMs]));
    const { outageFromMs: from, outageToMs: to } = run.config;
    const primaryInside = run.attempts.filter((a) => a.provider === "primary" && sched.get(a.requestId)! >= from && sched.get(a.requestId)! < to);
    // The generator timed sends on performance.timeOrigin + performance.now(); the gateway stamps
    // transitions with Date.now(). On this machine the two differed by a constant 35 to 176 ms per run.
    // Each half-open transition happens as its probe arrives, so the offset is measured from the probes
    // and taken off the transition times. (Per-phase results use the generator's clock alone.)
    const primarySends = run.attempts.filter((a) => a.provider === "primary").map((a) => run.config.startAt + sched.get(a.requestId)!).sort((x, y) => x - y);
    const offsets = run.transitions.filter((t) => t.to === "half_open").flatMap((t) => {
      const probe = primarySends.find((sent) => sent >= t.at - 300);
      return probe === undefined ? [] : [t.at - probe];
    });
    const clockOffsetMs = q(offsets, 0.5) ?? 0;
    const rel = (t: Transition) => Math.round(t.at - clockOffsetMs - run.config.startAt) / 1000;
    const opened = run.transitions.find((t) => t.to === "open" && rel(t) * 1000 >= from - 1000);
    const closed = run.transitions.find((t) => t.to === "closed" && rel(t) * 1000 >= to);
    // Billing: what the mocks billed for attempts the gateway didn't use, and the two ledgers.
    // Per abandoned attempt, not netted over the run: one attempt's overestimate mustn't hide another's
    // undercount.
    let billed = 0, wasted = 0, seen = 0, undercount = 0, undercounted = 0, abandonedBilled = 0, abandonedWithBill = 0;
    for (const a of run.attempts) {
      const rec = run.stats[a.provider]?.[a.requestId];
      const b = rec ? rec.inputTokensBilled + rec.outputTokensBilled : 0;
      billed += b;
      seen += a.seen;
      if (a.outcome !== "ok") {
        wasted += b;
        if (a.charged > 0) {
          abandonedBilled += b;
          if (b > 0) abandonedWithBill++;
          if (b > a.seen) {
            undercount += b - a.seen;
            undercounted++;
          }
        }
      }
    }
    return {
      seed: run.config.seed,
      clockOffsetMs,
      primaryAttemptsInside: primaryInside.length,
      primaryTimeoutsInside: primaryInside.filter((a) => a.outcome.startsWith("timeout")).length,
      openedAtS: opened ? rel(opened) : null,
      closedAfterOutageS: closed ? Math.round((rel(closed) - to / 1000) * 100) / 100 : null,
      probes: run.transitions.filter((t) => t.to === "half_open").length,
      transitions: run.transitions.map((t) => `${t.to}@${rel(t)}`),
      billed, wasted, wastedShare: share(wasted, billed),
      charged: run.budget.spent, overcharge: run.budget.spent - billed,
      // The "received plus input estimate" rule for abandoned attempts: what it would have charged.
      receivedRuleCharge: seen, receivedRuleUndercount: undercount, receivedRuleUndercountedAttempts: undercounted,
      abandonedAttempts: run.attempts.filter((a) => a.outcome !== "ok" && a.charged > 0).length, abandonedWithBill, abandonedBilled,
      failuresOutside: Object.entries(
        run.requests.filter((r) => !r.ok && (r.scheduledMs < from || r.scheduledMs >= to) && r.scheduledMs >= 10_000)
          .reduce<Record<string, number>>((m, r) => ({ ...m, [`${r.stream ? "stream" : "json"}:${r.errorType}`]: (m[`${r.stream ? "stream" : "json"}:${r.errorType}`] ?? 0) + 1 }), {}),
      ),
    };
  });
  timeline.push({ outage, mode, runs: runs.length, phases, perRun });

  // Per second, pooled across seeds: success and p50 (p95 per second is noise at ~10 streams a second).
  for (let s = 0; s < 90; s++) {
    const rs = all.filter((r) => r.scheduledMs >= s * 1000 && r.scheduledMs < (s + 1) * 1000);
    const streams = rs.filter((r) => r.stream && r.ok && r.ttftMs !== null);
    perSecond.push({ outage, mode, second: s, success: share(rs.filter((r) => r.ok).length, rs.length), ttftP50: q(streams.map((r) => r.ttftMs!), 0.5), requests: rs.length });
  }
}

// What fallback adds to waste: each mode's wasted share minus no-fallback's, with the same seed and outage.
for (const t of timeline as any[]) {
  const base = (timeline as any[]).find((x) => x.outage === t.outage && x.mode === "no-fallback");
  t.wastedOverNoFallback = t.perRun.map((r: any) => {
    const b = base?.perRun.find((x: any) => x.seed === r.seed);
    return b ? Math.round((r.wastedShare - b.wastedShare) * 1000) / 1000 : null;
  });
}

// ---------- drain: what reserving costs ----------
//
// Each request's real use is known without running it: the mock's plan for a request is a function of
// the seed, the provider and the request id. So the run can be compared with an admitter that knew every
// request's real use in advance and admitted in arrival order while it fitted. Busy refusals are also
// counted jointly: how many of them, in order, fit together in what was left unspent.
interface DrainRun {
  config: { seed: string; limit: number; budgetMode: string; startAt: number };
  requests: RequestResult[];
  budget: { spent: number };
}
const drain = current.filter((r) => r.kind === "drain" && r.file).map((entry) => {
  const run = load<DrainRun>(join(dir, "..", entry.file!));
  const use = (r: RequestResult) =>
    inputTokens([{ content: `Question ${r.i}: summarise the ledger for batch ${r.i % 97}.` }]) +
    planRequest({ name: "primary", seed: run.config.seed }, r.id, 0, 256).outputTokens;
  let known = 0, knownServed = 0;
  for (const r of [...run.requests].sort((x, y) => x.i - y.i)) {
    if (known + use(r) <= run.config.limit) { known += use(r); knownServed++; }
  }
  let left = run.config.limit - run.budget.spent, busyJointlyFit = 0;
  const busy = run.requests.filter((r) => r.errorType === "budget_busy").sort((x, y) => x.i - y.i);
  for (const r of busy) {
    if (use(r) <= left) { left -= use(r); busyJointlyFit++; }
  }
  return {
    name: entry.name, file: entry.file, valid: entry.valid, problems: entry.problems, seed: run.config.seed, limit: run.config.limit,
    spent: run.budget.spent, unspent: run.config.limit - run.budget.spent,
    served: run.requests.filter((r) => r.ok).length, servedKnowingUse: knownServed,
    busy: busy.length, busyJointlyFit,
  };
});

// ---------- the rest ----------

// Every valid attempt is reported, not only the latest: a rerun prompted by a number mustn't replace it.
const summaries = (kind: string) => index.filter((r) => r.kind === kind && (r.valid || latest.get(`${r.kind}/${r.name}`) === r));
const out = {
  invalid,
  // Before per-attempt files, a rerun overwrote the raw file of the attempt before it.
  superseded: superseded.map((r) => ({ kind: r.kind, name: r.name, valid: r.valid, problems: r.problems, rawKept: index.filter((x) => x.file === r.file).at(-1) === r })),
  timeline,
  perSecond,
  budget: summaries("budget"),
  drain: summaries("drain"),
  drainCost: drain,
  limiter: summaries("limiter"),
  cache: summaries("cache"),
  overhead: summaries("overhead"),
};
writeFileSync(join(dir, "summary.json"), JSON.stringify(out, null, 2));

// ---------- print ----------

console.log(`superseded by a rerun: ${superseded.map((r) => `${r.kind}/${r.name}${r.valid ? "" : " (invalid)"}`).join(", ") || "none"}`);
console.log(`invalid runs: ${invalid.length}`);
for (const r of invalid) console.log(`  ${r.kind}/${r.name}: ${r.problems.join("; ")}`);
for (const t of timeline as any[]) {
  console.log(`\n${t.outage} outage, ${t.mode} (${t.runs} runs)`);
  for (const p of t.phases) {
    console.log(`  ${p.phase.padEnd(18)} success ${p.success} [${p.successBySeed.join(", ")}]  stream ttft p50/p95 ${p.ttftP50}/${p.ttftP95}  json p50 ${p.jsonP50}, over 2 s ${p.jsonOver2s}`);
  }
  console.log(`  wasted share over no-fallback, by seed: ${t.wastedOverNoFallback.join(", ")}`);
  for (const r of t.perRun) {
    console.log(`  ${r.seed}: primary inside ${r.primaryAttemptsInside} (${r.primaryTimeoutsInside} timeouts), opened ${r.openedAtS}, closed +${r.closedAfterOutageS}s, probes ${r.probes}; wasted ${r.wastedShare}, overcharge ${r.overcharge}, clock offset ${r.clockOffsetMs} ms; received rule undercounts ${r.receivedRuleUndercountedAttempts} of ${r.abandonedWithBill} billed abandoned attempts (${r.abandonedAttempts} abandoned) by ${r.receivedRuleUndercount} tokens (they billed ${r.abandonedBilled})`);
  }
}
for (const d of drain) console.log(`\ndrain/${d.name}${d.valid ? "" : " (INVALID)"}: served ${d.served}, an admitter knowing real use ${d.servedKnowingUse}; ${d.unspent} tokens unspent; ${d.busy} busy refusals, ${d.busyJointlyFit} of them fit together`);
for (const kind of ["budget", "drain", "limiter", "cache", "overhead"]) {
  for (const r of summaries(kind) as any[]) {
    const { kind: _k, name, file: _f, commit: _c, dirty: _d, node: _n, startedAt: _s, problems, ...rest } = r;
    console.log(`\n${kind}/${name}${r.valid ? "" : " (INVALID: " + problems.join("; ") + ")"}: ${JSON.stringify(rest)}`);
  }
}
