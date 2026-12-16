# Results

Every figure here comes from `results/summary.json`, which `node tools/analyze.ts` builds from the raw
runs in `results/`. The runs were made on 11 December 2026 on one MacBook (Intel, macOS 12), against
mock providers over loopback, with Redis 8 in Docker. The gateway's code (`src/`) is the same in every
run. The timeline, budget, limiter, cache and overhead runs are from commit `ca769e1`; the drain
section names its own commits.

## How the runs were made

- **Open-model load.** Request *i* is sent at start + *i* / rate, whether or not earlier requests have
  finished, so a slow gateway can't slow the load down and hide its own latency.
- **Paired faults.** Each mock decides a request's fault from a hash of the run's seed, its own name and
  the request's id, and places the outage by the request's scheduled send time. Within a seed, every
  mode faces the same faults on the same requests. The tables pool the three seeds; where the seeds
  disagree by more than a point, the range is given.
- **The timeline runs:** 90 seconds at 20 requests a second, half of them streamed. Both providers
  carry background faults on every request (2% errors, 1% 429s, 2% hangs, 3% streams that break
  after the first chunk, 5% slow generation). The primary is down from 30 to 60 seconds: in a **fast**
  outage it answers 503 at once; in a **hanging** outage it accepts requests and never answers. Three
  modes (no fallback; fallback; fallback and the circuit breaker) × two outages × three seeds, run
  interleaved by seed. The first 10 seconds are warm-up and aren't counted.
- **Fresh processes per run:** new mocks, a new gateway and a new API key for every run, with the cache
  off except in the cache run. (The ten budget trials of one mode share a run, so breaker state carries
  from one trial to the next.)

### What each run was checked for

A run that fails a check is kept, marked invalid, and reported as such.

| Check | Timeline, drain, limiter, cache | Budget | Overhead |
| --- | --- | --- | --- |
| Every scheduled request answered exactly once | yes | no | no |
| No gateway 500s; no 429s where the key's limits are out of reach | yes (429s allowed in drain and limiter) | no | no |
| Every attempt the gateway logged found at the mock it names, and nothing else there | yes | no | no |
| The budget's spend equals the attempts' charges, and is at least what the mocks billed | yes | at least what was billed | no |
| Breaker transitions only with the breaker on | timeline only | no | no |
| The generator's send lag under 5 ms at p99 | yes | no | no |
| Every request succeeded | no | no | yes |

The budget runs send 20 requests in the same millisecond, so lag doesn't apply; their sends were about
128 ms late against the schedule, all by the same amount, from the clock offset described at the end.
The overhead run wasn't lag-checked: its surviving run had 13 of 1,200 sends more than 5 ms late (p99
10.1 ms). Its measure is a paired difference timed from each request's actual send, which a late send
doesn't change.

28 of the 36 recorded runs pass their checks. The 8 that don't are drain runs.

## Outages: fallback and the circuit breaker

### A hanging primary (the chart in the README)

Success, and latency for the requests that succeeded, pooled over three seeds. Streams are timed to
their first token. For non-streamed requests the last column is the share that took over 2 seconds: a
healthy answer takes at most about 1.85, so this counts the requests a fault or a timeout slowed. (The
plan named p95 here; at about 4% of slow requests, p95 jumped between about 1.7 and 6 seconds by
chance, so this share was chosen after the runs. Both are in `summary.json`.)

