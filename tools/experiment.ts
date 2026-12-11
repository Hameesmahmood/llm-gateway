// The experiment runner. Every run gets fresh mock providers, a fresh gateway and a fresh API key, and
// is checked before its results count: a run that breaks one of the checks is kept but marked invalid.
//
//   node tools/experiment.ts dry        a 20-second pass of every timeline combination, to test the checks
//   node tools/experiment.ts batch      the timeline runs (3 seeds x 2 outages x 3 modes), then the
//                                       budget, drain, limiter, cache and overhead runs, one at a time
//   node tools/experiment.ts smoke      one short run with assertions, for CI
//   node tools/experiment.ts <kind>     one kind alone: timeline, budget, drain, limiter, cache, overhead
//
// Needs Redis (docker compose up -d). Results go to results/<kind>/<run>.json.gz, with one summary line
// per run in results/index.jsonl. The commit is recorded with every run, and the tree must be clean.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { createClient } from "redis";
import { createKey } from "../src/auth.ts";
import { Budgets } from "../src/budget.ts";
import type { Redis } from "../src/redis.ts";
import { type RequestResult, runLoad } from "./load.ts";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const RESULTS = join(ROOT, "results");
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6381";
// Ports of their own, so nothing else on this machine (the tests, a dev gateway) shares them.
const GATEWAY_PORTS = [18787, 18788];
const MOCK_PORTS = { primary: 19101, secondary: 19102 };
const PROVIDERS = `primary=http://127.0.0.1:${MOCK_PORTS.primary}/v1/messages;secondary=http://127.0.0.1:${MOCK_PORTS.secondary}/v1/messages`;

/** The same everywhere unless a run says otherwise: a little of every fault, on both providers. */
const BACKGROUND = { MOCK_ERROR: "0.02", MOCK_RATE_LIMITED: "0.01", MOCK_HANG: "0.02", MOCK_DROP: "0.03", MOCK_SLOW: "0.05" };
const NO_FAULTS = {};

const MODES = {
  "no-fallback": { FALLBACK: "off", BREAKER: "off" },
  "fallback": { FALLBACK: "on", BREAKER: "off" },
  "fallback-breaker": { FALLBACK: "on", BREAKER: "on" },
} as const;
type Mode = keyof typeof MODES;
type Outage = "fast" | "hang";

/** Time for the processes of a run to start before its first request; the mocks need the start time up front. */
const START_LEAD_MS = 8000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const args = process.argv.slice(2);
const allowDirty = args.includes("--allow-dirty");

// ---------- provenance ----------

function git(...a: string[]): string {
  return execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
}

function provenance() {
  const dirty = git("status", "--porcelain", "--untracked-files=no", "--", ".", ":!results");
  if (dirty && !allowDirty) throw new Error(`the tree has uncommitted changes; commit first (or --allow-dirty):\n${dirty}`);
  return { commit: git("rev-parse", "HEAD"), dirty: Boolean(dirty), node: process.version, startedAt: new Date().toISOString() };
}

// ---------- processes ----------

const children = new Set<ChildProcess>();

function startProcess(name: string, script: string, env: Record<string, string>, logDir: string): ChildProcess {
  mkdirSync(logDir, { recursive: true });
  const log = openSync(join(logDir, `${name}.log`), "w");
  const child = spawn(process.execPath, [join(ROOT, script)], { env: { ...process.env, ...env }, stdio: ["ignore", log, log] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(timer);
}

process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
});

/** Waits until the URL answers with any HTTP status (the mocks have no health route) or `status`. */
async function waitFor(url: string, status?: number): Promise<void> {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      await res.arrayBuffer();
      if (status === undefined || res.status === status) return;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`${url} didn't come up`);
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  return (await res.json()) as T;
}

interface MockRecord { fault: string; inputTokensBilled: number; outputTokensBilled: number; completed: boolean; disconnected: boolean }
interface AttemptRecord { requestId: string; provider: string; outcome: string; charged: number; seen: number; committed: boolean }
interface Transition { provider: string; from: string; to: string; at: number }

interface Stack {
  gateways: string[];
  mocks: Record<string, string>;
  stop: () => Promise<void>;
}

