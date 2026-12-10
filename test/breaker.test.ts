import { describe, expect, it } from "vitest";
import { Breakers } from "../src/breaker.ts";

function clocked() {
  let t = 0;
  const breakers = new Breakers(3, 1000, () => t);
  return { breaker: breakers.for("p"), breakers, advance: (ms: number) => (t += ms) };
}

describe("the circuit breaker", () => {
  it("opens after the threshold of consecutive failures, not before", () => {
    const { breaker } = clocked();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.tryAcquire()).toBe(true);
    breaker.recordFailure();
    expect(breaker.current).toBe("open");
    expect(breaker.tryAcquire()).toBe(false);
  });

  it("forgets failures after a success", () => {
    const { breaker } = clocked();
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordSuccess();
    breaker.recordFailure();
    expect(breaker.current).toBe("closed");
  });

  it("lets exactly one probe through when the open period ends; the rest skip", () => {
    const { breaker, advance } = clocked();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(1000);
    expect(breaker.tryAcquire()).toBe(true); // the probe
    expect(breaker.tryAcquire()).toBe(false); // arrives while it's in flight
    expect(breaker.current).toBe("half_open");
  });

  it("closes on a good probe and reopens on a bad one", () => {
    const { breaker, breakers, advance } = clocked();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(1000);
    breaker.tryAcquire();
    breaker.recordFailure();
    expect(breaker.current).toBe("open");
    advance(1000);
    breaker.tryAcquire();
    breaker.recordSuccess();
    expect(breakers.transitions.map((t) => [t.to, t.at])).toEqual([["open", 0], ["half_open", 1000], ["open", 1000], ["half_open", 2000], ["closed", 2000]]);
  });

  it("frees the probe slot when the probe's client goes away, without counting it", () => {
    const { breaker, advance } = clocked();
    for (let i = 0; i < 3; i++) breaker.recordFailure();
    advance(1000);
    breaker.tryAcquire();
    breaker.release();
    expect(breaker.current).toBe("half_open");
    expect(breaker.tryAcquire()).toBe(true);
  });
});
