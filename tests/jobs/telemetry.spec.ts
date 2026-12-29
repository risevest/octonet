import { faker } from "@faker-js/faker";
import { expect } from "chai";
import IORedis, { Redis } from "ioredis";
import ms from "ms";
import sinon from "sinon";

import { Job } from "../../src/jobs/decorators";
import { Logger, defaultSerializers } from "../../src";
import { DURATION_BUCKETS, JobTelemetry, RUN_OUTCOMES, nextDueAfter } from "../../src/jobs/telemetry";
import { collect, testMeter } from "./helpers/metrics";

const redisURL = "redis://localhost:6379";
const logger = new Logger({ name: "telemetry.tests", serializers: defaultSerializers(), verbose: false });
let redis: Redis;

beforeAll(() => {
  redis = new IORedis(redisURL);
});

afterEach(() => redis.flushdb());

afterAll(() => redis.quit());

function randomJob(query = false): Job<number> {
  const minute = faker.datatype.number({ min: 0, max: 59 });
  const hour = faker.datatype.number({ min: 0, max: 23 });
  return {
    name: `group.${faker.lorem.word()}_${faker.datatype.uuid()}`,
    schedule: `${minute} ${hour} * * *`,
    retries: 0,
    timeout: "10ms",
    retry: { max_attempts: 1, backoff: [], jitter: 0 },
    maxComputeTime: `${faker.datatype.number({ min: 1, max: 120 })}m`,
    job: async () => {},
    query: query ? async () => [] : undefined
  };
}

describe("nextDueAfter", () => {
  it("returns the next daily run strictly after the given time", () => {
    for (let i = 0; i < 50; i++) {
      const minute = faker.datatype.number({ min: 0, max: 59 });
      const hour = faker.datatype.number({ min: 0, max: 23 });
      const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

      const expected = new Date(after);
      expected.setHours(hour, minute, 0, 0);
      if (expected.getTime() <= after) {
        expected.setDate(expected.getDate() + 1);
      }

      expect(nextDueAfter(`${minute} ${hour} * * *`, after)).to.eq(expected.getTime());
    }
  });

  it("accepts full month and weekday names like node-cron", () => {
    const months = [
      "January",
      "February",
      "March",
      "April",
      "May",
      "June",
      "July",
      "August",
      "September",
      "October",
      "November",
      "December"
    ];
    const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    for (let i = 0; i < 20; i++) {
      const minute = faker.datatype.number({ min: 0, max: 59 });
      const hour = faker.datatype.number({ min: 0, max: 23 });
      const month = faker.helpers.arrayElement(months);
      const day = faker.helpers.arrayElement(days);
      const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

      const expected = nextDueAfter(`${minute} ${hour} * ${month.slice(0, 3)} ${day.slice(0, 3)}`, after);

      expect(expected).to.not.be.null;
      expect(nextDueAfter(`${minute} ${hour} * ${month} ${day}`, after)).to.eq(expected);
    }
  });

  it("returns the next step for frequent jobs", () => {
    for (let i = 0; i < 50; i++) {
      const step = faker.datatype.number({ min: 1, max: 30 });
      const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

      const expected = new Date(after);
      expected.setSeconds(0, 0);
      do {
        expected.setMinutes(expected.getMinutes() + 1);
      } while (expected.getMinutes() % step !== 0);

      expect(nextDueAfter(`*/${step} * * * *`, after)).to.eq(expected.getTime());
    }
  });

  it("reads a range with a step the way node-cron does", () => {
    for (let i = 0; i < 50; i++) {
      const step = faker.datatype.number({ min: 2, max: 10 });
      const from = faker.datatype.number({ min: 1, max: step - 1 });
      const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

      const expected = new Date(after);
      expected.setSeconds(0, 0);
      do {
        expected.setMinutes(expected.getMinutes() + 1);
      } while (expected.getMinutes() < from || expected.getMinutes() % step !== 0);

      expect(nextDueAfter(`${from}-59/${step} * * * *`, after)).to.eq(expected.getTime());
    }
  });

  it("falls back to the raw schedule when node-cron's expansion can't be loaded", () => {
    const minute = faker.datatype.number({ min: 0, max: 59 });
    const hour = faker.datatype.number({ min: 0, max: 23 });
    const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

    jest.isolateModules(() => {
      jest.doMock("node-cron/src/convert-expression", () => {
        throw new Error(faker.lorem.sentence());
      });
      const { nextDueAfter: withoutExpansion } = require("../../src/jobs/telemetry");

      expect(withoutExpansion(`${minute} ${hour} * * *`, after)).to.eq(nextDueAfter(`${minute} ${hour} * * *`, after));
    });
    jest.dontMock("node-cron/src/convert-expression");
  });

  it("reads a 6-field schedule with seconds first, like node-cron", () => {
    const second = faker.datatype.number({ min: 0, max: 59 });
    const minute = faker.datatype.number({ min: 0, max: 59 });
    const hour = faker.datatype.number({ min: 0, max: 23 });
    const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

    const expected = new Date(after);
    expected.setHours(hour, minute, second, 0);
    if (expected.getTime() <= after) {
      expected.setDate(expected.getDate() + 1);
    }

    expect(nextDueAfter(`${second} ${minute} ${hour} * * *`, after)).to.eq(expected.getTime());
  });

  it("needs both day fields to match when both are set, like node-cron", () => {
    for (let i = 0; i < 20; i++) {
      const minute = faker.datatype.number({ min: 0, max: 59 });
      const hour = faker.datatype.number({ min: 0, max: 23 });
      const day = faker.datatype.number({ min: 1, max: 28 });
      const weekday = faker.datatype.number({ min: 0, max: 6 });
      const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

      const expected = new Date(after);
      expected.setHours(hour, minute, 0, 0);
      while (expected.getTime() <= after || expected.getDate() !== day || expected.getDay() !== weekday) {
        expected.setDate(expected.getDate() + 1);
      }

      expect(nextDueAfter(`${minute} ${hour} ${day} * ${weekday}`, after)).to.eq(expected.getTime());
    }
  });

  it("finds a valid run far beyond the first candidate for a sparse schedule", () => {
    for (let i = 0; i < 5; i++) {
      const day = faker.datatype.number({ min: 1, max: 28 });
      const weekday = faker.datatype.number({ min: 0, max: 6 });
      const after = faker.date.between("2020-01-01", "2030-01-01").getTime();

      const expected = new Date(after);
      expected.setSeconds(0, 0);
      expected.setMinutes(expected.getMinutes() + 1);
      while (expected.getDate() !== day || expected.getDay() !== weekday) {
        expected.setHours(0, 0, 0, 0);
        expected.setDate(expected.getDate() + 1);
      }

      const began = Date.now();
      expect(nextDueAfter(`* * ${day} * ${weekday}`, after)).to.eq(expected.getTime());
      expect(Date.now() - began).to.be.below(1000);
    }
  });

  it("returns null for a schedule that never runs", () => {
    const after = faker.date.between("2020-01-01", "2030-01-01").getTime();
    const day = faker.datatype.number({ min: 30, max: 31 });

    expect(nextDueAfter(`0 0 ${day} 2 *`, after)).to.be.null;
  });

  it("moves past a start exactly on the scheduled time", () => {
    const minute = faker.datatype.number({ min: 0, max: 59 });
    const due = new Date(faker.date.between("2020-01-01", "2030-01-01"));
    due.setMinutes(minute, 0, 0);

    expect(nextDueAfter(`${minute} * * * *`, due.getTime())).to.eq(due.getTime() + ms("1h"));
  });
});

