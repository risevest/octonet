import { Logger } from "./logging/logger";
import ms from "ms";

/**
 * Configuration for retrying work whose handler throws `RetryError`
 */
export interface RetryConfig {
  /**
   * maximum number of times the work is run, counting the first attempt, before
   * it is given up on. Defaults to 5
   */
  max_attempts?: number;
  /**
   * delays in `ms` format before each rerun. The last delay is reused once the
   * list runs out and an empty list reruns at once. Defaults to ["10s", "1m", "5m", "15m"]
   */
  backoff?: string[];
}

/**
 * Configuration for retrying a job's runs and items. Besides what AMQP workers take, a job's
 * delays can be spread and capped, which workers have no use for
 */
export interface JobRetryConfig extends RetryConfig {
  /**
   * how far each delay may stray either way, as a fraction of the delay from 0 to 1, so items
   * that failed together do not all retry together. 0.2 turns a 10s delay into one between 8s
   * and 12s. Defaults to 0.2, and to 0 for the legacy `retries` and `timeout`
   */
  jitter?: number;
  /**
   * the longest any single wait can be, in `ms` format, applied after the jitter. Defaults to no limit.
   * The one wait it does not limit is a retry deferred because another copy of its key is running,
   * which is never shorter than a second
   */
  max_delay?: string;
}

/**
 * A retry policy with its defaults filled in and every field checked. `max_delay` stays unset
 * when there is no limit
 */
export interface ResolvedRetry {
  max_attempts: number;
  backoff: string[];
  jitter: number;
  max_delay?: string;
}

/**
 * Details of the current delivery, passed to handlers as their last argument
 */
export interface DeliveryInfo {
  /**
   * which attempt this is, starting from 1
   */
  attempt: number;
  /**
   * the last attempt before the work is given up on. 1 when retries are off
   */
  max_attempts: number;
}

/**
 * Details of the current attempt of a job's run or item
 */
export interface JobInfo extends DeliveryInfo {
  /**
   * the job's registered name
   */
  job_name: string;
  /**
   * for an item, the job's `key(item)`, which is undefined when the job sets no `key`.
   * For a run, the ISO timestamp of its tick
   */
  key?: string;
  /**
   * runs only: when the schedule fired, to the second. The same on every retry of the run
   */
  scheduled_at?: Date;
}

export const DEFAULT_RETRY: ResolvedRetry = {
  max_attempts: 5,
  backoff: ["10s", "1m", "5m", "15m"],
  jitter: 0.2
};

/**
 * Whether a policy retries failed work: with a single attempt it never does
 */
export function retriesOn(retry: ResolvedRetry): boolean {
  return retry.max_attempts > 1;
}

/**
 * Work out the retry policy of a job, throwing when the configuration is invalid so a bad
 * policy stops the service at boot. `retry` wins when set, with missing fields taking
 * the defaults. Otherwise the legacy `retries` and `timeout` map across, doubling the delay
 * on each retry as `retryOnRequest` does, so a job that sets neither runs once.
 * @param config the job's configuration as written by the user
 */
export function resolveRetry(config: { retry?: JobRetryConfig; retries?: number; timeout?: string }): ResolvedRetry {
  const { retry, retries, timeout } = config;

  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0)) {
    throw new Error(`retries must be an integer of 0 or more, got ${retries}`);
  }
  const firstDelay = timeout === undefined ? undefined : delayMs("timeout", timeout);

  if (retry) {
    const max_attempts = retry.max_attempts ?? DEFAULT_RETRY.max_attempts;
    const backoff = retry.backoff ?? DEFAULT_RETRY.backoff;

    if (!Number.isInteger(max_attempts) || max_attempts < 1) {
      throw new Error(`retry.max_attempts must be an integer of 1 or more, got ${max_attempts}`);
    }
    if (!Array.isArray(backoff)) {
      throw new Error(`retry.backoff must be a list of delays like ["10s"], got ${JSON.stringify(backoff)}`);
    }
    for (const d of backoff) {
      delayMs("retry.backoff", d);
    }

    const jitter = retry.jitter ?? DEFAULT_RETRY.jitter;
    if (typeof jitter !== "number" || !(jitter >= 0 && jitter <= 1)) {
      throw new Error(`retry.jitter must be a number from 0 to 1, got ${JSON.stringify(jitter)}`);
    }
    if (retry.max_delay !== undefined) {
      delayMs("retry.max_delay", retry.max_delay);
    }

    // copy, so no job can change the defaults or another job's list
    const policy: ResolvedRetry = { max_attempts, backoff: [...backoff], jitter };
    if (retry.max_delay !== undefined) {
      policy.max_delay = retry.max_delay;
    }
    return policy;
  }

  const count = retries ?? 0;
  const backoff = retryTimeouts(count, firstDelay ?? ms(DEFAULT_TIMEOUT)).map(t => `${t}ms`);
  return { max_attempts: count + 1, backoff, jitter: 0 };
}

const DEFAULT_TIMEOUT = "10s";

/**
 * Parse a delay in `ms` format into milliseconds, throwing when it is not a duration of 0 or more
 * @param field names what is being parsed, for the error
 */
