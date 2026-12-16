# Implementation plan: LLM gateway

## The problem

Every app that calls an LLM provider ends up rebuilding the same plumbing, usually badly: who is
allowed to call, how fast, how much they may spend, what happens when the provider is slow or down,
and whether the same answer is paid for twice. A gateway does it once, in front of every app.

Gateways like this exist (LiteLLM is the best known, and much broader). This one is small on purpose.
Its point is that each guarantee is measured under failure: what the circuit breaker does to latency
during an outage, which failures fallback can't rescue, what fallback wastes, and whether per-key
budgets hold when twenty streams start at once.

## Non-goals

- **Real providers this week.** Providers are mocks with faults set per run, so anyone can rerun every
  experiment without a key or a bill. The README says what mocks can't show.
- **Many API shapes.** One public wire format (a subset of Anthropic's Messages API: `model`,
  `max_tokens`, `messages`, `temperature`, `stream`), and no adapters for others.
- **Semantic caching, bulkheads, multi-region, a UI, an admin API.** Keys are created with a script.
- **Production capacity figures.** Everything runs on one laptop over loopback.

## The API

| Method and path | Purpose | Responses |
| --- | --- | --- |
| `POST /v1/messages` | A completion, streamed or not. `model` is an alias the gateway maps to a chain of providers | `200`, `400`, `401`, `429`, `503`, `504` |
| `GET /healthz`, `GET /readyz` | Liveness, and readiness including Redis | `200`, `503` |

- **Auth:** `Authorization: Bearer <key>`. Keys are stored as SHA-256 hashes and looked up by hash.
  No key or an unknown key: `401`.
- **Rate limit exceeded:** `429` with `Retry-After` and error type `rate_limited`.
- **Budget exhausted:** `429` with error type `budget_exhausted` and `Retry-After` until the budget
  resets (budgets are tokens per key per UTC day). One status for "slow down" and "stop for today",
  told apart by the error type, as the big providers do.
- **Every provider failed:** a cached response if one exists, with `x-gateway-degraded: cached`;
  otherwise `503` with `Retry-After`. A request that ran out of time: `504`.
- **Response headers:** `x-gateway-provider` (who answered), `x-gateway-cache` (`hit` or `miss`),
  `x-gateway-attempts`.
- **Streaming** is server-sent events in the same shape as the providers': `message_start`,
  `content_block_delta`, `message_delta` (with usage), `message_stop`, or `error`.

## How a request flows

1. **Auth:** hash the key, look it up in Redis.
2. **Rate limit:** take one token from the key's bucket. A Lua script refills, checks and takes in one
   atomic step, so concurrent requests on different gateway instances can't both take the last token.
3. **Cache:** only for deterministic requests (temperature 0, or `x-gateway-cache: on`). The key is a
   hash of the API key's id, the alias, the messages and the parameters, so one tenant's answer can't
   be served to another. A hit is replayed, as a stream if the request asked for one, and costs nothing
   against the budget.
4. **Budget:** reserve the request's input estimate plus its `max_tokens`, atomically (Lua). If the
   reservation doesn't fit, refuse. When the call ends, settle: charge the tokens actually used and
   refund the rest. A cancelled or failed call refunds whatever wasn't used. Each reservation is its
   own Redis key with a TTL of the request's deadline plus a margin, and the budget left is the limit
   minus tokens spent minus live reservations, so a gateway that dies between reserving and settling
   leaks a reservation only until its TTL runs out.
5. **Route:** try the alias's providers in order, one attempt each, inside the request's overall
   deadline. A provider whose breaker is open is skipped. Never two attempts at the same provider within
   one request: retries stacked under fallback multiply load exactly when a provider is struggling.
6. **Fall back** on connection errors, 5xx, timeouts, a provider's 429, or an open breaker. Never on
   400, 401 or 422: the request itself is wrong, and every provider will say so. **Never after the first
   byte has reached the client:** a stream that breaks after that ends with an `error` event, and the
   tokens actually generated are charged.
7. **Timeouts:** time to first token, idle time between chunks, and an overall deadline. When one fires,
   the upstream request is cancelled with `AbortController`.