/** Fresh mocks and gateways for one run. */
async function startStack(opts: {
  logDir: string;
  seed: string;
  startAt: number;
  mockFaults: Record<string, Record<string, string>>;
  gatewayEnv: Record<string, string>;
  instances?: number;
}): Promise<Stack> {
  const procs: ChildProcess[] = [];
  const mocks: Record<string, string> = {};
  for (const [name, faults] of Object.entries(opts.mockFaults)) {
    const port = MOCK_PORTS[name as keyof typeof MOCK_PORTS];
    procs.push(startProcess(`mock-${name}`, "mock/main.ts", {
      MOCK_NAME: name, MOCK_PORT: String(port), MOCK_SEED: opts.seed, MOCK_RUN_START_MS: String(opts.startAt), ...faults,
    }, opts.logDir));
    mocks[name] = `http://127.0.0.1:${port}`;
  }
  const gateways: string[] = [];
  for (let n = 0; n < (opts.instances ?? 1); n++) {
    const port = GATEWAY_PORTS[n]!;
    procs.push(startProcess(`gateway-${n}`, "src/main.ts", {
      PORT: String(port), REDIS_URL, PROVIDERS, ALIASES: "fast=primary,secondary", DEBUG_ENDPOINTS: "on",
      // The cache is off unless a run turns it on: repeated prompts would otherwise never reach a provider.
      LIMITER: "redis", BUDGET_MODE: "reserve", CACHE: "off", ...opts.gatewayEnv,
    }, opts.logDir));
    gateways.push(`http://127.0.0.1:${port}`);
  }
  try {
    for (const url of Object.values(mocks)) await waitFor(`${url}/stats`, 200);
    for (const url of gateways) await waitFor(`${url}/readyz`, 200);
  } catch (error) {
    await Promise.all(procs.map(stopProcess));
    throw error;
  }
  return { gateways, mocks, stop: () => Promise.all(procs.map(stopProcess)).then(() => undefined) };
}

// ---------- results ----------

function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const rate = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 1000);

function save(kind: string, name: string, data: Record<string, unknown>, summary: Record<string, unknown>): void {
  // A rerun never overwrites an earlier attempt's raw data: each attempt gets its own file.
  let base = name;
  for (let n = 2; existsSync(join(RESULTS, kind, `${base}.json.gz`)); n++) base = `${name}.${n}`;
  const file = join(RESULTS, kind, `${base}.json.gz`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(JSON.stringify(data)));
  // Dry and smoke runs keep their own index, ignored by git, so they never touch the committed one.
  const indexFile = kind === "dry" || kind === "smoke" ? "index.scratch.jsonl" : "index.jsonl";
  appendFileSync(join(RESULTS, indexFile), JSON.stringify({ kind, name, file: `results/${kind}/${base}.json.gz`, ...summary }) + "\n");
  console.log(`${summary.valid ? "ok     " : "INVALID"} ${kind}/${name}`, JSON.stringify(summary));
}

function billed(stats: Record<string, MockRecord>): number {
  return Object.values(stats).reduce((sum, r) => sum + r.inputTokensBilled + r.outputTokensBilled, 0);
}

