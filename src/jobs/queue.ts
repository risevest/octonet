import { RetryConfig, RetryError, resolveRetry, retryDelay, retryOnRequest } from "../retry";

import { ItemCounts } from "./telemetry";
import { Logger } from "../logging/logger";
import Redis from "ioredis";
import crypto from "crypto";
import { dateReviver } from "../strings";
import { injectable } from "inversify";

function backupKey() {
  return crypto.randomBytes(16).toString("hex").slice(0, 32);
}

/**
 * Move a failed item from dead-letter to the retry set. It does nothing unless the dead-letter
 * entry still exists, so an item taken out by `requeue()` or by a recovery is not brought back.
 * It writes the new copy before deleting the old one, so a failure cannot lose the item.
 * KEYS: dead-letter hash, retry set. ARGV: dead-letter field, due time in ms, member.
 */
const SCHEDULE_ITEM_RETRY = `
if redis.call("HEXISTS", KEYS[1], ARGV[1]) == 0 then
  return 0
end
redis.call("ZADD", KEYS[2], ARGV[2], ARGV[3])
redis.call("HDEL", KEYS[1], ARGV[1])
return 1`;

/**
 * Take one due item out of the retry set and put it back in dead-letter, where an item
 * in progress lives. It writes the copy before removing the member, so a failure cannot lose
 * the item, and being a script it hands each due item to one caller across replicas.
 * KEYS: retry set, dead-letter hash. ARGV: the time now in ms.
 * Returns the member that was taken, or nil when nothing is due.
 */
const POP_DUE = `
local due = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "LIMIT", 0, 1)
if #due == 0 then
  return nil
end
local entry = cjson.decode(due[1])
redis.call("HSET", KEYS[2], entry.id, entry.item)
redis.call("ZREM", KEYS[1], due[1])
return due[1]`;

const JOB_POLL_RETRIES = 1;
const JOB_POLL_TIMEOUT = "3s";

export interface QueueOptions<T> {
  /**
   * items that throw `RetryError` are worked again from Redis under this policy. Missing
   * fields take the defaults
   */
  retry: RetryConfig;
  /**
   * names an item's unit of work, so copies of the same work can be told apart. Used by the
   * per-key lease, which is not in place yet
   */
  key?: (item: T) => string;
  /**
   * how long the lease on a unit of work is held. Meant to be the job's `maxComputeTime`. Not
   * used until the per-key lease is in place
   */
  lease?: string;
}

@injectable()
export class RedisQueue<T> {
  private deadLetterHash: string;
  private retrySet: string;
  private retries: number;
  private timeout: string;
  private policy?: Required<RetryConfig>;

  /**
   * Creates a redis queue to work jobs in serial order. Failed work is retried in-process
   * @param name name of the queue to use to run the job
   * @param redis redis instance to hold job items
   * @param retries number of times to retry failed work calls. set to 0 to run single attempts
   * @param timeout minimum timeout before first retry
   */
  constructor(name: string, redis: Redis, retries?: number, timeout?: string);
  /**
   * Creates a redis queue to work jobs in serial order. Items that throw `RetryError` are
   * retried from Redis: they wait in `<name>:retry` until due and are worked again
   * @param name name of the queue to use to run the job
   * @param redis redis instance to hold job items
   * @param options the retry policy, and how to name and lease a unit of work
   */
  constructor(name: string, redis: Redis, options: QueueOptions<T>);
  constructor(
    private name: string,
    private redis: Redis,
    retriesOrOptions: number | QueueOptions<T> = 3,
    timeout = "10s"
  ) {
    this.deadLetterHash = `${this.name}:dead-letter`;
    this.retrySet = `${this.name}:retry`;
    this.timeout = timeout;

    if (typeof retriesOrOptions === "number") {
      this.retries = retriesOrOptions;
    } else {
      this.policy = resolveRetry({ retry: retriesOrOptions.retry });
      this.retries = this.policy.max_attempts - 1;
    }
  }

  /**
   * how many times an item is attempted before it is given up on, counting the first
   */
  get maxAttempts() {
    return this.retries + 1;
  }

  /**
   * Fill job queue with work items. It avoids filling the queue if
   * there's still work left.
   * @param ts list of items to add to the queue
   * @returns a boolean signifying whether the items we written to the queue
   */
  async fill(ts: T[] | AsyncGenerator<T[]>) {
    const length = await this.length();
    if (length > 0) {
      return false;
    }

    if (Array.isArray(ts)) {
      // Handle case when ts is an array
      const instructions = ts.map(t => ["rpush", this.name, JSON.stringify(t)]);
      await this.redis.multi(instructions).exec();
    } else {
      // Handle case when ts is an AsyncGenerator
      for await (const chunk of ts) {
        const instructions = chunk.map(t => ["rpush", this.name, JSON.stringify(t)]);
        await this.redis.multi(instructions).exec();
      }
    }

    return true;
  }

  /**
   * Return the number of items left in the queue
   */
  async length() {
    return await this.redis.llen(this.name);
  }

  /**
   * Put failed jobs back on the queue to be re-processed.
   * @returns true if there were failed jobs
   */
  async requeue() {
    const dead = await this.redis.hvals(this.deadLetterHash);
    if (dead.length === 0) {
      return false;
    }

    await this.redis
      .multi([
        ["del", this.deadLetterHash], // delete hash first
        ...dead.map(v => ["rpush", this.name, v])
      ])
      .exec();
    return true;
  }

