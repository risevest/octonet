import {
  ExitError,
  JobInfo,
  RetryError,
  delayMs,
  markLogged,
  retriesOn,
  retryDelay,
  takeLogged,
  wrapHandler
} from "../retry";
import { ItemCounts, JobTelemetry, RunOutcome, nextDueAfter } from "./telemetry";
import { Job, getJobs } from "./decorators";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import cron, { ScheduledTask } from "node-cron";

import { Container } from "inversify";
import { Logger } from "../logging/logger";
import { Redis } from "ioredis";
import { RedisQueue } from "./queue";
import ms from "ms";
import { v4 as uuid } from "uuid";

export interface StartOptions {
  /**
   * how often pending retries are looked for, in `ms` format. Defaults to 5s. A retry is only
   * scheduled when it is due `RETRY_POLL_INTERVAL` before the next tick, so a longer interval can
   * let one be claimed after its tick. Meant for tests
   */
  poll_interval?: string;
}

export interface StopOptions {
  /**
   * how long `stop()` waits for the work in progress, in `ms` format. Defaults to 20s, inside the
   * 30s Kubernetes gives a pod to shut down
   */
  deadline?: string;
}

const DEFAULT_STOP_DEADLINE = "20s";

interface ScheduledJob<T> extends Job<T> {
  task: ScheduledTask;
}

export class JobRunner {
  private jobs: ScheduledJob<any>[];
  private lockID: string;
  private telemetry: JobTelemetry;
  private poller: NodeJS.Timeout;
  private polling = new Set<string>();
  private stopped = new Set<string>();
  private inProgress = new Set<Promise<unknown>>();
  private stopping = new AbortController();

  /**
   * Set up a job runner to run jobs attached using the cron decorators
   * @param container inversify container to load all jobs
   * @param retries number of times to retry failed queries. set to 0 to run single attempts
   * @param timeout minimum timeout before first retry
   */
  constructor(container: Container) {
    this.jobs = getJobs(container).map(j => ({ ...j, task: null }));
    this.lockID = uuid();
  }

  /**
   * Schedule the jobs that have been extracted. Will run query job handlers
   * immediately if they have pending jobs on the queue
   * @param redis redis for storing pending jobs
   * @param logger logger to track jobs
   * @param options how the runner is run
   */
  async start(redis: Redis, logger: Logger, options: StartOptions = {}) {
    const interval = pollInterval(options.poll_interval);
    this.stopped.clear();
    this.stopping = new AbortController();
    const preruns = [];
    this.telemetry?.close();
    this.telemetry = new JobTelemetry(redis, this.jobs, logger);

    for (const j of this.jobs) {
      j.job = wrapHandler(logger, j.job);

      // schedule job for later
      j.task = cron.schedule(j.schedule, () =>
        this.track(
          runJob(redis, this.lockID, j, logger, this.telemetry, this.stopping.signal).catch((err: unknown) => {
            // runs log their own failures
            if (!takeLogged(err)) {
              logger.error(unwrap(err), { job_name: j.name });
            }
          })
        )
      );

      // only immediately run if a setup exists.
      if (j.query) {
        const queue = queueFor(j, redis);
        // we don't need to fill if queue already has items
        preruns.push(this.track(workQueue(queue, j, logger, this.telemetry, undefined, this.stopping.signal)));
      }
    }

    // pending retries are picked up on a fixed beat
    clearInterval(this.poller);
    this.poller = setInterval(() => this.track(this.poll(redis, logger)), interval);
    this.poller.unref?.();

    await Promise.all(preruns);
    return;
  }

  /**
   * Work the pending retries of every job that has retries on: its run retry, and for a job with
   * a query, its items that are due. Each is its own path, so one failing does not stop the other
   * or the other jobs, and a path that an earlier poll is still working on is skipped. It never
   * rejects, since nothing awaits the interval that calls it
   */
  private async poll(redis: Redis, logger: Logger) {
    const logFailure = (j: Job<unknown>) => (err: unknown) => {
      // runs log their own failures
      if (!takeLogged(err)) {
        logger.error(unwrap(err), { job_name: j.name });
      }
    };

    const path = async (j: Job<unknown>, name: string, work: () => Promise<unknown>) => {
      const id = `${j.name}:${name}`;
      if (this.polling.has(id)) {
        return;
      }

      this.polling.add(id);
      try {
        await work();
      } catch (err) {
        logFailure(j)(err);
      } finally {
        this.polling.delete(id);
      }
    };

    await Promise.allSettled(
      this.jobs
        .filter(j => retriesOn(j.retry) && !this.stopped.has(j.name))
        .flatMap(j => [
          path(j, "run", () => claimRunRetry(redis, this.lockID, j, logger, this.telemetry, this.stopping.signal)),
          j.query
            ? path(j, "items", () => workDueItems(queueFor(j, redis), j, logger, this.telemetry, this.stopping.signal))
            : undefined
        ])
    );
  }