/** The checks every run that goes through the gateway must pass. */
function ledgerChecks(opts: {
  requests: RequestResult[];
  expected: number;
  stats: Record<string, Record<string, MockRecord>>;
  attempts: AttemptRecord[];
  budget: { spent: number; reserved: number };
  allow429?: boolean;
  /** The generator's send lag allowed at p99; looser on shared CI runners. */
  maxLagMs?: number;
}): string[] {
  const problems: string[] = [];
  const { requests, attempts, budget } = opts;
  const ids = new Set(requests.map((r) => r.id));
  if (requests.length !== opts.expected || ids.size !== opts.expected) problems.push(`expected ${opts.expected} unique requests, got ${requests.length} (${ids.size} unique)`);
  const lagP99 = quantile(requests.map((r) => r.sendLagMs), 0.99) ?? 0;
  if (lagP99 > (opts.maxLagMs ?? 5)) problems.push(`send lag p99 ${lagP99.toFixed(1)} ms: the generator fell behind`);
  const lost = requests.filter((r) => r.status === 0).length;
  if (lost) problems.push(`${lost} requests got no response (network error or client timeout)`);
  const internal = requests.filter((r) => r.status === 500).length;
  if (internal) problems.push(`${internal} gateway 500s`);
  if (!opts.allow429) {
    const limited = requests.filter((r) => r.status === 429).length;
    if (limited) problems.push(`${limited} gateway 429s: the key's limits should be out of reach`);
  }
  // Every attempt the gateway logged reached the mock it names, and the mocks saw nothing else.
  for (const [provider, records] of Object.entries(opts.stats)) {
    const logged = new Set(attempts.filter((a) => a.provider === provider).map((a) => a.requestId));
    const seen = new Set(Object.keys(records));
    const missing = [...logged].filter((id) => !seen.has(id)).length;
    const extra = [...seen].filter((id) => !logged.has(id) || !ids.has(id)).length;
    if (missing || extra) problems.push(`${provider}: ${missing} logged attempts missing from the mock, ${extra} unexpected mock records`);
  }
  const charged = attempts.reduce((sum, a) => sum + a.charged, 0);
  if (charged !== budget.spent) problems.push(`budget spent ${budget.spent} but attempts charged ${charged}`);
  if (budget.reserved !== 0) problems.push(`${budget.reserved} tokens still reserved after the run`);
  const totalBilled = Object.values(opts.stats).reduce((sum, s) => sum + billed(s), 0);
  if (budget.spent < totalBilled) problems.push(`the gateway charged ${budget.spent}, less than the mocks billed (${totalBilled})`);
  return problems;
}

async function readEnd(stack: Stack, keyId: string, budgets: Budgets) {
  // Settled first: a disconnected mock stops billing one chunk interval after the disconnect.
  await sleep(1500);
  const stats: Record<string, Record<string, MockRecord>> = {};
  for (const [name, url] of Object.entries(stack.mocks)) stats[name] = await getJson(`${url}/stats`);
  const attempts: AttemptRecord[] = [];
  const transitions: Transition[] = [];
  for (const url of stack.gateways) {
    attempts.push(...(await getJson<{ attempts: AttemptRecord[] }>(`${url}/debug/attempts`)).attempts);
    transitions.push(...(await getJson<{ transitions: Transition[] }>(`${url}/debug/breakers`)).transitions);
  }
  const budget = await budgets.state(keyId);
  return { stats, attempts, transitions, budget };
}

// ---------- the runs ----------

interface Ctx {
  redis: Redis;
  budgets: Budgets;
  prov: ReturnType<typeof provenance>;
}

async function freshKey(ctx: Ctx, name: string, rpm = 1_000_000, dailyTokens = 1_000_000_000) {
  return createKey(ctx.redis, { name, rpm, dailyTokens });
}

