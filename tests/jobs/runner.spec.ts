import { faker } from "@faker-js/faker";
import { metrics, trace } from "@opentelemetry/api";
import { expect } from "chai";
import { Container } from "inversify";
import IORedis, { Redis } from "ioredis";
import cron from "node-cron";
import sinon from "sinon";

import { Logger, defaultSerializers } from "../../src";
import { Job } from "../../src/jobs/decorators";
import { RetryError } from "../../src/retry";
import { JobRunner, acquireLock, claimRunRetry, releaseLock, runJob } from "../../src/jobs/runner";
import { JobTelemetry, RUN_OUTCOMES, RunOutcome } from "../../src/jobs/telemetry";
import { jumpBy, multiply, sleep, withTimePaused } from "../helpers";
import { GROUP_NAME, dataSpy, normalSpy, querySpy } from "./helpers/decorators";
import { collect, testMeter } from "./helpers/metrics";

const redisURL = "redis://localhost:6379";
const logger = new Logger({
  name: "amqp.worker.tests",
  serializers: defaultSerializers(),
  verbose: false
});

let redis: Redis;
let runner: JobRunner;

beforeAll(async () => {
  redis = new IORedis(redisURL);
  runner = new JobRunner(new Container());
});

afterEach(() => {
  sinon.resetBehavior();
  sinon.resetHistory();
  runner.stop();

  return redis.flushdb();
});

afterAll(async () => {
  return redis.quit();
});

describe("acquireLock", () => {
  it("should only give one client the lock", async () => {
    const owners = multiply(20, () => faker.datatype.uuid());
    let locks = await Promise.all(owners.slice(0, 11).map(x => acquireLock(redis, "locks", x, "5s")));

    await sleep(3000);

    locks = locks.concat(await Promise.all(owners.slice(11).map(x => acquireLock(redis, "locks", x, "5s"))));

    const accepted = locks.filter(x => x);
    const rejected = locks.filter(x => !x);

    expect(accepted).to.have.length(1);
    expect(rejected).to.have.length(19);
  });

  it("should only give one client the lock", async () => {
    const firstOwner = faker.datatype.uuid();
    const latestOwner = faker.datatype.uuid();

    const acceptedFirst = await acquireLock(redis, "locks", firstOwner, "500ms");
    await sleep(1000);
    const acceptedLatest = await acquireLock(redis, "locks", latestOwner, "4s");

    expect(acceptedFirst).to.be.true;
    expect(acceptedLatest).to.be.true;
  });
});

describe("releaseLock", () => {
  it("should release owned lock", async () => {
    const owner = faker.datatype.uuid();
    const owned = await acquireLock(redis, "locks", owner, "10s");
    const released = await releaseLock(redis, "locks", owner);

    expect(owned).to.be.true;
    expect(released).to.be.true;
  });

  it("should ignore expired lock", async () => {
    const owner = faker.datatype.uuid();
    const owned = await acquireLock(redis, "locks", owner, "1s");
    await sleep(1500);
    const released = await releaseLock(redis, "locks", owner);

    expect(owned).to.be.true;
    expect(released).to.be.false;
  });

  it("should ignore locks not owned by client", async () => {
    const owner = faker.datatype.uuid();
    const owned = await acquireLock(redis, "locks", owner, "10s");
    const released = await releaseLock(redis, "locks", faker.datatype.uuid());

    expect(owned).to.be.true;
    expect(released).to.be.false;
  });
});

describe("JobRunner#run", () => {
  it("should run the normal job immediately", async () => {
    await runner.start(redis, logger);

    runner.run(`${GROUP_NAME}.normal`);
    await sleep(500);

    expect(normalSpy.called).to.be.true;
    expect(normalSpy.firstCall.firstArg).to.eq(0);
  });
});

describe("JobRunner.CronGroup#normalJob", () => {
  it("should call job first thing in the morning", async () => {
    const jump = jumpBy("0 0 * * *");
    await runner.start(redis, logger);

    await jump(500);

    expect(normalSpy.called).to.be.true;
    expect(normalSpy.firstCall.firstArg).to.eq(0);
  });
});

describe("JobRunner.CronGroup#dataJob", () => {
  it("should call job right before midnight", async () => {
    const jump = jumpBy("0 23 * * *");
    await runner.start(redis, logger);

    await jump(500);

    expect(querySpy.called).to.be.true;
    expect(dataSpy.callCount).to.eq(4);
    dataSpy.getCalls().forEach((call, i) => {
      expect(call.args[0]).to.eq(i + 1);
    });
  });

  it("should call job to handle existing work", async () => {
    await withTimePaused(async _f => {
      await redis.rpush(`${GROUP_NAME}.data`, JSON.stringify(20));
      await redis.rpush(`${GROUP_NAME}.data`, JSON.stringify(30));

      await runner.start(redis, logger);

      await sleep(500);

      expect(querySpy.called).to.be.false;
      expect(dataSpy.callCount).to.eq(2);
      expect(dataSpy.firstCall.firstArg).to.eq(20);
      expect(dataSpy.secondCall.firstArg).to.eq(30);
    });
  });
});

