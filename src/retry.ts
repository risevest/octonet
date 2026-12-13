import ms from "ms";
import { v5 } from "uuid";

import { Logger } from "./logging/logger";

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

export const DEFAULT_RETRY: Required<RetryConfig> = {
  max_attempts: 5,
  backoff: ["10s", "1m", "5m", "15m"]
};

/**
 * Work out the retry policy of a job, throwing when the configuration is invalid so a bad
 * policy stops the service at boot. `retry` wins when set, with missing fields taking
 * the defaults. Otherwise the legacy `retries` and `timeout` map across, doubling the delay
 * on each retry as `retryOnRequest` does, so a job that sets neither runs once.
 * @param config the job's configuration as written by the user
 */
export function resolveRetry(config: {
  retry?: RetryConfig;
  retries?: number;
  timeout?: string;
}): Required<RetryConfig> {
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

    // copy, so no job can change the defaults or another job's list
    return { max_attempts, backoff: [...backoff] };
  }

  const count = retries ?? 0;
  const backoff = retryTimeouts(count, firstDelay ?? ms(DEFAULT_TIMEOUT)).map(t => `${t}ms`);
  return { max_attempts: count + 1, backoff };
}

const DEFAULT_TIMEOUT = "10s";

function delayMs(field: string, value: string): number {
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
 * The namespace every effect id is derived in. NEVER CHANGE IT: ids already sent to other
 * services, or stored by them, were derived in it, and a new one makes a retry look like new work.
 */
export const EFFECT_NAMESPACE = "ef8bd8c3-14e5-4bc3-a30b-368657ec02ee";

/**
 * Derive the id of one effect (a payment, a record) of the unit of work a job is running.
 * The id is the same on every attempt, replica and process, and differs across jobs, keys and
 * effects, so a receiver that deduplicates on it sees a retry as the work it already has.
 *
 * The parts are joined with ":" and the format can never change, so the inputs are checked
 * to keep two different effects from sharing an id.
 * @param info the info the job's handler was given
 * @param effect names the effect within the unit of work, such as "request". It cannot contain ":"
 * @throws when `info.key` is not a non-blank string, since ids from different items would
 * collide, when `effect` is not a non-empty string, or when `effect` or `info.job_name`
 * contains ":"
 */
export function effectID(info: JobInfo | undefined, effect: string): string {
  if (typeof info?.key !== "string" || info.key.trim() === "") {
    throw new Error(
      "effectID needs info.key as a non-blank string. Set `key` on the job so every attempt of an item has one"
    );
  }
  if (typeof effect !== "string" || effect === "") {
    throw new Error('effectID needs an effect name, a non-empty string such as "request"');
  }
  if (effect.includes(":") || info.job_name.includes(":")) {
    throw new Error(
      `effectID effect and info.job_name cannot contain ":", got ${JSON.stringify([info.job_name, effect])}`
    );
  }

  return v5(`${info.job_name}:${info.key}:${effect}`, EFFECT_NAMESPACE);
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

/**
 * Create a wrapper function that logs input and errror
 * @param logger octonet logger
 * @param fn function to be wrapped.
 */
export function wrapHandler<T = any, I = any>(logger: Logger, fn: (t: T, info?: I) => Promise<void>) {
  return async function (data: T, info?: I) {
    logger.log({ data });
    try {
      await fn(data, info);
    } catch (error) {
      logger.error(error, { data });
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
