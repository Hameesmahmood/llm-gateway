// Per-key token budgets, per UTC day, that hold under concurrency.
//
// Reserve, then settle. Before a call, the most it could cost (input estimate plus max_tokens) is set
// aside in one atomic step, and refused if it doesn't fit. After the call, the tokens actually used are
// charged and the rest of the reservation is released. A stream's length isn't known up front, so
// checking the balance and charging afterwards is a race: concurrent requests all see the same balance
// and all go through.
//
// Reservations live in a sorted set scored by expiry, with their amounts in a hash. Every script first
// releases the expired ones, so a gateway that dies between reserving and settling leaks a reservation
// only until it expires: no scanning, and it stays atomic. Settle is idempotent, and it uses the day the
// reservation was made, so a request that crosses midnight stays on one day's budget.
//
// CheckThenCharge is the racy version, kept for the switched-off experiment.
import { LUA_NOW_MS, type Redis, runScript } from "./redis.ts";

const DAY_KEY_TTL_MS = 48 * 3600 * 1000;

export interface Reservation {
  keyId: string;
  day: string;
  id: string;
  amount: number;
}

export type Settlement = "settled" | "already_settled" | "expired";

/**
 * Why a reservation was refused. Each needs a different answer:
 * exhausted: today's spending leaves no room; retry after midnight.
 * busy: it would fit once in-flight reservations settle; retry shortly. (These are the false refusals
 *   reservation causes, and they're measured.)
 * too_large: the request alone needs more than the whole daily budget; it can never fit (a 400).
 */
export type Refusal = "exhausted" | "busy" | "too_large";

export type ReserveResult = { ok: true; reservation: Reservation } | { ok: false; reason: Refusal };

export interface BudgetState {
  spent: number;
  reserved: number;
}

function utcDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Seconds until the next UTC midnight, when every daily budget resets: the Retry-After for a refusal. */
export function secondsUntilReset(now: Date = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.ceil((next - now.getTime()) / 1000);
}

function keys(keyId: string, day: string): string[] {
  const base = `budget:${keyId}:${day}`;
  return [`${base}:spent`, `${base}:resv`, `${base}:amt`, `${base}:reserved`, `${base}:done`];
}

// Releases expired reservations. KEYS: spent, resv (zset), amt (hash), reserved, done.
const RELEASE_EXPIRED = `
${LUA_NOW_MS}
local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
for _, rid in ipairs(expired) do
  redis.call('DECRBY', KEYS[4], tonumber(redis.call('HGET', KEYS[3], rid)) or 0)
  redis.call('HDEL', KEYS[3], rid)
end
if #expired > 0 then redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now) end
`;

const TOUCH = `for i = 1, 5 do redis.call('PEXPIRE', KEYS[i], ${DAY_KEY_TTL_MS}) end`;

// ARGV: limit, amount, reservation id, ttl in ms.
// Returns {1, spent, reserved} when reserved, or {0, reason} with reason 1 exhausted, 2 busy, 3 too large.
const RESERVE = `
${RELEASE_EXPIRED}
local limit, amount, rid, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4])
local spent = tonumber(redis.call('GET', KEYS[1])) or 0
local reserved = tonumber(redis.call('GET', KEYS[4])) or 0
if amount > limit then return {0, 3} end
if spent + amount > limit then return {0, 1} end
if spent + reserved + amount > limit then return {0, 2} end
redis.call('ZADD', KEYS[2], now + ttl, rid)
redis.call('HSET', KEYS[3], rid, amount)
redis.call('INCRBY', KEYS[4], amount)
redis.call('SET', KEYS[1], spent, 'KEEPTTL')
${TOUCH}
return {1, spent, reserved + amount}
`;

// ARGV: reservation id, tokens actually used. Returns {1 settled | 2 already settled | 3 expired}.
const SETTLE = `
${RELEASE_EXPIRED}
local rid, used = ARGV[1], tonumber(ARGV[2])
if redis.call('SISMEMBER', KEYS[5], rid) == 1 then return {2} end
local amount = tonumber(redis.call('HGET', KEYS[3], rid))
local outcome = 3
if amount then
  redis.call('ZREM', KEYS[2], rid)
  redis.call('HDEL', KEYS[3], rid)
  redis.call('DECRBY', KEYS[4], amount)
  outcome = 1
end
redis.call('INCRBY', KEYS[1], used)
redis.call('SADD', KEYS[5], rid)
${TOUCH}
return {outcome}
`;

const STATE = `
${RELEASE_EXPIRED}
return {tonumber(redis.call('GET', KEYS[1])) or 0, tonumber(redis.call('GET', KEYS[4])) or 0}
`;

export class Budgets {
  private readonly redis: Redis;
  private readonly today: () => string;

  constructor(redis: Redis, today: () => string = () => utcDay()) {
    this.redis = redis;
    this.today = today;
  }

  /** Sets `amount` tokens aside for one call, or says why it can't. */
  async reserve(keyId: string, limit: number, amount: number, ttlMs: number, id: string): Promise<ReserveResult> {
    const day = this.today();
    const [ok, reason] = (await runScript(this.redis, RESERVE, keys(keyId, day), [limit, amount, id, ttlMs])) as number[];
    if (ok === 1) return { ok: true, reservation: { keyId, day, id, amount } };
    return { ok: false, reason: reason === 3 ? "too_large" : reason === 1 ? "exhausted" : "busy" };
  }

  /** Charges what the call used and releases the rest. Safe to call twice: the second does nothing. */
  async settle(reservation: Reservation, used: number): Promise<Settlement> {
    const [outcome] = (await runScript(this.redis, SETTLE, keys(reservation.keyId, reservation.day), [
      reservation.id,
      used,
    ])) as number[];
    return outcome === 1 ? "settled" : outcome === 2 ? "already_settled" : "expired";
  }

  async state(keyId: string, day: string = this.today()): Promise<BudgetState> {
    const [spent, reserved] = (await runScript(this.redis, STATE, keys(keyId, day), [])) as number[];
    return { spent: spent ?? 0, reserved: reserved ?? 0 };
  }
}

/** The racy version: read the balance, decide, and charge later. Only for the switched-off experiment. */
export class CheckThenCharge {
  private readonly redis: Redis;
  private readonly today: () => string;

  constructor(redis: Redis, today: () => string = () => utcDay()) {
    this.redis = redis;
    this.today = today;
  }

  async check(keyId: string, limit: number, amount: number): Promise<boolean> {
    const spent = Number((await this.redis.get(`${keys(keyId, this.today())[0]}`)) ?? 0);
    return spent + amount <= limit;
  }

  async charge(keyId: string, used: number): Promise<void> {
    await this.redis.incrBy(keys(keyId, this.today())[0]!, used);
  }
}
