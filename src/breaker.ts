// A circuit breaker per provider, per gateway instance.
//
// Closed: requests go through, and consecutive failures are counted. After `failures` in a row it opens:
// requests skip the provider for `openMs`. Then exactly one half-open probe is let through; requests
// arriving while it's in flight skip to the fallback. The probe's first token closes the breaker (the
// router reports it then, not at the end of a possibly slow stream); its failure opens it for another
// `openMs`. Shared state in Redis would make every instance trip together, at the cost of a
// Redis round trip on every attempt and a shared point of failure; per instance, each trips a little
// later and keeps working if Redis is slow.
//
// Every attempt holds a ticket stamped with the breaker's generation, which changes on every state
// change. An outcome from an older generation is ignored: a slow request that started while the breaker
// was closed and succeeds after it opened must not close it again without a probe, and a stale failure
// or disconnect mustn't reopen it or free the probe's slot.

export type BreakerState = "closed" | "open" | "half_open";

export interface Transition {
  provider: string;
  from: BreakerState;
  to: BreakerState;
  at: number;
}

export interface Ticket {
  generation: number;
  probe: boolean;
}

export class CircuitBreaker {
  readonly provider: string;
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;
  private readonly onTransition: (t: Transition) => void;
  private state: BreakerState = "closed";
  private generation = 0;
  private consecutiveFailures = 0;
  private openedAt = 0;
  private probeInFlight = false;

  constructor(provider: string, threshold: number, openMs: number, now: () => number, onTransition: (t: Transition) => void) {
    this.provider = provider;
    this.threshold = threshold;
    this.openMs = openMs;
    this.now = now;
    this.onTransition = onTransition;
  }

  get current(): BreakerState {
    return this.state;
  }

  private move(to: BreakerState): void {
    if (to === this.state) return;
    this.onTransition({ provider: this.provider, from: this.state, to, at: this.now() });
    this.state = to;
    this.generation++;
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    if (to === "open") this.openedAt = this.now();
  }

  private stale(ticket: Ticket): boolean {
    return ticket.generation !== this.generation;
  }

  /** A ticket if this request may try the provider (the probe, when half-open), or null if it must skip. */
  tryAcquire(): Ticket | null {
    if (this.state === "open" && this.now() - this.openedAt >= this.openMs) this.move("half_open");
    if (this.state === "closed") return { generation: this.generation, probe: false };
    if (this.state === "half_open" && !this.probeInFlight) {
      this.probeInFlight = true;
      return { generation: this.generation, probe: true };
    }
    return null;
  }

  recordSuccess(ticket: Ticket): void {
    if (this.stale(ticket)) return;
    if (this.state === "half_open") this.move("closed");
    else this.consecutiveFailures = 0;
  }

  recordFailure(ticket: Ticket): void {
    if (this.stale(ticket)) return;
    if (this.state === "half_open") this.move("open");
    else if (++this.consecutiveFailures >= this.threshold) this.move("open");
  }

  /** An attempt that ended without saying anything about the provider (the client went away). */
  release(ticket: Ticket): void {
    if (!this.stale(ticket) && ticket.probe) this.probeInFlight = false;
  }
}

export class Breakers {
  private readonly breakers = new Map<string, CircuitBreaker>();
  readonly transitions: Transition[] = [];
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;

  constructor(threshold: number, openMs: number, now: () => number = Date.now) {
    this.threshold = threshold;
    this.openMs = openMs;
    this.now = now;
  }

  for(provider: string): CircuitBreaker {
    let breaker = this.breakers.get(provider);
    if (!breaker) {
      breaker = new CircuitBreaker(provider, this.threshold, this.openMs, this.now, (t) => this.transitions.push(t));
      this.breakers.set(provider, breaker);
    }
    return breaker;
  }
}