/** Steady load; the primary goes down from outageFrom to outageTo, then recovers. */
async function timeline(ctx: Ctx, opts: { seed: string; mode: Mode; outage: Outage; durationMs: number; outageFromMs: number; outageToMs: number; rate: number; kind?: string; maxLagMs?: number }) {
  const name = `${opts.seed}-${opts.outage}-${opts.mode}`;
  const kind = opts.kind ?? "timeline";
  const startAt = Date.now() + START_LEAD_MS;
  const stack = await startStack({
    logDir: join(RESULTS, "logs", kind, name),
    seed: opts.seed,
    startAt,
    mockFaults: {
      primary: { ...BACKGROUND, MOCK_OUTAGE_FROM_MS: String(opts.outageFromMs), MOCK_OUTAGE_TO_MS: String(opts.outageToMs), MOCK_OUTAGE_MODE: opts.outage },
      secondary: BACKGROUND,
    },
    gatewayEnv: { ...MODES[opts.mode] },
  });
  try {
    const { raw, key } = await freshKey(ctx, `exp-${name}`);
    if (Date.now() > startAt - 200) throw new Error("the stack took too long to start");
    const config = { ...opts, rate: opts.rate, streamShare: 0.5, background: BACKGROUND, gateway: MODES[opts.mode], startAt };
    const requests = await runLoad({ targets: stack.gateways, apiKey: raw, ratePerSecond: opts.rate, durationMs: opts.durationMs, startAt, seed: opts.seed, streamShare: 0.5 });
    const end = await readEnd(stack, key.id, ctx.budgets);
    const problems = ledgerChecks({ requests, expected: Math.floor((opts.durationMs / 1000) * opts.rate), maxLagMs: opts.maxLagMs, ...end });
    const breakerOn = opts.mode === "fallback-breaker";
    if (breakerOn && end.transitions.length === 0) problems.push("no breaker transitions with the breaker on");
    if (!breakerOn && end.transitions.length > 0) problems.push(`${end.transitions.length} breaker transitions with the breaker off`);

    const inWindow = (r: RequestResult) => r.scheduledMs >= opts.outageFromMs && r.scheduledMs < opts.outageToMs;
    const outside = requests.filter((r) => !inWindow(r) && r.scheduledMs >= 10_000);
    const inside = requests.filter(inWindow);
    const ids = new Set(inside.map((r) => r.id));
    const summary = {
      valid: problems.length === 0,
      problems,
      ...ctx.prov,
      seed: opts.seed, mode: opts.mode, outage: opts.outage,
      successOutside: rate(outside.filter((r) => r.ok).length, outside.length),
      successInside: rate(inside.filter((r) => r.ok).length, inside.length),
      primaryAttemptsInside: end.attempts.filter((a) => a.provider === "primary" && ids.has(a.requestId)).length,
      insideRequests: inside.length,
      transitions: end.transitions.length,
      lagP99Ms: quantile(requests.map((r) => r.sendLagMs), 0.99),
    };
    save(kind, name, { config, provenance: ctx.prov, requests, ...end }, summary);
    return summary;
  } finally {
    await stack.stop();
  }
}

/**
 * N streams start at once against a key with little budget left. Reserve-then-settle must never pass
 * the limit; check-then-charge is expected to.
 */
async function budgetConcurrency(ctx: Ctx, opts: { budgetMode: "reserve" | "check-then-charge"; trials: number; concurrent: number; limit: number; headroom: number }) {
  const name = opts.budgetMode;
  const seed = `budget-${opts.budgetMode}`;
  const stack = await startStack({
    logDir: join(RESULTS, "logs", "budget", name), seed, startAt: Date.now(),
    mockFaults: { primary: BACKGROUND, secondary: BACKGROUND },
    gatewayEnv: { ...MODES["fallback-breaker"], BUDGET_MODE: opts.budgetMode },
  });
  try {
    const trials = [];
    const day = new Date().toISOString().slice(0, 10);
    for (let t = 0; t < opts.trials; t++) {
      const { raw, key } = await freshKey(ctx, `exp-budget-${name}-${t}`, 1_000_000, opts.limit);
      const prefill = opts.limit - opts.headroom;
      await ctx.redis.set(`budget:${key.id}:${day}:spent`, String(prefill), { PX: 48 * 3600 * 1000 });
      const startAt = Date.now() + 50;
      // Every request scheduled inside the same millisecond: as concurrent as one client can make them.
      const requests = await runLoad({ targets: stack.gateways, apiKey: raw, ratePerSecond: opts.concurrent * 1000, durationMs: 1000 / 1000, startAt, seed, streamShare: 1, idPrefix: `t${t}-` });
      await sleep(1500);
      const state = await ctx.budgets.state(key.id);
      trials.push({
        trial: t, keyId: key.id, prefill, requests,
        spent: state.spent, reserved: state.reserved, overspend: Math.max(0, state.spent - opts.limit),
        admitted: requests.filter((r) => r.status === 200).length,
        succeeded: requests.filter((r) => r.ok).length,
        refused: Object.fromEntries(["budget_busy", "budget_exhausted"].map((type) => [type, requests.filter((r) => r.errorType === type).length])),
      });
    }
    const end = await readEnd(stack, "none", ctx.budgets);
    const totalBilled = Object.values(end.stats).reduce((sum, s) => sum + billed(s), 0);
    const charged = end.attempts.reduce((sum, a) => sum + a.charged, 0);
    const problems: string[] = [];
    if (charged < totalBilled) problems.push(`charged ${charged} < billed ${totalBilled}`);
    if (opts.budgetMode === "reserve" && trials.some((t) => t.overspend > 0)) problems.push("reserve-then-settle overspent");
    if (trials.some((t) => t.reserved !== 0)) problems.push("reservations left after a trial");
    const summary = {
      valid: problems.length === 0, problems, ...ctx.prov, budgetMode: opts.budgetMode,
      concurrent: opts.concurrent, limit: opts.limit, headroom: opts.headroom,
      overspend: trials.map((t) => t.overspend), admitted: trials.map((t) => t.admitted),
      maxOverspend: Math.max(...trials.map((t) => t.overspend)),
    };
    save("budget", name, { config: opts, provenance: ctx.prov, trials, ...end }, summary);
    return summary;
  } finally {
    await stack.stop();
  }
}