  /**
   * Run a named task manually
   * @param job name of the jub to run
   */
  run(job: string) {
    const task = this.jobs.find(j => j.name === job)?.task;
    if (!task) {
      return;
    }

    // now is not on the TS definitittion
    task["now"]();
  }

  /**
   * Stop every schedule and the retry poll, then wait for the work in progress. Runs take no new
   * item, and the items in progress finish, so none is left in dead-letter. It resolves once they
   * have, or at the deadline if they have not.
   * @param options how long to wait
   */
  async stop(options?: StopOptions): Promise<void>;
  /**
   * Cancel a job's schedule and take it out of retry polling until the runner is started again.
   * A run of it in progress still completes, and this does not wait for it.
   * @param job name of the job to be stopped, as registered: the cron group's name in lower case,
   * a dot and the job's name
   */
  async stop(job: string): Promise<void>;
  async stop(jobOrOptions?: string | StopOptions) {
    if (typeof jobOrOptions === "string" && jobOrOptions) {
      const found = this.jobs.find(j => j.name === jobOrOptions);
      if (!found) {
        return;
      }

      this.stopped.add(found.name);
      found.task?.stop();
      return;
    }

    const options = typeof jobOrOptions === "string" ? undefined : jobOrOptions;
    const telemetry = this.telemetry;
    this.stopping.abort();
    clearInterval(this.poller);
    this.jobs.forEach(j => j.task?.stop());

    let timer: NodeJS.Timeout;
    try {
      // checked after stopping, so a bad deadline does not leave the schedules running
      const deadline = stopDeadline(options?.deadline);
      const expired = new Promise<void>(resolve => {
        timer = setTimeout(resolve, deadline);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled(this.inProgress), expired]);
    } finally {
      clearTimeout(timer);
      telemetry?.close();
    }
  }

  /**
   * Keep a run or poll in the work `stop()` waits for, until it settles
   */
  private track<T>(work: Promise<T>) {
    this.inProgress.add(work);
    const done = () => this.inProgress.delete(work);
    work.then(done, done);
    return work;
  }
}

/**
 * Acquire distributed lock
 * @param redis redis instance for managing the locks
 * @param group the shared group name of clients that need the lock
 * @param owner the particular name/ID of the client requesting
 * @param period for how long should the lock be held before automatic expiry
 */
export async function acquireLock(redis: Redis, group: string, owner: string, period: string) {
  const key = `${group}:lock`;
  const res = await redis.set(key, owner, "PX", ms(period), "NX");
  return res !== null;
}

/**
 * Release lock if owner is holding it or it hasn't expired
 * @param redis redis instance for managing the locks
 * @param group the shared group name of clients that need the lock
 * @param owner the particular name/ID of the client requesting
 */
export async function releaseLock(redis: Redis, group: string, owner: string): Promise<boolean> {
  const key = `${group}:lock`;
  const lockID = await redis.get(key);
  if (!lockID || lockID !== owner) {
    return false;
  }

  await redis.del(key);
  return true;
}

/**
 * Take a job's lock and make this run the latest execution, in one step, for a scheduled
 * start or a claim of a pending retry. A claim only goes ahead once the retry is due, and
 * only for the retry whose `scheduled_at` it was told about, since the lock period it asks
 * for was worked out from that tick. Both take the pending record and return its attempt
 * and `scheduled_at`: a claim runs it, and a start supersedes it. Returns {0} when the retry
 * is not due or has changed, or another run holds the lock.
 * KEYS: lock, run-retry. ARGV: token, lock period in ms, now in ms, "start" or "claim",
 * the `scheduled_at` expected on a claim
 */