| Mode | Phase | Success | Stream first token, p50 / p95 | Non-streamed over 2 s |
| --- | --- | --- | --- | --- |
| No fallback | before (10 to 30 s) | 89.8% (89 to 91) | 181 / 252 ms | 1.1% |
| | outage (30 to 60 s) | 0% | none | none |
| | after, first 7 s | 87.6% (86 to 89) | 178 / 253 ms | 2.1% |
| | after, rest | 91.4% (89 to 93) | 172 / 248 ms | 0.8% |
| Fallback | before | 97.7% (97 to 99) | 181 / 255 ms | 4.5% |
| | outage, first 2 s | 91.7% (90 to 95) | 1,169 / 1,257 ms | 38% |
| | outage, rest | 89.3% | 1,174 / 1,253 ms | 29.5% |
| | after, first 7 s | 96.9% (96 to 98) | 183 / 255 ms | 7.5% |
| | after, rest | 98.1% | 173 / 251 ms | 4.8% |
| Fallback and breaker | before | 97.7% (97 to 99) | 182 / 255 ms | 4.5% |
| | outage, first 2 s | 91.7% (90 to 95) | 1,128 / 1,254 ms | 28% |
| | outage, rest | 89.4% | 170 / 252 ms | 1.7% |
| | after, first 7 s | 95.7% (95 to 96) | 169 / 254 ms | 4.7% |
| | after, rest | 98.1% | 173 / 251 ms | 4.8% |

- **Fallback keeps requests succeeding, and the breaker gives back the time they spent waiting.**
  Without the breaker, every request in the outage waits out the 1-second first-token timeout before it
  falls back. With it, the breaker opens 1.25 seconds into the outage in all three seeds, and requests
  go straight to the secondary at normal latency.
- **Success inside the outage is 89%:** the secondary's own background faults have no provider behind
  them.