8. **Breaker:** one per provider, per gateway instance. It opens after **5 consecutive failures**,
   stays open for **5 seconds**, then lets one half-open probe through; the probe's result closes it or
   reopens it for another 5 seconds. (Consecutive failures rather than a failure rate over a window:
   simpler to reason about, and the prediction below follows directly from it.) Shared breaker state in Redis is the alternative: every instance
   would trip together, at the cost of a Redis round trip on every attempt and a shared failure point. A
   per-instance breaker trips a little later on each instance and keeps working if Redis is slow.

## Decisions for the request path (settled before writing it)

- **Budget refusals say why.** `exhausted` (today's spending leaves no room): 429 with `Retry-After`
  until UTC midnight. `busy` (it would fit once in-flight reservations settle): 429 with a short
  `Retry-After` (2 seconds); these are the false refusals reservation causes. `too_large` (the request
  alone needs more than the whole daily budget): 400, since retrying can't help.
- **Each attempt reserves its own budget.** A request that falls back can be billed by two providers:
  a non-streamed attempt that generated in full before its connection dropped, or a slow one abandoned
  at the deadline, has already been billed when the fallback starts. So every attempt, the first and
  each fallback, reserves its own input estimate plus `max_tokens` before it starts; if a fallback's
  reservation doesn't fit, the fallback is refused and the request fails cleanly. The concurrency
  experiment checks spent ≤ limit with fallback in play.
- **An abandoned attempt is charged its full reservation.** After a timeout, a dropped stream or a
  client disconnect, no usage arrives, so the gateway can't see what the provider billed. Charging what
  it received plus the input estimate would undercount; charging the full reservation never does. The
  experiment compares the gateway's ledger with what the mock actually billed (its `/stats`): the
  overcharge is the price of never undercounting, and the received-plus-estimate rule's undercount is
  shown beside it.
- **The gateway always streams upstream,** and assembles a full response for non-streaming clients. So the
  first-token timeout means the same thing for every request, and the rule for fallback is one line:
  **an attempt can be rescued while nothing has reached the client.** That makes a boundary worth
  reporting: the same upstream fault is rescued for a non-streaming client (the gateway is still
  buffering) and not for a streaming one. Rescue rates are reported by client mode.
- **Timeouts, set against the mock's timings** (first token 80 to 250 ms; normal chunks every 15 to 40
  ms; slow generation one chunk every 400 ms, 5 tokens a chunk, 20 to 199 tokens):
  - **First token: 1 second.** Only hangs and outages trip it.
  - **Idle: 2 seconds between chunks.** Above the slow gap, so slow streams aren't failed for silence.
  - **Attempt limit: 6 seconds, only until the response commits** (its first byte reaches the client).
    It exists to leave time for a fallback; after the commit there's no fallback left, so it no longer
    applies. Non-streaming clients never commit before the end, so for them it always applies. Each
    attempt is capped at the smaller of the attempt limit and the time left before the deadline.
  - **Overall deadline: 15 seconds.** Replaces the 8 seconds first planned, before any run: 8 left no
    time to fall back after a slow attempt was cut off.
  - **Client disconnect:** the upstream request is aborted, then the attempt is settled.
  - **Expected, from the mock's distribution:** a slow *non-streamed* request is cut off at 6 seconds
    if it needs more than about 70 tokens (about 72% of slow ones), then falls back; these are the main
    source of wasted spend. A slow *stream* commits at its first token and only fails if it runs past 15
    seconds, which needs more than about 184 tokens (about 8% of slow ones); most slow streams finish
    late but succeed. Upstream drops after one chunk bill only the input and that chunk.
- **What trips the breaker:** connection errors, 5xx, every timeout, mid-stream drops, and a provider's
  429. A 429 counts because a provider that's throttling the gateway should get fewer requests, and the
  open period stands in for honouring its `Retry-After`. A client disconnect never counts: it says
  nothing about the provider. **Half-open:** exactly one probe at a time; requests arriving while it's in
  flight skip straight to the fallback.
