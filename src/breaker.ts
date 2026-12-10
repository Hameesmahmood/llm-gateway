// A circuit breaker per provider, per gateway instance.
//
// Closed: requests go through, and consecutive failures are counted. After `failures` in a row it opens:
// requests skip the provider for `openMs`. Then exactly one half-open probe is let through; requests
// arriving while it's in flight skip to the fallback. The probe's result closes the breaker or opens it
// for another `openMs`. Shared state in Redis would make every instance trip together, at the cost of a
// Redis round trip on every attempt and a shared point of failure; per instance, each trips a little
// later and keeps working if Redis is slow.

export type BreakerState = "closed" | "open" | "half_open";

export interface Transition {
  provider: string;
  from: BreakerState;
  to: BreakerState;
  at: number;
}

export class CircuitBreaker {
  readonly provider: string;
  private readonly threshold: number;
  private readonly openMs: number;
  private readonly now: () => number;
  private readonly onTransition: (t: Transition) => void;
  private state: BreakerState = "closed";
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
  }

  /** Whether this request may try the provider. A true from an open breaker makes it the probe. */
  tryAcquire(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open" && this.now() - this.openedAt >= this.openMs) this.move("half_open");
    if (this.state === "half_open" && !this.probeInFlight) {
      this.probeInFlight = true;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.move("closed");
  }

  recordFailure(): void {
    if (this.state === "half_open") {
      this.probeInFlight = false;
      this.openedAt = this.now();
      this.move("open");
      return;
    }
    this.consecutiveFailures++;
    if (this.state === "closed" && this.consecutiveFailures >= this.threshold) {
      this.openedAt = this.now();
      this.move("open");
    }
  }

  /** An attempt that ended without saying anything about the provider (the client went away). */
  release(): void {
    this.probeInFlight = false;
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