- **30 requests reached the dead primary in each breaker run, against 600 without it:** the 26 sent
  before the trip, each paying the timeout, and 4 half-open probes, one every 6 seconds (5 seconds
  open, then the probe's own 1-second timeout).
- **After the outage,** the primary gets traffic again only after a probe succeeds: 0.7 seconds after
  the outage ended in seeds 2 and 3, and 5.7 seconds in seed 1, where the first probe after the outage
  drew one of the primary's background 429s and the breaker stayed open another 5 seconds. Until then
  requests go to the secondary alone. Success in the 7 seconds after the outage was 95.7% with the
  breaker against 96.9% without, a gap of about 4 or 5 requests, most of them in seed 1.

### A fast-failing primary (503s)

| Mode | Outage success | Stream first token in the outage, p50 / p95 | Primary attempts in the outage |
| --- | --- | --- | --- |
| No fallback | 0% | none | 600 per run |
| Fallback | 91.7% for 2 s, then 89.4% | 174 / 252 ms | 600 per run |
| Fallback and breaker | 91.7% for 2 s, then 89.4% | 171 / 251 ms | 26, 31 and 26: 21 or 26 before the trip, then a probe every 5 s |

Against fast failures the breaker makes no difference a client can see, because a failed attempt
costs milliseconds. What it saves is load on the struggling provider: 26 to 31 requests in 30 seconds
instead of 600. Against hangs it saves the clients' time as well.

### Predicted and measured

The first predictions are in the plan as written. A dry run revised some of them, and the revisions
were committed (`ad01d84`) before the full runs.

| | First guess | Revised before the runs | Measured |
| --- | --- | --- | --- |
| Requests to the dead primary before the trip, hanging | about 5 | about 25 | 26, then 4 probes |
| Same, fast | about 5 | 10 to 20 | 21 to 26, then 5 probes |
| Probe interval, hanging | 5 s | 6 s | 6.05 s |
| Success inside the outage, with fallback | stays high | about 0.9 | 0.89 |
| Success outside the outage, no fallback | | about 0.86 | 0.90 |

**Why the trip takes longer than the threshold of 5.** The breaker counts consecutive failures as
attempts end. Requests sent just before the outage keep finishing successfully for about a second,
and each success resets the count. Against a hang, every request sent during the first second of
timeout reaches the primary before any failure is counted. A breaker that tracked the failure rate over
a window would trip sooner. That isn't built; these numbers are its cost.

**One change came out of the dry run.** A half-open probe used to be decided when its request ended.
In the dry run, the probe after a hanging outage was a slow stream that ran for 14 seconds, and every
request skipped the recovered primary until it finished. The probe is now decided at its first event.

## What fallback can't rescue

**A stream that breaks after its first byte.** Once a streaming client has part of one provider's
answer, there's nothing to fall back to: the gateway ends the stream with an `error` event. Outside
the outage, 39 to 42 streams per three runs ended that way in every mode, with or without fallback.
Most were the mock's drops; about two per run were slow streams cut off at the 15-second deadline. The
same upstream drop on a non-streamed request is rescued, because nothing has reached the client yet:
with fallback, before the outage, 98.3% of non-streamed requests succeeded against 97.0% of streams.

## Spend: waste, and what charging abandoned attempts costs

- **Waste.** Tokens the mocks generated for attempts the gateway abandoned were 1.8% to 2.8% of
  everything they billed. Against no fallback with the same seed, fallback changed that share by −0.1
  to +0.4 points; in tokens it is 50% to 89% more (2,612 against 4,229 in one seed), since fallback makes more
  attempts in all. Hangs add no waste here only because the mock bills a hung
  request nothing; the hang rate wasn't varied.
- **Overcharge.** An abandoned attempt is charged its full reservation (input estimate plus
  `max_tokens`), because the gateway can't see what the provider billed. Against the mocks' records
  that overcharged 15,000 to 36,000 tokens per run when the primary failed fast. When it hung, with no
  breaker, it overcharged 178,000 to 199,000: about 163,000 for 600 hung attempts at about 272 tokens
  each, on top of the same baseline. The breaker brought that to 36,000 to 44,000.
- **The undercount this guards against didn't occur.** A cheaper rule, the text received so far plus
  the input estimate, would have undercounted none of the 47 to 111 billed abandoned attempts per run.
  That's because one token per four characters overestimates this mock's tokens (each is a word of
  about seven characters). Against a real provider's tokenizer it might undercount; these runs can't
  say.

## Budgets under concurrency

Twenty streaming requests at once, against a key with 600 tokens left of 10,000. Each request reserves
its input estimate plus `max_tokens` (about 272 tokens). Ten trials per mode, with fallback, the breaker
and background faults on.

| Budget | Admitted, per trial | Over the limit, by the gateway's ledger | Over the limit, by what the mocks billed |
| --- | --- | --- | --- |
| Reserve, then settle | 2 of 20, every trial | 0 in all 10 | 0 in all 10 (230 to 452 under) |
| Check, then charge | 18 to 20 of 20 | 1,559 to 2,578 (16% to 26%) | 1,393 to 1,876 (14% to 19%) |

Checking the balance and charging afterwards is a race: every request reads the same balance, passes,
and is charged later. Reserving in one atomic step (a Lua script in Redis) closes it. The ledger column
is higher because abandoned attempts are charged their whole reservation.

**The guarantee rests on the input estimate.** Settlement charges what the provider reports, uncapped,
so "never over the limit" holds while the real input is no more than the estimate (one token per four
characters, plus four per message). Here it always was; with a tokenizer that counts more, a request
could settle above its reservation.

## What reservation costs

Reserving `max_tokens` up front refuses requests that would have fitted on their real use. A steady 10
requests a second against a key with 20,000 tokens a day until it ran out, with no faults:

| Budget | Spent | Succeeded | An admitter knowing each request's real use | Refused as busy | Refused as exhausted |
| --- | --- | --- | --- | --- | --- |
| Reserve, then settle | 19,798 to 19,811 | 160 to 161 | 162 | 27 | 212 to 213 |
| Check, then charge | 20,658 (3.3% over) | 169 | 165 | 0 | 231 |

**Reserving cost about one request: 202 tokens (1% of the budget) were left unspent.** Each request's
real use is known without running it, because the mock's plan for a request is a function of its seed
and id. An admitter that knew it in advance and admitted in arrival order would have served 162 to
reserve's 161. The 27 "busy" refusals all came as the budget ran out, but taken together only 2 of
them would have fitted in what was left. The two modes ran with different seeds, so their workloads
differ (the same admitter serves 165 on check-then-charge's), and their rows aren't a paired
comparison.

**These runs fail the validity check, and are reported as failing.** Each mode ran five times: three
attempts from `ca769e1`, one from `30e9cd6` (with a longer spin before each send, since reverted) and
one from `4fcbc74`. Reserve passed twice, both `ca769e1`; check-then-charge never did. In the four
surviving raw files, 4 to 6 of the 400 sends were more than 5 ms late, up to 78 ms, and the p99 rule
fails at the 4th. The timeline, limiter and cache runs had at most 5 late sends out of 600 to 1,800,
none later than 23 ms. The outcome was the same in every attempt (spent, served and refused, to the
request, but for one attempt a request apart). The two valid attempts survive only as summaries in
`results/index.jsonl`: later reruns overwrote their raw files before each attempt got its own file. The
admitter and joint-fit figures come from the `4fcbc74` attempts.

## Rate limits across two gateway instances

Two gateways sharing one Redis, one key limited to 600 requests a minute (10 a second, with a burst of
100), offered 40 requests a second for 40 seconds, alternating between the instances. This one checks
the setup more than it discovers anything: the per-instance figure is the limit times two by
construction.

| Limiter | Admitted in all | Admitted per second, after the burst |
| --- | --- | --- |
| One bucket in Redis | 499 | 10.0 |
| A bucket per instance | 998 | 20.0 |

The shared bucket held the total, but it split admissions unevenly between the instances (66 and 433):
it limits the key, not each instance's share.

## The response cache

Ten requests a second for 60 seconds, deterministic (temperature 0) and non-streamed; half repeat an
earlier prompt, so a saving of about half is what a working cache should show.

| Cache | Tokens the providers billed | Median latency |
| --- | --- | --- |
| Off | 76,197 | 767 ms |
| On | 38,881 (49% less) | 288 ms (hits 6.7 ms, misses 802 ms) |

296 of the 303 repeats were hits. The other 7 were sent before the first request with their prompt
had finished: identical requests in flight aren't coalesced, so both reach a provider.

## Overhead

The same 300 requests straight to the mock and through the gateway, on loopback. The mock's timing is
a function of the request id, so each pair differs only by what the gateway adds. Two runs:

| | Run 1 | Run 2 |
| --- | --- | --- |
| Added to a non-streamed request, p50 / p95 | 13.9 / 31.5 ms | 9.0 / 32.0 ms |
| Added to a stream's first token, p50 / p95 | 6.4 / 9.1 ms | 6.8 / 10.9 ms |
| Redis round trips per request | 4 | 4 |
| One Redis round trip, p50 | 0.74 ms | 0.84 ms |

Three of the four round trips come before the first token (the key lookup, the rate limit and the
reservation; the settlement comes after the stream), about 2.4 ms, roughly a third of the first-token
overhead. The rest is the extra HTTP hop and parsing. Redis runs in Docker Desktop, whose port
forwarding probably accounts for much of each round trip; that wasn't measured. Run 1's raw data was
overwritten by run 2's; its figures survive in `results/index.jsonl`. These are one laptop's loopback
figures and say little about production latency.

## What went wrong while measuring

- **The laptop slept.** On battery it idle-sleeps after a minute; the first batch froze for 9 minutes
  mid-run. The send-lag check caught it, nothing from it was kept, and the batch ran again with the
  machine held awake.
- **Two clocks.** The generator timed sends with `performance.timeOrigin`, which on this machine
  differed from `Date.now()` (the gateway's and mocks' clock) by a constant 35 to 176 ms per run. The
  phase results use the generator's clock alone. Breaker transition times are corrected by each run's
  offset, measured from its probes (which agree within 3 ms in each run). The generator now anchors to
  `Date.now()`.
- **Reruns.** Every attempt is listed in `results/index.jsonl`. The analysis uses each run's latest
  attempt, and reports every valid attempt of the drain and overhead runs.

## Rebuild or rerun

```bash
node tools/analyze.ts          # results/summary.json from the raw runs
node tools/chart.ts            # docs/timeline-{light,dark}.svg

docker compose up -d           # Redis on 6381
node tools/experiment.ts dry   # 20 seconds of every timeline combination, to check the setup
node tools/experiment.ts batch # everything above, about 45 minutes; keep the machine awake
```