  /**
   * Run the given function on all the items on the queue.
   * If nothing is on the queue, it will retry in 3s before backing off. This is so slave workers (if any) wait for the master to fill the queue.
   * @param f function works on each item
   * @param logger optional logger for tracking jobs
   * @param parallelism how many workers should handle the jobs at any given time
   * @param counts updated as each item finishes, so callers keep the counts if a Redis call fails midway
   * @returns how many items this worker processed and how many failed
   */
  async work(
    f: (t: T, attempt: number) => Promise<void>,
    logger?: Logger,
    parallelism = 1,
    counts: ItemCounts = { success: 0, failed: 0, retried: 0 },
    onItem?: (outcome: keyof ItemCounts) => void
  ): Promise<ItemCounts> {
    await retryOnRequest(JOB_POLL_RETRIES, JOB_POLL_TIMEOUT, async (attempt: number) => {
      try {
        const handler = this.handlerFor(f, logger);

        const work = Array.from({ length: parallelism }).map(async () => {
          while (true) {
            const bkpKey = backupKey();
            const data = await this.redis.lpop(this.name);
            if (!data) {
              throw new RetryError();
            }

            // backup the job item
            await this.redis.hset(this.deadLetterHash, bkpKey, data);
            await this.processItem(handler, data, bkpKey, 1, counts, onItem);
          }
        });

        const errors = await Promise.all(work.map(w => w.catch(err => err)));
        throw errors.find(err => !(err instanceof RetryError)) ?? errors[0];
      } catch (error) {
        if (error instanceof RetryError && attempt >= JOB_POLL_RETRIES) {
          return;
        }

        throw error;
      }
    });

    return counts;
  }

  /**
   * Run the function on every item in the retry set that is due, each with the attempt it is
   * on, under the same outcome rules as `work`. It returns once nothing is due. Each due item
   * is worked once across replicas.
   * @param f function works on each item
   * @param logger optional logger for tracking jobs
   * @param counts updated as each item finishes, so callers keep the counts if a Redis call fails midway
   * @returns the counts object, updated with the outcome of each item this call worked
   */
  async workDue(
    f: (t: T, attempt: number) => Promise<void>,
    logger?: Logger,
    counts: ItemCounts = { success: 0, failed: 0, retried: 0 }
  ): Promise<ItemCounts> {
    const handler = this.handlerFor(f, logger);

    while (true) {
      const popped = await this.redis.eval(POP_DUE, 2, this.retrySet, this.deadLetterHash, Date.now());
      if (!popped) {
        return counts;
      }

      const { id, attempt, item } = JSON.parse(popped as string);
      await this.processItem(handler, item, id, attempt, counts);
    }
  }

  private handlerFor(f: (t: T, attempt: number) => Promise<void>, logger?: Logger): Function {
    if (logger) {
      return wrapHandler(this.name, logger, f);
    }

    return (job: string, attempt: number) => f(JSON.parse(job), attempt);
  }

  /**
   * Run the handler on an item that is backed up in dead-letter and apply the outcome: success
   * removes the backup, a `RetryError` with attempts left hands the item to the retry set, and
   * anything else leaves it in dead-letter as a failure. A failed handoff rejects, leaving the
   * item in dead-letter.
   */
  private async processItem(
    handler: Function,
    data: string,
    field: string,
    attempt: number,
    counts: ItemCounts,
    onItem?: (outcome: keyof ItemCounts) => void
  ) {
    try {
      if (this.policy) {
        await handler(data, attempt);
      } else {
        await retryOnRequest(this.retries, this.timeout, n => handler(data, n));
      }
    } catch (err) {
      if (this.policy && err instanceof RetryError && attempt < this.policy.max_attempts) {
        let scheduled: boolean;
        try {
          scheduled = await this.scheduleRetry(field, data, attempt);
        } catch (handoffError) {
          // the item is still in dead-letter, which is where a failure stays. Count it before the
          // rejection takes the run down, so the caller's totals include it
          counts.failed++;
          onItem?.("failed");
          throw handoffError;
        }

        // an item taken out of dead-letter meanwhile, by requeue() or a recovery job, belongs to
        // whoever took it, so it is neither scheduled nor counted here
        if (scheduled) {
          counts.retried++;
          onItem?.("retried");
        }
        return;
      }

      counts.failed++;
      onItem?.("failed");
      return;
    }

    counts.success++;
    onItem?.("success");
    await this.redis.hdel(this.deadLetterHash, field);
  }

  /**
   * Move an item from dead-letter to the retry set, due after the delay for the attempt that failed.
   * The item is kept as the raw JSON it was queued as, so it returns to dead-letter unchanged.
   * @returns false when the item was no longer in dead-letter, so nothing was scheduled
   */
  private async scheduleRetry(field: string, data: string, attempt: number): Promise<boolean> {
    const due = Date.now() + retryDelay(this.policy.backoff, attempt);
    const member = JSON.stringify({ id: field, attempt: attempt + 1, item: data });

    const moved = await this.redis.eval(SCHEDULE_ITEM_RETRY, 2, this.deadLetterHash, this.retrySet, field, due, member);
    return moved === 1;
  }
}

function wrapHandler(queue: string, logger: Logger, handler: Function) {
  const childLogger = logger.child({ job_queue: queue });

  return async function (msg: string, attempt: number) {
    const data = JSON.parse(msg, dateReviver);
    childLogger.log({ data });
    try {
      await handler(data, attempt);
    } catch (err) {
      childLogger.error(err, { data });
      throw err;
    }
  };
}