/**
 * Steady load against a key until its budget runs out, to count what reservation costs: requests
 * refused as "busy" that would have fitted on their actual use. No faults, so every charge is real use.
 */
async function drain(ctx: Ctx, opts: { budgetMode: "reserve" | "check-then-charge"; rate: number; durationMs: number; limit: number }) {
  const name = opts.budgetMode;
  const seed = `drain-${opts.budgetMode}`;
  const startAt = Date.now() + START_LEAD_MS;
  const stack = await startStack({
    logDir: join(RESULTS, "logs", "drain", name), seed, startAt,
    mockFaults: { primary: NO_FAULTS, secondary: NO_FAULTS },
    gatewayEnv: { ...MODES["fallback-breaker"], BUDGET_MODE: opts.budgetMode },
  });
  try {
    const { raw, key } = await freshKey(ctx, `exp-drain-${name}`, 1_000_000, opts.limit);
    const requests = await runLoad({ targets: stack.gateways, apiKey: raw, ratePerSecond: opts.rate, durationMs: opts.durationMs, startAt, seed, streamShare: 0.5 });
    const end = await readEnd(stack, key.id, ctx.budgets);
    const problems = ledgerChecks({ requests, expected: Math.floor((opts.durationMs / 1000) * opts.rate), allow429: true, ...end });
    if (opts.budgetMode === "reserve" && end.budget.spent > opts.limit) problems.push("reserve-then-settle overspent");
    const summary = {
      valid: problems.length === 0, problems, ...ctx.prov, budgetMode: opts.budgetMode, limit: opts.limit,
      spent: end.budget.spent,
      ok: requests.filter((r) => r.ok).length,
      busy: requests.filter((r) => r.errorType === "budget_busy").length,
      exhausted: requests.filter((r) => r.errorType === "budget_exhausted").length,
    };
    save("drain", name, { config: { ...opts, seed, startAt, streamShare: 0.5, mockNames: ["primary", "secondary"] }, provenance: ctx.prov, requests, ...end }, summary);
    return summary;
  } finally {
    await stack.stop();
  }
}

/** Two gateway instances, one key: the Redis bucket should hold the limit, per-instance buckets double it. */
async function limiter(ctx: Ctx, opts: { mode: "redis" | "local"; rpm: number; rate: number; durationMs: number }) {
  const name = opts.mode;
  const seed = `limiter-${opts.mode}`;
  const startAt = Date.now() + START_LEAD_MS;
  const stack = await startStack({
    logDir: join(RESULTS, "logs", "limiter", name), seed, startAt,
    mockFaults: { primary: NO_FAULTS, secondary: NO_FAULTS },
    gatewayEnv: { ...MODES["fallback-breaker"], LIMITER: opts.mode },
    instances: 2,
  });
  try {
    const { raw, key } = await freshKey(ctx, `exp-limiter-${name}`, opts.rpm);
    const requests = await runLoad({ targets: stack.gateways, apiKey: raw, ratePerSecond: opts.rate, durationMs: opts.durationMs, startAt, seed, streamShare: 0 });
    const end = await readEnd(stack, key.id, ctx.budgets);
    const problems = ledgerChecks({ requests, expected: Math.floor((opts.durationMs / 1000) * opts.rate), allow429: true, ...end });
    // After the first 10 s's burst allowance is spent, what gets through is the steady rate.
    const steady = requests.filter((r) => r.scheduledMs >= 20_000);
    const steadySeconds = (opts.durationMs - 20_000) / 1000;
    const summary = {
      valid: problems.length === 0, problems, ...ctx.prov, limiter: opts.mode, limitPerSecond: opts.rpm / 60, offeredPerSecond: opts.rate,
      admittedTotal: requests.filter((r) => r.status === 200).length,
      steadyAdmittedPerSecond: Math.round((steady.filter((r) => r.status === 200).length / steadySeconds) * 10) / 10,
    };
    save("limiter", name, { config: { ...opts, seed, startAt }, provenance: ctx.prov, requests, ...end }, summary);
    return summary;
  } finally {
    await stack.stop();
  }
}

