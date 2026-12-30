# 0001. Retryable jobs: shared retry types, derived ids and three design decisions

- Status: proposed
- Date: 2026-12-07, updated 2026-12-17
- Tracking issue: #143 (ticket M0-1, #144)
- Needs approval from: the author of #138, and Operation RECON's tech lead

## Context

Retryable jobs let a `@job` item or run that throws `RetryError` be tried again after a delay, up to a limit, instead of waiting for the next schedule. Consumer retries (#138, issue #136) add the same thing to AMQP and NATS consumers. Both define a retry config and the attempt passed to handlers, so they need one set of types.

Operation RECON (risevest/rise-moneyio#1327) derives wallet leg ids with each service's `legId(requestId, leg)` and builds a temporary-error classifier inside rise-moneyio. Job retries need both, so how they fit together has to be settled before code is written.

## Decisions

### 1. One set of retry types, in `src/retry.ts`

`src/retry.ts` exports:

- `RetryConfig`: `{ max_attempts?: number; backoff?: string[] }`, as in #138. Jobs extend it as `JobRetryConfig`, which adds `jitter` and `max_delay` (decision 4).
- `DeliveryInfo`: `{ attempt: number; max_attempts: number }`, as in #138. `attempt` starts at 1.
- The defaults: 5 attempts, backoff `["10s", "1m", "5m", "15m"]`, as in #138.
- `retryDelay(policy, attempt)`: the delay before a job's next attempt. NATS consumers keep their own delay lookup in `src/mq/nats/consumers.ts`, since they do not use jitter or a maximum delay.

`src/mq` re-exports them, so #138's public API does not change. Jobs add `JobInfo extends DeliveryInfo` with `job_name`, `key` and, for runs, `scheduled_at`.

#138 merged first, on 2026-12-12, with the types in `src/mq`. The job work (#163) moves them into `src/retry.ts`.

### 2. `effectID` derives request ids; `legId` derives legs

`effectID(info, effect)` returns `uuidv5("<job_name>:<key>:<effect>", NAMESPACE)`. The namespace is fixed, and a test pins a known output. It throws when the job sets no `key`, and when the job name or the effect contains `:`, so two different effects can never share an id.

- A job uses `effectID` to derive the id of the request it creates, so every retry of an item reuses the same id.
- Where a service has `legId`, each leg of that request is `legId(requestId, leg)`. The job does not call `effectID` for legs.
- Where a service has no `legId`, the job uses `effectID` for each effect.

For a flow on a RECON state machine, RECON owns recovery once the first state is committed. A job retry only re-triggers the transition.

### 3. Drain items in progress on shutdown (TRPD 16.1)

On SIGTERM the job runner stops taking new items and waits for the ones in progress, up to a deadline. An item still running at the deadline stays in dead-letter, as it does today.

The deadline must be shorter than the pod's termination grace period. The value is set in M3-1.

Reclaiming items after a hard kill (a crash or an out-of-memory kill) is out of scope. It needs a lease on items in progress, which is a separate design. The per-key lease in #166 is not that lease: it stops two copies of the same key running together, and does not put a killed item back in the queue.

Work: M3-1 in octonet, then one wiring ticket per service (M3-2).

### 4. Backoff gets jitter and a maximum delay (TRPD 16.2)

`retryDelay` applies jitter to the configured delay and caps the result, so items that failed together during an outage do not all come due at once.

Decided, as built in #170:

- Jitter of plus or minus 20% of the configured delay, so a 10s delay becomes one between 8s and 12s. A job can set `jitter` from 0 to 1. This keeps the average delay equal to the configured one.
- No maximum delay by default. A job can set `max_delay`, which is applied after the jitter. The default backoff tops out at 15 minutes, so a default limit would only ever shorten a delay a job chose on purpose.

Jitter and `max_delay` apply to jobs only. Consumers keep the delays in #138.

Work: M1-8.

### 5. `toRetryable` lives in octonet (TRPD 16.5)

`toRetryable(err)` turns temporary errors into `RetryError`. Jobs in all eight services need it, so octonet exports it. As built in #174, a temporary error is:

- a network or DNS failure, or a request timeout;
- HTTP 408, 429 and 5xx, except 501 and 505. Every other status stays permanent, including other 4xx responses and anything from 600 up;
- a Postgres error that means the statement did not take effect: a serialization failure, a deadlock, a server restart, too many connections, or a lost connection;
- a timeout getting a connection from the Knex pool. A Knex query timeout stays permanent, because the query may still commit.

A failure on the commit statement is not temporary, because the transaction may have committed. There are two exceptions: a commit that Postgres reports as rolled back (a serialization failure or a deadlock), and a commit that was never sent because the client had already lost its connection. The check recognises the bare `COMMIT;` that Knex sends. No service writes its own commit statement, so a commit written any other way is not recognised.

A `RetryError` passed in is returned as it is, whatever it wraps, because the caller asked for that retry.

RECON's helper in rise-moneyio (RECON M0-2, rise-moneyio#1330) uses the octonet export instead of keeping its own copy. This needs RECON's agreement, on the list above as well as on where the function lives.

Work: M1-9.

## Consequences

- The job work moves #138's types without changing its public API.
- Every service derives ids the same way, and a leg id never depends on which attempt created it.
- Deploys stop sending items in progress to dead-letter, as long as an item finishes before the deadline. Hard kills still do.
- After an outage, retries spread over time instead of arriving together.
- RECON and the job work share one definition of a temporary error.
