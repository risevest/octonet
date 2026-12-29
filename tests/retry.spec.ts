import { faker } from "@faker-js/faker";
import Bunyan from "bunyan";
import { expect } from "chai";
import sinon from "sinon";

import { Logger } from "../src/logging/logger";
import { defaultSerializers } from "../src/logging/serializers";
import {
  ExitError,
  JobRetryConfig,
  RetryConfig,
  RetryError,
  resolveRetry,
  retryDelay,
  retryOnError,
  retryOnRequest,
  retryTimeouts,
  takeLogged,
  wrapHandler
} from "../src/retry";

describe("retryTimeouts", () => {
  it("should generate timeouts of exponential distance", () => {
    const timeout = faker.datatype.number({ min: 5, max: 30 });
    const timeouts = retryTimeouts(5, timeout);

    timeouts.forEach((t, i) => {
      const expectedT = timeout * Math.pow(2, i);
      expect(t).to.be.eq(expectedT);
    });
  });
});

describe("retryOnError", () => {
  it("should increment attempt number on each retry", async () => {
    let attempts: number[] = [];

    try {
      await retryOnError(2, "10ms", async attempt => {
        attempts.push(attempt);

        throw new Error("error");
      });
    } catch (error) {}

    expect(attempts).to.have.length(3);
    attempts.forEach((a, i) => {
      expect(a).to.eql(i + 1);
    });
  });

  it("should not retry when maxRetries is 0", async () => {
    let count = 0;

    try {
      await retryOnError(0, "10ms", async () => {
        ++count;

        throw new Error("error");
      });
    } catch (err) {}

    expect(count).to.eq(1);
  });

  it("should retry according to maxRetries", async () => {
    let count = 0;

    try {
      await retryOnError(4, "10ms", async () => {
        ++count;

        throw new Error("error");
      });
    } catch (err) {}

    expect(count).to.eq(5);
  });

  it("should exit when no error", async () => {
    let count = 0;

    try {
      await retryOnError(4, "10ms", async () => {
        ++count;

        if (count === 2) {
          return;
        }

        throw new Error("error");
      });
    } catch (err) {}

    expect(count).to.eq(2);
  });

  it("should exit early", async () => {
    let count = 0;

    try {
      await retryOnError(4, "10ms", async () => {
        ++count;

        if (count === 3) {
          throw new ExitError();
        }

        throw new Error("error");
      });
    } catch (err) {}

    expect(count).to.eq(3);
  });
});

describe("retryOnRequest", () => {
  it("should increment attempt number on each retry", async () => {
    let attempts: number[] = [];

    try {
      await retryOnRequest(5, "10ms", async attempt => {
        attempts.push(attempt);

        throw new RetryError();
      });
    } catch (error) {}

    expect(attempts).to.have.length(6);
    attempts.forEach((a, i) => {
      expect(a).to.eql(i + 1);
    });
  });

  it("should try only one attempt by default", async () => {
    let count = 0;

    try {
      await retryOnRequest(4, "10ms", async () => {
        ++count;

        throw new Error("error");
      });
    } catch (err) {}

    expect(count).to.eq(1);
  });

  it("should retry on RetryError", async () => {
    let count = 0;

    try {
      await retryOnRequest(4, "10ms", async () => {
        ++count;

        if (count === 3) {
          throw new Error();
        }

        throw new RetryError();
      });
    } catch (err) {}

    expect(count).to.eq(3);
  });
});