- **Settlement, per attempt:** 0 for an error status or a failed connection (nothing was generated);
  the full reservation for a timeout, a drop or a client disconnect (the provider may have billed, and
  the gateway can't see how much); the reported usage on success, from `message_delta`. A stream that
  ends without usage counts as abandoned. Each reservation lives for the deadline plus 5 seconds.
- **A fallback refused by the budget:** the client gets the budget's answer (429 with `exhausted` or
  `busy`), with a message saying the first attempt failed, since retrying later might succeed.
- **Every limit and switch is configurable:** timeouts and breaker settings (tests run with limits of
  100 to 200 ms), and the experiment switches (fallback on or off, breaker on or off, limiter in Redis
  or in memory, budget reserve-then-settle or check-then-charge), so all 18 runs use the same code.
- **Reservation ids are the gateway's own** (a fresh UUID per attempt), never the client's
  `x-request-id`: a client reusing an id would settle against an already-settled reservation and get the
  call free. The client's id is kept only for tracing and is forwarded to the provider. (Found in review
  on Thursday; the paired experiment reuses request ids by design, so it would have recorded no spend.)
- **Breaker outcomes carry a generation.** Each attempt's ticket is stamped with the breaker's
  generation, which changes on every state change, and outcomes from an older generation are ignored.
  Without it, slow requests that started before the breaker opened close it again as they succeed, with
  no probe, and the breaker flaps through the outage. (Also found in review on Thursday.)
- **For every experiment run:** the cache off (except the cache-savings run, since repeated prompts at
  temperature 0 would otherwise never reach the providers), fresh mock processes (their billing records
  are keyed by request id, and paired runs reuse ids), a fresh API key, and the config, commit, seed and
  run start time recorded with the results. The load generator and runner are built first on Friday, and
  the timeline runs start in the background while the cache and degradation are built.
- **Breaker state changes are recorded** with timestamps on the run's clock, at a debug endpoint the
  experiment reads.
- **Build order:** the non-streamed path end to end first (route, attempt with timeouts, fallback,
  breaker, settle), then streaming.
- **The workload asks for `max_tokens: 256`.** The mock answers with 20 to 200 tokens, so a reservation
  overstates actual output by roughly 1.3 to 13 times; false refusals scale with that ratio, and it's
  stated with the results.
- **One run-start time** is shared by the load generator and every mock, so the outage window lands where
  the timeline says it does.

## The mock provider

A separate HTTP server speaking the same wire format, so faults travel over a real network connection.
**Faults are decided per request, not drawn from a shared random stream.** The load generator gives
every request an id and a scheduled send time, and the mock decides each request's fault from a hash of
the run's seed and that id, and places an outage by the request's scheduled time. With concurrency, a
shared seeded stream would be consumed in arrival order, so two modes would face different faults and
a repeat wouldn't repeat. Keyed this way, every mode faces the same faults on the same requests: the
comparison between modes is paired. Each run sets:

- a latency distribution for the first token and between chunks
- an error rate (500s), and 429s with `retry-after`
- hangs (accepts the request, never answers)
- streams that disconnect after the first chunk
- slow generation: tokens trickle in at a fraction of the normal rate, past the request's deadline
- a scripted outage window (down from second X to second Y), in one of two modes: **fast** (every
  request gets a 503 at once) or **hanging** (requests are accepted and never answered)

Every response carries token usage, and the mock counts every token it billed, including for requests
the gateway abandoned, so the experiment can measure what fallback wastes. **The billing rule:** input
tokens are billed once generation starts (at the first token), and output tokens as they're generated,
until the response ends or the client disconnects; generation stops on disconnect. A hang never starts,
so it bills nothing. A slow generation the gateway abandons bills what it produced before it was cut
off: that's where fallback's waste comes from.

**Token estimates.** Before a call the gateway estimates input tokens as one per four characters of
each message plus four per message, a deliberate overestimate; the reservation is that estimate plus
`max_tokens`. Settlement uses the provider's reported usage.

## The experiment

An open-model load generator (a small Node script: requests start on a fixed schedule whether or not
earlier ones have finished; k6 handles server-sent events poorly), with a warm-up, each mode run at
least three times, and the spread reported.

