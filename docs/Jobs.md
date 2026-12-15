# Jobs

The jobs module provides a decorator-based system for scheduling and running cron jobs with support for distributed locking, retry logic, and Redis-backed queuing. It's built on top of InversifyJS for dependency injection and uses `node-cron` for scheduling.

## Table of Contents

- [Overview](#overview)
- [Core Concepts](#core-concepts)
- [Quick Start](#quick-start)
- [Decorators](#decorators)
- [Configuration](#configuration)
- [Retries](#retries)
- [Idempotency Contract](#idempotency-contract)
- [Failure Behaviour](#failure-behaviour)
- [Monitoring Retries](#monitoring-retries)
- [JobRunner](#jobrunner)
- [RedisQueue](#redisqueue)
- [Distributed Locking](#distributed-locking)
- [Advanced Usage](#advanced-usage)
- [Best Practices](#best-practices)

## Overview

The jobs system supports two types of scheduled tasks:

1. **Simple Jobs**: Execute a single function on a schedule
2. **Query Jobs**: Generate a list of items via a query, then process each item through a job handler

Both types support:

- Configurable retry logic
- Distributed locking for multi-instance deployments
- Redis-backed queuing for reliable job processing
- Automatic error handling and logging

## Core Concepts

### Job Groups

Jobs are organized into groups using the `@cron` decorator. A job group is a class that contains related job methods.

### Query and Job Pairs

For processing multiple items:

- **Query**: A method that generates a list of items to process
- **Job**: A method that processes each individual item

The query and job must share the same name to be paired together.

### Scheduling

Jobs are scheduled using cron expressions. The module provides convenient decorators for common schedules.

## Quick Start

### Basic Setup

```typescript
import { cron, daily, Logger } from "octonet";
import { Container } from "inversify";
import { Redis } from "ioredis";
import { JobRunner } from "octonet/jobs/runner";

// 1. Define a job group
@cron("my-jobs")
class MyJobs {
  @daily("cleanup")
  async cleanupJob() {
    console.log("Running daily cleanup");
    // Your cleanup logic here
  }
}

// 2. Set up the runner
const container = new Container();
const redis = new Redis("redis://localhost:6379");
const logger = new Logger({ name: "jobs" });

const runner = new JobRunner(container);
await runner.start(redis, logger);
```

### Query-Based Job

```typescript
import { cron, job, query } from "octonet";

@cron("user-jobs")
class UserJobs {
  // Query generates the list of items
  @query("send-notifications")
  async getUsersToNotify() {
    // Return list of users to process
    return await db.getActiveUsers();
  }

  // Job processes each item from the query
  @job("send-notifications", "0 9 * * *") // Daily at 9 AM
  async sendNotification(user: User) {
    await emailService.send(user.email, "Daily Update");
  }
}
```

## Decorators

### @cron(name: string)

Marks a class as a job group. The class will be automatically made injectable.

**Parameters:**

- `name`: Unique identifier for the job group

```typescript
@cron("notifications")
class NotificationJobs {
  // Job methods here
}
```

### @job(name: string, schedule: string, config?: JobConfig)

Marks a method as a job handler that runs on a schedule.

**Parameters:**

- `name`: Job identifier (must match query name if using query-job pairing)
- `schedule`: Cron expression (e.g., `'0 0 * * *'` for daily at midnight)
- `config`: Optional configuration object

```typescript
@job('process-orders', '*/15 * * * *', {
  retry: { max_attempts: 4, backoff: ['30s', '2m', '10m'] },
  key: (order: Order) => order.id,
  maxComputeTime: '2h'
})
async processOrders(order: Order) {
  // Process order
}
```

See [JobConfig](#jobconfig) for every option. `key` is for a job with a query, and names each item.

### @query(name: string)

Marks a method as a data generator for a job. Must have the same name as the corresponding `@job`.

If the job's queue still holds items from an earlier run (for example after a Redis error), the runner works those items and skips the query for that run. Keep each run's query idempotent and size it so the queue drains well within the schedule's period.

**Parameters:**

- `name`: Must match the job name

```typescript
@query('process-orders')
async getPendingOrders() {
  return await db.orders.findPending();
}
```

### Convenience Decorators

Pre-configured decorators for common schedules:

#### @hourly(name: string, config?: JobConfig)

Runs every hour (at minute 0).

```typescript
@hourly('sync-data')
async syncData() {
  // Runs at 00:00, 01:00, 02:00, etc.
}
```

#### @daily(name: string, config?: JobConfig)

Runs daily at midnight.

```typescript
@daily('cleanup')
async cleanup() {
  // Runs at 00:00 every day
}
```

#### @weekly(name: string, config?: JobConfig)

Runs weekly on Sunday at midnight.

```typescript
@weekly('reports')
async generateWeeklyReport() {
  // Runs at 00:00 every Sunday
}
```

#### @monthly(name: string, config?: JobConfig)

Runs monthly on the 1st at midnight.

```typescript
@monthly('billing')
async processBilling() {
  // Runs at 00:00 on the 1st of each month
}
```

## Configuration

### JobConfig

Configuration object for jobs. The convenience decorators (`@hourly`, `@daily`, `@weekly`, `@monthly`) take the same object.

```typescript
interface JobConfig {
  /**
   * How often a failed run or item is attempted, and how long to wait between attempts.
   * When set, it takes the place of `retries` and `timeout`.
   */
  retry?: {
    /** Most times the work is run, counting the first attempt. @default 5 */
    max_attempts?: number;
    /** Delays before each rerun, in `ms` format. The last is reused once the list runs out. @default ['10s', '1m', '5m', '15m'] */
    backoff?: string[];
    /** How far each delay may stray either way, as a fraction from 0 to 1. @default 0.2 */
    jitter?: number;
    /** The longest any single wait can be, in `ms` format. @default no limit */
    max_delay?: string;
  };

  /**
   * Names the unit of work of a query item, so it can be told apart across attempts.
   * Required when a job with a query sets `retry`. Not allowed on a job without a query.
   */
  key?: (item: any) => string;

  /**
   * Alias of `retry.max_attempts - 1`, used when `retry` is not set.
   * @default 0
   */
  retries?: number;

  /**
   * Alias of the first delay, used when `retry` is not set. It doubles on each retry.
   * Not a per-job execution timeout: use `maxComputeTime` for that.
   * @default "10s"
   */
  timeout?: string;

  /**
   * How long a job would take. Used for distributed locking, and as how long an item's
   * lease holds while it retries.
   * @default "1h"
   */
  maxComputeTime?: string;
}
```

**Time Format:** Uses the `ms` package format (e.g., `'10s'`, `'5m'`, `'1h'`, `'2d'`)

#### retry

A job retries only when its handler throws `RetryError` (see [Error Handling](#error-handling)) and it allows more than one attempt. Setting `retry` turns retries on, unless `max_attempts` is `1`, and any field you leave out takes its default:

| Field | Meaning | Default |
| --- | --- | --- |
| `max_attempts` | Most times the work runs, counting the first. `1` never retries | `5` |
| `backoff` | Delay before each rerun. Attempt 1 failing waits `backoff[0]`, attempt 2 waits `backoff[1]`, and the last delay repeats. An empty list retries at once | `['10s', '1m', '5m', '15m']` |
| `jitter` | Each delay moves by up to this fraction of itself either way, so items that failed together do not all retry together. `0.2` turns `10s` into somewhere from `8s` to `12s` | `0.2` |
| `max_delay` | The longest any single wait can be. It is applied after the jitter, so it holds at the top of the spread | none |

The one wait `max_delay` does not limit is a retry that is deferred because another copy of the same `key` is still running. That is never shorter than a second.

#### key

`key` turns an item into a string that names its unit of work, such as `` `${plan.id}:${plan.due_date.toISOString()}` ``. It must be stable: the same item gives the same key on every attempt, never one derived from `uuid()` or the clock. Format a date explicitly: items are read back with ISO dates turned into `Date`s, and a `Date` written into a template string uses the server's time zone, so replicas in different zones would derive different keys. A job with a query that sets `retry` must set `key`, and a job without a query cannot.

#### retries and timeout

These are the older way to write the same policy, and still work when `retry` is not set:

```typescript
{ retries: 3, timeout: '30s' }
// is the same policy as
{ retry: { max_attempts: 4, backoff: ['30s', '60s', '120s'], jitter: 0 } }
```

Differences from `retry`:
- The delay doubles on each retry, and there is no jitter or `max_delay`.
- When `retry` is set, `retries` and `timeout` are ignored, so remove them. `{ retry: { max_attempts: 1 }, retries: 3 }` runs every item once.
- A job with `retries` above `0` has more than one attempt, so it retries from Redis, its runs as well as its items. Before, its items and its runs were retried in the process. A run retry now has to be due before the job's next scheduled run, so `retries: 5, timeout: '1h'` on an hourly job fails where it used to retry. Without a `key`, its items take no lease, and `effectID` throws for them.

With neither `retry` nor `retries`, a job runs once and is never retried.

#### Validation

A bad configuration stops the service at boot, with a message that names the field:

| Mistake | Message starts |
| --- | --- |
| `max_attempts` not an integer of 1 or more | `retry.max_attempts must be an integer of 1 or more` |
| `backoff` not a list, or a delay that does not parse or is negative | `retry.backoff must be a list of delays` / `retry.backoff must be a delay of 0 or more` |
| `jitter` not a number from 0 to 1 | `retry.jitter must be a number from 0 to 1` |
| `max_delay` not a delay of 0 or more | `retry.max_delay must be a delay of 0 or more` |
| `retries` not an integer of 0 or more | `retries must be an integer of 0 or more` |
| `timeout` not a delay of 0 or more | `timeout must be a delay of 0 or more` |
| a job with a query sets `retry` without `key` | `has a query and sets retry, so it must set key` |
| a job without a query sets `key` | `has no query, so it cannot set key` |

### Example Configurations

```typescript
// High-priority job: retries temporary failures a few times, quickly
@job('critical-sync', '*/5 * * * *', {
  retry: { max_attempts: 4, backoff: ['5s', '30s', '2m'], max_delay: '2m' },
  key: (account: Account) => account.id,
  maxComputeTime: '10m'
})

// Long-running job: runs once and is never retried
@job('heavy-computation', '0 2 * * *', {
  maxComputeTime: '4h'
})

// The older fields, for a job that already uses them
@job('legacy-sync', '0 * * * *', { retries: 2, timeout: '1m' })
```

## Retries

A job that allows more than one attempt (see [JobConfig](#jobconfig)) retries temporary failures from Redis. Pending retries survive restarts and deploys, and any replica can work them. A job that sets neither `retry` nor `retries` above `0` runs once and is never retried.

Redis keys below are named after the job's full name: its cron group's name in lower case, a dot, and the job's name as written. `@cron('Vault')` with `@job('PayInterest', ...)` is `vault.PayInterest`, and `@cron('vault')` with `@job('vault_payout', ...)` is `vault.vault_payout`.

### What gets retried

| What | Retried when | Where it waits |
| --- | --- | --- |
| An item of a job with a query | the handler throws `RetryError` and attempts are left | `<job>:retry`, a sorted set scored by when each item is due |
| A run | the query throws `RetryError` before queuing any item, or a job without a query throws it, and attempts are left | `<job>:run-retry`, a hash holding the next attempt and when it is due |

Any other error is a final failure. See [Error Handling](#error-handling).

### Item retries

1. The handler throws `RetryError` on attempt `n`, and `n` is below `max_attempts`. The item leaves `<job>:dead-letter` and goes into the retry set, due after the delay for attempt `n` (`backoff[n - 1]`, with jitter and `max_delay` applied). It counts as retried.
2. The retry poll finds items that are due and works them again with `attempt` set to `n + 1`.
3. The item succeeds and is done, or throws `RetryError` again and goes round again. When the last attempt fails, the item stays in `<job>:dead-letter`, counts as failed, and is logged once at error level with its `item_id` and payload.

#### The lease on a key

When a job sets `key`, an attempt first takes a lease on that key, `<job>:key:<key>`, held for up to `maxComputeTime`. If another copy of the same key already holds it, this copy waits instead of running: it goes back into the retry set, due after the first delay (and never in under a second), and it does not use up an attempt. This is what keeps two attempts of one unit of work from running at once, for example when the same item was queued twice, or an earlier attempt is still running on another replica. The lease expires after `maxComputeTime`, so set it above the longest an item can take: a handler that outlives its lease loses the protection, and another copy can start.

The lease belongs to a job whose policy allows more than one attempt. A job with `retry: { max_attempts: 1 }` builds its queue the older way, which has no `key`, so it takes no lease even when it sets `key`, and two copies of a key can run at the same time.

### Run retries

A run is one scheduled execution of the job. When it is retried:

- The next attempt is written to `<job>:run-retry` with the attempt number and the time it is due, and the run counts as retried. The job's lock is cut short so the retry can start when it is due.
- Any replica's poll claims the retry once it is due, and runs it with the same `scheduled_at` and the next attempt number. Only one replica claims it.
- A retry is only scheduled if it would be due at least 5 seconds before the job's next scheduled run. If not, the run counts as failed. Whether it fits is judged on the delay without its jitter, so a delay that fits is never refused because of a high draw: a drawn delay that runs past the window is held to its end. A delay longer than the time left before the next run is refused, such as a `1d` backoff on a daily job.
- If the next scheduled run arrives while a retry is still waiting, the new run replaces it, and the waiting retry counts as failed.
- A query that fails after it has queued some items is not retried. Its items are worked and the run counts as partial.

### The retry poll

`JobRunner.start()` starts a poll that runs every 5 seconds on every replica. On each tick, for every job with retries on, it does two separate pieces of work: it claims a run retry if one is due, and it works the items that are due. Each has its own guard, so a tick that finds the previous tick's run-retry work still going skips only that, and the same for the items. A job's due items can therefore run while its run retry is still executing: do not rely on the two being one after the other. A replica that is down does not stop the others. Pending retries stay in Redis through a deploy, and the next replica's poll works them with the new code.

### The info argument

A handler's last argument tells it which attempt it is on. A query function receives it too.

```typescript
interface JobInfo {
  job_name: string; // the job's full name, such as 'catalog.sync-product'
  attempt: number; // which attempt this is, starting from 1
  max_attempts: number; // the last attempt before giving up. 1 when retries are off
  key?: string; // for an item, key(item). For a run, the ISO timestamp of its tick
  scheduled_at?: Date; // runs only: when the schedule fired, to the second. The same on every retry
}
```

```typescript
@job('sync-product', '*/5 * * * *', {
  retry: { max_attempts: 3, backoff: ['30s', '5m'] },
  key: (product: Product) => product.id
})
async syncProduct(product: Product, info?: JobInfo) {
  this.logger.log('syncing product', { product_id: product.id, attempt: info?.attempt });
  await this.storefront.upsert(product);
}
```

The `key` and the job's name are what derive the same id for an effect on every attempt: see the [idempotency contract](#idempotency-contract).

## Idempotency Contract

A job may turn retries on only when running the same unit of work again cannot repeat an effect. octonet cannot see what a handler did before it threw, so this safety has to come from the handler and from the services it calls.

Retries are not the only way work runs twice: a worker can crash and the item be run again by hand, or the next scheduled query can select the same item. Rules 1 to 3 protect against all of them.

### The six rules

1. **Name the unit of work.** Set `key` from the item, for example the plan id plus the slot it is due in. Never derive it from `uuid()` or from the clock at run time, or each attempt gets a different key.
2. **Derive every effect's id from the key,** and send it wherever the effect lands: a wallet `transaction_id`, a transaction request id, a provider's idempotency key, an exchange's client order id. Use [`effectID`](#effectid) for this.
3. **Apply each effect at most once per id.** A local write uses a unique constraint, or a status check in the same database transaction. A remote receiver treats a repeated id as already done and returns the original result.
4. **Take periods from the item or the scheduled time,** never from `new Date()`. A retry after midnight then still pays the same day. Read it from `info.scheduled_at`, which is the same on every retry of the run. A query and a job without a query both receive it. An item's handler does not, so a query puts the period on each item.
5. **Let failures surface.** Rethrow temporary failures as `RetryError`, and do not catch and log what should be retried. A shared helper that classifies network, timeout and 5xx errors is planned; until it exists, test the errors you know are temporary in the handler, as in [Error Handling](#error-handling).
6. **Choose for effects nothing can deduplicate,** such as push notifications, email and SMS. Record "sent" before sending and risk a miss, or record it after and risk a repeat. Decide message by message, and prefer sending after the money has moved.

### effectID

```typescript
import { effectID } from '@risemaxi/octonet';

const payoutID = effectID(info, 'payout'); // a uuid
const creditID = effectID(info, 'credit'); // a different uuid
```

`effectID(info, effect)` derives one effect's id from the job's name, the item's `key` and the effect's name. It gives the same id on every attempt, on every replica and in every process, and a different one for another job, key or effect, so a receiver that deduplicates on it sees a retry as the work it already has.

- `info` is the info argument the handler was given. A job with a query must set `key`, since an item's key is what makes its ids stable. A job without a query uses the tick's timestamp as its key. A job's items throw it when they have no key, which includes a job with a query that sets only the older `retries` and no `key`.
- `effect` names the effect within the unit of work, such as `'request'`. It cannot contain `:`.
- It throws when `info.key` is blank, when `effect` is empty, or when `effect` or the job's name contains `:`, so two different effects can never share an id.
- The ids come from a fixed namespace that never changes. An id already sent to another service must come out the same next time, or a retry looks like new work.

Where an effect belongs to a transaction request, a service's own id scheme for the request's legs, such as `legId` in the wallets service, wins. `effectID` derives the request's id, and the leg id is derived from that.

### Worked example: a monthly interest payout

A job pays each active vault its interest once a month. Simplified, the changes that make it safe to retry:

| Rule | Before | To opt in |
| --- | --- | --- |
| 1. Key | none | the vault id plus the month, with the month put on the item by the query |
| 2. Ids | the payout rows and the wallet credit use `uuid()` | both ids come from `effectID` |
| 3. At most once | the only guard is that the vault is active | the payout insert is keyed by its derived id, so a repeat is treated as done and the handler goes on to the credit, which the wallet deduplicates |
| 4. Period | `subMonths(new Date(), 1)` inside the handler | the query takes the month from `info.scheduled_at` and puts it on the item |
| 5. Failures | whatever the call throws | temporary errors are rethrown as `RetryError` |
| 6. Notifications | sent after the credit | still sent after, accepting a rare duplicate |

```typescript
interface VaultMonth {
  vault_id: string;
  month: string; // '2026-11', fixed once when the query runs
}

@cron('vault')
class VaultJobs {
  @query('monthly-interest')
  async vaultsWithInterest(info: JobInfo): Promise<VaultMonth[]> {
    // the tick's month, not the clock's: a retry of this run after midnight pays the same month
    const month = format(subMonths(info.scheduled_at, 1), 'yyyy-MM');
    const vaults = await this.repo.activeVaults();
    return vaults.map(vault => ({ vault_id: vault.id, month }));
  }

  @job('monthly-interest', '30 1 26 * *', {
    retry: { max_attempts: 4, backoff: ['1m', '10m', '30m'] },
    key: (item: VaultMonth) => `${item.vault_id}:${item.month}`
  })
  async payInterest(item: VaultMonth, info?: JobInfo) {
    // both effects are inside the try, so a temporary failure from either one is retried
    try {
      // the payout row is unique on its id: a repeat finds it already done and goes on to the credit
      await this.repo.recordPayout(effectID(info, 'payout'), item.vault_id, item.month);

      // the wallet treats a repeated transaction id as already applied
      await this.wallets.credit(item.vault_id, effectID(info, 'credit'));
    } catch (error) {
      if (error.status === 503) {
        throw new RetryError(error);
      }
      throw error;
    }
  }
}
```

### The replay test

Every job that opts in ships with a replay test in the same pull request. It:

1. makes the handler fail after each effect in turn,
2. runs the handler again with the same item and info,
3. asserts that every effect happened exactly once.

Use random inputs, and fake each receiver so it deduplicates by id the way the real one does.

```typescript
// VaultJobs takes its repo and wallets clients in its constructor
it('applies each effect once, however far the first attempt got', async () => {
  const item = { vault_id: faker.datatype.uuid(), month: '2026-11' };
  const info = { job_name: 'vault.monthly-interest', key: `${item.vault_id}:${item.month}`, attempt: 1, max_attempts: 4 };

  for (const failAfter of ['payout', 'credit'] as const) {
    // fakes that store by id, so a repeated id changes nothing, as the real receivers do
    const payouts = new Map<string, string>();
    const credits = new Map<string, string>();

    // the first attempt crashes once, right after the chosen effect was applied
    let crashAfter: 'payout' | 'credit' | undefined = failAfter;
    const crashIf = (effect: 'payout' | 'credit') => {
      if (crashAfter === effect) {
        crashAfter = undefined;
        throw new RetryError(new Error(`crashed after the ${effect}`));
      }
    };

    const jobs = new VaultJobs(
      {
        recordPayout: async (id: string, vaultId: string) => {
          payouts.set(id, vaultId);
          crashIf('payout');
        }
      },
      {
        credit: async (_vaultId: string, id: string) => {
          credits.set(id, 'credited');
          crashIf('credit');
        }
      }
    );

    // only the crash we injected is expected: any other error fails the test
    try {
      await jobs.payInterest(item, info);
    } catch (error) {
      expect(error).to.be.instanceOf(RetryError);
    }
    await jobs.payInterest(item, { ...info, attempt: 2 });

    // a handler that made a new id on each attempt would leave two entries. Build `info.key` from
    // the job's own `key` function in a real test, so an unstable key is caught as well
    expect(payouts.size).to.eq(1);
    expect(credits.size).to.eq(1);
  }
});
```

A handler that passes a replay test applies each effect once however far an attempt got before it failed.

### What receivers must do

The contract is only as strong as the service on the other end. A receiver that is sent the same id twice must apply the effect once and answer the second time with the original result, or with success. A receiver that reports a repeat as a failure makes the retry look like one, and a receiver that ignores the id can apply the effect twice. Check each service your job calls before it opts in.

## Failure Behaviour

Handing an item to the retry set, and taking a due one back out, write the new copy before they remove the old, so a failed Redis command does not lose it. Retries do not recover an item whose worker dies part-way: that gap is described below.

| Situation | What happens | How it recovers |
| --- | --- | --- |
| The handler throws `RetryError` | Retried under the job's policy | Automatically |
| The handler throws any other error | The item stays in dead-letter and counts as failed | By hand, with `requeue()`, once the cause is fixed |
| The attempts are used up | The item stays in dead-letter and counts as failed | By hand, with `requeue()` |
| A worker dies mid-item: a deploy, a crash, an out-of-memory kill | The item stays in dead-letter as raw JSON and loses its attempt count. It is **not** retried | By hand. `requeue()` gives it a fresh set of attempts |
| A worker dies holding an item's lease | Other copies of that key are deferred until the lease expires, after `maxComputeTime` | Automatically, after expiry |
| A run dies part-way | Its pending attempt was taken at the start, so the count resets. The run counts as `abandoned` | The next scheduled run starts at attempt 1 |
| Handing an item to the retry set fails | The item is still in dead-letter, and the run fails | As a final failure |
| Taking a due item out of the retry set fails | The item stays in the retry set | On the next poll |
| The poll stops or falls behind | Retries wait past their due time | See [Monitoring Retries](#monitoring-retries) |
| A deploy lands while retries are pending | They stay in Redis, and the next replica's poll works them with the new code | Automatically |
| A job's `retry` is removed | Its pending retries stay in Redis and are not run. The job stops reporting `job.retry.items` too, so look at `<job>:retry` and `<job>:run-retry` in Redis | Turn it back on, or clear them by hand |
| Redis loses its data | Queued items, dead-letter and pending retries are gone, as queued items are today. The job's lock and the leases go too, so a second run can start while the first is still working | Not recovered. Idempotency is the only protection against the duplicate |

### What to know about `requeue()`

`requeue()` is the way back from a final failure, and it has limits:

- It pushes back everything in the dead-letter hash, including items that are still being worked. Run it only while the job is idle.
- A hash that has grown large holds every failure ever left in it, so `requeue()` would replay all of them. Clear or archive a job's dead-letter hash before relying on it.

### Known gaps

- A worker that dies part-way through an item leaves it in dead-letter with no retry. Today the only recovery is `requeue()`. Whether the runner should wait for items in progress when it shuts down, or reclaim them, is an open decision.
- In `work()`, taking an item off the queue and backing it up to dead-letter are two Redis commands, not one. A crash, or a Redis error, between them loses the item. This was true before retries.

## Monitoring Retries

octonet records job metrics through the OpenTelemetry meter `@risemaxi/octonet`, so they appear wherever your service exports its metrics. Every metric carries a `job_name` attribute.

### Metrics

| Metric | What it tells you with retries on |
| --- | --- |
| `job.runs`, by `outcome` | `success`, `failed`, `query_failed`, `partial`, `abandoned` and `retried`. `retried` is a run that will be attempted again, so it is not a failure. `failed` and `query_failed` are final: the attempts are used up, or a retry could not be scheduled in time. `partial` is a run whose query yielded some batches and then threw: those items were worked, the rest were never loaded, and the run is not retried |
| `job.items`, by `outcome` | `success`, `failed` and `retried`. An item that is retried counts as `retried` once for each attempt that hands it back, and later as `success` or `failed` |
| `job.last_run.items`, by `outcome` | The items the most recent run worked, across all replicas, including `retried`. Items that are retried later, by the poll, are not attributed to that run, so an item can still show as `retried` here after it has succeeded on a retry. Use `job.items` for the running totals |
| `job.retry.items` | Items waiting in the retry set |
| `job.retry.oldest_due.timestamp` | When the oldest pending retry, of an item or a run, is due. `0` when nothing is pending |
| `job.retry.max_attempts` | How many attempts the job allows. `1` when retries are off |
| `job.dead_letter.items` | Failed items plus items being worked right now. Not only failures |
| `job.next_due_after_start.timestamp` | The next scheduled run after the job's lock is expected to expire. A pending run retry cuts the lock short, so this moves with it |

### Logs

- A retried item logs one line at info level, `item will be retried`, with `outcome`, `key`, `item_id`, `attempt`, `max_attempts` and the error's message.
- An item whose attempts are used up logs once at error level, with `key`, `item_id`, `attempt`, `max_attempts` and its payload.
- Each run logs `job finished` with `outcome`, `attempt`, `max_attempts`, `key` and the duration. A retried run is logged at info level and not as an error.

### Reading the signals

- **Failures that need a person.** Count `job.items` with `outcome: failed` and `job.runs` with `failed`, `query_failed` or `partial`. With retries on, these are final, so they are the signals that need a person. `partial` matters on its own: its items may all succeed, so no failed item count rises while the rest of the data was never loaded. `retried` alone is not a problem.
- **Retries that are not being worked.** `job.retry.oldest_due.timestamp` is `0` when nothing is pending, so ignore it then. A positive value in the past by more than the poll interval means the poll is stopped or behind. If it stays behind for ten minutes, retries are stuck.
- **A backlog.** `job.retry.items` that keeps growing means failures arrive faster than retries clear them.
- **Retries nobody will run.** If you remove `retry` from a job, its pending retries stay in Redis and are not run, and the retry metrics stop being reported for it. Check `ZCARD <job>:retry` and `HEXISTS <job>:run-retry due` first, and clear them or turn `retry` back on. Use `HEXISTS` on `due`: the hash keeps an `execution` field after a retry is claimed, so `EXISTS` can be true when nothing is pending.

octonet emits these metrics and does not ship dashboards or alert rules with them. Build whatever alerts you need in your service's monitoring from the signals above.

## JobRunner

The `JobRunner` class manages job lifecycle and execution.

### Constructor

```typescript
new JobRunner(container: Container)
```

**Parameters:**

- `container`: InversifyJS container with job groups

### Methods

#### start(redis: Redis, logger: Logger, options?: { poll_interval?: string })

Starts all scheduled jobs, processes any pending queue items, and starts the [retry poll](#the-retry-poll).

```typescript
const runner = new JobRunner(container);
await runner.start(redis, logger);
```

**Options:**

- `poll_interval`: how often pending retries are looked for, in `ms` format. Defaults to `'5s'` and must be between `1ms` and about 24 days, or `start` throws. It is meant for tests. A retry is only scheduled when it is due 5 seconds before the next scheduled run, and it is refused once that run is due, so a longer interval does not run a retry late. It can make a retry miss its window: the next scheduled run then replaces it, and the retry counts as failed.

```typescript
// check for due retries every 100ms, so a test does not wait seconds
await runner.start(redis, logger, { poll_interval: '100ms' });
```

Calling `start` again, without `stop` in between, schedules a second set of tasks and leaves the first running.

#### run(job: string)

Manually triggers a specific job.

```typescript
runner.run("notifications.send-daily");
```

#### stop(job?: string)

Stops scheduled tasks. Optionally specify a job name to stop only that job.

```typescript
// Stop all jobs
runner.stop();

// Stop specific job
runner.stop("notifications.send-daily");
```

**Note:** Jobs currently running will complete; only future schedules are cancelled.

The job name is the one the job is registered under: its cron group's name in lower case, a dot, and the job's name (`'notifications.send-daily'`). A job that has been stopped is also taken out of the retry poll until `start` is called again, so its pending retries wait. `stop()` with no name also stops the poll.

### Complete Example

```typescript
import { Container } from "inversify";
import { Redis } from "ioredis";
import { Logger } from "octonet";
import { JobRunner } from "octonet/jobs/runner";

const container = new Container();
const redis = new Redis(process.env.REDIS_URL);
const logger = new Logger({ name: "job-runner" });

const runner = new JobRunner(container);

// Start all jobs
await runner.start(redis, logger);

// Manually trigger a job
await runner.run("my-jobs.cleanup");

// Graceful shutdown
process.on("SIGTERM", () => {
  runner.stop();
  redis.quit();
});
```

## RedisQueue

A Redis-backed queue for processing jobs in serial order, with retries that either run in the process or wait in Redis.

### Constructor

There are two forms.

```typescript
// Retries run in the process
new RedisQueue<T>(
  name: string,
  redis: Redis,
  retries?: number,
  timeout?: string
)

// Retries wait in Redis until they are due
new RedisQueue<T>(
  name: string,
  redis: Redis,
  options: {
    retry: JobRetryConfig;
    key?: (item: T) => string;
    lease?: string;
  }
)
```

**Parameters:**

- `name`: Queue identifier
- `redis`: Redis instance
- `retries`: Number of retry attempts (default: 3)
- `timeout`: Delay between retry attempts for a failed job  (default: '10s')
- `options.retry`: The retry policy, with the same fields as [`retry` in JobConfig](#retry). Missing fields take their defaults
- `options.key`: Names an item's unit of work. With it, an attempt holds a lease on `<name>:key:<key>` while it runs, and another copy of the same key is deferred. It must return a non-empty string, or the item is counted as failed. Without it no lease is taken
- `options.lease`: How long a lease is held if its attempt never releases it, such as when its worker dies. Defaults to `'1h'`, and is meant to be the job's `maxComputeTime`. Only used with `key`

With the first form, a failed item is retried again in the process, after a delay that doubles, and is lost to the retry if the process dies. With the second, an item that throws `RetryError` moves to `<name>:retry` and is worked again when due, whichever process polls it: see [Retries](#retries). Only `RetryError` retries in either form.

### Methods

#### fill(items: T[] | AsyncGenerator<T[]>)

Adds items to the queue. Won't add if queue already has items.

```typescript
const queue = new RedisQueue("emails", redis);
await queue.fill([user1, user2, user3]);

// Or with async generator
async function* getUsers() {
  for (const batch of largeUserList) {
    yield batch;
  }
}
await queue.fill(getUsers());
```

**Returns:** `boolean` - `true` if items were added, `false` if queue already had items

#### work(handler: (t: T, attempt: number) => Promise<void>, logger?: Logger, parallelism?: number)

Processes all items in the queue using the provided handler. `attempt` is which attempt this is, starting from 1.

```typescript
await queue.work(
  async user => {
    await sendEmail(user);
  },
  logger,
  5 // Process 5 items in parallel
);
```

**Parameters:**

- `handler`: Async function to process each item
- `logger`: Optional logger for tracking
- `parallelism`: Number of concurrent workers (default: 1)

#### workDue(handler: (t: T, attempt: number) => Promise<void>, logger?: Logger)

Works the items in the retry set that are due, one at a time, and returns when none is left. It is for the second form of the constructor. `JobRunner` calls it from its retry poll, so you only call it yourself when you use the queue on its own.

```typescript
const counts = await queue.workDue(async (order, attempt) => {
  await processOrder(order);
});
// { success: 3, failed: 0, retried: 1 }
```

**Returns:** the counts of items that succeeded, failed, and were handed back to the retry set.

#### length()

Returns the number of items remaining in the queue.

```typescript
const count = await queue.length();
```

#### requeue()

Moves everything in the dead-letter hash back to the main queue, each with a fresh set of attempts. Run it only while the job is idle, since items still being worked are in the hash too, and not on a hash that has grown large without clearing it first: see [Failure Behaviour](#failure-behaviour).

```typescript
const hadFailures = await queue.requeue();
```

**Returns:** `boolean` - `true` if there were failed jobs to requeue

### Standalone Usage

You can use `RedisQueue` independently of the job system:

```typescript
import { RedisQueue } from "octonet/jobs/queue";
import { Redis } from "ioredis";

const redis = new Redis();
const queue = new RedisQueue<Order>("orders", redis, 3, "10s");

// Producer
await queue.fill(await getOrders());

// Consumer
await queue.work(
  async order => {
    await processOrder(order);
  },
  logger,
  10
);
```

To retry from Redis on your own, use the second form and call `workDue` on a timer:

```typescript
const queue = new RedisQueue<Order>('orders', redis, {
  retry: { max_attempts: 4, backoff: ['30s', '2m', '10m'] },
  key: order => order.id
});

await queue.fill(await getOrders());
await queue.work(handleOrder, logger);

// retries that fall due are worked here, on every replica
async function workRetries() {
  try {
    await queue.workDue(handleOrder, logger);
  } catch (error) {
    logger.error(error);
  }
}
setInterval(workRetries, 5000);
```

## Distributed Locking

The jobs system uses Redis-based distributed locks to ensure only one instance processes a job at a time.

### acquireLock

```typescript
async function acquireLock(redis: Redis, group: string, owner: string, period: string): Promise<boolean>;
```

Attempts to acquire a distributed lock.

**Parameters:**

- `redis`: Redis instance
- `group`: Lock group/name
- `owner`: Unique ID of the requester
- `period`: How long to hold the lock (e.g., `'5m'`)

**Returns:** `true` if lock was acquired, `false` otherwise

```typescript
import { acquireLock } from "octonet/jobs/runner";

const lockAcquired = await acquireLock(redis, "critical-job", processId, "10m");

if (lockAcquired) {
  // Execute critical section
}
```

### releaseLock

```typescript
async function releaseLock(redis: Redis, group: string, owner: string): Promise<boolean>;
```

Releases a lock if the caller owns it.

**Parameters:**

- `redis`: Redis instance
- `group`: Lock group/name
- `owner`: Unique ID of the requester

**Returns:** `true` if lock was released, `false` if not owned or expired

```typescript
import { releaseLock } from "octonet/jobs/runner";

await releaseLock(redis, "critical-job", processId);
```

### Lock Behavior

- Locks automatically expire after the specified period
- Only the lock owner can release it
- If a lock expires, another process can acquire it
- The job system automatically handles locking for scheduled jobs

## Advanced Usage

### Multiple Job Groups

```typescript
@cron("notifications")
class NotificationJobs {
  @daily("email-digest")
  async sendDigest() {
    // ...
  }
}

@cron("analytics")
class AnalyticsJobs {
  @hourly("track-metrics")
  async trackMetrics() {
    // ...
  }
}

// Both groups will be automatically registered
const runner = new JobRunner(container);
```

### Dependency Injection

Job classes support full dependency injection:

```typescript
@cron("orders")
class OrderJobs {
  @inject(OrderService) private orderService: OrderService;
  @inject(EmailService) private emailService: EmailService;

  @query("process-pending")
  async getPendingOrders() {
    return this.orderService.findPending();
  }

  @job("process-pending", "*/10 * * * *")
  async processOrder(order: Order) {
    await this.orderService.process(order);
    await this.emailService.sendConfirmation(order);
  }
}
```

### Complex Scheduling

Use full cron syntax for custom schedules:

```typescript
// Every 15 minutes during business hours (9 AM - 5 PM) on weekdays
@job('sync', '*/15 9-17 * * 1-5')
async syncData() {
  // ...
}

// At 2:30 AM on the 1st and 15th of each month
@job('semi-monthly', '30 2 1,15 * *')
async semiMonthlyReport() {
  // ...
}
```

### Error Handling

What a handler's outcome means:

| The handler | What happens |
| --- | --- |
| Returns | The item (or run) succeeded |
| Throws `RetryError` | A temporary failure. It is retried later if the job allows more than one attempt (see [Retries](#retries)). With one attempt, or once the attempts are used up, it fails |
| Throws any other error | It fails at once and is never retried. An item stays in the job's `<name>:dead-letter` hash and counts as failed; a run counts as failed |
| Catches the error and returns | It succeeded. Nothing is retried and nothing counts as failed, so log what you swallow |

Only `RetryError` retries, and only work that is safe to repeat should throw it. octonet cannot see what a handler did before it threw, so before turning retries on, read the [idempotency contract](#idempotency-contract).

```typescript
import { RetryError } from '@risemaxi/octonet';

@cron('catalog')
class CatalogJobs {
  @query('sync-product')
  async changedProducts(): Promise<Product[]> {
    return this.products.changedSince(startOfDay());
  }

  @job('sync-product', '*/5 * * * *', {
    retry: { max_attempts: 3, backoff: ['30s', '5m'] },
    key: (product: Product) => product.id
  })
  async syncProduct(product: Product) {
    try {
      // an upsert by product id, so running it twice leaves the same result
      await this.storefront.upsert(product);
    } catch (error) {
      if (error.status === 503) {
        // temporary: retried after 30s, then 5m
        throw new RetryError(error);
      }
      // anything else is a final failure: it stays in dead-letter and counts as failed
      throw error;
    }
  }
}
```

### Async Generators for Large Datasets

For memory-efficient processing of large datasets:

```typescript
@cron("big-data")
class BigDataJobs {
  @query("process-millions")
  async *getRecords() {
    let offset = 0;
    const batchSize = 1000;

    let batch: Record[];
    do {
      batch = await db.getRecords(offset, batchSize);
      if (batch.length > 0) {
        yield batch;
        offset += batchSize;
      }
    } while (batch.length > 0);
  }

  @job("process-millions", "0 3 * * *", { maxComputeTime: "6h" })
  async processRecord(record: Record) {
    await processLargeRecord(record);
  }
}
```

## Best Practices

### 1. Choose Appropriate maxComputeTime

Set `maxComputeTime` based on realistic job duration to prevent lock contention:

```typescript
// Short job - 10 minutes is plenty
@job('quick-sync', '*/5 * * * *', { maxComputeTime: '10m' })

// Long job - give it enough time
@job('data-migration', '0 2 * * *', { maxComputeTime: '4h' })
```

### 2. Use Retries Wisely

- A job retries only when its handler throws `RetryError`. Any other error is a final failure, so decide which failures are temporary
- Leave retries off, the default of one attempt, for best-effort work where an occasional failure is acceptable
- Turn them on only for work that is safe to run twice: derive every effect's id from the item's `key`, as set out in the [idempotency contract](#idempotency-contract)
- Choose `backoff` delays that reach past the outage you expect to ride out, and keep them short enough to fall before the job's next scheduled run. A run retry that would not be due a few seconds before the next tick is not scheduled
- `retries` and `timeout` still work and stand for the same policy. Prefer `retry`, which also lets you set `jitter` and `max_delay`

```typescript
// Critical and safe to repeat: temporary failures are retried after 30s, 2m, then 10m
@job('payment-reconciliation', '*/5 * * * *', {
  retry: { max_attempts: 4, backoff: ['30s', '2m', '10m'] },
  key: (payment: Payment) => payment.id
})

// Best-effort: runs once and is not retried
@job('cache-warmup', '0 * * * *')
```

### 3. Naming Conventions

Use descriptive, hierarchical names:

```typescript
@cron('user-management')
class UserJobs {
  @daily('cleanup-inactive')
  // Job name will be: "user-management.cleanup-inactive"
}
```

### 4. Monitor Queue Length

Check queue length to monitor job health:

```typescript
@cron("monitoring")
class MonitoringJobs {
  @hourly("check-queues")
  async checkQueues() {
    const queue = new RedisQueue("critical-jobs", redis);
    const length = await queue.length();

    if (length > 1000) {
      await alertTeam("Queue backlog detected");
    }
  }
}
```

### 5. Graceful Shutdown

Stop scheduling jobs before you exit:

```typescript
const cleanup = async () => {
  runner.stop(); // Stop scheduling new jobs
  await redis.quit(); // Close Redis connection
  process.exit(0);
};

process.on("SIGTERM", cleanup);
process.on("SIGINT", cleanup);
```

`stop()` does not wait for items that are being worked. An item whose worker exits mid-attempt stays in dead-letter and is not retried: see [Failure Behaviour](#failure-behaviour).

### 6. Handle Query Failures

A query that cannot load its data should fail, so the run is recorded as failed and, when the job allows more than one attempt, retried. Rethrow temporary failures as `RetryError` and let other errors through:

```typescript
@query('fetch-data')
async fetchData() {
  try {
    return await externalAPI.getData();
  } catch (error) {
    if (error.status === 503) {
      // a temporary failure: the run is retried
      throw new RetryError(error);
    }
    throw error;
  }
}
```

Do not catch the error and return `[]`. An empty list is a successful run with nothing to do, so the failure is never retried and nothing records it.

### 7. Use Parallelism Appropriately

Balance throughput with resource usage:

```typescript
// CPU-intensive: low parallelism
await queue.work(cpuHeavyTask, logger, 2);

// I/O-bound: higher parallelism
await queue.work(apiCall, logger, 20);
```

### 8. Test Jobs Independently

Jobs can be tested without the scheduler:

```typescript
describe("OrderJobs", () => {
  it("should process orders", async () => {
    const jobs = new OrderJobs(orderService, emailService);
    const orders = await jobs.getPendingOrders();

    for (const order of orders) {
      await jobs.processOrder(order);
    }

    expect(orderService.process).toHaveBeenCalled();
  });
});
```

## See Also

- [Logging](https://github.com/risevest/octonet/blob/master/docs/Logging.md) - For job logging and monitoring
- [AMQP](https://github.com/risevest/octonet/blob/master/docs/AMQP.md) - For message queue-based job patterns
- [Redis](https://redis.io/commands) - Redis commands reference
- [node-cron](https://www.npmjs.com/package/node-cron) - Cron expression syntax
