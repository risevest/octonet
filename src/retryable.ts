import { isAxiosError } from "axios";

import { APIError, HttpError, TimeoutError } from "./http/errors";
import { RetryError } from "./retry";

const networkErrorCodes = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_NETWORK"
]);

// serialization failure, deadlock, restarts, too many connections and lost connections.
// Not 08007: the connection dropped during COMMIT, so the transaction may have committed
const transientPostgresCodes = new Set([
  "40001",
  "40P01",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "08000",
  "08001",
  "08003",
  "08006"
]);

// pg throws these without a code when the connection goes away mid-query
const pgConnectionLostMessages = ["Connection terminated unexpectedly", "Connection terminated"];

const REQUEST_TIMEOUT = 408;
const TOO_MANY_REQUESTS = 429;
const INTERNAL_SERVER_ERROR = 500;

/**
 * Wraps a temporary error (network, timeout, 408, 429, 5xx, Postgres concurrency) in a `RetryError`
 * and returns any other error as is, so handlers can `throw toRetryable(err)`.
 */
export function toRetryable(err: unknown): unknown {
  // a RetryError is judged by what it wraps; a bare one is a deliberate retry
  if (err instanceof RetryError) {
    if (err.wrapped === undefined) {
      return err;
    }

    const inner = toRetryable(err.wrapped);
    return inner instanceof RetryError ? err : inner;
  }

  return isTransient(err) ? new RetryError(err) : err;
}

function isTransient(err: unknown): err is Error {
  if (err instanceof TimeoutError) {
    return true;
  }

  if (err instanceof APIError) {
    return isTransientStatus(err.status);
  }

  // raw() turns every failure into an HttpError, with a status only when a response came back
  if (err instanceof HttpError) {
    return err.status === undefined ? networkErrorCodes.has(err.axios_code) : isTransientStatus(err.status);
  }

  // an axios call made without octonet's agent
  if (isAxiosError(err) && err.response) {
    return isTransientStatus(err.response.status);
  }

  if (isPgConnectionLost(err)) {
    return true;
  }

  // checked by name so a second copy of knex in a service still matches
  if (err instanceof Error && err.name === "KnexTimeoutError") {
    return true;
  }

  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return networkErrorCodes.has(err.code) || transientPostgresCodes.has(err.code);
  }

  return false;
}

function isTransientStatus(status: number): boolean {
  return status >= INTERNAL_SERVER_ERROR || status === REQUEST_TIMEOUT || status === TOO_MANY_REQUESTS;
}

// only pg's plain Error counts; knex prefixes the message with "<sql> - ".
// Not during COMMIT: like 08007, the transaction may have committed
function isPgConnectionLost(err: unknown): boolean {
  if (!(err instanceof Error) || err.constructor !== Error || /^COMMIT\b/i.test(err.message)) {
    return false;
  }

  return pgConnectionLostMessages.some(message => err.message === message || err.message.endsWith(` - ${message}`));
}