**Metrics.** A request succeeds if it gets a complete response, or a stream that ends with
`message_stop`; a stream that errors after its first chunk is a failure. Streams report time to first
token and total time separately: the breaker's effect shows in time to first token.

**Timeline runs:** steady load against an alias whose primary provider has an outage in the middle of
the run, then recovers. Per second: success rate, p50 and p95 time to first token, requests sent to the
primary, and the breaker's state changes. Each of the three modes runs against both outage modes.

| Mode | Fast outage (503s): expected | Hanging outage: expected |
| --- | --- | --- |
| No fallback | Success near 0% inside the window, normal outside | Success near 0% inside the window; each request takes the full first-token timeout to fail |
| Fallback, no breaker | Success stays high; p95 barely moves (a failed attempt costs milliseconds); but every request in the window is still sent to the dead primary | Success stays high; p95 time to first token rises by about the first-token timeout, for every request in the window |
| Fallback and breaker | Success stays high; requests to the dead primary fall to about 5 per instance before the trip, plus one probe every 5 seconds | Success stays high; about 5 requests per instance pay the timeout before the trip, then p95 returns close to normal; one probe every 5 seconds, each paying the timeout |

The gap between the two outage modes is itself a result: against fast failures the breaker mainly saves
load on the struggling provider; against hangs it saves latency.

**Revised before the full runs (Friday, after a 20-second dry run of every combination).** The table
above is the first guess and stays as written; these replace it where they differ, and the results are
compared with both.

- **Requests that reach the dead primary before the trip are not about 5.** Failures are counted when
  attempts end, and requests sent before the outage keep finishing successfully for up to about 1.5
  seconds, each resetting the consecutive count. Hanging outage: about rate × first-token timeout plus
  that delay, so 20 × 1 s + a few, roughly 25 (dry run: 27). Fast outage: the failures are instant, so
  it's the in-flight successes alone, roughly 10 to 20 (dry run: 15, against 5 guessed). A failure-rate
  window would trip sooner; it isn't built, and this is reported as what consecutive counting costs
  under concurrency.
- **Probes:** every 5 seconds against a fast outage; every 6 against a hanging one (5 s open, then the
  probe waits out its 1 s timeout).
- **After the outage ends,** the primary gets traffic again only at the next probe: up to 5 seconds
  later (fast) or 6 (hanging). Until then every request goes to the secondary alone, with no fallback
  behind it, so success dips to the secondary's own rate.
- **Success inside the window with fallback is about 0.9, not 1:** the secondary's own background
  faults have nothing behind them (dry run: 0.91). Without fallback, success outside the window is
  about 0.86, the primary's background faults unrescued.
- **Changed after the dry run: the half-open probe is decided at its first token.** In the dry run the
  probe after a hanging outage was a slow stream that ran 14 seconds; the breaker stayed half-open, and
  every request skipped the recovered primary, until it ended. A first token says the provider is
  answering, which is what the probe asks. (Test added.)