const CLAIM_RUN = `
if ARGV[4] == "claim" then
  local due = redis.call("HGET", KEYS[2], "due")
  if not due or tonumber(due) > tonumber(ARGV[3]) then
    return {0}
  end
  if redis.call("HGET", KEYS[2], "scheduled_at") ~= ARGV[5] then
    return {0}
  end
end
if not redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2], "NX") then
  return {0}
end
redis.call("HSET", KEYS[2], "execution", ARGV[1])
local pending = redis.call("HMGET", KEYS[2], "attempt", "scheduled_at")
redis.call("HDEL", KEYS[2], "attempt", "due", "scheduled_at")
return {1, pending[1], pending[2]}`;

/**
 * Record that a run will be tried again, only while it is still the latest execution, and
 * shorten its lock to the delay so the retry can claim it. The lock is never extended and is
 * only touched when it still holds this run's token. Returns 0 when a newer run replaced this one.
 * KEYS: lock, run-retry. ARGV: token, next attempt, due (ms), scheduled_at (ms), delay (ms)
 */
const SCHEDULE_RUN_RETRY = `
if redis.call("HGET", KEYS[2], "execution") ~= ARGV[1] then
  return 0
end
redis.call("HSET", KEYS[2], "attempt", ARGV[2], "due", ARGV[3], "scheduled_at", ARGV[4])
if redis.call("GET", KEYS[1]) == ARGV[1] and redis.call("PTTL", KEYS[1]) > tonumber(ARGV[5]) then
  redis.call("PEXPIRE", KEYS[1], ARGV[5])
end
return 1`;

/**
 * How often retries that have come due are picked up, in ms. A run is only retried when it
 * is due this long before the job's next tick, so the retry is claimed before the tick takes over
 */
export const RETRY_POLL_INTERVAL = ms("5s");

// the longest delay a timer can hold: Node runs a longer one every millisecond
const MAX_TIMER_DELAY = 2 ** 31 - 1;

/**
 * Work out how often to poll, throwing when it is not a duration of at least a millisecond that
 * a timer can hold
 */
function pollInterval(value?: string) {
  if (value === undefined) {
    return RETRY_POLL_INTERVAL;
  }

  const interval = Math.round(delayMs("poll_interval", value));
  if (interval < 1 || interval > MAX_TIMER_DELAY) {
    throw new Error(`poll_interval must be between 1ms and ${MAX_TIMER_DELAY}ms, got ${JSON.stringify(value)}`);
  }
  return interval;
}

/**
 * Work out how long to wait on `stop()`, throwing when a timer cannot hold it
 */
function stopDeadline(value = DEFAULT_STOP_DEADLINE) {
  const deadline = delayMs("deadline", value);
  if (deadline > MAX_TIMER_DELAY) {
    throw new Error(`deadline must be at most ${MAX_TIMER_DELAY}ms, got ${JSON.stringify(value)}`);
  }

  return deadline;
}

/**
 * The queue a job's items are kept in. A job that retries gets its items retried from Redis
 * under its policy, with a lease on each item's key as long as the job's compute time. A job with
 * one attempt runs each item once: its policy says so, whatever `retries` and `timeout` are left at
 */
function queueFor<T>(j: Job<T>, redis: Redis) {
  if (!retriesOn(j.retry)) {
    return new RedisQueue<T>(j.name, redis, 0);
  }

  return new RedisQueue<T>(j.name, redis, { retry: j.retry, key: j.key, lease: j.maxComputeTime });
}

function runRetryKey(j: Job<unknown>) {
  return `${j.name}:run-retry`;
}

/**
 * Run the any given job, supporting parallel execution through distributed locks.
 * Only the lock holder runs the query and records the run; every replica helps
 * work the queue.
 * @param redis redis instancee
 * @param lockID ID to be used for locking
 * @param j job to run
 * @param logger logger to track jobs
 * @param telemetry records run and item metrics when given
 * @param signal once aborted, the run takes no new item
 */
export async function runJob<T>(
  redis: Redis,
  lockID: string,
  j: Job<T>,
  logger: Logger,
  telemetry?: JobTelemetry,
  signal?: AbortSignal
) {
  // each execution locks with its own value, so a run can tell its lock from a later run's
  const token = `${lockID}:${uuid()}`;
  let ownsLock: boolean;
  if (retriesOn(j.retry)) {
    const [taken, pendingAttempt] = await evalClaim(redis, j, token, "start");
    ownsLock = taken === 1;
    // a retry still waiting at the next tick should have run before it
    if (ownsLock && pendingAttempt) {
      await telemetry?.recordSuperseded(j.name).catch(err => logger.error(err, { job_name: j.name }));
    }
  } else {
    ownsLock = await acquireLock(redis, j.name, token, j.maxComputeTime);
  }
  const queue = queueFor(j, redis);
  const scheduledAt = new Date(Math.floor(Date.now() / 1000) * 1000);

  if (!ownsLock) {
    await workQueue(queue, j, logger, telemetry, "first-item", signal);
    return;
  }

  return runOwned(redis, token, j, queue, runInfo(j, scheduledAt, 1), logger, telemetry, signal);
}

