# Results

Every figure here comes from `results/summary.json`, which `node tools/analyze.ts` builds from the raw
runs in `results/`. The runs were made on Friday 11 December 2026, on one MacBook (Intel, macOS 12),
against mock providers over loopback, with Redis 8 in Docker. Every run records the commit it ran
from; all of them are `ca769e1` except where a section says otherwise.

## How the runs were made

- **Open-model load.** Request *i* is sent at start + *i* / rate, whether or not earlier requests have
  finished, so a slow gateway can't slow the load down and hide its own latency.
- **Paired faults.** Each mock decides a request's fault from a hash of the run's seed, its own name and
  the request's id, and places the outage by the request's scheduled send time. Every mode faces the
  same faults on the same requests, so the modes are compared pair by pair.
- **The timeline runs:** 90 seconds at 20 requests a second, half of them streamed. Both providers
  carry background faults on every request (2% errors, 1% 429s, 2% hangs, 3% streams that break
  after the first chunk, 5% slow generation). The primary is down from 30 to 60 seconds: in a **fast**
  outage it answers 503 at once; in a **hanging** outage it accepts requests and never answers. Three
  modes (no fallback; fallback; fallback and the circuit breaker) × two outages × three seeds, run
  interleaved by seed. The first 10 seconds are warm-up and aren't counted.
- **Every run is checked before it counts:** every scheduled request answered exactly once; no gateway
  429s or 500s; breaker transitions present only with the breaker on; every attempt the gateway logged
  found at the mock it names, and nothing else there; the budget's spend equal to the attempts'
  charges and at least what the mocks billed; and the generator's send lag under 5 ms at p99. 28 of
  the 36 recorded runs pass. The 8 that don't are drain runs (below).
- **Fresh everything per run:** new mock processes, a new gateway, a new API key, and the cache off
  except in the cache run.

## Outages: fallback and the circuit breaker

### A hanging primary (the chart in the README)

Success, and latency for the requests that succeeded, pooled over three seeds. Streams are timed to
their first token; for non-streamed requests the column is the share that took over 2 seconds (a
healthy answer takes at most about 1.85).

| Mode | Phase | Success | Stream first token, p50 / p95 | Non-streamed over 2 s |
| --- | --- | --- | --- | --- |
| No fallback | before (10 to 30 s) | 89.8% | 181 / 252 ms | 1.1% |
| | outage | 0% | none | none |
| | after (67 to 90 s) | 91.4% | 172 / 248 ms | 0.8% |
| Fallback | before | 97.7% | 181 / 255 ms | 4.5% |
| | outage, first 2 s | 91.7% | 1,169 / 1,257 ms | 38% |
| | outage, rest | 89.3% | 1,174 / 1,253 ms | 29.5% |
| | after, first 7 s | 96.9% | 183 / 255 ms | 7.5% |
| Fallback and breaker | before | 97.7% | 182 / 255 ms | 4.5% |
| | outage, first 2 s | 91.7% | 1,128 / 1,254 ms | 28% |
| | outage, rest | 89.4% | 170 / 252 ms | 1.7% |
| | after, first 7 s | 95.7% | 169 / 254 ms | 4.7% |

- **Fallback keeps requests succeeding; the breaker gives back the time.** Without the breaker every
  request in the outage waits out the 1-second first-token timeout before it falls back. With it, the
  breaker opens 1.25 seconds into the outage (in all three seeds) and requests go straight to the
  secondary at normal latency.
- **Success inside the outage is 89%, not 100%:** the secondary's own background faults have no
  provider behind them.
