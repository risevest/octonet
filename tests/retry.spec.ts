import { faker } from "@faker-js/faker";
import Bunyan from "bunyan";
import { expect } from "chai";
import sinon from "sinon";

import { Logger } from "../src/logging/logger";
import { defaultSerializers } from "../src/logging/serializers";
import { effectID as exportedEffectID } from "../src";
import {
  ExitError,
  JobInfo,
  RetryError,
  effectID,
  retryOnError,
  retryOnRequest,
  retryTimeouts,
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

describe("effectID", () => {
  const info: JobInfo = { job_name: "wallets.autofund", key: "plan-1:2026-12-01", attempt: 1, max_attempts: 3 };

  it("should return a known id for a known job, key and effect", () => {
    // from an independent uuid v5 implementation (Python's uuid.uuid5) over
    // "wallets.autofund:plan-1:2026-12-01:debit" in the frozen namespace, so a changed
    // namespace or format fails here and not in production
    expect(effectID(info, "debit")).to.eq("ed64bdcf-90ba-5c89-abd1-9c3942850090");
  });

  it("should return the same id on every attempt", () => {
    const first = effectID({ ...info, attempt: 1 }, "debit");

    expect(effectID({ ...info, attempt: 2 }, "debit")).to.eq(first);
    expect(effectID({ ...info, attempt: 3 }, "debit")).to.eq(first);
  });

  it("should return different ids for different keys, jobs and effects", () => {
    const ids = [
      effectID(info, "debit"),
      effectID({ ...info, key: "plan-2:2026-12-01" }, "debit"),
      effectID({ ...info, job_name: "wallets.sweep" }, "debit"),
      effectID(info, "credit")
    ];

    expect(new Set(ids).size).to.eq(ids.length);
  });

  it("should throw when the info has no key", () => {
    expect(() => effectID({ ...info, key: undefined }, "debit")).to.throw(/key/);
    expect(() => effectID({ ...info, key: "" }, "debit")).to.throw(/key/);
    expect(() => effectID(undefined, "debit")).to.throw(/key/);
  });

  it("should throw when the key is not a non-blank string", () => {
    // an object key would turn into "[object Object]" and give every item the same id
    expect(() => effectID({ ...info, key: { id: 1 } as any }, "debit")).to.throw(/key/);
    expect(() => effectID({ ...info, key: 42 as any }, "debit")).to.throw(/key/);
    expect(() => effectID({ ...info, key: "  " }, "debit")).to.throw(/key/);
  });

  it("should throw when the effect is not a non-empty string", () => {
    [undefined, null, "", 5].forEach(effect => {
      expect(() => effectID(info, effect as any)).to.throw(/effect/);
    });
  });

  it("should throw when the effect or job name contains a colon, which would make ids ambiguous", () => {
    expect(() => effectID(info, "fee:debit")).to.throw(/cannot contain/);
    expect(() => effectID({ ...info, job_name: "wallets:autofund" }, "debit")).to.throw(/cannot contain/);
  });

  it("should accept a key that contains colons", () => {
    expect(() => effectID({ ...info, key: "plan.id:due_slot" }, "request")).not.to.throw();
  });

  it("should be exported from the package root", () => {
    expect(exportedEffectID).to.eq(effectID);
  });
});
