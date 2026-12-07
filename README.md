# LLM gateway

A small gateway between apps and LLM providers: API keys, per-key rate limits and token budgets,
timeouts, fallback to another provider, a circuit breaker, a response cache and streaming. Its point
is that each guarantee is measured under failure, against mock providers that can be made slow,
broken or overloaded on purpose: what the breaker does to latency during an outage, which failures
fallback can't rescue, what fallback wastes, and whether budgets hold when many streams start at once.

**Status:** in progress. See the [implementation plan](docs/IMPLEMENTATION_PLAN.md).

## Run the tests

```bash
npm ci
npm run typecheck
npm test        # needs Docker: Redis runs in Testcontainers
```