- **30 requests reached the dead primary in each breaker run, against 600 without it:** the 26 sent
  before the trip, each paying the timeout, and 4 half-open probes, one every 6 seconds (5 seconds
  open, then the probe's own 1-second timeout).
- **After the outage,** the primary gets traffic again only at the next successful probe: 0.7, 0.7
  and 5.7 seconds after the outage ended. In the third seed the first probe after the outage drew one
  of the primary's background errors, and the breaker stayed open another 5 seconds. Until it closes,
  requests go to the secondary alone, which is why success just after the outage is a point lower
  with the breaker (95.7% against 96.9%).

### A fast-failing primary (503s)

| Mode | Outage success | Stream first token in the outage, p50 / p95 | Primary attempts in the outage |
| --- | --- | --- | --- |
| No fallback | 0% | none | 600 per run |
| Fallback | 91.7% then 89.4% | 174 / 252 ms | 600 per run |
| Fallback and breaker | 91.7% then 89.4% | 171 / 251 ms | 26, 31, 26 (21 or 26 before the trip, then a probe every 5 s) |

Against fast failures the breaker changes nothing a client sees: a failed attempt costs milliseconds.
What it saves is load on the struggling provider, 26 to 31 requests in 30 seconds instead of 600. The
gap between the two outage modes is the result: **against fast failures the breaker saves the
provider; against hangs it saves the clients' time.**

### Predicted and measured

The first predictions are in the plan as they were written. A dry run on Friday revised some of them,
and the revisions were committed before the full runs.

| | First guess | Revised before the runs | Measured |
| --- | --- | --- | --- |
| Requests to the dead primary before the trip, hanging | about 5 | about 25 | 26 (then 4 probes) |
| Same, fast | about 5 | 10 to 20 | 21 to 26 (then 5 probes) |
| Probe interval, hanging | 5 s | 6 s | 6.05 s |
| Success inside the outage, with fallback | stays high | about 0.9 | 0.89 |
| Success outside the outage, no fallback | | about 0.86 | 0.90 |

**Why the trip takes longer than the threshold of 5.** The breaker counts consecutive failures as
attempts end. Requests sent just before the outage keep finishing successfully for about a second,
and each one resets the count. Against a hang, every request sent during the first second of timeout
reaches the primary before any failure is counted. A failure-rate window would trip sooner; this is
what consecutive counting costs under concurrency, measured, not fixed.

**One change came out of the dry run.** A half-open probe used to be decided when its request ended.
In the dry run the probe after a hanging outage was a slow stream that ran for 14 seconds, and every
request skipped the recovered primary until it finished. The probe is now decided at its first token:
the provider is answering, which is what the probe asks.

## What fallback can't rescue

**A stream that breaks after its first byte.** Once a streaming client has part of one provider's
answer, there's nothing to fall back to: the gateway ends the stream with an `error` event. Outside
the outage, 39 to 42 streams per three runs ended that way in every mode, fallback or not. The same
upstream fault on a non-streamed request is rescued, because nothing has reached the client yet: with
fallback, before the outage, 98.3% of non-streamed requests succeeded against 97.0% of streams.

## Spend: waste, and the price of never undercounting

- **What fallback wastes is small.** Tokens the mocks generated for attempts the gateway abandoned were
  1.8% to 2.8% of everything they billed in every run. Fallback adds 0.1 to 0.4 points of that over no
  fallback, in either outage mode. Waste doesn't rise with hangs: a hung request never starts
  generating, so the mock bills it nothing.
- **An abandoned attempt is charged its full reservation** (input estimate plus `max_tokens`), because
  the gateway can't see what the provider billed. Against the mocks' own records, that overcharged
  15,000 to 36,000 tokens per run when the primary failed fast, and 178,000 to 199,000 per run when it
  hung without a breaker (600 hung attempts × about 272 tokens each). The breaker cuts that to 36,000
  to 44,000.
- **The undercount that charging guards against didn't happen here.** A cheaper rule (the text
  received so far plus the input estimate) would have undercounted none of the 47 to 111 billed
  abandoned attempts per run. That's because one token per four characters overestimates this mock's
  tokens (each is a word of about seven characters), not because the cheaper rule is safe. Against a
  real provider's tokenizer it may undercount; these runs can't say.

## Budgets under concurrency

Twenty streaming requests at once, against a key with 600 tokens left of 10,000. Each request
reserves its input estimate plus `max_tokens` (about 272 tokens). Ten trials each, with fallback, the
breaker and background faults on.

| Budget | Admitted, per trial | Spent beyond the limit, per trial |
| --- | --- | --- |
| Reserve, then settle | 2 of 20, every trial | 0 in all 10 |
| Check, then charge | 18 to 20 of 20 | 1,559 to 2,578 tokens (16% to 26% of the limit) |

Checking the balance and charging afterwards is a race: every request reads the same balance, passes,
and is charged later. Reserving in one atomic step (a Lua script in Redis) can't overspend.

## What reservation costs

Reserving `max_tokens` up front refuses requests that would have fitted on their actual use. A steady
10 requests a second against a key with 20,000 tokens a day, until it ran out, no faults:

| Budget | Spent | Succeeded | Refused as busy | of which would have fitted | Refused as exhausted |
| --- | --- | --- | --- | --- | --- |
| Reserve, then settle | 19,798 to 19,811 | 160 to 161 | 27 | 27 | 212 to 213 |
| Check, then charge | 20,658 (3.3% over) | 169 | 0 | | 231 |

All 27 busy refusals came as the budget ran out, and every one would have fitted: what was spent, plus
what the requests in flight went on to use, plus the refused request's own use (the mock's plan for a
request is a function of its seed and id, so its use is known without running it), stayed under the
limit. Before that point there were none. The workload asks for `max_tokens` 256 and gets 20 to 200
tokens back, so reservations overstate use by 1.3 to 13 times; refusals scale with that.

**These runs fail the validity check, and are reported as failing.** Each mode ran five times; in
three of reserve's and all five of check-then-charge's, 4 or 5 of the 400 sends were 13 to 68 ms late,
past the 5 ms p99 rule (which fails at the 4th late send of 400). Reserve passed twice (the two
`ca769e1` runs above). Other experiments had 1 to 5 late sends out of 1,600 to 1,800, none later than
22 ms, so the drain is worse, not only smaller, and the rule wasn't loosened to admit it. The outcomes
were identical in every attempt (spent, admitted and refused, to the request, except one attempt one
request apart), which is context, not a pass. The would-have-fitted count comes from the latest
attempt's raw data: the two valid attempts' raw files were overwritten by later reruns before each
attempt got its own file.

## Rate limits across two gateway instances

Two gateways sharing one Redis, one key limited to 600 requests a minute (10 a second, with a burst of
100), offered 40 requests a second for 40 seconds, alternating between the instances:

| Limiter | Admitted in all | Admitted per second, after the burst |
| --- | --- | --- |
| One bucket in Redis | 499 | 10.0 |
| A bucket per instance | 998 | 20.0 |

## The response cache

Ten requests a second for 60 seconds, deterministic (temperature 0) and non-streamed; half repeat an
earlier prompt.

| Cache | Tokens the providers billed | Median latency |
| --- | --- | --- |
| Off | 76,197 | 767 ms |
| On | 38,881 (49% less) | 288 ms (hits 6.7 ms, misses 802 ms) |

296 of the 303 repeats were hits. The other 7 were sent before the first request with their prompt
had finished: identical requests in flight aren't coalesced, so they both reach a provider.

## Overhead

The same 300 requests straight to the mock and through the gateway, on loopback. The mock's timing is
a function of the request id, so each pair differs only by what the gateway adds. Two valid runs:

| | Run 1 | Run 2 |
| --- | --- | --- |
| Added to a non-streamed request, p50 / p95 | 13.9 / 31.5 ms | 9.0 / 32.0 ms |
| Added to a stream's first token, p50 / p95 | 6.4 / 9.1 ms | 6.8 / 10.9 ms |
| Redis round trips per request | 4 | 4 |
| One Redis round trip, p50 | 0.74 ms | 0.84 ms |

The four round trips are the key lookup, the rate limit, the reservation and the settlement (35
commands in all, counting those inside the Lua scripts). Redis runs in Docker Desktop, whose port
forwarding is most of each round trip's cost, so about 3 ms of the first-token overhead is Redis.
These are a laptop's loopback figures, a floor, not production numbers.

## What went wrong while measuring

- **The laptop slept.** On battery it idle-sleeps after a minute; the first batch froze for 9 minutes
  mid-run. The send-lag check caught it, nothing from it was kept, and the batch ran again under
  `caffeinate`.
- **Two clocks.** The generator timed sends with `performance.timeOrigin`, which on this machine
  differed from `Date.now()` (the gateway's and mocks' clock) by a constant 35 to 176 ms per run. The
  phase results use the generator's clock alone. Breaker transition times are corrected by each run's
  offset, measured from its probes. The generator now anchors to `Date.now()`.
- **Reruns.** A rerun is listed with every attempt in `results/index.jsonl`; analysis uses each run's
  latest attempt, and reports every valid attempt of the one-off experiments.

## Rebuild or rerun

```bash
node tools/analyze.ts          # results/summary.json from the raw runs
node tools/chart.ts            # docs/timeline-{light,dark}.svg

docker compose up -d           # Redis on 6381
node tools/experiment.ts dry   # 20 seconds of every timeline combination, to check the setup
node tools/experiment.ts batch # everything above, about 45 minutes; keep the machine awake
```
