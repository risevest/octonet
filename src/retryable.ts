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

// serialization failure and deadlock: Postgres rolled the transaction back, even at COMMIT
const rolledBackPostgresCodes = new Set(["40001", "40P01"]);

// pg throws these without a code when the connection goes away mid-query
const pgConnectionLostMessages = ["Connection terminated unexpectedly", "Connection terminated"];

// pg throws this without sending the query when the connection is already gone
const pgNotQueryableMessages = ["Client has encountered a connection error and is not queryable"];

const REQUEST_TIMEOUT = 408;
const TOO_MANY_REQUESTS = 429;
const INTERNAL_SERVER_ERROR = 500;
// the server can never handle the request
const permanentServerStatuses = new Set([501, 505]);

/**
 * Wraps a temporary error (network, timeout, 408, 429, 5xx, Postgres concurrency) in a `RetryError`
 * and returns any other error as is, so handlers can `throw toRetryable(err)`. A failure during COMMIT
 * is only retried when Postgres reports a rollback or it was never sent, since it may have committed.
 * A `RetryError` is a retry the caller asked for, so it is returned as is.
 *
 * A timeout or lost connection can still mean the work was applied, so only use it where the work
 * is safe to run twice: effects carry stable ids and receivers deduplicate them.
 */
export function toRetryable(err: unknown): unknown {
  if (err instanceof RetryError) {
    return err;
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

  if (!(err instanceof Error)) {
    return false;
  }

  // an axios call made without octonet's agent
  if (isAxiosError(err) && err.response) {
    return isTransientStatus(err.response.status);
  }

  const code = errorCode(err);

  // nothing reached the server, not even a COMMIT
  if (code === undefined && hasPgMessage(err, pgNotQueryableMessages)) {
    return true;
  }

  // like 08007, any other failure during COMMIT may have committed
  if (isCommit(err)) {
    return rolledBackPostgresCodes.has(code);
  }

  // pg's message-only errors carry no code, so a coded error is judged by its code
  if ((code === undefined && hasPgMessage(err, pgConnectionLostMessages)) || isPoolTimeout(err)) {
    return true;
  }

  return networkErrorCodes.has(code) || transientPostgresCodes.has(code);
}

function isTransientStatus(status: number): boolean {
  if (status >= INTERNAL_SERVER_ERROR && status < 600) {
    return !permanentServerStatuses.has(status);
  }

  return status === REQUEST_TIMEOUT || status === TOO_MANY_REQUESTS;
}

function errorCode(err: Error): string | undefined {
  return "code" in err && typeof err.code === "string" ? err.code : undefined;
}

// knex prefixes the message with "<sql> - ", values included, so only a statement that is itself the
// commit counts: knex sends "COMMIT;"
function isCommit(err: Error): boolean {
  return typeof err.message === "string" && /^\s*(COMMIT|END)\b[\w\s]*;?\s+- /i.test(err.message);
}

// only pg's plain Error counts; knex prefixes the message with "<sql> - "
function hasPgMessage(err: Error, messages: string[]): boolean {
  if (err.constructor !== Error || typeof err.message !== "string") {
    return false;
  }

  return messages.some(message => err.message === message || err.message.endsWith(` - ${message}`));
}

// by name so a second copy of knex still matches; a query timeout has the same name but its query may still commit
function isPoolTimeout(err: Error): boolean {
  return err.name === "KnexTimeoutError" && /Timeout acquiring a connection/.test(err.message);
}