/** Redis's command counts. They include every command a Lua script runs, so round trips are counted
 * separately: the commands a client sends itself (scripts by EVALSHA or EVAL, the key lookup by HGETALL). */
function commandStats(info: string): { all: number; roundTrips: number } {
  const calls = Object.fromEntries([...info.matchAll(/^cmdstat_([^:]+):calls=(\d+)/gm)].map((m) => [m[1]!, Number(m[2])]));
  const all = Object.values(calls).reduce((sum, n) => sum + n, 0);
  return { all, roundTrips: (calls.evalsha ?? 0) + (calls.eval ?? 0) + (calls.hgetall ?? 0) };
}

/**
 * The same requests straight to the mock and through the gateway, on loopback. The mock's timing is a
 * function of the request id, so each pair differs only by what the gateway adds.
 */
async function overhead(ctx: Ctx, opts: { count: number; rate: number }) {
  const seed = "overhead";
  const stack = await startStack({
    logDir: join(RESULTS, "logs", "overhead", "run"), seed, startAt: Date.now(),
    mockFaults: { primary: NO_FAULTS },
    gatewayEnv: { ...MODES["no-fallback"], ALIASES: "fast=primary", PROVIDERS: `primary=http://127.0.0.1:${MOCK_PORTS.primary}/v1/messages` },
  });
  try {
    const { raw, key } = await freshKey(ctx, "exp-overhead");
    const durationMs = (opts.count / opts.rate) * 1000;
    const passes: Record<string, RequestResult[]> = {};
    let redisCommands = 0;
    let redisRoundTrips = 0;
    let gatewayRequests = 0;
    // Alternated, so drift on the machine doesn't line up with one path.
    for (const [label, via, stream] of [["direct-json", "mock", 0], ["gateway-json", "gateway", 0], ["gateway-stream", "gateway", 1], ["direct-stream", "mock", 1]] as const) {
      const before = commandStats(await ctx.redis.info("commandstats"));
      passes[label] = await runLoad({
        targets: [via === "mock" ? stack.mocks.primary! : stack.gateways[0]!],
        apiKey: via === "gateway" ? raw : undefined,
        ratePerSecond: opts.rate, durationMs, startAt: Date.now() + 500, seed, streamShare: stream, idPrefix: stream ? "s" : "j",
      });
      if (via === "gateway") {
        const after = commandStats(await ctx.redis.info("commandstats"));
        redisCommands += after.all - before.all - 1; // minus the INFO itself
        redisRoundTrips += after.roundTrips - before.roundTrips;
        gatewayRequests += opts.count;
      }
    }
    const pair = (a: string, b: string, field: "totalMs" | "ttftMs") => {
      const direct = new Map(passes[a]!.map((r) => [r.id, r]));
      return passes[b]!.flatMap((r) => {
        const d = direct.get(r.id);
        return d && r.ok && d.ok && r[field] !== null && d[field] !== null ? [r[field]! - d[field]!] : [];
      });
    };
    // One Redis round trip from this machine, for scale: Docker's port forwarding is part of it.
    const pings: number[] = [];
    for (let n = 0; n < 200; n++) {
      const t0 = performance.now();
      await ctx.redis.ping();
      pings.push(performance.now() - t0);
    }
    const json = pair("direct-json", "gateway-json", "totalMs");
    const ttft = pair("direct-stream", "gateway-stream", "ttftMs");
    const problems: string[] = [];
    for (const [label, rs] of Object.entries(passes)) if (rs.some((r) => !r.ok)) problems.push(`${label}: ${rs.filter((r) => !r.ok).length} failed`);
    const summary = {
      valid: problems.length === 0, problems, ...ctx.prov,
      addedJsonP50Ms: quantile(json, 0.5), addedJsonP95Ms: quantile(json, 0.95),
      addedTtftP50Ms: quantile(ttft, 0.5), addedTtftP95Ms: quantile(ttft, 0.95),
      redisRoundTripsPerRequest: Math.round((redisRoundTrips / gatewayRequests) * 100) / 100,
      redisCommandsPerRequest: Math.round((redisCommands / gatewayRequests) * 100) / 100,
      redisPingP50Ms: quantile(pings, 0.5), redisPingP95Ms: quantile(pings, 0.95),
      pairs: json.length + ttft.length,
    };
    void key;
    save("overhead", "run", { config: { ...opts, seed }, provenance: ctx.prov, passes }, summary);
    return summary;
  } finally {
    await stack.stop();
  }
}