/**
 * Claim and run a job's pending run retry, if it is due and no other replica has taken it
 * or holds the job's lock. The retry runs with the attempt and `scheduled_at` it was
 * scheduled with. A run that fails again throws like `runJob`, and may schedule the next retry.
 * @param redis redis instance
 * @param lockID ID to be used for locking
 * @param j job whose retry to claim
 * @param logger logger to track jobs
 * @param telemetry records run and item metrics when given
 * @param signal once aborted, the run takes no new item
 * @returns whether a retry was claimed and run
 */
export async function claimRunRetry<T>(
  redis: Redis,
  lockID: string,
  j: Job<T>,
  logger: Logger,
  telemetry?: JobTelemetry,
  signal?: AbortSignal
) {
  const token = `${lockID}:${uuid()}`;
  const pendingTick = await redis.hget(runRetryKey(j), "scheduled_at");
  // a runner that is stopping leaves the retry for another replica
  if (pendingTick === null || signal?.aborted) {
    return false;
  }

  // the retry's lock must not outlive the next tick, or that tick could not start its run
  const nextTick = nextDueAfter(j.schedule, Number(pendingTick));
  const period = Math.floor(Math.min(ms(j.maxComputeTime), nextTick === null ? Infinity : nextTick - Date.now()));
  if (period < 1) {
    return false;
  }

  const [taken, attempt, scheduledAt] = await evalClaim(redis, j, token, "claim", period, pendingTick);
  if (taken !== 1) {
    return false;
  }

  const queue = queueFor(j, redis);
  const info = runInfo(j, new Date(Number(scheduledAt)), Number(attempt));
  await runOwned(redis, token, j, queue, info, logger, telemetry, signal);
  return true;
}

/**
 * Run `CLAIM_RUN`. The first value is 1 when the lock was taken, followed by the attempt and
 * `scheduled_at` (ms) of the pending retry it took, if there was one.
 */
async function evalClaim(
  redis: Redis,
  j: Job<unknown>,
  token: string,
  mode: "start" | "claim",
  period = ms(j.maxComputeTime),
  expectedTick = ""
) {
  return (await redis.eval(
    CLAIM_RUN,
    2,
    `${j.name}:lock`,
    runRetryKey(j),
    token,
    period,
    Date.now(),
    mode,
    expectedTick
  )) as [number, string?, string?];
}

/**
 * Run a job whose lock this execution holds, and record how it went.
 * @param token the lock value of this execution
 * @param info the attempt being run and the tick it belongs to
 */
async function runOwned<T>(
  redis: Redis,
  token: string,
  j: Job<T>,
  queue: RedisQueue<T>,
  info: JobInfo,
  logger: Logger,
  telemetry?: JobTelemetry,
  signal?: AbortSignal
) {
  return trace.getTracer("@risemaxi/octonet").startActiveSpan(`job ${j.name}`, async span => {
    const startedAt = Date.now();
    let result: RunResult;
    try {
      await telemetry?.recordStart(j.name, startedAt);
    } catch (err) {
      logger.error(err, { job_name: j.name });
    }

    try {
      if (j.query) {
        const run = await runQuery(j, queue, info, logger, telemetry, startedAt, signal);
        result = run.retry
          ? await retryRun(redis, logger, token, j, info, run.retry, "query_failed", run.skipped)
          : run;
      } else {
        await j.job(undefined, info);
        result = { outcome: "success" };
      }
    } catch (err) {
      result = await retryRun(redis, logger, token, j, info, err, "failed");
    }

    const duration = (Date.now() - startedAt) / 1000;
    span.setAttribute("job.outcome", result.outcome);
    span.setAttribute("job.attempt", info.attempt);
    if ("error" in result) {
      span.recordException(result.error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: result.error.message });
    }

    // retried runs are logged at info below, every other failure is logged here unless the handler did
    if ("error" in result) {
      if (result.outcome !== "retried" && !takeLogged(result.error)) {
        logger.error(result.error, { job_name: j.name });
      }
      markLogged(result.error);
    }

    logger.log("job finished", {
      job_name: j.name,
      key: info.key,
      attempt: info.attempt,
      max_attempts: info.max_attempts,
      outcome: result.outcome,
      duration_seconds: duration,
      error: "error" in result ? result.error.message : undefined
    });
    try {
      await telemetry?.recordEnd(j.name, startedAt, result.outcome, duration);
    } catch (err) {
      logger.error(err, { job_name: j.name });
    } finally {
      span.end();
    }

    if ("error" in result) {
      throw result.error;
    }
  });
}