describe("wrapHandler", () => {
  it("should pass the info argument through to the wrapped function", async () => {
    const logger = new Logger({ name: "wrap", serializers: defaultSerializers(), verbose: false });
    const f = sinon.fake.resolves(undefined);
    const info = { job_name: "g.j", attempt: 2, max_attempts: 3 };

    await wrapHandler(logger, f)("data", info);

    expect(f.firstCall.args).to.deep.eq(["data", info]);
  });

  const buffer = new Bunyan.RingBuffer({ limit: 5 });
  const logger = new Logger({ name: "wrapper", buffer: buffer, serializers: defaultSerializers() });

  afterEach(() => {
    buffer.records = [];
  });

  it("should log function calls", async () => {
    const f = sinon.spy();
    const fn = wrapHandler(logger, f);
    const arg1 = faker.datatype.number();
    const arg2 = faker.name.fullName();

    await fn(arg1);
    await fn(arg2);

    expect(f.calledTwice).to.be.true;
    expect(f.calledWith(arg1)).to.be.true;
    expect(f.calledWith(arg2)).to.be.true;

    expect(buffer.records).to.have.length(2);

    const [call1, call2] = buffer.records;
    expect(call1.data).to.eq(arg1);
    expect(call2.data).to.eq(arg2);
  });

  it("should leave a RetryError to whoever gives up on it, since it asks for another attempt", async () => {
    const error = new RetryError(new Error("provider down"));
    const f = sinon.spy((_x: number) => {
      throw error;
    });
    const fn = wrapHandler(logger, f);

    await fn(1).catch(() => {});

    // only the call is logged: no error, and nothing marks the failure as logged
    expect(buffer.records).to.have.length(1);
    expect(takeLogged(error)).to.be.false;
    expect(takeLogged(error.wrapped)).to.be.false;
  });

  it("should log faied function calls", async () => {
    const f = sinon.spy((_x: number) => {
      throw new Error("internal error");
    });
    const fn = wrapHandler(logger, f);
    const arg = faker.datatype.number();

    try {
      await fn(arg);
    } catch (err) {
      expect(err.message).to.eq("internal error");
    }

    expect(f.calledOnceWith(arg)).to.be.true;

    expect(buffer.records).to.have.length(2);

    const [, err] = buffer.records;
    expect(err.data).to.eq(arg);
    expect(err.err.name).to.eq("Error");
    expect(err.err.message).to.eq("internal error");
  });
});