**The cache, as built (Friday).** Every successful non-streamed response is stored for an hour, keyed by
the API key's id, the alias, the messages and the parameters. It's served as a hit only to a
deterministic request (temperature 0, or `x-gateway-cache: on`), and costs nothing against the budget
(the hit's `usage` is zero, matching the charge). When every provider fails, a stored answer to the same
request is served with `x-gateway-degraded: cached`, sampled or not, before falling back to 503; that
is what the degraded path adds over a hit, since a deterministic miss has nothing stored. A Redis
failure makes a lookup a miss and skips a store. Identical requests in flight aren't coalesced, so a
repeat sent before the first copy finishes misses; the cache-savings run counts them. Streams are
neither cached nor degraded. Every other experiment runs with the cache off.

**The batch's machine.** The first attempt at the batch stalled because the laptop went into idle sleep
on battery (a 9-minute freeze in the middle of a run; the send-lag check caught it). The batch runs
under `caffeinate`, and any run with a frozen generator is marked invalid.

**How the timeline is reported.** At 20 requests a second, a second holds about 10 streams, so a
per-second p95 is noise: success and p50 are reported per second, and p95 per phase (before, the first
2 seconds of the outage, the rest of it, after), pooled across the three repeats. Streams are timed to
their first `content_block_delta`; non-streamed requests by total time, separately. Every run is
checked before it counts: every scheduled request answered exactly once, no gateway 429s or 500s,
breaker transitions present only with the breaker on, every attempt the gateway logged found at the
mock it names and nothing else there, the budget's spend equal to the attempts' charges and at least
what the mocks billed, and the generator's send lag under 5 ms at p99. Modes are interleaved within each
seed. The budget, drain, two-instance limiter, cache and overhead runs follow in the same batch, from the same
commit (with one exception, below).

**What the batch showed against the predictions (Friday; the write-up is Saturday's).**

- **Commits.** Every timeline, budget, limiter, cache and overhead run is from `ca769e1`. The drain pair
  that counts is from `4fcbc74`, whose generator is `ca769e1`'s (a longer spin before each send was
  tried in between and reverted).
- **The drain runs fail the send-lag check, and are reported as failing.** Each mode ran five times;
  reserve passed twice (both from `ca769e1`), check-then-charge never. In the failing attempts 4 or 5
  of the 400 sends were 13 to 68 ms late, and the p99 rule fails at 4. Other kinds had 1 to 5 late
  sends out of 1,600 to 1,800, none later than 22 ms, so the drain is worse, not only smaller, and the
  rule stays. Its outcome (spent, admitted, refused as busy or exhausted) was identical in every
  attempt, to the request but for one attempt, which is context, not a pass.
- **Missed:** the fast-outage trip took 1.0 to 1.25 s (21 to 26 requests before it, 26 to 31 primary
  attempts with the probes), not 10 to 20. Success without fallback, outside the window, was 0.90, not 0.86.
  Waste doesn't rise with the hang rate: the mock bills nothing for a hang, and fallback adds 0.1 to 0.4
  points of wasted share over no fallback, in either outage mode.
- **The undercount the full-reservation rule guards against never happened here.** A
  received-plus-input-estimate rule undercounted none of the 47 to 111 billed abandoned attempts per
  run, because one token per four characters overestimates this mock's tokens (one word, about seven
  characters, each). That's a property of the mock's token-to-character ratio, not evidence for the
  cheaper rule; the full-reservation rule's price (15,000 to 199,000 tokens overcharged per run) is
  measured either way.
- **Clocks.** The generator timed sends on `performance.timeOrigin`, which on this machine differed
  from `Date.now()` (the gateway's and mocks' clock) by a constant 35 to 176 ms per run. Per-phase
  results use the generator's clock alone; breaker transition times are corrected by each run's offset,
  measured from its probes. The generator now anchors to `Date.now()`.
- **Overhead** has two valid runs from the same commit: +9.0 and +13.9 ms at p50 for a non-streamed
  request, +6.4 and +6.8 ms to the first token. Both are reported.

**Also measured:**

- **Failures fallback can't rescue:** streams the mock breaks after the first chunk. Expected: success
  stays below 100% by about that fault's rate, whatever the mode.
- **Spend wasted by fallback:** tokens the mock generated for attempts the gateway abandoned, as a share
  of all tokens generated. Expected: zero without timeouts firing, and rising with the hang rate.
- **Budgets under concurrency:** N concurrent streaming requests against a key with little budget left.
  Expected: reserve-then-settle never overspends; check-then-charge overspends by roughly N minus one
  requests' worth.
- **What reservation costs:** requests refused because their `max_tokens` didn't fit, although their
  actual use would have. Expected: none while the budget is roomy, rising as it nears exhaustion, and
  higher the more `max_tokens` overstates actual use. That's this feature's boundary, and it's
  measured, not assumed away.
- **The limiter across two instances:** two gateway instances, one key. Expected: the Redis bucket holds
  the limit; a per-instance bucket lets through about twice the rate.
- **Cache savings:** a workload where a stated share of requests repeat earlier prompts. Hit rate and
  tokens saved.