/**
 * Decide what a run that threw becomes: a retry when it asked for one and has attempts left,
 * otherwise failed
 * @param failed how the run is recorded when it is not retried
 * @param skipped the attempt never ran, so it is put back at the same number, due at once
 */
async function retryRun(
  redis: Redis,
  logger: Logger,
  token: string,
  j: Job<unknown>,
  info: JobInfo,
  err: unknown,
  failed: "failed" | "query_failed",
  skipped = false
): Promise<RunResult> {
  const error = unwrap(err);
  const nextAttempt = skipped ? info.attempt : info.attempt + 1;
  if (retriesOn(j.retry) && err instanceof RetryError && nextAttempt <= j.retry.max_attempts) {
    const now = Date.now();
    const nextTick = nextDueAfter(j.schedule, info.scheduled_at.getTime());
    let delay = skipped ? 0 : retryDelay(j.retry, info.attempt);
    if (nextTick !== null) {
      // a skipped attempt costs nothing to put back, so it only has to come before the tick
      const window = nextTick - (skipped ? 0 : RETRY_POLL_INTERVAL) - now;
      if ((skipped ? 0 : retryDelay({ ...j.retry, jitter: 0 }, info.attempt)) > window) {
        return { outcome: failed, error };
      }
      delay = Math.min(delay, window);
    }
    const due = now + delay;

    // a run that a newer run replaced cannot schedule a retry, and one that cannot save its
    // retry fails with its own error
    let scheduled: unknown;
    try {
      scheduled = await redis.eval(
        SCHEDULE_RUN_RETRY,
        2,
        `${j.name}:lock`,
        runRetryKey(j),
        token,
        nextAttempt,
        due,
        info.scheduled_at.getTime(),
        delay
      );
    } catch (saveErr) {
      logger.error(saveErr, { job_name: j.name });
      return { outcome: failed, error };
    }
    if (scheduled !== 1) {
      return { outcome: failed, error };
    }
    return { outcome: "retried", error };
  }

  return { outcome: failed, error };
}

type RunResult =
  | { outcome: Extract<RunOutcome, "success" | "partial"> }
  | { outcome: Exclude<RunOutcome, "success">; error: Error };

/**
 * Fill the queue from the job's query and work it. If the query throws after
 * some items were queued, those items are still worked.
 */
async function runQuery<T>(
  j: Job<T>,
  queue: RedisQueue<T>,
  info: JobInfo,
  logger: Logger,
  telemetry?: JobTelemetry,
  runStart?: number,
  signal?: AbortSignal
): Promise<RunResult & { retry?: RetryError; skipped?: boolean }> {
  let queued = 0;
  let error: Error;
  let retry: RetryError | undefined;
  let skipped = false;
  if ((await queue.length()) > 0) {
    logger.log("queue not empty, working remaining items without running the query", { job_name: j.name });
  } else if (signal?.aborted) {
    // with retries on, the attempt is put back for another replica to run
    skipped = true;
    error = new Error("the runner stopped before the query ran");
    retry = new RetryError(error);
  } else {
    let source: T[] | AsyncGenerator<T[]>;
    try {
      source = await j.query(info);
    } catch (err) {
      error = unwrap(err);
      retry = err instanceof RetryError ? err : undefined;
    }
    if (!error) {
      await queue.fill(
        tapQueued(
          source,
          n => (queued += n),
          err => {
            error = unwrap(err);
            retry = err instanceof RetryError ? err : undefined;
          }
        )
      );
    }
  }

  if (error && queued === 0) {
    return { outcome: "query_failed", error, retry, skipped };
  }

  const items = await workQueue(queue, j, logger, telemetry, runStart, signal);

  if (error) {
    return { outcome: "partial", error };
  }
  const cutShort = signal?.aborted && (await queue.length()) > 0;
  return { outcome: items.failed > 0 || cutShort ? "partial" : "success" };
}