/**
 * A workload where a share of requests repeat an earlier prompt, deterministic and non-streamed, with the
 * cache on and off. Hits, tokens the providers billed, and latency for hits and misses.
 */
async function cacheSavings(ctx: Ctx, opts: { cache: "on" | "off"; rate: number; durationMs: number; repeatShare: number }) {
  const name = `cache-${opts.cache}`;
  const seed = "cache";
  const count = Math.floor((opts.durationMs / 1000) * opts.rate);
  // Request i repeats an earlier request's prompt with probability repeatShare; source[i] is the request
  // whose prompt it carries.
  const u = (i: number, salt: string) => createHash("sha256").update(`${seed}|${i}|${salt}`).digest().readUInt32BE(0) / 2 ** 32;
  const source: number[] = [];
  for (let i = 0; i < count; i++) source.push(i > 0 && u(i, "repeat") < opts.repeatShare ? source[Math.floor(u(i, "which") * i)]! : i);
  const startAt = Date.now() + START_LEAD_MS;
  const stack = await startStack({
    logDir: join(RESULTS, "logs", "cache", name), seed, startAt,
    mockFaults: { primary: NO_FAULTS, secondary: NO_FAULTS },
    gatewayEnv: { ...MODES["fallback-breaker"], CACHE: opts.cache },
  });
  try {
    const { raw, key } = await freshKey(ctx, `exp-${name}`);
    const requests = await runLoad({
      targets: stack.gateways, apiKey: raw, ratePerSecond: opts.rate, durationMs: opts.durationMs, startAt, seed,
      streamShare: 0, temperature: 0, prompt: (i) => `Question ${source[i]}: summarise the ledger for batch ${source[i]! % 97}.`,
    });
    const end = await readEnd(stack, key.id, ctx.budgets);
    const problems = ledgerChecks({ requests, expected: count, ...end });
    // A repeat sent before the first request with its prompt had finished can't hit: nothing coalesces
    // identical requests in flight.
    const firstDone = new Map<number, number>();
    for (const r of requests) if (!firstDone.has(source[r.i]!)) firstDone.set(source[r.i]!, r.scheduledMs + r.totalMs);
    const repeats = requests.filter((r) => source[r.i] !== r.i);
    const hits = requests.filter((r) => r.cache === "hit");
    const misses = requests.filter((r) => r.cache === "miss");
    const summary = {
      valid: problems.length === 0, problems, ...ctx.prov, cache: opts.cache, repeatShare: opts.repeatShare,
      requests: count, repeats: repeats.length, hits: hits.length,
      repeatsInFlight: repeats.filter((r) => r.scheduledMs < firstDone.get(source[r.i]!)!).length,
      tokensBilled: Object.values(end.stats).reduce((sum, st) => sum + billed(st), 0),
      spent: end.budget.spent,
      hitP50Ms: quantile(hits.map((r) => r.totalMs), 0.5), missP50Ms: quantile(misses.map((r) => r.totalMs), 0.5),
      allP50Ms: quantile(requests.map((r) => r.totalMs), 0.5),
    };
    save("cache", name, { config: { ...opts, seed, startAt, source }, provenance: ctx.prov, requests, ...end }, summary);
    return summary;
  } finally {
    await stack.stop();
  }
}

