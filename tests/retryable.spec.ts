import { AxiosError, AxiosResponse } from "axios";
import { expect } from "chai";

import { toRetryable as exportedToRetryable } from "../src";
import { APIError, HttpError, TimeoutError } from "../src/http/errors";
import { RetryError } from "../src/retry";
import { toRetryable } from "../src/retryable";

const url = "http://rise-wallets/wallets";
const networkCodes = [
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
];

function httpError(code: string) {
  return new HttpError(url, new AxiosError(`${code} rise-wallets`, code));
}

function responseError(status: number) {
  const code = status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST";
  const response = { status, statusText: "", headers: {}, config: {}, data: {} } as AxiosResponse;

  return new AxiosError(`Request failed with status code ${status}`, code, undefined, {}, response);
}

function postgresError(code: string) {
  return Object.assign(new Error(`postgres error ${code}`), { code });
}

function expectRetry(err: unknown) {
  const result = toRetryable(err);

  expect(result, String(err)).to.be.instanceOf(RetryError);
  expect((result as RetryError).wrapped).to.equal(err);
}

function expectUnchanged(err: unknown) {
  expect(toRetryable(err), String(err)).to.equal(err);
}

describe("toRetryable", () => {
  it("should be exported from the package root", () => {
    expect(exportedToRetryable).to.equal(toRetryable);
  });

  it("should retry an HTTP call that timed out", () => {
    expectRetry(new TimeoutError(url, 10_000));
  });

  it("should retry an HTTP call that failed on the network or DNS", () => {
    for (const code of networkCodes) {
      expectRetry(httpError(code));
    }
  });

  it("should retry a server error", () => {
    for (const status of [500, 502, 503, 504]) {
      expectRetry(new APIError(url, status, {}));
    }
  });

  it("should not retry a server error that can never succeed", () => {
    expectUnchanged(new APIError(url, 501, {}));
    expectUnchanged(new APIError(url, 505, {}));
  });

  it("should retry a rate limit or a request timeout", () => {
    expectRetry(new APIError(url, 429, {}));
    expectRetry(new APIError(url, 408, {}));
  });

  it("should not retry any other client error", () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expectUnchanged(new APIError(url, status, {}));
    }
  });

  it("should classify an HTTP error from raw() by its status", () => {
    for (const status of [408, 429, 500, 503]) {
      expectRetry(new HttpError(url, responseError(status)));
    }
    for (const status of [400, 404, 409, 422]) {
      expectUnchanged(new HttpError(url, responseError(status)));
    }
  });

  it("should classify a raw axios error that got a response by its status", () => {
    for (const status of [408, 429, 500, 503]) {
      expectRetry(responseError(status));
    }
    for (const status of [400, 404, 409, 422]) {
      expectUnchanged(responseError(status));
    }
  });

  it("should retry a raw network error", () => {
    for (const code of networkCodes) {
      expectRetry(Object.assign(new Error(`${code} rise-wallets`), { code }));
      expectRetry(new AxiosError(`${code} rise-wallets`, code));
    }
  });

  it("should not retry a raw error whose code is not a network failure", () => {
    expectUnchanged(Object.assign(new Error("no such file"), { code: "ENOENT" }));
    expectUnchanged(new AxiosError("bad request", "ERR_BAD_REQUEST"));
  });

  it("should retry a Postgres serialization failure or deadlock", () => {
    expectRetry(postgresError("40001"));
    expectRetry(postgresError("40P01"));
  });

  it("should retry while Postgres restarts or runs out of connections", () => {
    for (const code of ["57P01", "57P02", "57P03", "53300", "08000", "08001", "08003", "08006"]) {
      expectRetry(postgresError(code));
    }
  });

  it("should not retry a Postgres error that would fail again", () => {
    for (const code of ["23505", "23503", "22P02", "08007", "08P01", "08004"]) {
      expectUnchanged(postgresError(code));
    }
  });

  it("should retry when the Postgres connection drops mid-query", () => {
    expectRetry(new Error("Connection terminated unexpectedly"));
    expectRetry(new Error("Connection terminated"));
    expectRetry(new Error("select 1 - Connection terminated unexpectedly"));
  });

  it("should not retry when the Postgres connection drops during COMMIT", () => {
    expectUnchanged(new Error("COMMIT; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("COMMIT; - Connection terminated"));
    expectUnchanged(new Error("commit - Connection terminated unexpectedly"));
    expectUnchanged(new Error("  COMMIT; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("END; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("COMMIT\n; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("END\n  ; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("/* autofund */ COMMIT; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("-- autofund\nCOMMIT; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("update wallets set balance = 1; commit; - Connection terminated unexpectedly"));
  });

  it("should not retry when COMMIT is hidden by comments", () => {
    expectUnchanged(new Error("/* outer /* inner */ outer */ COMMIT; - Connection terminated unexpectedly"));
    expectUnchanged(new Error("COMMIT; -- transaction complete - Connection terminated unexpectedly"));
    expectUnchanged(new Error("END; -- done - Connection terminated unexpectedly"));
    expectUnchanged(Object.assign(new Error("/* a /* b */ c */ COMMIT; - read ECONNRESET"), { code: "ECONNRESET" }));
  });

  it("should skip the retry when COMMIT or END only appears in the SQL's text", () => {
    expectUnchanged(new Error("insert into notes (body) values ('a;end') - Connection terminated unexpectedly"));
    expectUnchanged(new Error("select 1 -- commit - Connection terminated unexpectedly"));
  });

  it("should judge an error that has a code by its code, not its message", () => {
    expectUnchanged(Object.assign(new Error("Connection terminated unexpectedly"), { code: "08007" }));
    expectUnchanged(Object.assign(new Error("select 1 - Connection terminated"), { code: "08P01" }));
  });

  it("should not retry a network or connection error during COMMIT", () => {
    for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", "57P01", "57P02", "08006"]) {
      expectUnchanged(Object.assign(new Error(`COMMIT; - read ${code}`), { code }));
    }
  });

  it("should retry a serialization failure or deadlock reported at COMMIT", () => {
    expectRetry(Object.assign(new Error("COMMIT; - could not serialize access"), { code: "40001" }));
    expectRetry(Object.assign(new Error("COMMIT; - deadlock detected"), { code: "40P01" }));
  });

  it("should still retry a statement whose name only starts like COMMIT", () => {
    expectRetry(Object.assign(new Error("select * from committees - read ECONNRESET"), { code: "ECONNRESET" }));
    expectRetry(Object.assign(new Error("ENDPOINT unreachable"), { code: "ENETUNREACH" }));
    expectRetry(Object.assign(new Error("end of stream"), { code: "ECONNRESET" }));
  });

  it("should not retry an error that only resembles a dropped connection", () => {
    expectUnchanged(new Error("Connection terminated by the provider"));
    expectUnchanged(new Error("select 1 - Connection terminated early"));
    expectUnchanged(new TypeError("Connection terminated"));
  });

  it("should retry when the knex pool has no free connection", () => {
    const err = new Error("Knex: Timeout acquiring a connection. The pool is probably full.");
    err.name = "KnexTimeoutError";

    expectRetry(err);
  });

  it("should not retry a knex query timeout, since the query may still commit", () => {
    const err = new Error("Defined query timeout of 1000ms exceeded when running query.");
    err.name = "KnexTimeoutError";

    expectUnchanged(err);
  });

  it("should keep a RetryError that wraps nothing or a temporary error", () => {
    const bare = new RetryError();
    const wrapsNull = new RetryError(null);
    const temporary = new RetryError(new TimeoutError(url, 10_000));
    const nested = new RetryError(new RetryError(new TimeoutError(url, 10_000)));

    expect(toRetryable(bare)).to.equal(bare);
    expect(toRetryable(wrapsNull)).to.equal(wrapsNull);
    expect(toRetryable(temporary)).to.equal(temporary);
    expect(toRetryable(nested)).to.equal(nested);
  });

  it("should unwrap a RetryError that wraps a permanent error", () => {
    const permanent = new Error("profile incomplete");

    expect(toRetryable(new RetryError(permanent))).to.equal(permanent);
    expect(toRetryable(new RetryError(new RetryError(permanent)))).to.equal(permanent);
  });

  it("should not look inside an error's cause", () => {
    expectUnchanged(Object.assign(new Error("payout failed"), { cause: new TimeoutError(url, 10_000) }));
  });

  it("should return anything it doesn't recognise unchanged", () => {
    for (const err of [
      new Error("boom"),
      new TypeError("bug"),
      { code: "ECONNRESET" },
      { isAxiosError: true, response: { status: 503 } },
      Object.assign(new Error(), { message: undefined }),
      "a string",
      undefined,
      null,
      42
    ]) {
      expectUnchanged(err);
    }
  });
});