/**
 * Work the job's queue and record its items.
 * @param run the start of the run the items belong to, or "first-item" (lock losers) to attribute
 * each item to the latest run when it is picked up; without it only the cumulative counters change
 */
async function workQueue<T>(
  queue: RedisQueue<T>,
  j: Job<T>,
  logger: Logger,
  telemetry?: JobTelemetry,
  run?: number | "first-item",
  signal?: AbortSignal
) {
  const items: ItemCounts = { success: 0, failed: 0, retried: 0 };
  if (run !== "first-item" || !telemetry) {
    try {
      await queue.work(itemHandler(j, queue), logger, 1, items, undefined, signal);
    } finally {
      await telemetry
        ?.recordItems(j.name, items, run === "first-item" ? undefined : run)
        .catch(err => logger.error(err, { job_name: j.name }));
    }
    return items;
  }

  const byRun = new Map<number | undefined, ItemCounts>();
  let itemRun: number | undefined;
  let picked = false;
  const handler = async (item: T, attempt: number) => {
    if (!picked) {
      picked = true;
      itemRun = await telemetry.latestStart(j.name).catch((): undefined => undefined);
    }
    return j.job(item, itemInfo(j, queue, item, attempt));
  };
  const onItem = (outcome: keyof ItemCounts) => {
    const counts = byRun.get(itemRun) ?? { success: 0, failed: 0, retried: 0 };
    counts[outcome]++;
    byRun.set(itemRun, counts);
    picked = false;
  };
  try {
    await queue.work(handler, logger, 1, items, onItem, signal);
  } finally {
    for (const [runStart, counts] of byRun) {
      await telemetry.recordItems(j.name, counts, runStart).catch(err => logger.error(err, { job_name: j.name }));
    }
  }
  return items;
}

/**
 * Work the items of a job that are due for another attempt and record them. The counts are
 * recorded even if Redis fails part-way, with the items worked before it did. They are not
 * attributed to a run, since the items belong to whichever run first queued them
 */
async function workDueItems<T>(
  queue: RedisQueue<T>,
  j: Job<T>,
  logger: Logger,
  telemetry?: JobTelemetry,
  signal?: AbortSignal
) {
  const items: ItemCounts = { success: 0, failed: 0, retried: 0 };
  try {
    await queue.workDue(itemHandler(j, queue), logger, items, signal);
  } finally {
    await telemetry?.recordItems(j.name, items).catch(err => logger.error(err, { job_name: j.name }));
  }
}

/**
 * What a run's handler and query are told about the attempt. The key is the tick it
 * was scheduled at, so every attempt of one run shares it.
 *
 * `max_attempts` is the job's policy, which `retries` and `timeout` map into when `retry` is not set.
 */
function runInfo(j: Job<any>, scheduledAt: Date, attempt: number): JobInfo {
  return {
    job_name: j.name,
    key: scheduledAt.toISOString(),
    attempt,
    max_attempts: j.retry.max_attempts,
    scheduled_at: scheduledAt
  };
}

/**
 * What an item's handler is told about the attempt. Items carry no `scheduled_at`.
 * `max_attempts` is the queue's own limit, for the same reason as `runInfo`.
 */
function itemInfo<T>(j: Job<T>, queue: RedisQueue<T>, item: T, attempt: number): JobInfo {
  return { job_name: j.name, key: j.key?.(item), attempt, max_attempts: queue.maxAttempts };
}

function itemHandler<T>(j: Job<T>, queue: RedisQueue<T>) {
  return (item: T, attempt: number) => j.job(item, itemInfo(j, queue, item, attempt));
}

/**
 * Pass a query's chunks through to the queue, counting what was queued. An error
 * from the query itself ends the chunks and is reported to `onError`; errors from
 * the queue still propagate.
 */
function tapQueued<T>(ts: T[] | AsyncGenerator<T[]>, onQueued: (n: number) => void, onError: (err: any) => void) {
  if (Array.isArray(ts)) {
    return ts;
  }

  return (async function* () {
    try {
      for await (const chunk of ts) {
        yield chunk;
        onQueued(chunk.length);
      }
    } catch (err) {
      onError(err);
    }
  })();
}

function unwrap(err: unknown): Error {
  if ((err instanceof RetryError || err instanceof ExitError) && err.wrapped) {
    return err.wrapped;
  }
  return err instanceof Error ? err : new Error(String(err));
}