export function delayMs(field: string, value: string): number {
  let parsed: unknown;
  try {
    parsed = ms(value);
  } catch {
    parsed = undefined;
  }

  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${field} must be a delay of 0 or more like "10s", got ${JSON.stringify(value)}`);
  }
  return parsed;
}

/**
 * How long to wait before the next attempt, in milliseconds. The last delay is reused once
 * the list runs out and an empty list retries at once. The delay moves by up to `jitter` of
 * itself either way, to a whole millisecond inside that interval, then is held to `max_delay`, so
 * the limit holds at the top of the spread.
 * @param policy the job's policy, validated by `resolveRetry`
 * @param attempt the attempt that just failed, starting from 1
 * @param random a draw from 0 up to but not including 1, replaceable so tests are exact
 */
export function retryDelay(
  policy: Pick<ResolvedRetry, "backoff" | "jitter" | "max_delay">,
  attempt: number,
  random: () => number = Math.random
): number {
  const { backoff, jitter, max_delay } = policy;
  if (backoff.length === 0) {
    return 0;
  }

  const base = ms(backoff[Math.min(attempt, backoff.length) - 1]);
  // draw a whole millisecond from inside the jitter interval, so rounding cannot leave it. The
  // epsilon stops float noise dropping an end that is exactly whole. An interval that holds no
  // whole millisecond gives the one nearest the delay
  const first = Math.ceil(base * (1 - jitter) - 1e-9);
  const last = Math.floor(base * (1 + jitter) + 1e-9);
  const spread = first <= last ? first + Math.floor(random() * (last - first + 1)) : Math.round(base);
  return max_delay === undefined ? spread : Math.min(spread, Math.floor(ms(max_delay)));
}

/**
 * Custom error instance to allow handlers request a retry
 */
export class RetryError extends Error {
  constructor(public readonly wrapped?: Error) {
    super(wrapped?.message);
  }
}

/**
 * Custom error instance to allow functions request a bail out
 * in a retry sequence
 * @param
 */
export class ExitError extends Error {
  constructor(public readonly wrapped?: Error) {
    super(wrapped?.message);
  }
}

/**
 * Retry a given function based on the configuration on all errors, only
 * bailing out on `ExitError`. This is the simplified version of `node-retry` using
 * exponenetial backoff
 * @param maxRetries maximum number of retries past the first attempt. 0 does not retry
 * at all.
 * @param minTimeout minimum amount of timeout for each attempt
 * @param fn function to be retried
 */
export function retryOnError<T = any>(
  maxRetries: number,
  minTimeout: string,
  fn: (attempt: number) => Promise<T>
): Promise<T> {
  const timeouts = retryTimeouts(maxRetries, ms(minTimeout));
  const shouldRetry = (err: Error) => !(err instanceof ExitError);

  return retry(timeouts, shouldRetry, fn);
}

/**
 * Another version of `retryOnError` but it only retries when `RetryError` is thrown.
 * @param maxRetries maximum number of retries past the first attempt. 0 does not retry
 * at all.
 * @param minTimeout minimum amount of timeout for each attempt
 * @param fn function to be retried
 */
export async function retryOnRequest<T = any>(
  maxRetries: number,
  minTimeout: string,
  fn: (attempt: number) => Promise<T>
): Promise<T> {
  const timeouts = retryTimeouts(maxRetries, ms(minTimeout));
  const shouldRetry = (err: Error) => err instanceof RetryError;

  return retry<T>(timeouts, shouldRetry, fn);
}

const logged = new WeakSet<object>();

/**
 * Note that an error has been logged, along with the error it wraps, so whatever receives
 * it further up does not log it again. Whoever receives it calls `takeLogged`, which forgets
 * the note, so an error instance that comes back on a later run is logged again
 */
export function markLogged(error: unknown) {
  for (const e of [error, (error as { wrapped?: unknown } | undefined)?.wrapped]) {
    if (typeof e === "object" && e !== null) {
      logged.add(e);
    }
  }
}

/**
 * Whether an error has been logged since it was marked by `markLogged`. The note is
 * forgotten, so the next failure with the same error instance is logged
 */
export function takeLogged(error: unknown) {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  return logged.delete(error);
}

/**
 * Create a wrapper function that logs input and errror. A `RetryError` is the handler asking
 * for another attempt, so it is left for whoever decides what becomes of the attempt to log.
 * @param logger octonet logger
 * @param fn function to be wrapped.
 */
export function wrapHandler<T = any, I = any>(logger: Logger, fn: (t: T, info?: I) => Promise<void>) {
  return async function (data: T, info?: I) {
    logger.log({ data });
    try {
      await fn(data, info);
    } catch (error) {
      if (!(error instanceof RetryError)) {
        logger.error(error, { data });
        markLogged(error);
      }
      throw error;
    }
  };
}

export function retryTimeouts(max: number, timeout: number) {
  return Array.from({ length: max }).map((_, i) => {
    return Math.round(timeout * Math.pow(2, i));
  });
}

function delay<T = any>(t: number, fn: () => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    setTimeout(async () => {
      try {
        resolve(await fn());
      } catch (err) {
        reject(err);
      }
    }, t);
  });
}

async function retry<T = any>(
  timeouts: number[],
  shouldRetry: (err: Error) => boolean,
  fn: (a: number) => Promise<T>
): Promise<T> {
  if (timeouts.length === 0) {
    return fn(1);
  }

  const copy = [...timeouts];
  async function run() {
    try {
      return await fn(timeouts.length - copy.length + 1);
    } catch (err) {
      if (!shouldRetry(err)) {
        throw err;
      }

      if (copy.length === 0) {
        throw err;
      }

      return delay(copy.shift(), run);
    }
  }

  return run();
}
