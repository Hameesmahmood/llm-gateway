# LLM gateway

A small gateway between apps and LLM providers: API keys, per-key rate limits and token budgets,
timeouts, fallback to a second provider, a circuit breaker, a response cache and streaming. Each of
those guarantees is measured under failure, against mock providers that hang, error, throttle, slow
down and drop streams on purpose, so every experiment reruns without an API key or a bill.

[![CI](https://github.com/Hameesmahmood/llm-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Hameesmahmood/llm-gateway/actions/workflows/ci.yml)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/timeline-dark.svg">
  <img alt="Two panels over a 90-second run in which the primary provider hangs from 30 to 60 seconds. Top: requests that succeeded each second. Without fallback, success falls to 0% during the outage; with fallback, with or without the breaker, it stays at 89%. Bottom: median time to a stream's first token. Without the breaker it is about 1,170 ms throughout the outage; with the breaker it is back to about 170 ms once the breaker opens, 1.25 seconds into the outage." src="docs/timeline-light.svg" width="820">
</picture>

**When the primary provider hangs, fallback keeps 89% of requests succeeding, against 0% without it;
the circuit breaker then gives back the second each request spent waiting, cutting the median time to
first token from 1,174 ms to 170 ms after a 1.25-second trip.** Against a provider that fails fast, the
breaker changes nothing a client sees and instead spares the provider: 26 to 31 requests in a 30-second
outage instead of 600. Budgets reserved atomically never overspent with 20 streams starting at once;
checking the balance first overspent by 16% to 26% of the limit. [Every result, and how it was
measured](docs/RESULTS.md).

## The problem

Every app that calls an LLM provider ends up rebuilding the same plumbing: who may call, how fast, how
much they may spend, what happens when a provider is slow or down, and whether the same answer is paid
for twice. A gateway does it once, in front of every app. Gateways like this exist (LiteLLM is the
best known, and much broader); this one is small so that each feature can be switched off and its
effect measured, including what it costs and where it stops helping.

```mermaid
flowchart LR
  C[Client] --> A[Auth: hashed key] --> L[Rate limit: Redis token bucket] --> K{Cache hit?}
  K -->|yes| C
  K -->|no| B[Budget: reserve in Redis]
  B --> R[Router: breaker, timeouts] --> P1[Primary]
  R -->|before the first byte| P2[Secondary]
  P1 & P2 --> S[Settle the budget] --> C
```

## The API

One endpoint, `POST /v1/messages`, a subset of Anthropic's Messages API (`model`, `max_tokens`,
`messages`, `temperature`, `stream`), where `model` names an alias for a chain of providers.

| Answer | When |
| --- | --- |
| `200`, JSON or server-sent events | A provider answered, or the cache did (`x-gateway-cache: hit`), or every provider failed and a stored answer was served (`x-gateway-degraded: cached`) |
| `400` | A malformed request, or one that could never fit the daily budget |
| `401` | No key, or an unknown one |
| `429` | `rate_limited`, `budget_busy` (retry in 2 s) or `budget_exhausted` (retry after UTC midnight), with `Retry-After` |
| `503`, `504` | Every provider failed (with `Retry-After`), or the 15-second deadline passed |

Every response says which provider answered and how many attempts it took (`x-gateway-provider`,
`x-gateway-attempts`). A stream that breaks after its first byte ends with an `error` event.

## Each concept switched off

| Concept | With it | Switched off |
| --- | --- | --- |
| Rate limit in Redis | Two gateway instances together hold a key to 10 requests a second | A bucket per instance lets through 20 |
| Budget reservation | 0 tokens over the limit in 10 of 10 trials of 20 concurrent streams | Check, then charge: 1,559 to 2,578 over a 10,000 limit |
| Fallback | 89% success while the primary is down | 0% |
| Circuit breaker | During a hang, median time to first token is back to 170 ms after a 1.25 s trip | 1,174 ms for the whole outage, and every request still reaches the dead provider |
| Timeouts | A hung provider is abandoned after 1 s and the request falls back (600 times in each hanging run) | Not run: there's no switch; a hung request would wait until the client gave up |
| Response cache | 49% fewer tokens billed when half the requests repeat; hits answer in 6.7 ms | Every repeat is paid for again |
| Graceful degradation | Every provider down: a stored answer, marked degraded, or a 503 with `Retry-After` (tests) | A slow error |
| Tenant-scoped cache keys | Another key's identical request misses (test) | One tenant's answers served to another |
| API key auth | Unknown keys get 401; only SHA-256 hashes are stored (tests) | Anyone can call |

Three results went against the plan's predictions and are reported as measured: the breaker trips
after 21 to 26 requests reach a dead provider, not about 5; fallback adds almost nothing to wasted
spend (0.1 to 0.4 points); and reserving `max_tokens` turned away 27 requests that would have fitted,
all as a budget ran out. [RESULTS.md](docs/RESULTS.md) explains each.

## Rerun it

```bash
npm ci
docker compose up -d                 # Redis on port 6381
npm test                             # 65 tests; Redis in Testcontainers, so Docker is needed
node tools/analyze.ts                # rebuilds results/summary.json from the committed raw runs
node tools/chart.ts                  # redraws the chart
node tools/experiment.ts dry         # 20 seconds of every outage and mode, to check the setup
node tools/experiment.ts batch       # every experiment, about 45 minutes
```

Running the gateway yourself, against the mocks:

```bash
MOCK_NAME=primary MOCK_PORT=9101 MOCK_HANG=0.1 npm run mock &
MOCK_NAME=secondary MOCK_PORT=9102 npm run mock &
npm start                            # the gateway on :8787
npm run create-key -- demo           # prints a key once
curl -N localhost:8787/v1/messages -H "authorization: Bearer <key>" \
  -d '{"model":"fast","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"hello"}]}'
```

CI runs the type check, the tests and a 20-second fault-injection run with every ledger check.

## Design decisions

- **The gateway always streams from the provider,** and assembles a whole response for clients that
  didn't ask to stream. So the first-token timeout means the same for every request, and the fallback
  rule is one line: **an attempt can be rescued while nothing has reached the client.**
- **Never fall back on a provider's 4xx:** the request itself is wrong, and every provider will say so.
- **Budgets are reserved, then settled.** Before a call, its input estimate plus `max_tokens` is set
  aside in one Lua script; after it, the actual use is charged and the rest released. Reservations
  expire on their own, released lazily inside every script, so a gateway that dies mid-call leaks a
  reservation only until it expires. Each attempt reserves separately, so a request billed by two
  providers can't pass the limit, and reservation ids are the gateway's own, never the client's.
- **An abandoned attempt is charged its full reservation,** because the gateway can't see what the
  provider billed. It never undercounts; the overcharge is measured.
- **The breaker is per gateway instance,** counts consecutive failures (including a provider's 429s,
  never a client's disconnect), and lets one probe through when half-open. The probe is decided at its
  first token, and outcomes from before a state change are ignored, so a slow request can't close a
  breaker that opened after it started.
- **The rate limiter's bucket holds 10 seconds' worth,** not a minute's, so a full bucket can't let a
  minute's burst through on top of the steady rate.
- **Only non-streamed, deterministic responses are served from the cache,** keyed by the API key, the
  alias, the messages and the parameters.
- **Node's own `http` module, no framework,** so the overhead the gateway adds stays small and
  measurable: 6 to 7 ms to the first token on loopback, about half of it the four Redis round trips.

## Limits

- **The faults are self-authored.** Fallback rescues the failures the mock is written to produce, so
  the results are about what each feature costs and where it stops helping, not that it works.
- **Mocks, not providers.** Real providers fail more messily and count tokens differently. In
  particular, the cheaper "received plus estimate" charge never undercounted here only because this
  mock's tokens are long words; against a real tokenizer it might.
- **One laptop, loopback, Redis in Docker.** The overhead figures are a floor, not production numbers.
- **The budget-drain runs fail their own validity check** (a few sends 13 to 68 ms late) and are
  reported as failing.
- **Not built:** caching or degrading streams, coalescing identical requests in flight, a failure-rate
  breaker (which would trip sooner than consecutive counting does), shared breaker state across
  instances.

## Layout

```
src/        server, auth, rate limiter, budgets, router, upstream attempts, breaker, cache, SSE
mock/       the mock provider, with faults decided per request
tools/      load generator, experiment runner, analysis, chart, key script
test/       Vitest, with Redis in Testcontainers
results/    every run's raw data (gzipped), index.jsonl and summary.json
docs/       results, the implementation plan, the chart
```

Built with TypeScript on Node 22 (type stripping, no build step), the `redis` client, Redis 8, Vitest
and Testcontainers.

## License

MIT
