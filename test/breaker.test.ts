import { describe, expect, it } from "vitest";
import { Breakers, type Ticket } from "../src/breaker.ts";

function clocked() {
  let t = 0;
  const breakers = new Breakers(3, 1000, () => t);
  return { breaker: breakers.for("p"), breakers, advance: (ms: number) => (t += ms) };
}

describe("the circuit breaker", () => {
  it("opens after the threshold of consecutive failures, not before", () => {
    const { breaker } = clocked();
    for (let i = 0; i < 2; i++) breaker.recordFailure(breaker.tryAcquire()!);
    expect(breaker.tryAcquire()).not.toBeNull();
    breaker.recordFailure(breaker.tryAcquire()!);
    expect(breaker.current).toBe("open");
    expect(breaker.tryAcquire()).toBeNull();
  });

  it("forgets failures after a success", () => {
    const { breaker } = clocked();
    for (let i = 0; i < 2; i++) breaker.recordFailure(breaker.tryAcquire()!);
    breaker.recordSuccess(breaker.tryAcquire()!);
    breaker.recordFailure(breaker.tryAcquire()!);
    expect(breaker.current).toBe("closed");
  });

  it("lets exactly one probe through when the open period ends; the rest skip", () => {
    const { breaker, advance } = clocked();
    for (let i = 0; i < 3; i++) breaker.recordFailure(breaker.tryAcquire()!);
    advance(1000);
    expect(breaker.tryAcquire()?.probe).toBe(true);
    expect(breaker.tryAcquire()).toBeNull();
    expect(breaker.current).toBe("half_open");
  });

  it("closes on a good probe and reopens on a bad one", () => {
    const { breaker, breakers, advance } = clocked();
    for (let i = 0; i < 3; i++) breaker.recordFailure(breaker.tryAcquire()!);
    advance(1000);
    breaker.recordFailure(breaker.tryAcquire()!);
    expect(breaker.current).toBe("open");
    advance(1000);
    breaker.recordSuccess(breaker.tryAcquire()!);
    expect(breakers.transitions.map((t) => [t.to, t.at])).toEqual([["open", 0], ["half_open", 1000], ["open", 1000], ["half_open", 2000], ["closed", 2000]]);
  });

  it("ignores a slow request's late success after it opened: no closing without a probe", () => {
    const { breaker } = clocked();
    const slow: Ticket = breaker.tryAcquire()!; // started while closed
    for (let i = 0; i < 3; i++) breaker.recordFailure(breaker.tryAcquire()!);
    expect(breaker.current).toBe("open");
    breaker.recordSuccess(slow);
    expect(breaker.current).toBe("open");
  });

  it("ignores a stale failure while half-open, and a stale release can't free the probe's slot", () => {
    const { breaker, advance } = clocked();
    const old: Ticket = breaker.tryAcquire()!;
    for (let i = 0; i < 3; i++) breaker.recordFailure(breaker.tryAcquire()!);
    advance(1000);
    const probe = breaker.tryAcquire()!;
    breaker.recordFailure(old);
    breaker.release(old);
    expect(breaker.current).toBe("half_open");
    expect(breaker.tryAcquire()).toBeNull(); // the probe still holds the slot
    breaker.recordSuccess(probe);
    expect(breaker.current).toBe("closed");
  });

  it("frees the probe slot when the probe's own client goes away, without counting it", () => {
    const { breaker, advance } = clocked();
    for (let i = 0; i < 3; i++) breaker.recordFailure(breaker.tryAcquire()!);
    advance(1000);
    breaker.release(breaker.tryAcquire()!);
    expect(breaker.current).toBe("half_open");
    expect(breaker.tryAcquire()?.probe).toBe(true);
  });
});