- **Overhead:** the same requests sent straight to the mock and through the gateway, on loopback. The
  added p50 and p95, and Redis round trips per request.

## Each concept switched off

| Concept | With it | Switched off, this breaks |
| --- | --- | --- |
| API key auth | Unknown keys get 401; keys are stored hashed | Anyone can call, and stored keys could be read |
| Rate limiting in Redis | Two instances together hold one key to its limit | Per-instance buckets let through about twice the rate |
| Budget reservation | Concurrent streams never pass the budget | Check-then-charge overspends (measured) |
| Timeouts | A hanging provider is abandoned after the first-token timeout | Requests hang until the client gives up |
| Fallback | A primary outage doesn't reach clients | Success falls with the primary's outage |
| Circuit breaker | Outage-time p95 stays near normal after the trip | Every request waits out the timeout first |
| Graceful degradation | All providers down: cached answers served, or a fast 503 | Requests fail slowly, with no hint when to retry |
| Response cache | Repeats cost nothing and come back fast | Every repeat is paid for again |
| Tenant-scoped cache keys | One key's cached answer is never served to another | A shared cache leaks answers across tenants (test) |

## Code structure

- `src/server.ts`: the HTTP server (Node's own `http`, no framework, to keep the overhead measurable).
- `src/auth.ts`, `src/ratelimit.ts`, `src/budget.ts`: keys, the bucket and budgets, each a Lua script
  run through the Redis client.
- `src/router.ts`, `src/breaker.ts`, `src/timeouts.ts`: attempts, fallback and the breaker.
- `src/cache.ts`, `src/stream.ts`: the response cache and server-sent events.
- `src/config.ts`: aliases, provider chains, limits.
- `mock/`: the mock provider. `tools/`: the load generator, the experiment runner, the chart, the key
  script. `test/`: Vitest, with Redis in Testcontainers as in Week 2.

Stack: TypeScript on Node 22 with native type stripping (no build step), TypeScript 7 for
`tsc --noEmit`, the official `redis` client, Vitest with Testcontainers, Docker Compose for Redis.

## Honest limits, stated now

- **The faults are self-authored.** Fallback rescues the failures the mock is written to produce. That's
  why the headline is what each feature costs and where it stops helping, not that it works.
- **Mocks, not providers.** Real providers fail in messier ways and bill differently. No paid calls this
  week.
- **The breaker is per instance**, by choice (above).
- **Loopback latency on one laptop.** The gateway's added latency here is a floor, not a production
  figure.

## Definition of done

- Every row of the switched-off table has a passing test or a published experiment.
- The timeline run, in all three modes, three times each, with a chart.
- The budget-concurrency and two-instance limiter results.
- CI runs the tests and a short fault-injection smoke run.
- The README covers the problem, the results, how to rerun them, the decisions and the limits, and has
  had an independent review before going public.
- The explain test is passed.

## Schedule (Monday 7 to Sunday 13 December; started a day short, and Tuesday was missed)

- **Monday:** concepts, this plan, README pitch, skeleton, CI. *(Done.)*
- **Tuesday:** missed; its work moved to Wednesday.
- **Wednesday:** the mock provider, auth, the rate limiter, budget reservation, with tests; auth and
  rate limits wired into `/v1/messages`.
- **Thursday:** routing, timeouts, fallback, the breaker, streaming, with budgets reserved and settled
  around each call. (Also the weekly open-source hour, moved from Wednesday.)
- **Friday:** the cache (non-streamed responses), degradation, the load generator, the CI smoke run,
  and every experiment run: 3 modes × 2 outage modes × 3 repeats, about 90 seconds each. The load
  generator, runner and a dry run first; the batch then runs from a pinned worktree while the cache and
  degradation are built, and only the cache-savings run uses the later commit.
- **Saturday:** results, chart, README, explain test, independent review.
- **Sunday:** ship.

**Already cut:** caching streamed responses (only non-streamed responses are cached). If more has to go,
cut in this order: the two-instance limiter run, then the cache-savings workload. Keep the
budget-concurrency result and the breaker timeline: they're the headline.