// ---------- the batches ----------

const SEEDS = ["seed-1", "seed-2", "seed-3"];
const FULL = { durationMs: 90_000, outageFromMs: 30_000, outageToMs: 60_000, rate: 20 };
const DRY = { durationMs: 20_000, outageFromMs: 5_000, outageToMs: 12_000, rate: 20 };

/** One retry for a run that couldn't start; a second failure is recorded and the batch goes on. */
async function withRetry(name: string, run: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await run();
      return;
    } catch (error) {
      console.error(`${name}: attempt ${attempt} failed: ${(error as Error).message}`);
      if (attempt === 2) appendFileSync(join(RESULTS, "index.jsonl"), JSON.stringify({ name, valid: false, problems: [`didn't run: ${(error as Error).message}`] }) + "\n");
    }
  }
}

async function timelines(ctx: Ctx, shape: typeof FULL, seeds: string[], kind: string) {
  // Interleaved: every combination with one seed, then the next seed, so drift doesn't line up with a mode.
  for (const seed of seeds) {
    for (const outage of ["fast", "hang"] as const) {
      for (const mode of Object.keys(MODES) as Mode[]) {
        await withRetry(`${kind}/${seed}-${outage}-${mode}`, () => timeline(ctx, { seed, mode, outage, ...shape, kind }));
      }
    }
  }
}

const others = {
  budget: async (ctx: Ctx) => {
    for (const budgetMode of ["reserve", "check-then-charge"] as const) {
      await budgetConcurrency(ctx, { budgetMode, trials: 10, concurrent: 20, limit: 10_000, headroom: 600 });
    }
  },
  drain: async (ctx: Ctx) => {
    for (const budgetMode of ["reserve", "check-then-charge"] as const) {
      await drain(ctx, { budgetMode, rate: 10, durationMs: 40_000, limit: 20_000 });
    }
  },
  limiter: async (ctx: Ctx) => {
    for (const mode of ["redis", "local"] as const) await limiter(ctx, { mode, rpm: 600, rate: 40, durationMs: 40_000 });
  },
  cache: async (ctx: Ctx) => {
    for (const cache of ["on", "off"] as const) await cacheSavings(ctx, { cache, rate: 10, durationMs: 60_000, repeatShare: 0.5 });
  },
  overhead: async (ctx: Ctx) => void (await overhead(ctx, { count: 300, rate: 10 })),
};

async function main() {
  const command = args.find((a) => !a.startsWith("--")) ?? "dry";
  const prov = provenance();
  const redis = createClient({ url: REDIS_URL });
  await redis.connect();
  const ctx: Ctx = { redis, budgets: new Budgets(redis), prov };
  try {
    if (command === "dry") await timelines(ctx, DRY, ["dry"], "dry");
    else if (command === "timeline") await timelines(ctx, FULL, SEEDS, "timeline");
    else if (command === "smoke") {
      const summary = await timeline(ctx, { seed: "smoke", mode: "fallback-breaker", outage: "hang", ...DRY, kind: "smoke", maxLagMs: 25 });
      const failures = [...summary.problems];
      if ((summary.successInside ?? 0) < 0.8) failures.push(`success inside the outage ${summary.successInside}, expected at least 0.8`);
      if (summary.primaryAttemptsInside >= summary.insideRequests / 2) failures.push("the breaker didn't keep traffic off the dead primary");
      if (failures.length) {
        console.error("smoke run failed:\n" + failures.join("\n"));
        process.exitCode = 1;
      }
    } else if (command === "batch") {
      await timelines(ctx, FULL, SEEDS, "timeline");
      for (const [kind, run] of Object.entries(others)) await withRetry(kind, () => run(ctx));
    } else if (command in others) {
      await others[command as keyof typeof others](ctx);
    } else {
      throw new Error(`unknown command ${command}`);
    }
  } finally {
    await redis.close();
  }
}

await main();
