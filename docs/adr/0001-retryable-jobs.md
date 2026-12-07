# 0001. Retryable jobs: shared retry types, derived ids and three design decisions

- Status: proposed
- Date: 2026-12-07
- Tracking issue: #143 (ticket M0-1, #144)
- Needs approval from: the author of #138, and Operation RECON's tech lead

## Context

Retryable jobs let a `@job` item or run that throws `RetryError` be tried again after a delay, up to a limit, instead of waiting for the next schedule. Consumer retries (#138, issue #136) add the same thing to AMQP and NATS consumers. Both define a retry config and the attempt passed to handlers, so they need one set of types.

Operation RECON (risevest/rise-moneyio#1327) derives wallet leg ids with each service's `legId(requestId, leg)` and builds a temporary-error classifier inside rise-moneyio. Job retries need both, so how they fit together has to be settled before code is written.

## Decisions

### 1. One set of retry types, in `src/retry.ts`

`src/retry.ts` exports:

- `RetryConfig`: `{ max_attempts?: number; backoff?: string[] }`, as in #138.
- `DeliveryInfo`: `{ attempt: number; max_attempts: number }`, as in #138. `attempt` starts at 1.
- The defaults: 5 attempts, backoff `["10s", "1m", "5m", "15m"]`, as in #138.
- `retryDelay(backoff, attempt)`: the delay before the next attempt.

`src/mq` re-exports them, so #138's public API does not change. Jobs add `JobInfo extends DeliveryInfo` with `job_name`, `key` and, for runs, `scheduled_at`.

Whichever of #138 and the job work merges second moves the types into `src/retry.ts`.

### 2. `effectID` derives request ids; `legId` derives legs

`effectID(info, effect)` returns `uuidv5("<job_name>:<key>:<effect>", NAMESPACE)`. The namespace is fixed, and a test pins a known output.

- A job uses `effectID` to derive the id of the request it creates, so every retry of an item reuses the same id.
- Where a service has `legId`, each leg of that request is `legId(requestId, leg)`. The job does not call `effectID` for legs.
- Where a service has no `legId`, the job uses `effectID` for each effect.

For a flow on a RECON state machine, RECON owns recovery once the first state is committed. A job retry only re-triggers the transition.

### 3. Drain items in progress on shutdown (TRPD 16.1)

On SIGTERM the job runner stops taking new items and waits for the ones in progress, up to a deadline. An item still running at the deadline stays in dead-letter, as it does today.

The deadline must be shorter than the pod's termination grace period. The value is set in M3-1.

Reclaiming items after a hard kill (a crash or an out-of-memory kill) is out of scope. It needs a lease on items in progress, which is a separate design.

Work: M3-1 in octonet, then one wiring ticket per service (M3-2).

### 4. Backoff gets jitter and a maximum delay (TRPD 16.2)

`retryDelay` applies jitter to the configured delay and caps the result, so items that failed together during an outage do not all come due at once.

Proposed, for review in M1-8:

- Equal jitter: half the configured delay, plus a random amount up to the other half.
- A maximum delay of 1 hour, configurable per job.

Consumers get the same behaviour only if the author of #138 agrees; until then it applies to jobs.

Work: M1-8.

### 5. `toRetryable` lives in octonet (TRPD 16.5)

`toRetryable(err)` turns temporary errors into `RetryError`: network errors, timeouts, HTTP 429 and 5xx. Other 4xx responses stay permanent. Jobs in all eight services need it, so octonet exports it.

RECON's helper in rise-moneyio (RECON M0-2, rise-moneyio#1330) uses the octonet export instead of keeping its own copy. This needs RECON's agreement.

Work: M1-9.

## Consequences

- #138 and the job work can merge in either order without changing each other's public API.
- Every service derives ids the same way, and a leg id never depends on which attempt created it.
- Deploys stop sending items in progress to dead-letter, as long as an item finishes before the deadline. Hard kills still do.
- After an outage, retries spread over time instead of arriving together.
- RECON and the job work share one definition of a temporary error.