describe("runJob", () => {
  jest.setTimeout(20_000);

  function randomJob(overrides: Partial<Job<number>> = {}): Job<number> {
    return {
      name: `group.${faker.lorem.word()}_${faker.datatype.uuid()}`,
      schedule: "0 0 * * *",
      retries: 0,
      timeout: "10ms",
      retry: { max_attempts: 1, backoff: [], jitter: 0 },
      maxComputeTime: "1m",
      job: async () => {},
      ...overrides
    };
  }

  function randomItems() {
    return multiply(faker.datatype.number({ min: 2, max: 15 }), () => faker.datatype.number());
  }

  describe("info argument", () => {
    it("should give a run without retry attempt 1 of 1 and the tick it was scheduled at", async () => {
      const handler = sinon.fake.resolves(undefined);
      const j = randomJob({ job: handler });

      const before = Date.now();
      await runJob(redis, faker.datatype.uuid(), j, logger);

      expect(handler.callCount).to.eq(1);
      const [item, info] = handler.firstCall.args;
      expect(item).to.be.undefined;
      expect(info).to.include({ job_name: j.name, attempt: 1, max_attempts: 1 });
      expect(info.scheduled_at).to.be.instanceOf(Date);
      expect(info.scheduled_at.getMilliseconds()).to.eq(0);
      expect(info.scheduled_at.getTime()).to.be.within(before - 1000, Date.now());
      expect(info.key).to.eq(info.scheduled_at.toISOString());
    });

    it("should give the query the same run info", async () => {
      const query = sinon.fake.resolves([]);
      const j = randomJob({ query, job: sinon.fake.resolves(undefined) });

      await runJob(redis, faker.datatype.uuid(), j, logger);

      const [info] = query.firstCall.args;
      expect(info).to.include({ job_name: j.name, attempt: 1, max_attempts: 1 });
      expect(info.scheduled_at).to.be.instanceOf(Date);
    });

    it("should give each item its key and attempt 1 of 1 without scheduled_at", async () => {
      const handler = sinon.fake.resolves(undefined);
      const j = randomJob({
        query: async () => [10, 20],
        key: (n: number) => `item-${n}`,
        job: handler
      });

      await runJob(redis, faker.datatype.uuid(), j, logger);

      expect(handler.callCount).to.eq(2);
      const infos = handler.getCalls().map(c => c.args);
      expect(infos[0][0]).to.eq(10);
      expect(infos[0][1]).to.deep.eq({ job_name: j.name, key: "item-10", attempt: 1, max_attempts: 1 });
      expect(infos[1][1]).to.deep.eq({ job_name: j.name, key: "item-20", attempt: 1, max_attempts: 1 });
    });

    // until the retry set and run retries land, execution follows retries and timeout, so the
    // handler is told the attempts that will really run and not the unused policy
    it("should report the policy's max_attempts when retry is set without the legacy fields", async () => {
      const handler = sinon.fake.resolves(undefined);
      const j = randomJob({ retry: { max_attempts: 5, backoff: ["1s"], jitter: 0 }, job: handler });

      await runJob(redis, faker.datatype.uuid(), j, logger);

      expect(handler.callCount).to.eq(1);
      expect(handler.firstCall.args[1]).to.include({ attempt: 1, max_attempts: 5 });
    });

    it("should run an item once when retries is unset, as the policy of one attempt says", async () => {
      const seen: any[] = [];
      const j = randomJob({
        retries: undefined,
        timeout: "1ms",
        query: async () => [1],
        job: async (_item, info) => {
          seen.push(info);
          throw new RetryError();
        }
      });

      await runJob(redis, faker.datatype.uuid(), j, logger);

      expect(seen.map(i => i.attempt)).to.deep.eq([1]);
      expect(seen[0].max_attempts).to.eq(1);
    });

    it("should run an item once when retry allows one attempt, whatever retries is still set to", async () => {
      const seen: any[] = [];
      const j = randomJob({
        retry: { max_attempts: 1, backoff: [], jitter: 0 },
        retries: 3,
        timeout: "1ms",
        query: async () => [1],
        job: async (_item, info) => {
          seen.push(info);
          throw new RetryError();
        }
      });

      await runJob(redis, faker.datatype.uuid(), j, logger);

      expect(seen.map(i => i.attempt)).to.deep.eq([1]);
      expect(seen[0].max_attempts).to.eq(1);
    });
  });

  async function runWithTelemetry(j: Job<number>) {
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const run = runJob(redis, faker.datatype.uuid(), j, logger, telemetry);
    const error = await run.then(
      () => null,
      err => err
    );
    return { error, points: await collect(reader) };
  }

  function expectOnlyOutcome(points: Awaited<ReturnType<typeof collect>>, name: string, outcome: RunOutcome) {
    for (const o of RUN_OUTCOMES) {
      expect(points("job.runs", { job_name: name, outcome: o })[0].value).to.eq(o === outcome ? 1 : 0);
    }
  }

  describe("run retries", () => {
    function retryJob(overrides: Partial<Job<number>> = {}) {
      // yearly, so a delay of seconds is always due before the next tick
      return randomJob({
        schedule: "0 0 1 1 *",
        retry: { max_attempts: 3, backoff: ["10s", "1m"], jitter: 0 },
        job: sinon.fake.rejects(new RetryError(new Error("provider down"))),
        ...overrides
      });
    }

    it("should record retried, write run-retry and shorten the lock to the delay", async () => {
      const j = retryJob();
      const lockID = faker.datatype.uuid();
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [j], logger, meter);

      const before = Date.now();
      const error = await runJob(redis, lockID, j, logger, telemetry).then(
        () => null,
        err => err
      );
      const after = Date.now();

      expect(error.message).to.eq("provider down");
      expectOnlyOutcome(await collect(reader), j.name, "retried");

      const state = await redis.hgetall(`${j.name}:run-retry`);
      expect(state.execution).to.match(new RegExp(`^${lockID}:`));
      expect(state.attempt).to.eq("2");
      expect(Number(state.due)).to.be.within(before + 10_000, after + 10_000);
      expect(Number(state.scheduled_at)).to.be.within(before - 1000, after);

      expect(await redis.get(`${j.name}:lock`)).to.eq(state.execution);
      expect(await redis.pttl(`${j.name}:lock`)).to.be.within(1, 10_000);
    });

    it("should schedule the retry after the delay spread by the jitter and held to max_delay", async () => {
      const jittered = retryJob({ retry: { max_attempts: 3, backoff: ["10s"], jitter: 0.5 } });
      const capped = retryJob({ retry: { max_attempts: 3, backoff: ["10s"], jitter: 0.5, max_delay: "6s" } });

      const before = Date.now();
      await runJob(redis, faker.datatype.uuid(), jittered, logger).catch(() => {});
      await runJob(redis, faker.datatype.uuid(), capped, logger).catch(() => {});
      const after = Date.now();

      const dueOf = async (j: Job<number>) => Number(await redis.hget(`${j.name}:run-retry`, "due"));
      expect(await dueOf(jittered)).to.be.within(before + 5_000, after + 15_000);
      expect(await dueOf(capped)).to.be.within(before + 5_000, after + 6_000);
    });

    describe("claiming", () => {
      const failure = (run: Promise<unknown>) =>
        run.then(
          () => null,
          err => err
        );

      // fails once, then succeeds, so the claimed attempt can be told apart
      function failsOnce() {
        const handler = sinon.stub();
        handler.onFirstCall().rejects(new RetryError(new Error("provider down")));
        handler.resolves(undefined);
        return handler;
      }

      it("should let one of two replicas claim a due retry and run it as attempt 2 of the same tick", async () => {
        const handler = failsOnce();
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["300ms"], jitter: 0 }, job: handler });
        await failure(runJob(redis, faker.datatype.uuid(), j, logger));
        const scheduledAt = await redis.hget(`${j.name}:run-retry`, "scheduled_at");

        await sleep(400);
        const claims = await Promise.all([
          claimRunRetry(redis, faker.datatype.uuid(), j, logger),
          claimRunRetry(redis, faker.datatype.uuid(), j, logger)
        ]);

        expect(claims.filter(c => c)).to.have.length(1);
        expect(handler.callCount).to.eq(2);
        const info = handler.secondCall.args[1];
        expect(info).to.include({ job_name: j.name, attempt: 2, max_attempts: 3 });
        expect(info.scheduled_at.getTime()).to.eq(Number(scheduledAt));
        expect(info.key).to.eq(info.scheduled_at.toISOString());

        const state = await redis.hgetall(`${j.name}:run-retry`);
        expect(state).to.have.keys(["execution"]);
        expect(await redis.get(`${j.name}:lock`)).to.eq(state.execution);
      });

      describe("the lock of a claimed retry", () => {
        // an every-minute job at 12:00:10, so its next tick is 12:01:00
        const start = new Date("2026-03-10T12:00:10.000Z");
        const tick = new Date("2026-03-10T12:01:00.000Z");

        async function claimAt(failedAt: Date, afterMs: number) {
          const handler = failsOnce();
          const j = retryJob({
            schedule: "* * * * *",
            maxComputeTime: "1m",
            retry: { max_attempts: 3, backoff: ["200ms"], jitter: 0 },
            job: handler
          });
          const clock = sinon.useFakeTimers({ now: failedAt, toFake: ["Date"] });
          try {
            await failure(runJob(redis, faker.datatype.uuid(), j, logger));
            clock.tick(afterMs);
            // the lock, shortened to the delay, runs out in real time
            await sleep(250);
            const claimed = await claimRunRetry(redis, faker.datatype.uuid(), j, logger);
            return { j, handler, claimed, now: Date.now() };
          } finally {
            clock.restore();
          }
        }

        it("should not outlive the next tick", async () => {
          const { j, claimed, now } = await claimAt(start, 300);

          expect(claimed).to.be.true;
          // not the job's full maxComputeTime, which would run to 12:01:10
          expect(await redis.pttl(`${j.name}:lock`)).to.be.within(1, tick.getTime() - now);
        });

        it("should not be claimed once the next tick is due", async () => {
          const { j, handler, claimed } = await claimAt(new Date("2026-03-10T12:00:50.000Z"), 10_500);

          expect(claimed).to.be.false;
          expect(handler.callCount).to.eq(1);
          expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
        });
      });

      it("should not claim a retry that changed after its tick was read", async () => {
        const handler = failsOnce();
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["100ms"], jitter: 0 }, job: handler });
        await failure(runJob(redis, faker.datatype.uuid(), j, logger));
        const tick = Number(await redis.hget(`${j.name}:run-retry`, "scheduled_at"));
        await sleep(200);
        // a newer run's retry replaced the one that was read
        sinon.stub(redis, "hget").resolves(String(tick - 1000));

        try {
          expect(await claimRunRetry(redis, faker.datatype.uuid(), j, logger)).to.be.false;
        } finally {
          sinon.restore();
        }

        expect(handler.callCount).to.eq(1);
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
      });

      it("should not claim a retry before it is due, even after the lock has expired", async () => {
        const handler = failsOnce();
        // the lock is shorter than the delay, so it expires well before the retry is due
        const j = retryJob({
          maxComputeTime: "300ms",
          retry: { max_attempts: 3, backoff: ["10s"], jitter: 0 },
          job: handler
        });
        await failure(runJob(redis, faker.datatype.uuid(), j, logger));
        await sleep(400);
        expect(await redis.exists(`${j.name}:lock`)).to.eq(0);

        const claimed = await claimRunRetry(redis, faker.datatype.uuid(), j, logger);

        expect(claimed).to.be.false;
        expect(handler.callCount).to.eq(1);
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
      });

      it("should not claim a due retry while another run holds the lock", async () => {
        const handler = failsOnce();
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["100ms"], jitter: 0 }, job: handler });
        await failure(runJob(redis, faker.datatype.uuid(), j, logger));
        await redis.set(`${j.name}:lock`, "another-run", "PX", 5000);
        await sleep(200);

        const claimed = await claimRunRetry(redis, faker.datatype.uuid(), j, logger);

        expect(claimed).to.be.false;
        expect(handler.callCount).to.eq(1);
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
        expect(await redis.get(`${j.name}:lock`)).to.eq("another-run");
      });
    });

    describe("what a run reports about its attempt", () => {
      // the fields of the "job finished" lines of the logger
      const finished = (spy: sinon.SinonSpy) =>
        spy
          .getCalls()
          .map(c => c.args as [string, Record<string, unknown>])
          .filter(([message]) => message === "job finished")
          .map(([, fields]) => fields);

      function failsOnce() {
        const handler = sinon.stub();
        handler.onFirstCall().rejects(new RetryError(new Error("provider down")));
        handler.resolves(undefined);
        return handler;
      }

      it("should log the attempt, the limit and the key on the finished line, retried at info", async () => {
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["100ms"], jitter: 0 }, job: failsOnce() });
        const infoLog = sinon.spy(logger, "log");
        const errorLog = sinon.spy(logger, "error");

        try {
          await runJob(redis, faker.datatype.uuid(), j, logger).catch(() => {});
          await sleep(200);
          await claimRunRetry(redis, faker.datatype.uuid(), j, logger);
        } finally {
          infoLog.restore();
          errorLog.restore();
        }

        const [first, second] = finished(infoLog);
        expect(first).to.include({ outcome: "retried", attempt: 1, max_attempts: 3, error: "provider down" });
        expect(second).to.include({ outcome: "success", attempt: 2, max_attempts: 3 });
        expect(first.key).to.be.a("string");
        expect(second.key).to.eq(first.key);
        expect(errorLog.getCalls().filter(c => (c.args[0] as Error).message === "provider down")).to.have.length(0);
      });

      it("should put the attempt on the span", async () => {
        const attributes: [string, unknown][] = [];
        const span = {
          setAttribute: (key: string, value: unknown) => attributes.push([key, value]),
          recordException: () => {},
          setStatus: () => {},
          end: () => {}
        };
        trace.disable();
        trace.setGlobalTracerProvider({
          getTracer: () => ({
            startSpan: () => span,
            startActiveSpan: (_name: string, ...rest: unknown[]) =>
              (rest[rest.length - 1] as (s: unknown) => unknown)(span)
          })
        } as unknown as Parameters<typeof trace.setGlobalTracerProvider>[0]);
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["100ms"], jitter: 0 }, job: failsOnce() });

        try {
          await runJob(redis, faker.datatype.uuid(), j, logger).catch(() => {});
          await sleep(200);
          await claimRunRetry(redis, faker.datatype.uuid(), j, logger);
        } finally {
          trace.disable();
        }

        expect(attributes.filter(([key]) => key === "job.attempt").map(([, value]) => value)).to.deep.eq([1, 2]);
      });
    });

    describe("the items of a job that retries", () => {
      const failure = (run: Promise<unknown>) =>
        run.then(
          () => null,
          err => err
        );

      // fails its first attempt with RetryError, then succeeds
      function failsOnce() {
        const handler = sinon.stub();
        handler.onFirstCall().rejects(new RetryError(new Error("provider down")));
        handler.resolves(undefined);
        return handler;
      }

      it("should move an item that asks for a retry to the retry set", async () => {
        const handler = failsOnce();
        const j = retryJob({
          query: async () => [1],
          key: (n: number) => `item-${n}`,
          job: handler,
          retry: { max_attempts: 3, backoff: ["10s"], jitter: 0 }
        });

        await runJob(redis, faker.datatype.uuid(), j, logger);

        expect(handler.callCount).to.eq(1);
        expect(await redis.zcard(`${j.name}:retry`)).to.eq(1);
        expect(await redis.hlen(`${j.name}:dead-letter`)).to.eq(0);
      });

      async function runWithTelemetry(j: Job<number>) {
        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);
        await runJob(redis, faker.datatype.uuid(), j, logger, telemetry);
        return collect(reader);
      }

      it("should count retried items and leave their run a success", async () => {
        const handler = sinon.stub();
        handler.onCall(0).rejects(new RetryError(new Error("provider down")));
        handler.onCall(1).rejects(new RetryError(new Error("provider down")));
        handler.resolves(undefined);
        const j = retryJob({
          query: async () => [1, 2],
          key: (n: number) => `item-${n}`,
          job: handler,
          retry: { max_attempts: 3, backoff: ["10s"], jitter: 0 }
        });

        const points = await runWithTelemetry(j);

        // only items that end in dead-letter make a run partial
        expectOnlyOutcome(points, j.name, "success");
        const items = (outcome: string) => points("job.items", { job_name: j.name, outcome })[0].value;
        expect([items("retried"), items("success"), items("failed")]).to.deep.eq([2, 0, 0]);
        expect(points("job.last_run.items", { job_name: j.name, outcome: "retried" })[0].value).to.eq(2);
      });

      it("should not count a copy that waits for the lease of its key", async () => {
        const handler = sinon.stub().resolves(undefined);
        const j = retryJob({
          query: async () => [1],
          key: (n: number) => `item-${n}`,
          job: handler,
          retry: { max_attempts: 3, backoff: ["10s"], jitter: 0 }
        });
        // another copy of the same unit of work holds the lease
        await redis.set(`${j.name}:key:item-1`, "another-attempt", "PX", 5000);

        const points = await runWithTelemetry(j);

        expect(handler.called).to.be.false;
        expect(await redis.zcard(`${j.name}:retry`)).to.eq(1);
        expectOnlyOutcome(points, j.name, "success");
        for (const outcome of ["success", "failed", "retried"]) {
          expect(points("job.items", { job_name: j.name, outcome })[0].value, outcome).to.eq(0);
        }
      });

      it("should hold the lease of an item's key while its handler runs", async () => {
        let during: string | null = null;
        let remaining = 0;
        const j = retryJob({
          query: async () => [1],
          key: (n: number) => `item-${n}`,
          maxComputeTime: "1m",
          job: async () => {
            during = await redis.get(`${j.name}:key:item-1`);
            remaining = await redis.pttl(`${j.name}:key:item-1`);
          }
        });

        await runJob(redis, faker.datatype.uuid(), j, logger);

        expect(during).to.be.a("string");
        // for the job's compute time, not the queue's default hour
        expect(remaining).to.be.within(50_000, 60_000);
        expect(await redis.exists(`${j.name}:key:item-1`)).to.eq(0);
      });

      it("should do the same for a claimed run retry", async () => {
        const query = sinon.stub();
        query.onFirstCall().rejects(new RetryError(new Error("oracle down")));
        query.resolves([1]);
        const j = retryJob({
          query,
          key: (n: number) => `item-${n}`,
          job: failsOnce(),
          retry: { max_attempts: 3, backoff: ["100ms"], jitter: 0 }
        });
        await failure(runJob(redis, faker.datatype.uuid(), j, logger));
        await sleep(200);

        expect(await claimRunRetry(redis, faker.datatype.uuid(), j, logger)).to.be.true;

        expect(await redis.zcard(`${j.name}:retry`)).to.eq(1);
        expect(await redis.hlen(`${j.name}:dead-letter`)).to.eq(0);
      });
    });

    describe("a query that throws RetryError", () => {
      const failure = (run: Promise<unknown>) =>
        run.then(
          () => null,
          err => err
        );

      function queryJob(query: Job<number>["query"], overrides: Partial<Job<number>> = {}) {
        return retryJob({
          query,
          key: (n: number) => `item-${n}`,
          job: sinon.fake.resolves(undefined),
          retry: { max_attempts: 3, backoff: ["100ms"], jitter: 0 },
          ...overrides
        });
      }

      it("should retry the run before anything is queued, with the same tick", async () => {
        const query = sinon.stub();
        query.onFirstCall().rejects(new RetryError(new Error("oracle down")));
        query.resolves([1, 2]);
        const j = queryJob(query);
        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);

        const error = await failure(runJob(redis, faker.datatype.uuid(), j, logger, telemetry));

        expect(error.message).to.eq("oracle down");
        expectOnlyOutcome(await collect(reader), j.name, "retried");
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
        expect((j.job as sinon.SinonSpy).called).to.be.false;

        const scheduledAt = Number(await redis.hget(`${j.name}:run-retry`, "scheduled_at"));
        await sleep(200);
        expect(await claimRunRetry(redis, faker.datatype.uuid(), j, logger)).to.be.true;

        expect(query.callCount).to.eq(2);
        const info = query.secondCall.args[0];
        expect(info).to.include({ attempt: 2, max_attempts: 3 });
        expect(info.scheduled_at.getTime()).to.eq(scheduledAt);
        expect((j.job as sinon.SinonSpy).callCount).to.eq(2);
      });

      it("should retry the run when a query that yields chunks throws before the first one", async () => {
        const query = async function* (): AsyncGenerator<number[]> {
          throw new RetryError(new Error("oracle down"));
        };
        const j = queryJob(query as unknown as Job<number>["query"]);

        const error = await failure(runJob(redis, faker.datatype.uuid(), j, logger));

        expect(error.message).to.eq("oracle down");
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
      });

      it("should not retry a run that queued items before the query threw", async () => {
        const query = async function* () {
          yield [1];
          throw new RetryError(new Error("oracle down"));
        };
        const j = queryJob(query as unknown as Job<number>["query"]);
        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);

        const error = await failure(runJob(redis, faker.datatype.uuid(), j, logger, telemetry));

        expect(error.message).to.eq("oracle down");
        expectOnlyOutcome(await collect(reader), j.name, "partial");
        expect((j.job as sinon.SinonSpy).callCount).to.eq(1);
        expect(await redis.hgetall(`${j.name}:run-retry`)).to.have.keys(["execution"]);
      });

      it("should record query_failed when the last attempt throws", async () => {
        const query = sinon.stub().rejects(new RetryError(new Error("oracle down")));
        const j = queryJob(query, { retry: { max_attempts: 2, backoff: ["100ms"], jitter: 0 } });
        await failure(runJob(redis, faker.datatype.uuid(), j, logger));
        await sleep(200);

        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);
        const error = await failure(claimRunRetry(redis, faker.datatype.uuid(), j, logger, telemetry));

        expect(error.message).to.eq("oracle down");
        expectOnlyOutcome(await collect(reader), j.name, "query_failed");
        expect(await redis.hgetall(`${j.name}:run-retry`)).to.have.keys(["execution"]);
      });
    });

    describe("when the retry cannot be saved", () => {
      it("should record failed with the run's own error and log the save failure", async () => {
        const j = retryJob();
        const failure = new Error("redis went away");
        const original = redis.eval.bind(redis) as (...args: any[]) => Promise<unknown>;
        sinon
          .stub(redis, "eval")
          .callsFake(((script: string, ...args: any[]) =>
            script.includes('"due", ARGV[3]') ? Promise.reject(failure) : original(script, ...args)) as any);
        const errorLog = sinon.spy(logger, "error");
        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);

        try {
          const error = await runJob(redis, faker.datatype.uuid(), j, logger, telemetry).then(
            () => null,
            err => err
          );

          expect(error.message).to.eq("provider down");
          expectOnlyOutcome(await collect(reader), j.name, "failed");
          expect(errorLog.calledWith(failure)).to.be.true;
          expect(await redis.hgetall(`${j.name}:run-retry`)).to.have.keys(["execution"]);
        } finally {
          sinon.restore();
        }
      });
    });

    describe("attempts used up", () => {
      it("should record failed and schedule nothing when the last attempt throws RetryError", async () => {
        const j = retryJob({ retry: { max_attempts: 2, backoff: ["100ms"], jitter: 0 } });
        await runJob(redis, faker.datatype.uuid(), j, logger).catch(() => {});
        await sleep(200);

        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);
        const error = await claimRunRetry(redis, faker.datatype.uuid(), j, logger, telemetry).then(
          () => null,
          err => err
        );

        expect(error.message).to.eq("provider down");
        expect((j.job as sinon.SinonSpy).callCount).to.eq(2);
        expectOnlyOutcome(await collect(reader), j.name, "failed");
        const state = await redis.hgetall(`${j.name}:run-retry`);
        expect(state).to.have.keys(["execution"]);
        expect(await redis.pttl(`${j.name}:lock`)).to.be.above(50_000);
      });
    });

    describe("a run that a newer run replaced", () => {
      // run A outlives its lock, run B starts in its place, then A throws RetryError
      async function replacedRun(finishAfter: number) {
        let release: () => void;
        const blocked = new Promise<void>(resolve => (release = resolve));
        const handler = sinon.stub();
        handler.onFirstCall().callsFake(async () => {
          await blocked;
          throw new RetryError(new Error("provider down"));
        });
        handler.resolves(undefined);
        const j = retryJob({
          maxComputeTime: "500ms",
          retry: { max_attempts: 3, backoff: ["50ms"], jitter: 0 },
          job: handler
        });
        const finished = sinon.spy(logger, "log");

        try {
          const a = runJob(redis, faker.datatype.uuid(), j, logger).then(
            () => null,
            err => err
          );
          await sleep(600);
          await runJob(redis, faker.datatype.uuid(), j, logger);
          const lockBefore = await redis.get(`${j.name}:lock`);
          await sleep(finishAfter);
          release();
          const error = await a;
          const outcome = finished
            .getCalls()
            .map(c => c.args as [string, any])
            .filter(([message, fields]) => message === "job finished" && fields.error === "provider down")
            .map(([, fields]) => fields.outcome);
          return { j, error, outcome, lockBefore };
        } finally {
          finished.restore();
        }
      }

      it("should not schedule a retry or shorten the new run's lock", async () => {
        const { j, error, outcome, lockBefore } = await replacedRun(0);

        expect(error.message).to.eq("provider down");
        expect(outcome).to.deep.eq(["failed"]);
        expect(await redis.get(`${j.name}:lock`)).to.eq(lockBefore);
        expect(await redis.pttl(`${j.name}:lock`)).to.be.above(200);
        const state = await redis.hgetall(`${j.name}:run-retry`);
        expect(state).to.have.keys(["execution"]);
        expect(state.execution).to.eq(lockBefore);
      });

      it("should leave a lock it no longer holds alone while still scheduling its own retry", async () => {
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["50ms"], jitter: 0 } });
        // another holder takes the lock while this run is still the latest execution
        j.job = async () => {
          await redis.set(`${j.name}:lock`, "another-holder", "PX", 5000);
          throw new RetryError(new Error("provider down"));
        };

        const error = await runJob(redis, faker.datatype.uuid(), j, logger).then(
          () => null,
          err => err
        );

        expect(error.message).to.eq("provider down");
        expect(await redis.get(`${j.name}:lock`)).to.eq("another-holder");
        expect(await redis.pttl(`${j.name}:lock`)).to.be.above(1000);
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
      });

      it("should not schedule a retry after the new run's lock has expired", async () => {
        const { j, error, outcome } = await replacedRun(600);

        expect(error.message).to.eq("provider down");
        expect(outcome).to.deep.eq(["failed"]);
        expect(await redis.exists(`${j.name}:lock`)).to.eq(0);
        expect(await redis.hgetall(`${j.name}:run-retry`)).to.have.keys(["execution"]);
      });
    });

    describe("a scheduled run that finds a pending retry", () => {
      it("should count the retry failed and start at attempt 1 with its own tick", async () => {
        const handler = sinon.stub();
        handler.onFirstCall().rejects(new RetryError(new Error("provider down")));
        handler.resolves(undefined);
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["200ms"], jitter: 0 }, job: handler });
        await runJob(redis, faker.datatype.uuid(), j, logger).catch(() => {});
        const firstTick = Number(await redis.hget(`${j.name}:run-retry`, "scheduled_at"));
        // the next tick finds the retry due but not claimed, and the lock expired
        await sleep(1100);

        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);
        await runJob(redis, faker.datatype.uuid(), j, logger, telemetry);

        expect(handler.callCount).to.eq(2);
        const info = handler.secondCall.args[1];
        expect(info).to.include({ attempt: 1, max_attempts: 3 });
        expect(info.scheduled_at.getTime()).to.be.above(firstTick);

        const points = await collect(reader);
        expect(points("job.runs", { job_name: j.name, outcome: "failed" })[0].value).to.eq(1);
        expect(points("job.runs", { job_name: j.name, outcome: "success" })[0].value).to.eq(1);
        expect(await redis.hgetall(`${j.name}:run-retry`)).to.have.keys(["execution"]);
      });

      it("should leave the retry alone on a replica that does not get the lock", async () => {
        const handler = sinon.stub();
        handler.onFirstCall().rejects(new RetryError(new Error("provider down")));
        handler.resolves(undefined);
        const j = retryJob({ retry: { max_attempts: 3, backoff: ["10s"], jitter: 0 }, job: handler });
        await runJob(redis, faker.datatype.uuid(), j, logger).catch(() => {});
        await redis.set(`${j.name}:lock`, "another-run", "PX", 5000);
        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);

        await runJob(redis, faker.datatype.uuid(), j, logger, telemetry);

        expect(handler.callCount).to.eq(1);
        expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("2");
        const points = await collect(reader);
        expect(points("job.runs", { job_name: j.name, outcome: "failed" })[0].value).to.eq(0);
      });
    });

    describe("next tick", () => {
      // 30s before the every-minute job's next tick, which is 12:01:00
      const now = new Date("2026-03-10T12:00:30.000Z");
      const tick = new Date("2026-03-10T12:01:00.000Z");

      async function runAt(backoff: string[], jitter = 0) {
        const j = retryJob({ schedule: "* * * * *", retry: { max_attempts: 3, backoff, jitter } });
        const { meter, reader } = testMeter();
        const telemetry = new JobTelemetry(redis, [j], logger, meter);

        const clock = sinon.useFakeTimers({ now, toFake: ["Date"] });
        try {
          const error = await runJob(redis, faker.datatype.uuid(), j, logger, telemetry).then(
            () => null,
            err => err
          );
          return { j, error, points: await collect(reader) };
        } finally {
          clock.restore();
        }
      }

      it("should retry a run due one poll interval before the next tick", async () => {
        const { j, error, points } = await runAt(["25s"]);

        expect(error.message).to.eq("provider down");
        expectOnlyOutcome(points, j.name, "retried");
        expect(await redis.hget(`${j.name}:run-retry`, "due")).to.eq(String(tick.getTime() - 5000));
      });

      describe("with jitter", () => {
        afterEach(() => sinon.restore());

        it("should not fail a delay that fits because its draw would not, and hold the retry to the window", async () => {
          // 25s fits the 25s before the cutoff, but its draw runs 20% over, to 30s
          sinon.stub(Math, "random").returns(0.999);

          const { j, points } = await runAt(["25s"], 0.2);

          expectOnlyOutcome(points, j.name, "retried");
          expect(await redis.hget(`${j.name}:run-retry`, "due")).to.eq(String(tick.getTime() - 5000));
        });

        it("should fail a delay that does not fit even when its draw would, so the outcome is not a coin toss", async () => {
          // 26s does not fit, but its draw runs 20% under, to 20.8s
          sinon.stub(Math, "random").returns(0);

          const { j, points } = await runAt(["26s"], 0.2);

          expectOnlyOutcome(points, j.name, "failed");
          expect(await redis.hexists(`${j.name}:run-retry`, "due")).to.eq(0);
        });
      });

      it("should record failed for a run that would not be due before the next tick", async () => {
        const { j, error, points } = await runAt(["26s"]);

        expect(error.message).to.eq("provider down");
        expectOnlyOutcome(points, j.name, "failed");
        expect(await redis.hexists(`${j.name}:run-retry`, "due")).to.eq(0);
        expect(await redis.pttl(`${j.name}:lock`)).to.be.above(50_000);
      });
    });
  });

  it("records success for a simple job", async () => {
    const j = randomJob();

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expectOnlyOutcome(points, j.name, "success");
    expect(points<any>("job.duration", { job_name: j.name })[0].value.count).to.eq(1);
    expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(1);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
  });

  it("still runs the job when its start time can't be saved", async () => {
    const job = sinon.spy();
    const j = randomJob({ job: async () => job() });
    const failure = new Error(faker.lorem.sentence());
    const recordStart = sinon.stub(JobTelemetry.prototype, "recordStart").rejects(failure);
    const errorLog = sinon.spy(logger, "error");

    try {
      const { error, points } = await runWithTelemetry(j);

      expect(error).to.be.null;
      expect(recordStart.calledOnce).to.be.true;
      expect(job.calledOnce).to.be.true;
      expect(errorLog.calledWith(failure)).to.be.true;
      expectOnlyOutcome(points, j.name, "success");
      expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(1);
      expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
    } finally {
      sinon.restore();
    }
  });

  it("rethrows the job's error when recording the end fails", async () => {
    const message = faker.lorem.sentence();
    const j = randomJob({ job: async () => Promise.reject(new Error(message)) });
    const failure = new Error(faker.lorem.sentence());
    sinon.stub(redis, "eval").rejects(failure);
    const errorLog = sinon.spy(logger, "error");

    try {
      const { error, points } = await runWithTelemetry(j);

      expect(error.message).to.eq(message);
      expect(errorLog.calledWith(failure)).to.be.true;
      expectOnlyOutcome(points, j.name, "failed");
    } finally {
      sinon.restore();
    }
  });

  it("records failed with a real error when a job rejects with a non-error", async () => {
    const value = faker.helpers.arrayElement([undefined, null, faker.lorem.word()]);
    const j = randomJob({ job: async () => Promise.reject(value) });

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.instanceOf(Error);
    expect(error.message).to.eq(String(value));
    expectOnlyOutcome(points, j.name, "failed");
  });

  it("records query_failed when the query rejects with a non-error", async () => {
    const value = faker.helpers.arrayElement([undefined, null, faker.lorem.word()]);
    const j = randomJob({ query: async () => Promise.reject(value) });

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.instanceOf(Error);
    expectOnlyOutcome(points, j.name, "query_failed");
  });

  it("records failed, not query_failed, when filling the queue fails", async () => {
    const items = randomItems();
    const failure = new Error(faker.lorem.sentence());
    const job = sinon.spy();
    const j = randomJob({ job: async n => job(n), query: async () => items });
    sinon.stub(redis, "multi").returns({ exec: () => Promise.reject(failure) } as any);

    try {
      const { error, points } = await runWithTelemetry(j);

      expect(error.message).to.eq(failure.message);
      expect(job.called).to.be.false;
      expectOnlyOutcome(points, j.name, "failed");
    } finally {
      sinon.restore();
    }
  });

  it("records items finished before redis fails while working the queue", async () => {
    const items = randomItems();
    const done = faker.datatype.number({ min: 1, max: items.length - 1 });
    const j = randomJob();
    await acquireLock(redis, j.name, faker.datatype.uuid(), j.maxComputeTime);
    await redis.rpush(j.name, ...items.map(i => JSON.stringify(i)));
    const lpop = redis.lpop.bind(redis);
    let pops = 0;
    sinon.stub(redis, "lpop").callsFake(((key: string) => {
      pops++;
      return pops > done ? Promise.reject(new Error(faker.lorem.word())) : lpop(key);
    }) as any);

    try {
      const { error, points } = await runWithTelemetry(j);

      expect(error).to.be.instanceOf(Error);
      expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(done);
    } finally {
      sinon.restore();
    }
  });

  it("records failed and rethrows when a simple job throws", async () => {
    const message = faker.lorem.sentence();
    const j = randomJob({ job: async () => Promise.reject(new Error(message)) });

    const { error, points } = await runWithTelemetry(j);

    expect(error.message).to.eq(message);
    expectOnlyOutcome(points, j.name, "failed");
    expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(0);
  });

  it("records query_failed when the query throws before queuing anything", async () => {
    const message = faker.lorem.sentence();
    const job = sinon.spy();
    const j = randomJob({ job: async n => job(n), query: async () => Promise.reject(new Error(message)) });

    const { error, points } = await runWithTelemetry(j);

    expect(error.message).to.eq(message);
    expect(job.called).to.be.false;
    expectOnlyOutcome(points, j.name, "query_failed");
  });

  it("works the queued items and records partial when the query throws partway", async () => {
    const message = faker.lorem.sentence();
    const pages = multiply(faker.datatype.number({ min: 1, max: 4 }), randomItems);
    const job = sinon.spy();
    const query: any = async function* () {
      for (const page of pages) {
        yield page;
      }
      throw new Error(message);
    };
    const j = randomJob({ job: async n => job(n), query });

    const { error, points } = await runWithTelemetry(j);

    const queued = pages.flat();
    expect(error.message).to.eq(message);
    expect(job.args.map(a => a[0])).to.deep.eq(queued);
    expectOnlyOutcome(points, j.name, "partial");
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(queued.length);
  });

  it("records partial and leaves failed items in dead-letter", async () => {
    const items = randomItems();
    const failing = new Set(faker.helpers.arrayElements(items, faker.datatype.number({ min: 1, max: items.length })));
    const j = randomJob({
      job: async n => (failing.has(n) ? Promise.reject(new Error(faker.lorem.word())) : undefined),
      query: async () => items
    });

    const { error, points } = await runWithTelemetry(j);

    const failed = items.filter(i => failing.has(i)).length;
    expect(error).to.be.null;
    expectOnlyOutcome(points, j.name, "partial");
    expect(points("job.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(failed);
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(items.length - failed);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(failed);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(
      items.length - failed
    );
    expect(await redis.hlen(`${j.name}:dead-letter`)).to.eq(failed);
  });

  it("records success when every queued item succeeds", async () => {
    const items = randomItems();
    const j = randomJob({ query: async () => items });

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expectOnlyOutcome(points, j.name, "success");
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(items.length);
  });

  it("counts items but no run on a replica without the lock", async () => {
    const items = randomItems();
    const query = sinon.spy(async () => items);
    const job = sinon.spy();
    const j = randomJob({ job: async n => job(n), query });
    await acquireLock(redis, j.name, faker.datatype.uuid(), j.maxComputeTime);
    await redis.rpush(j.name, ...items.map(i => JSON.stringify(i)));

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expect(query.called).to.be.false;
    expect(job.args.map(a => a[0])).to.deep.eq(items);
    expectOnlyOutcome(points, j.name, null);
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(items.length);
    expect(await redis.hget(`${j.name}:telemetry`, "start")).to.be.null;
  });

  it("adds a lock loser's items to the run whose items it worked", async () => {
    const items = randomItems();
    const j = randomJob({ query: async () => items });
    const runStart = faker.date.recent(1).getTime();
    await redis.hset(`${j.name}:telemetry`, "start", runStart, "running", runStart);
    await acquireLock(redis, j.name, faker.datatype.uuid(), j.maxComputeTime);
    await redis.rpush(j.name, ...items.map(i => JSON.stringify(i)));

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expect(points("job.last_run.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(items.length);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(0);
  });

  it("attributes a lock loser's items to the run each was picked up in", async () => {
    const items = randomItems();
    const runStart = faker.date.recent(1).getTime();
    let replaced = false;
    const j = randomJob({
      job: async () => {
        if (!replaced) {
          replaced = true;
          await redis.hset(`${j.name}:telemetry`, "start", runStart + 1, "items_success", 0, "items_failed", 0);
        }
      },
      query: async () => items
    });
    await redis.hset(`${j.name}:telemetry`, "start", runStart, "running", runStart);
    await acquireLock(redis, j.name, faker.datatype.uuid(), j.maxComputeTime);
    await redis.rpush(j.name, ...items.map(i => JSON.stringify(i)));

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expect(points("job.last_run.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(items.length - 1);
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(items.length);
  });

  it("works existing items without running an async query when the queue isn't empty", async () => {
    const items = randomItems();
    const query = sinon.spy(async () => Promise.reject(new Error(faker.lorem.sentence())));
    const job = sinon.spy();
    const j = randomJob({ job: async n => job(n), query });
    await redis.rpush(j.name, ...items.map(i => JSON.stringify(i)));

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expect(query.called).to.be.false;
    expect(job.args.map(a => a[0])).to.deep.eq(items);
    expectOnlyOutcome(points, j.name, "success");
  });

  it("works existing items without running the query when the queue isn't empty", async () => {
    const items = randomItems();
    let queried = false;
    const query: any = async function* () {
      queried = true;
      yield randomItems();
    };
    const job = sinon.spy();
    const j = randomJob({ job: async n => job(n), query });
    await redis.rpush(j.name, ...items.map(i => JSON.stringify(i)));

    const { error, points } = await runWithTelemetry(j);

    expect(error).to.be.null;
    expect(queried).to.be.false;
    expect(job.args.map(a => a[0])).to.deep.eq(items);
    expectOnlyOutcome(points, j.name, "success");
  });
});

describe("JobRunner#start", () => {
  const global = testMeter();

  beforeAll(() => {
    metrics.setGlobalMeterProvider(global.provider);
  });

  afterEach(() => sinon.restore());

  it("should log a failed scheduled run instead of dropping it", async () => {
    const callbacks: (() => Promise<void>)[] = [];
    sinon.stub(cron, "schedule").callsFake((_expr: string, fn: any) => {
      callbacks.push(fn);
      return { stop: () => {} } as any;
    });
    await runner.start(redis, logger);

    const failure = new Error(faker.lorem.sentence());
    sinon.stub(redis, "set").rejects(failure);
    const errorLog = sinon.spy(logger, "error");

    await Promise.all(callbacks.map(fn => fn()));

    expect(errorLog.calledWith(failure)).to.be.true;
  });

  describe("a scheduled run that throws", () => {
    // run one tick of a job on the shared runner, with the given part of it made to throw
    async function tickThatThrows(error: Error, part: "job" | "query" = "job", retry?: Job<any>["retry"]) {
      const name = part === "job" ? "override" : "data";
      const j = (runner as any).jobs.find((x: Job<any>) => x.name === `${GROUP_NAME}.${name}`);
      const original = { [part]: j[part], retry: j.retry };
      j[part] = async () => {
        throw error;
      };
      j.retry = retry ?? j.retry;

      const callbacks: (() => Promise<void>)[] = [];
      sinon.stub(cron, "schedule").callsFake((_expr: string, fn: any) => {
        callbacks.push(fn);
        return { stop: () => {} } as any;
      });
      try {
        await runner.start(redis, logger);
        const errorLog = sinon.spy(logger, "error");
        const infoLog = sinon.spy(logger, "log");
        await callbacks[(runner as any).jobs.indexOf(j)]();
        return { errorLog, infoLog };
      } finally {
        j[part] = original[part];
        j.retry = original.retry;
      }
    }

    it("should log a retried run at info and not as an error", async () => {
      const error = new Error("provider down");

      const { errorLog, infoLog } = await tickThatThrows(new RetryError(error));

      expect(errorLog.calledWith(error)).to.be.false;
      const finished = infoLog.getCalls().filter(c => c.args[0] === "job finished");
      expect(finished.map(c => (c.args[1] as any).outcome)).to.deep.eq(["retried"]);
    });

    it("should log a failed run as an error once", async () => {
      const error = new Error("not retryable");

      const { errorLog } = await tickThatThrows(error);

      expect(errorLog.getCalls().filter(c => c.args[0] === error)).to.have.length(1);
    });

    it("should log a run whose attempts are used up as an error once", async () => {
      const error = new Error("provider down");

      const { errorLog } = await tickThatThrows(new RetryError(error), "job", {
        max_attempts: 1,
        backoff: [],
        jitter: 0
      });

      expect(errorLog.getCalls().filter(c => c.args[0] === error)).to.have.length(1);
    });

    describe("an error instance that comes back on later runs", () => {
      const times = (spy: sinon.SinonSpy, error: Error) => spy.getCalls().filter(c => c.args[0] === error).length;

      it("should be logged as an error on every run", async () => {
        const error = new Error("cached rejection");

        const first = await tickThatThrows(error, "query");
        sinon.restore();
        // the first run's lock would make the second tick a lock loser
        await redis.flushdb();
        const second = await tickThatThrows(error, "query");

        expect(times(first.errorLog, error)).to.eq(1);
        expect(times(second.errorLog, error)).to.eq(1);
      });

      it("should be logged when the attempts of a run are used up, on every run", async () => {
        const cause = new Error("shared cause");
        const exhausted = { max_attempts: 1, backoff: [], jitter: 0 };

        const first = await tickThatThrows(new RetryError(cause), "job", exhausted);
        sinon.restore();
        // the first run's lock would make the second tick a lock loser
        await redis.flushdb();
        const second = await tickThatThrows(new RetryError(cause), "job", exhausted);

        expect(times(first.errorLog, cause)).to.eq(1);
        expect(times(second.errorLog, cause)).to.eq(1);
      });
    });

    it("should log a failed query as an error once", async () => {
      const error = new Error("query broke");

      const { errorLog } = await tickThatThrows(error, "query");

      expect(errorLog.getCalls().filter(c => c.args[0] === error)).to.have.length(1);
    });

    it("should log a retried query at info and not as an error", async () => {
      const error = new Error("oracle down");

      const { errorLog, infoLog } = await tickThatThrows(new RetryError(error), "query");

      expect(errorLog.calledWith(error)).to.be.false;
      const finished = infoLog.getCalls().filter(c => c.args[0] === "job finished");
      expect(finished.map(c => (c.args[1] as any).outcome)).to.deep.eq(["retried"]);
    });
  });

  describe("the retry poll", () => {
    // the shared runner's job that retries from Redis: it fails once with RetryError, so a run
    // retry is pending after its first tick, and then succeeds
    async function withPendingRetry(
      f: (poll: { handler: sinon.SinonStub; job: Job<any>; tickPoll: () => Promise<void> }) => Promise<void>
    ) {
      const job = (runner as any).jobs.find((x: Job<any>) => x.name === `${GROUP_NAME}.override`);
      const original = { job: job.job, retry: job.retry };
      const handler = sinon.stub();
      handler.onFirstCall().rejects(new RetryError(new Error("provider down")));
      handler.resolves(undefined);
      job.job = handler;
      job.retry = { max_attempts: 3, backoff: ["100ms"], jitter: 0 };

      const callbacks: (() => Promise<void>)[] = [];
      sinon.stub(cron, "schedule").callsFake((_expr: string, fn: any) => {
        callbacks.push(fn);
        return { stop: () => {} } as any;
      });
      const clock = sinon.useFakeTimers({
        now: new Date("2026-03-10T12:00:30.000Z"),
        toFake: ["setInterval", "clearInterval", "Date"]
      });
      try {
        await runner.start(redis, logger);
        await callbacks[(runner as any).jobs.indexOf(job)]().catch(() => {});
        // the lock, shortened to the delay, runs out in real time
        await sleep(200);
        expect(handler.callCount).to.eq(1);

        await f({
          handler,
          job,
          tickPoll: async () => {
            clock.tick(5000);
          }
        });
      } finally {
        clock.restore();
        job.job = original.job;
        job.retry = original.retry;
      }
    }

    const settle = () => sleep(300);

    it("should claim a due run retry every five seconds and run it as the next attempt", async () => {
      await withPendingRetry(async ({ handler, job, tickPoll }) => {
        const scheduledAt = Number(await redis.hget(`${job.name}:run-retry`, "scheduled_at"));

        await tickPoll();
        await settle();

        expect(handler.callCount).to.eq(2);
        const info = handler.secondCall.args[1];
        expect(info).to.include({ attempt: 2, max_attempts: 3 });
        expect(info.scheduled_at.getTime()).to.eq(scheduledAt);
      });
    });

    it("should poll each job that retries once per tick, even after starting again", async () => {
      await withPendingRetry(async ({ job, tickPoll }) => {
        await runner.start(redis, logger);
        const hget = sinon.spy(redis, "hget");

        await tickPoll();
        await settle();

        const polled = hget.getCalls().map(c => c.args[0]);
        expect(polled.filter(key => key === `${job.name}:run-retry`)).to.have.length(1);
        // retries are off for this job
        expect(polled).to.not.include(`${GROUP_NAME}.plain:run-retry`);
      });
    });

    it("should work items left from an earlier start through the retry set", async () => {
      const job = (runner as any).jobs.find((x: Job<any>) => x.name === `${GROUP_NAME}.data`);
      const original = job.job;
      job.job = sinon.stub().rejects(new RetryError(new Error("provider down")));
      sinon.stub(cron, "schedule").returns({ stop: () => {} } as any);
      await redis.rpush(job.name, JSON.stringify(1));

      try {
        await runner.start(redis, logger);
      } finally {
        job.job = original;
      }

      expect(await redis.zcard(`${job.name}:retry`)).to.eq(1);
      expect(await redis.hlen(`${job.name}:dead-letter`)).to.eq(0);
    });

    describe("due items", () => {
      const itemsDone = async (name: string, outcome: string) =>
        (await collect(global.reader))("job.items", { job_name: name, outcome })[0]?.value ?? 0;

      // the shared runner's query job, left with items that each failed once with RetryError and
      // wait in the retry set
      async function withRetriedItems(
        count: number,
        f: (poll: { handler: sinon.SinonStub; job: Job<any>; tickPoll: () => Promise<void> }) => Promise<void>
      ) {
        const job = (runner as any).jobs.find((x: Job<any>) => x.name === `${GROUP_NAME}.data`);
        const original = { job: job.job, retry: job.retry };
        const handler = sinon.stub();
        for (let i = 0; i < count; i++) {
          handler.onCall(i).rejects(new RetryError(new Error("provider down")));
        }
        handler.resolves(undefined);
        job.job = handler;
        job.retry = { max_attempts: 3, backoff: ["100ms"], jitter: 0 };
        sinon.stub(cron, "schedule").returns({ stop: () => {} } as any);
        await redis.rpush(job.name, ...multiply(count, (): string => JSON.stringify(faker.datatype.number())));
        const clock = sinon.useFakeTimers({
          now: new Date("2026-03-10T12:00:30.000Z"),
          toFake: ["setInterval", "clearInterval", "Date"]
        });
        try {
          await runner.start(redis, logger);
          expect(await redis.zcard(`${job.name}:retry`)).to.eq(count);

          await f({
            handler,
            job,
            tickPoll: async () => {
              clock.tick(5000);
            }
          });
        } finally {
          clock.restore();
          job.job = original.job;
          job.retry = original.retry;
        }
      }

      it("should be waited for by stop(), which leaves the other due items", async () => {
        await withRetriedItems(3, async ({ handler, job, tickPoll }) => {
          let release: () => void;
          handler.onCall(3).returns(new Promise<void>(resolve => (release = resolve)));
          await tickPoll();
          await settle();
          expect(handler.callCount).to.eq(4);

          let resolved = false;
          const stopped = runner.stop().then(() => (resolved = true));
          await sleep(200);
          expect(resolved).to.be.false;

          release();
          await stopped;
          expect(handler.callCount).to.eq(4);
          expect(await redis.zcard(`${job.name}:retry`)).to.eq(2);
          expect(await redis.hlen(`${job.name}:dead-letter`)).to.eq(0);
        });
      });

      it("should work due items as their next attempt and count them", async () => {
        await withRetriedItems(1, async ({ handler, job, tickPoll }) => {
          const before = await itemsDone(job.name, "success");

          await tickPoll();
          await settle();

          expect(handler.callCount).to.eq(2);
          expect(handler.secondCall.args[1]).to.include({ attempt: 2 });
          expect(await redis.zcard(`${job.name}:retry`)).to.eq(0);
          expect((await itemsDone(job.name, "success")) - before).to.eq(1);
        });
      });

      it("should log an item that fails for good once, through the runner's wrapper and the queue's", async () => {
        await withRetriedItems(1, async ({ handler, tickPoll }) => {
          const error = new Error("boom");
          handler.onSecondCall().rejects(error);
          const errorLog = sinon.spy(logger, "error");

          await tickPoll();
          await settle();

          expect(handler.callCount).to.eq(2);
          expect(errorLog.getCalls().filter(c => c.args[0] === error)).to.have.length(1);
        });
      });

      it("should only look for due items of jobs that have a query", async () => {
        await withRetriedItems(1, async ({ tickPoll }) => {
          const evalSpy = sinon.spy(redis, "eval");

          await tickPoll();
          await settle();

          const keys = evalSpy
            .getCalls()
            .filter(c => String(c.args[0]).includes("ZRANGEBYSCORE"))
            .map(c => c.args[2]);
          expect(keys).to.include(`${GROUP_NAME}.data:retry`);
          // retries are on for this job, but it has no items
          expect(keys).to.not.include(`${GROUP_NAME}.override:retry`);
        });
      });

      it("should count the items worked before Redis fails part-way", async () => {
        await withRetriedItems(2, async ({ handler, job, tickPoll }) => {
          const failure = new Error("redis went away");
          const errorLog = sinon.spy(logger, "error");
          const original = redis.eval.bind(redis) as (...args: any[]) => Promise<unknown>;
          let pops = 0;
          sinon
            .stub(redis, "eval")
            .callsFake(((script: string, ...args: any[]) =>
              String(script).includes("ZRANGEBYSCORE") && args[1] === `${job.name}:retry` && ++pops === 2
                ? Promise.reject(failure)
                : original(script, ...args)) as any);
          const before = await itemsDone(job.name, "success");

          await tickPoll();
          await settle();

          expect(handler.callCount).to.eq(3);
          expect(errorLog.calledWith(failure)).to.be.true;
          expect((await itemsDone(job.name, "success")) - before).to.eq(1);
        });
      });
    });

    describe("on real timers", () => {
      type Polling = { poll(redis: Redis, logger: Logger): Promise<void> };
      const polls = () => sinon.spy(runner as unknown as Polling, "poll");

      async function startEvery(poll_interval: string) {
        sinon.stub(cron, "schedule").returns({ stop: () => {} } as unknown as ReturnType<typeof cron.schedule>);
        await runner.start(redis, logger, { poll_interval });
      }

      it("should reject an interval that is not a duration of at least a millisecond and a timer can hold", async () => {
        sinon.stub(cron, "schedule").returns({ stop: () => {} } as unknown as ReturnType<typeof cron.schedule>);

        for (const poll_interval of ["soon", "0s", "-1m", "0.4ms", "2147483648ms", "30d"]) {
          const error = await runner.start(redis, logger, { poll_interval }).then(
            () => null,
            err => err
          );

          expect(error, poll_interval).to.be.instanceOf(Error);
          expect(error.message).to.include("poll_interval");
        }
      });

      it("should accept the longest interval a timer can hold", async () => {
        sinon.stub(cron, "schedule").returns({ stop: () => {} } as unknown as ReturnType<typeof cron.schedule>);

        await runner.start(redis, logger, { poll_interval: "2147483647ms" });
      });

      it("should poll on the interval it was started with, and stop when stopped", async () => {
        const spy = polls();
        await startEvery("50ms");

        await sleep(275);
        runner.stop();
        const seen = spy.callCount;
        await sleep(150);

        expect(seen).to.be.within(3, 6);
        expect(spy.callCount).to.eq(seen);
      });

      it("should not pile up polls behind a claim that takes longer than the interval", async () => {
        const key = `${GROUP_NAME}.override:run-retry`;
        let claims = 0;
        const hget = redis.hget.bind(redis) as (...args: unknown[]) => Promise<string | null>;
        sinon.stub(redis, "hget").callsFake(((k: string, ...rest: unknown[]) => {
          if (k !== key) {
            return hget(k, ...rest);
          }
          claims++;
          return sleep(330).then(() => null);
        }) as unknown as typeof redis.hget);
        await startEvery("50ms");

        await sleep(300);

        expect(claims).to.eq(1);
      });

      it("should not catch up with a burst of polls after the event loop was blocked", async () => {
        const spy = polls();
        await startEvery("50ms");
        await sleep(60);
        const before = spy.callCount;

        const until = Date.now() + 300;
        while (Date.now() < until) {
          // block the event loop for six intervals
        }
        await sleep(20);

        expect(spy.callCount - before).to.be.at.most(1);
      });
    });

    describe("stopping one job", () => {
      it("should stop the schedule of that job and no other", async () => {
        const stops = new Map<number, sinon.SinonSpy>();
        sinon.stub(cron, "schedule").callsFake((() => {
          const stop = sinon.spy();
          stops.set(stops.size, stop);
          return { stop } as unknown as ReturnType<typeof cron.schedule>;
        }) as unknown as typeof cron.schedule);
        await runner.start(redis, logger);
        const jobs = (runner as unknown as { jobs: Job<unknown>[] }).jobs;
        const index = jobs.findIndex(j => j.name === `${GROUP_NAME}.override`);

        runner.stop(`${GROUP_NAME}.override`);

        expect(stops.get(index)?.calledOnce).to.be.true;
        expect([...stops.values()].filter(stop => stop.called)).to.have.length(1);
      });

      it("should ignore a name that is not a job", async () => {
        sinon.stub(cron, "schedule").returns({ stop: sinon.spy() } as unknown as ReturnType<typeof cron.schedule>);
        await runner.start(redis, logger);

        expect(() => runner.stop("no.such_job")).to.not.throw();
      });

      it("should stop polling that job until the runner is started again", async () => {
        await withPendingRetry(async ({ handler, job, tickPoll }) => {
          runner.stop(job.name);

          await tickPoll();
          await settle();
          expect(handler.callCount).to.eq(1);

          await runner.start(redis, logger);
          await tickPoll();
          await settle();
          expect(handler.callCount).to.eq(2);
        });
      });

      it("should keep polling the other jobs", async () => {
        await withPendingRetry(async ({ job, tickPoll }) => {
          const hget = sinon.spy(redis, "hget");
          runner.stop(job.name);

          await tickPoll();
          await settle();

          const polled = hget.getCalls().map(c => c.args[0]);
          expect(polled).to.include(`${GROUP_NAME}.data:run-retry`);
          expect(polled).to.not.include(`${job.name}:run-retry`);
        });
      });
    });

    describe("overlapping polls", () => {
      // run `poll` by hand on the started shared runner
      async function startQuietly() {
        sinon.stub(cron, "schedule").returns({ stop: () => {} } as unknown as ReturnType<typeof cron.schedule>);
        await runner.start(redis, logger);
        return () => (runner as unknown as { poll(r: Redis, l: Logger): Promise<void> }).poll(redis, logger);
      }

      it("should never reject, even when logging a failure throws", async () => {
        const poll = await startQuietly();
        sinon.stub(redis, "hget").rejects(new Error("redis went away"));
        sinon.stub(logger, "error").throws(new Error("logger broke"));

        await poll();
      });

      it("should not start a second claim of a job while its last claim is still running", async () => {
        const poll = await startQuietly();
        const key = `${GROUP_NAME}.override:run-retry`;
        let claims = 0;
        const hget = redis.hget.bind(redis) as (...args: unknown[]) => Promise<string | null>;
        sinon.stub(redis, "hget").callsFake(((k: string, ...rest: unknown[]) => {
          if (k !== key) {
            return hget(k, ...rest);
          }
          claims++;
          return sleep(300).then(() => null);
        }) as unknown as typeof redis.hget);

        const first = poll();
        await sleep(50);
        const second = poll();
        await Promise.all([first, second]);
        expect(claims).to.eq(1);

        // free again once the claim is over
        await poll();
        expect(claims).to.eq(2);
      });

      it("should not start a second item poll of a job while its last one is still running", async () => {
        const poll = await startQuietly();
        const key = `${GROUP_NAME}.data:retry`;
        let pops = 0;
        const original = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
        sinon.stub(redis, "eval").callsFake(((script: string, ...rest: unknown[]) => {
          if (!String(script).includes("ZRANGEBYSCORE") || rest[1] !== key) {
            return original(script, ...rest);
          }
          pops++;
          return sleep(300).then(() => null);
        }) as unknown as typeof redis.eval);

        const first = poll();
        await sleep(50);
        const second = poll();
        await Promise.all([first, second]);

        expect(pops).to.eq(1);
      });

      it("should keep working a job's items while its run retry is still running", async () => {
        const poll = await startQuietly();
        const slowKey = `${GROUP_NAME}.data:run-retry`;
        let pops = 0;
        const hget = redis.hget.bind(redis) as (...args: unknown[]) => Promise<string | null>;
        sinon
          .stub(redis, "hget")
          .callsFake(((k: string, ...rest: unknown[]) =>
            k === slowKey ? sleep(300).then(() => null) : hget(k, ...rest)) as unknown as typeof redis.hget);
        const original = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
        sinon.stub(redis, "eval").callsFake(((script: string, ...rest: unknown[]) => {
          pops += String(script).includes("ZRANGEBYSCORE") && rest[1] === `${GROUP_NAME}.data:retry` ? 1 : 0;
          return original(script, ...rest);
        }) as unknown as typeof redis.eval);

        const first = poll();
        await sleep(50);
        await poll();
        await first;

        // the second poll skipped the run retry that was still running and polled the items
        expect(pops).to.eq(2);
      });
    });

    describe("a run retry and a due item at once", () => {
      // the shared runner's query job with a due item in the retry set, and a due retry of its
      // run, since its query threw RetryError on its tick
      async function withBothDue(
        f: (poll: {
          items: sinon.SinonStub;
          query: sinon.SinonStub;
          job: Job<unknown>;
          tickPoll: () => Promise<void>;
        }) => Promise<void>
      ) {
        const job = (runner as any).jobs.find((x: Job<unknown>) => x.name === `${GROUP_NAME}.data`);
        const original = { job: job.job, retry: job.retry, query: job.query };
        const items = sinon.stub();
        items.onFirstCall().rejects(new RetryError(new Error("provider down")));
        items.resolves(undefined);
        const query = sinon.stub();
        query.onFirstCall().rejects(new RetryError(new Error("oracle down")));
        query.resolves([]);
        job.job = items;
        job.query = query;
        job.retry = { max_attempts: 3, backoff: ["100ms"], jitter: 0 };

        const callbacks: (() => Promise<void>)[] = [];
        sinon.stub(cron, "schedule").callsFake((_expr: string, fn: unknown) => {
          callbacks.push(fn as () => Promise<void>);
          return { stop: () => {} } as unknown as ReturnType<typeof cron.schedule>;
        });
        await redis.rpush(job.name, JSON.stringify(1));
        const clock = sinon.useFakeTimers({
          now: new Date("2026-03-10T12:00:30.000Z"),
          toFake: ["setInterval", "clearInterval", "Date"]
        });
        try {
          await runner.start(redis, logger);
          await callbacks[(runner as any).jobs.indexOf(job)]().catch(() => {});
          // the lock, shortened to the delay, runs out in real time
          await sleep(200);
          expect(items.callCount).to.eq(1);
          expect(query.callCount).to.eq(1);
          expect(await redis.zcard(`${job.name}:retry`)).to.eq(1);
          expect(await redis.hget(`${job.name}:run-retry`, "attempt")).to.eq("2");

          await f({
            items,
            query,
            job,
            tickPoll: async () => {
              clock.tick(5000);
            }
          });
        } finally {
          clock.restore();
          job.job = original.job;
          job.retry = original.retry;
          job.query = original.query;
        }
      }

      it("should still work due items when the run retry cannot be claimed", async () => {
        await withBothDue(async ({ items, query, job, tickPoll }) => {
          const failure = new Error("redis went away");
          const errorLog = sinon.spy(logger, "error");
          const hget = redis.hget.bind(redis) as (...args: unknown[]) => Promise<string | null>;
          sinon
            .stub(redis, "hget")
            .callsFake(((key: string, ...rest: unknown[]) =>
              key === `${job.name}:run-retry`
                ? Promise.reject(failure)
                : hget(key, ...rest)) as unknown as typeof redis.hget);

          await tickPoll();
          await settle();

          expect(errorLog.calledWith(failure)).to.be.true;
          expect(query.callCount).to.eq(1);
          expect(items.callCount).to.eq(2);
          expect(await redis.zcard(`${job.name}:retry`)).to.eq(0);
        });
      });

      it("should still claim the run retry when the due items cannot be worked", async () => {
        await withBothDue(async ({ items, query, job, tickPoll }) => {
          const failure = new Error("redis went away");
          const errorLog = sinon.spy(logger, "error");
          const original = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
          sinon
            .stub(redis, "eval")
            .callsFake(((script: string, ...rest: unknown[]) =>
              String(script).includes("ZRANGEBYSCORE")
                ? Promise.reject(failure)
                : original(script, ...rest)) as unknown as typeof redis.eval);

          await tickPoll();
          await settle();

          expect(errorLog.calledWith(failure)).to.be.true;
          expect(items.callCount).to.eq(1);
          expect(query.callCount).to.eq(2);
          expect(query.secondCall.args[0]).to.include({ attempt: 2 });
          expect(await redis.zcard(`${job.name}:retry`)).to.eq(1);
        });
      });
    });

    it("should stop polling when stopped", async () => {
      await withPendingRetry(async ({ handler, tickPoll }) => {
        runner.stop();

        await tickPoll();
        await settle();

        expect(handler.callCount).to.eq(1);
      });
    });

    it("should log a claim that fails and poll again on the next tick", async () => {
      await withPendingRetry(async ({ handler, tickPoll }) => {
        const failure = new Error("redis went away");
        const errorLog = sinon.spy(logger, "error");
        const hget = sinon.stub(redis, "hget").rejects(failure);

        await tickPoll();
        await settle();
        hget.restore();

        expect(errorLog.calledWith(failure)).to.be.true;
        expect(handler.callCount).to.eq(1);

        await tickPoll();
        await settle();

        expect(handler.callCount).to.eq(2);
      });
    });
  });

  it("should close the previous telemetry when started again", async () => {
    sinon.stub(cron, "schedule").returns({ stop: () => {} } as any);
    const close = sinon.spy(JobTelemetry.prototype, "close");

    await runner.start(redis, logger);
    await runner.start(redis, logger);

    expect(close.called).to.be.true;
  });

  it("should close the telemetry when every job is stopped", async () => {
    sinon.stub(cron, "schedule").returns({ stop: () => {} } as any);
    await runner.start(redis, logger);
    const close = sinon.spy(JobTelemetry.prototype, "close");

    await runner.stop();

    expect(close.calledOnce).to.be.true;
  });

  it("should count items worked on startup", async () => {
    const items = multiply(faker.datatype.number({ min: 1, max: 10 }), () => faker.datatype.number());
    const name = `${GROUP_NAME}.data`;
    const before = (await collect(global.reader))("job.items", { job_name: name, outcome: "success" })[0]?.value ?? 0;
    await redis.rpush(name, ...items.map(i => JSON.stringify(i)));

    await runner.start(redis, logger);

    const after = (await collect(global.reader))("job.items", { job_name: name, outcome: "success" })[0].value;
    expect(after - before).to.eq(items.length);
  });
});

describe("JobRunner#stop", () => {
  // the shared runner's data job with a handler that waits for release(), started on items queued
  // after start, so start() does not wait for them
  async function withSlowItems(
    f: (slow: { handler: sinon.SinonSpy; job: Job<any>; release: () => void }) => Promise<void>
  ) {
    const job = (runner as any).jobs.find((x: Job<any>) => x.name === `${GROUP_NAME}.data`);
    const original = job.job;
    let release: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    const handler = sinon.spy(() => released);
    job.job = handler;

    const callbacks: (() => Promise<void>)[] = [];
    sinon.stub(cron, "schedule").callsFake((_expr: string, fn: any) => {
      callbacks.push(fn);
      return { stop: () => {} } as any;
    });
    try {
      await runner.start(redis, logger);
      await redis.rpush(job.name, ...multiply(3, (): string => JSON.stringify(faker.datatype.number())));
      callbacks[(runner as any).jobs.indexOf(job)]();
      while (handler.callCount === 0) {
        await sleep(10);
      }

      await f({ handler, job, release });
    } finally {
      release();
      await runner.stop();
      sinon.restore();
      job.job = original;
    }
  }

  it("should resolve after the item in progress finishes, and take no new item", async () => {
    await withSlowItems(async ({ handler, job, release }) => {
      let resolved = false;
      const stopped = runner.stop().then(() => (resolved = true));

      await sleep(200);
      expect(resolved).to.be.false;

      release();
      await stopped;
      expect(handler.callCount).to.eq(1);
      expect(await redis.llen(job.name)).to.eq(2);
      expect(await redis.hlen(`${job.name}:dead-letter`)).to.eq(0);
    });
  });

  it("should resolve at the deadline if the item in progress has not finished", async () => {
    await withSlowItems(async ({ job }) => {
      const start = Date.now();
      await runner.stop({ deadline: "300ms" });

      expect(Date.now() - start).to.be.within(250, 1000);
      expect(await redis.hlen(`${job.name}:dead-letter`)).to.eq(1);
    });
  });

  it("should resolve at once when nothing is in progress", async () => {
    sinon.stub(cron, "schedule").returns({ stop: () => {} } as any);
    try {
      await runner.start(redis, logger);
      const start = Date.now();
      await runner.stop();

      expect(Date.now() - start).to.be.below(100);
    } finally {
      sinon.restore();
    }
  });

  it.each([
    ["is not a duration", "soon", /deadline must be a delay/],
    ["a timer cannot hold", "30d", /deadline must be at most/]
  ])("should reject a deadline that %s, with the schedules already stopped", async (_name, deadline, message) => {
    const stop = sinon.spy();
    sinon.stub(cron, "schedule").returns({ stop } as any);
    try {
      await runner.start(redis, logger);
      const err = await runner.stop({ deadline }).catch((e: Error) => e);

      expect(err).to.be.instanceOf(Error).with.property("message").that.match(message);
      expect(stop.callCount).to.eq((runner as any).jobs.length);
    } finally {
      sinon.restore();
    }
  });

  it("should stop every job when the name is empty", async () => {
    const stop = sinon.spy();
    sinon.stub(cron, "schedule").returns({ stop } as any);
    try {
      await runner.start(redis, logger);
      await runner.stop("");

      expect(stop.callCount).to.eq((runner as any).jobs.length);
    } finally {
      sinon.restore();
    }
  });

  describe("a run that is cut short", () => {
    const outcomes = (log: sinon.SinonSpy) =>
      log
        .getCalls()
        .filter(c => c.args[0] === "job finished")
        .map(c => c.args[1].outcome);

    function queryJob(over: Partial<Job<any>> = {}): Job<any> {
      const job = (runner as any).jobs.find((x: Job<any>) => x.name === `${GROUP_NAME}.data`);
      return { ...job, query: sinon.stub().resolves([1, 2, 3, 4]), job: sinon.stub().resolves(), ...over };
    }

    afterEach(() => sinon.restore());

    it("should be recorded as partial when items are left", async () => {
      const stopping = new AbortController();
      const j = queryJob({ job: sinon.spy(async () => stopping.abort()) as any });
      const log = sinon.spy(logger, "log");

      await runJob(redis, "runner", j, logger, undefined, stopping.signal);

      expect(outcomes(log)).to.deep.eq(["partial"]);
      expect(await redis.llen(j.name)).to.eq(3);
    });

    it("should be recorded as a success when the last item was in progress", async () => {
      const stopping = new AbortController();
      const j = queryJob({
        query: sinon.stub().resolves([1]),
        job: sinon.spy(async () => stopping.abort()) as any
      });
      const log = sinon.spy(logger, "log");

      await runJob(redis, "runner", j, logger, undefined, stopping.signal);

      expect(outcomes(log)).to.deep.eq(["success"]);
    });

    it("should skip the query when already stopping, and fail when retries are off", async () => {
      const j = queryJob({ retry: { max_attempts: 1, backoff: ["1s"], jitter: 0 } });
      const log = sinon.spy(logger, "log");

      const err = await runJob(redis, "runner", j, logger, undefined, AbortSignal.abort()).catch((e: Error) => e);

      expect(err).to.be.instanceOf(Error);
      expect((j.query as sinon.SinonStub).callCount).to.eq(0);
      expect(outcomes(log)).to.deep.eq(["query_failed"]);
    });

    it("should skip the query when already stopping, and leave a retry when retries are on", async () => {
      const j = queryJob({ retry: { max_attempts: 3, backoff: ["1s"], jitter: 0 } });
      const log = sinon.spy(logger, "log");

      await runJob(redis, "runner", j, logger, undefined, AbortSignal.abort()).catch(() => {});

      expect((j.query as sinon.SinonStub).callCount).to.eq(0);
      expect(outcomes(log)).to.deep.eq(["retried"]);
      expect(await redis.hget(`${j.name}:run-retry`, "attempt")).to.eq("1");
    });

    it("should leave a pending run retry unclaimed when already stopping", async () => {
      const j = queryJob({ retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 } });
      await redis.hset(`${j.name}:run-retry`, { attempt: 2, due: Date.now() - 1, scheduled_at: Date.now() - 1000 });

      expect(await claimRunRetry(redis, "runner", j, logger, undefined, AbortSignal.abort())).to.be.false;
      expect(await redis.exists(`${j.name}:run-retry`)).to.eq(1);
    });

    it.each([
      ["long before the next tick", "0 * * * *"],
      ["less than a poll before the next tick", "* * * * *"]
    ])("should put back a last attempt claimed %s, for another replica to run", async (_name, schedule) => {
      sinon.useFakeTimers({ now: new Date("2026-03-10T12:00:57.000Z"), toFake: ["Date"] });
      const j = queryJob({ schedule, retry: { max_attempts: 3, backoff: ["1h"], jitter: 0 } });
      const scheduledAt = new Date("2026-03-10T12:00:00.000Z").getTime();
      await redis.hset(`${j.name}:run-retry`, { attempt: 3, due: Date.now() - 1, scheduled_at: scheduledAt });
      const stopping = new AbortController();
      const evaluate = redis.eval.bind(redis) as (...args: any[]) => Promise<any>;
      const claim = sinon.stub(redis, "eval").callsFake((async (...args: any[]) => {
        const claimed = await evaluate(...args);
        stopping.abort();
        return claimed;
      }) as any);

      await claimRunRetry(redis, "runner", j, logger, undefined, stopping.signal).catch(() => {});
      claim.restore();
      const query = j.query as sinon.SinonStub;
      expect(query.callCount).to.eq(0);

      expect(await claimRunRetry(redis, "other", j, logger)).to.be.true;
      expect(query.callCount).to.eq(1);
      expect(query.firstCall.args[0]).to.include({ attempt: 3 });
      expect(query.firstCall.args[0].scheduled_at.getTime()).to.eq(scheduledAt);
    });
  });
});