describe("JobTelemetry", () => {
  it("creates every outcome series at 0 when jobs register", async () => {
    const jobs = [randomJob(), randomJob(true)];
    const { meter, reader } = testMeter();
    new JobTelemetry(redis, jobs, logger, meter);

    const points = await collect(reader);
    for (const j of jobs) {
      for (const outcome of RUN_OUTCOMES) {
        const [point] = points("job.runs", { job_name: j.name, outcome });
        expect(point.value).to.eq(0);
      }
    }

    const [simple, query] = jobs;
    expect(points("job.items", { job_name: simple.name })).to.have.length(0);
    expect(points("job.items", { job_name: query.name, outcome: "success" })[0].value).to.eq(0);
    expect(points("job.items", { job_name: query.name, outcome: "failed" })[0].value).to.eq(0);
  });

  it("uses the worker start time for a job that has never started", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const before = Date.now();
    new JobTelemetry(redis, [j], logger, meter);
    const after = Date.now();

    const points = await collect(reader);
    const [lastStart] = points("job.last_start.timestamp", { job_name: j.name });
    const [nextDue] = points("job.next_due_after_start.timestamp", { job_name: j.name });

    expect(lastStart.value * 1000).to.be.within(before, after);
    expect(nextDue.value).to.eq(nextDueAfter(j.schedule, lastStart.value * 1000) / 1000);
    expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(0);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
    expect(points("job.max_compute_time", { job_name: j.name })[0].value).to.eq(ms(j.maxComputeTime) / 1000);
  });

  it("reports how long the most recently finished run took", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const firstStart = faker.date.recent(2).getTime();
    const secondStart = firstStart + faker.datatype.number({ min: 60_000, max: 3_600_000 });
    const first = faker.datatype.number({ min: 1, max: 3600, precision: 0.001 });
    const second = faker.datatype.number({ min: 1, max: 3600, precision: 0.001 });

    let points = await collect(reader);
    expect(points("job.last_duration", { job_name: j.name })).to.have.length(0);

    await telemetry.recordStart(j.name, firstStart);
    await telemetry.recordEnd(j.name, firstStart, "success", first);
    points = await collect(reader);
    expect(points("job.last_duration", { job_name: j.name })[0].value).to.eq(first);

    const outcome = faker.helpers.arrayElement(RUN_OUTCOMES.filter(o => o !== "success"));
    await telemetry.recordStart(j.name, secondStart);
    await telemetry.recordEnd(j.name, secondStart, outcome, second);
    points = await collect(reader);
    expect(points("job.last_duration", { job_name: j.name })[0].value).to.eq(second);

    const restarted = testMeter();
    new JobTelemetry(redis, [j], logger, restarted.meter);
    points = await collect(restarted.reader);
    expect(points("job.last_duration", { job_name: j.name })[0].value).to.eq(second);
  });

  it("reads run times back from redis after a restart", async () => {
    const j = randomJob();
    const startedAt = faker.date.recent(10).getTime();

    const first = new JobTelemetry(redis, [j], logger, testMeter().meter);
    await first.recordStart(j.name, startedAt);

    const running = testMeter();
    new JobTelemetry(redis, [j], logger, running.meter);
    let points = await collect(running.reader);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(startedAt / 1000);

    const beforeEnd = Date.now();
    await first.recordEnd(j.name, startedAt, "success", faker.datatype.number({ min: 1, max: 3600 }));

    const restarted = testMeter();
    new JobTelemetry(redis, [j], logger, restarted.meter);
    points = await collect(restarted.reader);

    expect(points("job.last_start.timestamp", { job_name: j.name })[0].value).to.eq(startedAt / 1000);
    expect(points("job.next_due_after_start.timestamp", { job_name: j.name })[0].value).to.eq(
      nextDueAfter(j.schedule, startedAt + ms(j.maxComputeTime) - 1) / 1000
    );
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
    expect(points("job.last_success.timestamp", { job_name: j.name })[0].value * 1000).to.be.within(
      beforeEnd,
      Date.now()
    );
  });

  it("keeps the last success when a later run fails", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const firstStart = Date.now();
    const secondStart = firstStart + faker.datatype.number({ min: 1, max: 3_600_000 });

    await telemetry.recordStart(j.name, firstStart);
    await telemetry.recordEnd(j.name, firstStart, "success", faker.datatype.number({ min: 1, max: 3600 }));
    const [success] = (await collect(reader))("job.last_success.timestamp", { job_name: j.name });

    const outcome = faker.helpers.arrayElement(RUN_OUTCOMES.filter(o => o !== "success"));
    await telemetry.recordStart(j.name, secondStart);
    await telemetry.recordEnd(j.name, secondStart, outcome, faker.datatype.number({ min: 1, max: 3600 }));

    const points = await collect(reader);
    expect(points("job.last_success.timestamp", { job_name: j.name })[0].value).to.eq(success.value);
    expect(points("job.runs", { job_name: j.name, outcome })[0].value).to.eq(1);
  });

  it("keeps the running time of a run that replaced one that outlived its lock", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const overrunStart = faker.date.recent(1).getTime();
    const replacementStart = overrunStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });

    await telemetry.recordStart(j.name, overrunStart);
    await telemetry.recordStart(j.name, replacementStart);
    await telemetry.recordEnd(j.name, overrunStart, "success", faker.datatype.number({ min: 1, max: 3600 }));

    let points = await collect(reader);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(replacementStart / 1000);

    await telemetry.recordEnd(j.name, replacementStart, "success", faker.datatype.number({ min: 1, max: 3600 }));
    points = await collect(reader);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
  });

  it("ignores a start that arrives after a newer run's start", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const delayedStart = faker.date.recent(1).getTime();
    const replacementStart = delayedStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });

    await telemetry.recordStart(j.name, replacementStart);
    await telemetry.recordStart(j.name, delayedStart);

    let points = await collect(reader);
    expect(points("job.last_start.timestamp", { job_name: j.name })[0].value).to.eq(replacementStart / 1000);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(replacementStart / 1000);

    await telemetry.recordEnd(j.name, replacementStart, "success", faker.datatype.number({ min: 1, max: 3600 }));
    points = await collect(reader);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
  });

  it("keeps the replacement's run times when a run that outlived its lock ends later", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const overrunStart = faker.date.recent(1).getTime();
    const replacementStart = overrunStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });
    const replacementDuration = faker.datatype.number({ min: 1, max: 3600 });

    await telemetry.recordStart(j.name, overrunStart);
    await telemetry.recordStart(j.name, replacementStart);
    await telemetry.recordEnd(j.name, replacementStart, "failed", replacementDuration);
    await telemetry.recordEnd(
      j.name,
      overrunStart,
      "success",
      replacementDuration + faker.datatype.number({ min: 1, max: 3600 })
    );

    const points = await collect(reader);
    expect(points("job.last_duration", { job_name: j.name })[0].value).to.eq(replacementDuration);
    expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(0);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
  });

  it("saves the start with the end when the start write was lost", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const previousStart = faker.date.recent(2).getTime();
    const lostStart = previousStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });
    const duration = faker.datatype.number({ min: 1, max: 3600 });
    if (faker.datatype.boolean()) {
      await telemetry.recordStart(j.name, previousStart);
    }

    await telemetry.recordEnd(j.name, lostStart, "success", duration);

    const points = await collect(reader);
    expect(points("job.last_start.timestamp", { job_name: j.name })[0].value).to.eq(lostStart / 1000);
    expect(points("job.next_due_after_start.timestamp", { job_name: j.name })[0].value).to.eq(
      nextDueAfter(j.schedule, lostStart + ms(j.maxComputeTime) - 1) / 1000
    );
    expect(points("job.last_duration", { job_name: j.name })[0].value).to.eq(duration);
    expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(1);
    expect(points("job.running_since.timestamp", { job_name: j.name })[0].value).to.eq(0);
  });

  it("logs and skips the gauges when run times can't be read", async () => {
    const j = randomJob(true);
    const { meter, reader } = testMeter();
    new JobTelemetry(redis, [j], logger, meter);
    const failure = new Error(faker.lorem.sentence());
    const pipeline = redis.pipeline();
    sinon.stub(pipeline, "exec").rejects(failure);
    sinon.stub(redis, "pipeline").returns(pipeline);
    const errorLog = sinon.spy(logger, "error");

    try {
      const points = await collect(reader);

      expect(errorLog.calledWith(failure)).to.be.true;
      expect(points("job.next_due_after_start.timestamp", { job_name: j.name })).to.have.length(0);
      expect(points("job.runs", { job_name: j.name, outcome: "success" })[0].value).to.eq(0);
    } finally {
      sinon.restore();
    }
  });

  it("only expects the next run once the last run's lock has expired", async () => {
    const step = faker.datatype.number({ min: 1, max: 30 });
    const lockMinutes = faker.datatype.number({ min: 31, max: 180 });
    const j = { ...randomJob(), schedule: `*/${step} * * * *`, maxComputeTime: `${lockMinutes}m` };
    const startedAt = faker.date.recent(1).getTime();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);

    await telemetry.recordStart(j.name, startedAt);

    const expected = new Date(startedAt + lockMinutes * 60_000);
    if (expected.getSeconds() !== 0 || expected.getMilliseconds() !== 0) {
      expected.setSeconds(0, 0);
      expected.setMinutes(expected.getMinutes() + 1);
    }
    while (expected.getMinutes() % step !== 0) {
      expected.setMinutes(expected.getMinutes() + 1);
    }
    const points = await collect(reader);
    expect(points("job.next_due_after_start.timestamp", { job_name: j.name })[0].value).to.eq(
      expected.getTime() / 1000
    );
  });

  describe("the next run when a run retry is pending", () => {
    // an every-minute job that started at 12:00:10, with a lock that lasts half an hour
    const start = new Date("2026-03-10T12:00:10.000Z").getTime();
    const job = (maxAttempts: number): Job<number> => ({
      ...randomJob(),
      schedule: "* * * * *",
      maxComputeTime: "30m",
      retry: { max_attempts: maxAttempts, backoff: ["10s"], jitter: 0 }
    });

    async function nextDue(j: Job<number>, retryDue?: number) {
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [j], logger, meter);
      await telemetry.recordStart(j.name, start);
      if (retryDue !== undefined) {
        await redis.hset(`${j.name}:run-retry`, "execution", "x", "attempt", 2, "due", retryDue, "scheduled_at", start);
      }
      const points = await collect(reader);
      telemetry.close();
      return points("job.next_due_after_start.timestamp", { job_name: j.name })[0].value * 1000;
    }

    it("is worked out from the retry's due time when that is before the lock would expire", async () => {
      // the lock was cut to the retry's delay, so the next minute can start a run
      expect(await nextDue(job(4), start + 10_000)).to.eq(new Date("2026-03-10T12:01:00.000Z").getTime());
    });

    it("is still worked out from the lock expiry when the retry is due after it", async () => {
      // the lock lasts to 12:30:10, so the next run is at 12:31:00
      expect(await nextDue(job(4), start + 45 * 60_000)).to.eq(new Date("2026-03-10T12:31:00.000Z").getTime());
    });

    it("is worked out from the lock expiry when no retry is pending", async () => {
      expect(await nextDue(job(4))).to.eq(new Date("2026-03-10T12:31:00.000Z").getTime());
    });

    it("allows a run to start exactly when the cut lock expires", async () => {
      expect(await nextDue(job(4), new Date("2026-03-10T12:01:00.000Z").getTime())).to.eq(
        new Date("2026-03-10T12:01:00.000Z").getTime()
      );
    });

    it("falls back to the lock expiry when the retry's due time cannot be read", async () => {
      const j = job(4);
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [j], logger, meter);
      await telemetry.recordStart(j.name, start);
      // reading a hash field from a string fails for that reply only
      await redis.set(`${j.name}:run-retry`, "not a hash");
      const errorLog = sinon.spy(logger, "error");

      const points = await collect(reader);

      errorLog.restore();
      telemetry.close();
      expect(errorLog.called).to.be.true;
      expect(points("job.next_due_after_start.timestamp", { job_name: j.name })[0].value * 1000).to.eq(
        new Date("2026-03-10T12:31:00.000Z").getTime()
      );
    });

    it("ignores a retry record for a job that does not retry", async () => {
      expect(await nextDue(job(1), start + 10_000)).to.eq(new Date("2026-03-10T12:31:00.000Z").getTime());
    });
  });

  describe("a run retry that the next scheduled run superseded", () => {
    const runs = (points: Awaited<ReturnType<typeof collect>>, name: string) =>
      Object.fromEntries(
        RUN_OUTCOMES.map(outcome => [outcome, points("job.runs", { job_name: name, outcome })[0].value])
      );

    it("counts one failed run, since it should have run before that tick", async () => {
      const j = randomJob();
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [j], logger, meter);

      await telemetry.recordSuperseded(j.name);

      const counted = runs(await collect(reader), j.name);
      expect(counted).to.deep.eq({ success: 0, failed: 1, query_failed: 0, partial: 0, abandoned: 0, retried: 0 });
      telemetry.close();
    });

    it("counts each superseded retry, next to the retried run it follows", async () => {
      const j = randomJob();
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [j], logger, meter);
      const startedAt = faker.date.recent(1).getTime();

      // the run that failed with a retry scheduled, then two ticks that superseded retries
      await telemetry.recordStart(j.name, startedAt);
      await telemetry.recordEnd(j.name, startedAt, "retried", 1);
      await telemetry.recordSuperseded(j.name);
      await telemetry.recordSuperseded(j.name);

      const counted = runs(await collect(reader), j.name);
      expect(counted).to.include({ retried: 1, failed: 2, success: 0 });
      telemetry.close();
    });

    it("leaves the run times and durations alone, since the retry never ran", async () => {
      const j = randomJob();
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [j], logger, meter);

      await telemetry.recordSuperseded(j.name);

      expect(await redis.dbsize()).to.eq(0);
      const points = await collect(reader);
      expect(points<any>("job.duration", { job_name: j.name })).to.have.length(0);
      expect(points("job.last_success.timestamp", { job_name: j.name })).to.have.length(0);
      telemetry.close();
    });
  });

  it("stops reporting gauges once closed", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    await telemetry.recordStart(j.name, faker.date.recent(1).getTime());

    telemetry.close();

    const points = await collect(reader);
    expect(points("job.last_start.timestamp", { job_name: j.name })).to.have.length(0);
    expect(points("job.runs", { job_name: j.name, outcome: "success" })[0].value).to.eq(0);
  });

  it("reports the last run's items from every replica, reset when a run starts", async () => {
    const simple = randomJob();
    const query = randomJob(true);
    const { meter, reader } = testMeter();
    const replicas = [
      new JobTelemetry(redis, [simple, query], logger, meter),
      new JobTelemetry(redis, [query], logger)
    ];
    const runCounts = () =>
      replicas.map(() => ({
        success: faker.datatype.number({ min: 0, max: 50 }),
        failed: faker.datatype.number({ min: 0, max: 50 }),
        retried: 0
      }));
    const firstStart = faker.date.recent(2).getTime();

    await replicas[0].recordStart(query.name, firstStart);
    for (const counts of [runCounts(), runCounts()]) {
      await Promise.all(replicas.map((t, i) => t.recordItems(query.name, counts[i], firstStart)));
    }
    const second = runCounts();
    const secondStart = firstStart + ms(query.maxComputeTime) + 1;
    await replicas[0].recordStart(query.name, secondStart);
    await Promise.all(replicas.map((t, i) => t.recordItems(query.name, second[i], secondStart)));

    const points = await collect(reader);
    expect(points("job.last_run.items", { job_name: query.name, outcome: "success" })[0].value).to.eq(
      second[0].success + second[1].success
    );
    expect(points("job.last_run.items", { job_name: query.name, outcome: "failed" })[0].value).to.eq(
      second[0].failed + second[1].failed
    );
    expect(points("job.last_run.items", { job_name: simple.name })).to.have.length(0);
    replicas.forEach(t => t.close());
  });

  it("starts the retried item counter at 0 and counts the items handed to the retry set", async () => {
    const simple = randomJob();
    const query = randomJob(true);
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [simple, query], logger, meter);
    const retried = (points: Awaited<ReturnType<typeof collect>>, name: string) =>
      points("job.items", { job_name: name, outcome: "retried" })[0]?.value;

    expect(retried(await collect(reader), query.name)).to.eq(0);
    expect(retried(await collect(reader), simple.name)).to.be.undefined;

    await telemetry.recordItems(query.name, { success: 1, failed: 2, retried: 3 });
    await telemetry.recordItems(query.name, { success: 0, failed: 0, retried: 4 });

    const points = await collect(reader);
    expect(retried(points, query.name)).to.eq(7);
    expect(points("job.items", { job_name: query.name, outcome: "success" })[0].value).to.eq(1);
    expect(points("job.items", { job_name: query.name, outcome: "failed" })[0].value).to.eq(2);
    telemetry.close();
  });

  it("reports the last run's retried items from every replica, reset when a run starts", async () => {
    const simple = randomJob();
    const query = randomJob(true);
    const { meter, reader } = testMeter();
    const replicas = [
      new JobTelemetry(redis, [simple, query], logger, meter),
      new JobTelemetry(redis, [query], logger)
    ];
    const retried = async () =>
      (await collect(reader))("job.last_run.items", { job_name: query.name, outcome: "retried" })[0]?.value;
    const firstStart = faker.date.recent(2).getTime();

    await replicas[0].recordStart(query.name, firstStart);
    await replicas[0].recordItems(query.name, { success: 1, failed: 0, retried: 2 }, firstStart);
    await replicas[1].recordItems(query.name, { success: 0, failed: 1, retried: 5 }, firstStart);
    expect(await retried()).to.eq(7);

    // a new run resets its totals
    const secondStart = firstStart + ms(query.maxComputeTime) + 1;
    await replicas[0].recordStart(query.name, secondStart);
    await replicas[1].recordItems(query.name, { success: 0, failed: 0, retried: 1 }, secondStart);
    expect(await retried()).to.eq(1);

    const points = await collect(reader);
    expect(points("job.last_run.items", { job_name: simple.name })).to.have.length(0);
    replicas.forEach(t => t.close());
  });

  it("starts a run's retried item totals when its start write was lost", async () => {
    const query = randomJob(true);
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [query], logger, meter);
    const retried = async () =>
      (await collect(reader))("job.last_run.items", { job_name: query.name, outcome: "retried" })[0]?.value;
    const firstStart = faker.date.recent(2).getTime();
    await telemetry.recordStart(query.name, firstStart);
    await telemetry.recordItems(query.name, { success: 0, failed: 0, retried: 7 }, firstStart);

    // the next run's start was never written, so its first items start its totals
    const secondStart = firstStart + ms(query.maxComputeTime) + 1;
    await telemetry.recordItems(query.name, { success: 0, failed: 0, retried: 2 }, secondStart);

    expect(await retried()).to.eq(2);
    telemetry.close();
  });

  it("keeps a replaced run's late items out of the newer run's totals", async () => {
    const j = randomJob(true);
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const counts = () => ({
      success: faker.datatype.number({ min: 0, max: 50 }),
      failed: faker.datatype.number({ min: 0, max: 50 }),
      retried: 0
    });
    const overrunStart = faker.date.recent(1).getTime();
    const replacementStart = overrunStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });
    const overrun = counts();
    const replacement = counts();

    await telemetry.recordStart(j.name, overrunStart);
    await telemetry.recordStart(j.name, replacementStart);
    await telemetry.recordItems(j.name, replacement, replacementStart);
    await telemetry.recordItems(j.name, overrun, overrunStart);

    const points = await collect(reader);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(replacement.success);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(replacement.failed);
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(
      overrun.success + replacement.success
    );
    expect(points("job.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(
      overrun.failed + replacement.failed
    );
  });

  it("starts a run's item totals when its start write was lost", async () => {
    const j = randomJob(true);
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const counts = () => ({
      success: faker.datatype.number({ min: 0, max: 50 }),
      failed: faker.datatype.number({ min: 0, max: 50 }),
      retried: 0
    });
    const previousStart = faker.date.recent(2).getTime();
    const lostStart = previousStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });
    const previous = counts();
    const lost = counts();
    await telemetry.recordStart(j.name, previousStart);
    await telemetry.recordItems(j.name, previous, previousStart);

    await telemetry.recordItems(j.name, lost, lostStart);
    await telemetry.recordEnd(j.name, lostStart, "partial", faker.datatype.number({ min: 1, max: 3600 }));

    const points = await collect(reader);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(lost.success);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(lost.failed);
    expect(points("job.last_start.timestamp", { job_name: j.name })[0].value).to.eq(lostStart / 1000);
  });

  it("leaves the last run's items alone for work outside a run", async () => {
    const j = randomJob(true);
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const counts = () => ({
      success: faker.datatype.number({ min: 0, max: 50 }),
      failed: faker.datatype.number({ min: 0, max: 50 }),
      retried: 0
    });
    const start = faker.date.recent(1).getTime();
    const run = counts();
    const outside = counts();
    await telemetry.recordStart(j.name, start);
    await telemetry.recordItems(j.name, run, start);

    await telemetry.recordItems(j.name, outside);

    const points = await collect(reader);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(run.success);
    expect(points("job.last_run.items", { job_name: j.name, outcome: "failed" })[0].value).to.eq(run.failed);
    expect(points("job.items", { job_name: j.name, outcome: "success" })[0].value).to.eq(run.success + outside.success);
  });

  it("counts a run that never finished as abandoned, once", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const unfinishedStart = faker.date.recent(1).getTime();
    const nextStart = unfinishedStart + ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });
    const outcome = faker.helpers.arrayElement(["success", "failed", "partial"] as const);

    await telemetry.recordStart(j.name, unfinishedStart);
    await telemetry.recordStart(j.name, nextStart);
    await telemetry.recordEnd(j.name, unfinishedStart, outcome, faker.datatype.number({ min: 1, max: 3600 }));

    let points = await collect(reader);
    expect(points("job.runs", { job_name: j.name, outcome: "abandoned" })[0].value).to.eq(1);
    expect(points("job.runs", { job_name: j.name, outcome })[0].value).to.eq(0);

    await telemetry.recordEnd(j.name, nextStart, outcome, faker.datatype.number({ min: 1, max: 3600 }));
    points = await collect(reader);
    expect(points("job.runs", { job_name: j.name, outcome })[0].value).to.eq(1);
    expect(points("job.runs", { job_name: j.name, outcome: "abandoned" })[0].value).to.eq(1);
  });

  it("doesn't count runs that finished as abandoned", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const runs = faker.datatype.number({ min: 2, max: 6 });
    let start = faker.date.recent(2).getTime();

    for (let i = 0; i < runs; i++) {
      await telemetry.recordStart(j.name, start);
      await telemetry.recordEnd(j.name, start, "success", faker.datatype.number({ min: 1, max: 3600 }));
      start += ms(j.maxComputeTime) + faker.datatype.number({ min: 1, max: 60_000 });
    }

    const points = await collect(reader);
    expect(points("job.runs", { job_name: j.name, outcome: "abandoned" })[0].value).to.eq(0);
    expect(points("job.runs", { job_name: j.name, outcome: "success" })[0].value).to.eq(runs);
  });

  it("keeps per-run duration totals across replicas and restarts", async () => {
    const j = randomJob();
    const replicas = [new JobTelemetry(redis, [j], logger, testMeter().meter), new JobTelemetry(redis, [j], logger)];
    const durations = Array.from({ length: faker.datatype.number({ min: 2, max: 20 }) }, () =>
      faker.datatype.number({ min: 1, max: 20_000, precision: 0.001 })
    );
    let start = faker.date.recent(10).getTime();
    for (const duration of durations) {
      const replica = faker.helpers.arrayElement(replicas);
      await replica.recordStart(j.name, start);
      await replica.recordEnd(j.name, start, "success", duration);
      start += ms(j.maxComputeTime) + 1;
    }
    replicas.forEach(r => r.close());

    const { meter, reader } = testMeter();
    new JobTelemetry(redis, [j], logger, meter);
    const points = await collect(reader);

    expect(points("job.run_durations.count", { job_name: j.name })[0].value).to.eq(durations.length);
    expect(points("job.run_durations.sum", { job_name: j.name })[0].value).to.be.closeTo(
      durations.reduce((a, b) => a + b, 0),
      0.01
    );
    for (const le of DURATION_BUCKETS) {
      expect(points("job.run_durations.bucket", { job_name: j.name, le: String(le) })[0].value).to.eq(
        durations.filter(d => d <= le).length
      );
    }
    expect(points("job.run_durations.bucket", { job_name: j.name, le: "+Inf" })[0].value).to.eq(durations.length);
  });

  it("reports zero duration totals before a job's first run finishes", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    await telemetry.recordStart(j.name, faker.date.recent(1).getTime());

    const points = await collect(reader);
    expect(points("job.run_durations.count", { job_name: j.name })[0].value).to.eq(0);
    expect(points("job.run_durations.sum", { job_name: j.name })[0].value).to.eq(0);
    for (const le of [...DURATION_BUCKETS.map(String), "+Inf"]) {
      expect(points("job.run_durations.bucket", { job_name: j.name, le })[0].value).to.eq(0);
    }
  });

  it("leaves a replaced run out of the duration totals", async () => {
    const j = randomJob();
    const { meter, reader } = testMeter();
    const telemetry = new JobTelemetry(redis, [j], logger, meter);
    const replacedStart = faker.date.recent(1).getTime();
    const nextStart = replacedStart + ms(j.maxComputeTime) + 1;
    const duration = faker.datatype.number({ min: 1, max: 3600 });

    await telemetry.recordStart(j.name, replacedStart);
    await telemetry.recordStart(j.name, nextStart);
    await telemetry.recordEnd(j.name, nextStart, "success", duration);
    await telemetry.recordEnd(j.name, replacedStart, "success", faker.datatype.number({ min: 1, max: 3600 }));

    const points = await collect(reader);
    expect(points("job.run_durations.count", { job_name: j.name })[0].value).to.eq(1);
    expect(points("job.run_durations.sum", { job_name: j.name })[0].value).to.eq(duration);
  });

  describe("retry gauges", () => {
    const retryJob = (query = false, maxAttempts = 4): Job<number> => ({
      ...randomJob(query),
      retry: { max_attempts: maxAttempts, backoff: ["1s"], jitter: 0 }
    });

    async function gauges(jobs: Job<number>[]) {
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, jobs, logger, meter);
      const points = await collect(reader);
      telemetry.close();
      return {
        items: (j: Job<number>) => points("job.retry.items", { job_name: j.name })[0]?.value,
        oldest: (j: Job<number>) => points("job.retry.oldest_due.timestamp", { job_name: j.name })[0]?.value,
        limit: (j: Job<number>) => points("job.retry.max_attempts", { job_name: j.name })[0]?.value
      };
    }

    const dueAt = () => faker.date.soon(1).getTime();

    it("reports how many items wait to be retried and the due time of the oldest retry", async () => {
      const j = retryJob(true);
      const [first, second, third] = [dueAt(), dueAt(), dueAt()].sort((a, b) => a - b);
      await redis.zadd(`${j.name}:retry`, second, "b", third, "c", first, "a");

      const g = await gauges([j]);

      expect(g.items(j)).to.eq(3);
      expect(g.oldest(j)).to.eq(first / 1000);
    });

    it("takes the earliest of the oldest item and the pending run retry", async () => {
      const j = retryJob(true);
      const item = dueAt();
      await redis.zadd(`${j.name}:retry`, item, "a");

      await redis.hset(`${j.name}:run-retry`, "execution", "x", "attempt", 2, "due", item - 5000, "scheduled_at", 1);
      expect((await gauges([j])).oldest(j)).to.eq((item - 5000) / 1000);

      await redis.hset(`${j.name}:run-retry`, "due", item + 5000);
      expect((await gauges([j])).oldest(j)).to.eq(item / 1000);
    });

    it("reports the run retry of a job without a query", async () => {
      const j = retryJob();
      const due = dueAt();
      await redis.hset(`${j.name}:run-retry`, "execution", "x", "attempt", 2, "due", due, "scheduled_at", 1);

      const g = await gauges([j]);

      expect(g.items(j)).to.eq(0);
      expect(g.oldest(j)).to.eq(due / 1000);
    });

    it("reports zero when nothing is pending, also for a run whose retry was claimed", async () => {
      const j = retryJob(true);
      await redis.hset(`${j.name}:run-retry`, "execution", "x");

      const g = await gauges([j]);

      expect(g.items(j)).to.eq(0);
      expect(g.oldest(j)).to.eq(0);
    });

    it("reports the job's attempt limit, 1 when retries are off, and no pending retries for those", async () => {
      const on = retryJob(true, 4);
      const off = randomJob(true);

      const g = await gauges([on, off]);

      expect(g.limit(on)).to.eq(4);
      expect(g.limit(off)).to.eq(1);
      expect(g.items(off)).to.be.undefined;
      expect(g.oldest(off)).to.be.undefined;
    });

    it("reads each job's own replies when jobs that retry and jobs that do not are mixed", async () => {
      const [first, second, third] = [randomJob(true), retryJob(true), randomJob(true)];
      await redis.hset(`${first.name}:dead-letter`, "a", "x");
      await redis.hset(`${second.name}:dead-letter`, "a", "x", "b", "y");
      await redis.hset(`${third.name}:dead-letter`, "a", "x", "b", "y", "c", "z");
      await redis.zadd(`${second.name}:retry`, dueAt(), "a", dueAt(), "b", dueAt(), "c", dueAt(), "d");
      const { meter, reader } = testMeter();
      const telemetry = new JobTelemetry(redis, [first, second, third], logger, meter);

      const points = await collect(reader);

      const dead = (j: Job<number>) => points("job.dead_letter.items", { job_name: j.name })[0].value;
      expect([dead(first), dead(second), dead(third)]).to.deep.eq([1, 2, 3]);
      expect(points("job.retry.items", { job_name: second.name })[0].value).to.eq(4);
      telemetry.close();
    });

    it("costs five Redis replies for a job that retries and two for any other", async () => {
      const sizes: number[] = [];
      const pipeline = redis.pipeline.bind(redis);
      sinon.stub(redis, "pipeline").callsFake((() => {
        const p = pipeline();
        const exec = p.exec.bind(p);
        p.exec = async () => {
          const replies = await exec();
          sizes.push(replies?.length ?? 0);
          return replies;
        };
        return p;
      }) as unknown as typeof redis.pipeline);

      try {
        await gauges([retryJob(true)]);
        await gauges([randomJob(true)]);
        await gauges([retryJob(), randomJob(), retryJob(true)]);
      } finally {
        sinon.restore();
      }

      expect(sizes).to.deep.eq([5, 2, 5 + 2 + 5]);
    });
  });

  it("reports dead-letter items for query jobs only", async () => {
    const simple = randomJob();
    const query = randomJob(true);
    const dead = faker.datatype.number({ min: 1, max: 20 });
    for (let i = 0; i < dead; i++) {
      await redis.hset(`${query.name}:dead-letter`, faker.datatype.uuid(), JSON.stringify(i));
    }

    const { meter, reader } = testMeter();
    new JobTelemetry(redis, [simple, query], logger, meter);

    const points = await collect(reader);
    expect(points("job.dead_letter.items", { job_name: query.name })[0].value).to.eq(dead);
    expect(points("job.dead_letter.items", { job_name: simple.name })).to.have.length(0);
  });
});