describe("retryDelay", () => {
  const backoff = ["10s", "1m", "5m"];
  const exact = { backoff, jitter: 0 };

  it("should give the delay before the next attempt, from the failed attempt's number", () => {
    // attempt 1 failed, so wait the first delay
    expect(retryDelay(exact, 1)).to.eq(10_000);
    expect(retryDelay(exact, 2)).to.eq(60_000);
    expect(retryDelay(exact, 3)).to.eq(300_000);
  });

  it("should reuse the last delay once the list runs out", () => {
    expect(retryDelay(exact, 4)).to.eq(300_000);
    expect(retryDelay(exact, 40)).to.eq(300_000);
  });

  it("should retry at once with an empty list, whatever the jitter", () => {
    expect(retryDelay({ backoff: [], jitter: 1 }, 1, () => 0.9)).to.eq(0);
  });

  describe("jitter", () => {
    const policy = { backoff, jitter: 0.2 };

    it("should spread the delay by the jitter either way, from the random draw", () => {
      // the draw runs from 0 to just under 1: the lowest gives -20%, the middle the delay itself
      expect(retryDelay(policy, 1, () => 0)).to.eq(8_000);
      expect(retryDelay(policy, 1, () => 0.5)).to.eq(10_000);
      expect(retryDelay(policy, 1, () => 0.75)).to.eq(11_000);
      expect(retryDelay(policy, 2, () => 0)).to.eq(48_000);
    });

    it("should always fall within the jitter bounds", () => {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const base = retryDelay(exact, attempt);
        for (let i = 0; i < 500; i++) {
          const delay = retryDelay(policy, attempt);
          expect(delay).to.be.within(base * 0.8, base * 1.2);
          expect(Number.isInteger(delay)).to.be.true;
        }
      }
    });

    describe("when the bounds are not whole milliseconds", () => {
      it("should stay inside the bounds at both ends of the draw", () => {
        // 333ms spread by 20% is 266.4ms to 399.6ms, so the whole milliseconds are 267 to 399
        const odd = { backoff: ["333ms"], jitter: 0.2 };

        expect(retryDelay(odd, 1, () => 0)).to.eq(267);
        expect(retryDelay(odd, 1, () => 0.9999999)).to.eq(399);
      });

      it("should pick a whole millisecond inside a small interval", () => {
        // 3ms spread by 20% is 2.4ms to 3.6ms: only 3ms is inside, and 2ms and 4ms are not
        const small = { backoff: ["3ms"], jitter: 0.2 };

        [0, 0.25, 0.5, 0.75, 0.9999999].forEach(draw => expect(retryDelay(small, 1, () => draw)).to.eq(3));
      });

      it("should use the whole millisecond nearest the delay when none is inside the interval", () => {
        // 2.5ms spread by 10% is 2.25ms to 2.75ms, which holds no whole millisecond
        const none = { backoff: ["2.5ms"], jitter: 0.1 };

        [0, 0.5, 0.9999999].forEach(draw => expect(retryDelay(none, 1, () => draw)).to.eq(3));
      });

      it("should never leave the bounds for any draw, when a whole millisecond is inside them", () => {
        for (const base of [3, 7, 11, 333, 999, 1001]) {
          const policy = { backoff: [`${base}ms`], jitter: 0.2 };
          const low = Math.ceil(base * 0.8 - 1e-9);
          const high = Math.floor(base * 1.2 + 1e-9);

          for (let i = 0; i < 300; i++) {
            expect(retryDelay(policy, 1)).to.be.within(low, high);
          }
        }
      });
    });

    it("should not move the delay when the jitter is 0", () => {
      expect(retryDelay({ backoff, jitter: 0 }, 1, () => 0)).to.eq(10_000);
    });

    it("should spread items that failed together", () => {
      const delays = new Set(Array.from({ length: 50 }, () => retryDelay(policy, 1)));

      expect(delays.size).to.be.greaterThan(10);
    });
  });

  describe("max_delay", () => {
    it("should cap any single wait", () => {
      const capped = { backoff, jitter: 0, max_delay: "30s" };

      expect(retryDelay(capped, 1)).to.eq(10_000);
      expect(retryDelay(capped, 2)).to.eq(30_000);
      expect(retryDelay(capped, 3)).to.eq(30_000);
    });

    it("should give a whole number of milliseconds that is never over a cap that is not one", () => {
      const capped = { backoff, jitter: 0, max_delay: "1.5ms" };

      expect(retryDelay(capped, 1)).to.eq(1);
    });

    it("should cap after the jitter, so the cap holds at the top of the spread", () => {
      const capped = { backoff, jitter: 0.5, max_delay: "10s" };

      // 10s with +50% is 15s before the cap
      expect(retryDelay(capped, 1, () => 0.999)).to.eq(10_000);
      for (let i = 0; i < 500; i++) {
        expect(retryDelay(capped, 1)).to.be.at.most(10_000);
      }
    });
  });
});

describe("resolveRetry jitter and max_delay", () => {
  it("should give a retry policy a jitter of 20% and no maximum delay by default", () => {
    const policy = resolveRetry({ retry: {} });

    expect(policy.jitter).to.eq(0.2);
    expect(policy).not.to.have.property("max_delay");
  });

  it("should keep a configured jitter, including 0 and 1, and a configured maximum delay", () => {
    expect(resolveRetry({ retry: { jitter: 0 } }).jitter).to.eq(0);
    expect(resolveRetry({ retry: { jitter: 1 } }).jitter).to.eq(1);
    expect(resolveRetry({ retry: { jitter: 0.5, max_delay: "2m" } })).to.include({ jitter: 0.5, max_delay: "2m" });
  });

  it("should keep the legacy retries and timeout exact, with no jitter", () => {
    const policy = resolveRetry({ retries: 2, timeout: "5s" });

    expect(policy.jitter).to.eq(0);
    expect(policy).not.to.have.property("max_delay");
  });
});

describe("retry config types", () => {
  it("should offer jitter and max_delay to jobs and not to AMQP workers, which would ignore them", () => {
    const job: JobRetryConfig = { max_attempts: 3, backoff: ["10s"], jitter: 0.2, max_delay: "1m" };
    // @ts-expect-error workers read only max_attempts and backoff, so the type does not accept more
    const worker: RetryConfig = { max_attempts: 3, backoff: ["10s"], jitter: 0.2 };
    // @ts-expect-error the same for the longest wait
    const capped: RetryConfig = { max_delay: "1m" };

    expect([job, worker, capped]).to.have.length(3);
  });
});
