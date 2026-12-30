import "reflect-metadata";

import { expect, use } from "chai";

import Redis from "ioredis";
import { faker } from "@faker-js/faker";
import sinon from "sinon";
import Bunyan from "bunyan";
import { Logger, defaultSerializers } from "../../src";
import { RedisQueue } from "../../src/jobs/queue";
import { RetryError, markLogged } from "../../src/retry";
import { sleep } from "../helpers";
import chaiAsPromised from "chai-as-promised";

const redisURL = "redis://localhost:6379";
const queueName = "numbers_game";
let redis: Redis;
let queue: RedisQueue<number>;

use(chaiAsPromised);

beforeAll(() => {
  redis = new Redis(redisURL);
  queue = new RedisQueue(queueName, redis, 0);
});

afterAll(async () => {
  await redis.quit();
});

afterEach(async () => {
  await redis.flushdb();
});

describe("RedisQueue#fill", () => {
  it("writes jobs to a redis list", async () => {
    const jobs = Array.from({ length: 10 }).map((_x, i) => i + 1);

    await queue.fill(jobs);

    const entries = await redis.lrange(queueName, 0, -1);
    expect(entries).to.have.length(10);
    entries.forEach((e, i) => {
      expect(e).to.eq(String(i + 1));
    });
  });

  it("should not write any new jobs if list not empty", async () => {
    const jobs = Array.from({ length: 10 }).map((_x, i) => i + 1);

    await queue.fill(jobs);

    const newJobs = Array.from({ length: 10 }).map((_x, i) => i + 2);

    expect(queue.fill(newJobs)).to.eventually.be.false;
    expect(redis.lrange(queueName, 0, -1)).to.eventually.have.length(10);
  });

  it("should allow work queue be filled with an async generator", async () => {
    const jobs1 = Array.from({ length: 10 }).map((_x, i) => i + 1);
    const jobs2 = Array.from({ length: 10 }).map((_x, i) => i + 11);

    await queue.fill(
      (async function* () {
        yield jobs1;
        yield jobs2;
      })()
    );

    const entries = await redis.lrange(queueName, 0, -1);
    expect(entries).to.have.length(20);

    entries.forEach((e, i) => {
      expect(e).to.eq(String(i + 1));
    });
  });

  it("should not consume a generator if list not empty", async () => {
    const existing = Array.from({ length: faker.datatype.number({ min: 1, max: 10 }) }).map(() =>
      faker.datatype.number()
    );
    await queue.fill(existing);
    let consumed = false;

    const filled = await queue.fill(
      (async function* () {
        consumed = true;
        yield [faker.datatype.number()];
      })()
    );

    expect(filled).to.be.false;
    expect(consumed).to.be.false;
    expect(await redis.lrange(queueName, 0, -1)).to.deep.eq(existing.map(String));
  });
});

describe("RedisQueue#work", () => {
  it("should run a function on job entries", async () => {
    const jobs = Array.from({ length: 10 }).map((_x, i) => i + 1);
    await queue.fill(jobs);

    const results: number[] = [];
    await queue.work(async j => {
      results.push(j);
    });

    // confirm fifo
    jobs.forEach((e, i) => {
      expect(e).to.eq(results[i]);
    });

    expect(queue.length()).to.eventually.eq(0);
  });

  it("should run a work in parallel", async () => {
    const jobs = Array.from({ length: 10 }).map((_x, i) => i + 1);
    await queue.fill(jobs);

    const results: number[] = [];
    await queue.work(
      async j => {
        results.push(j);
      },
      undefined,
      5
    );

    // confirm fifo
    expect(results).to.have.length(jobs.length);
    jobs.forEach((e, i) => {
      expect(e).to.eq(results[i]);
    });

    const jobsLeft = await queue.length();
    expect(jobsLeft).to.be.eq(0);
  });

  it("should skip poisonous items", async () => {
    const jobs = Array.from({ length: 10 }).map((_x, i) => i + 1);
    await queue.fill(jobs);

    const results: number[] = [];

    const counts = await queue.work(async j => {
      if (j === 5) {
        throw new Error("exit");
      }

      results.push(j);
    });

    expect(results).to.have.length(9);
    expect(results.includes(5)).to.be.false;
    expect(counts).to.deep.eq({ success: jobs.length - 1, failed: 1, retried: 0 });

    const key = `${queueName}:dead-letter`;
    expect(redis.hlen(key)).to.eventually.eq(1);
    const randomVal = await redis.hrandfield(key, 1, "WITHVALUES");
    expect(Number(randomVal?.[1])).to.eq(5);
  });
});

describe("RedisQueue#work with parallelism", () => {
  it("should only return once every worker has finished", async () => {
    const jobs = Array.from({ length: faker.datatype.number({ min: 5, max: 20 }) }).map(() => faker.datatype.number());
    const parallelism = faker.datatype.number({ min: 2, max: 5 });
    await queue.fill(jobs);
    let inFlight = 0;

    const counts = await queue.work(
      async () => {
        inFlight++;
        await new Promise(r => setTimeout(r, faker.datatype.number({ min: 10, max: 100 })));
        inFlight--;
      },
      undefined,
      parallelism
    );

    expect(inFlight).to.eq(0);
    expect(counts).to.deep.eq({ success: jobs.length, failed: 0, retried: 0 });
  });
});

describe("RedisQueue#work when redis fails", () => {
  afterEach(() => sinon.restore());

  it("should keep the counts of items finished before the failure", async () => {
    const jobs = Array.from({ length: faker.datatype.number({ min: 3, max: 10 }) }).map(() => faker.datatype.number());
    const done = faker.datatype.number({ min: 1, max: jobs.length - 1 });
    await queue.fill(jobs);
    const lpop = redis.lpop.bind(redis);
    let pops = 0;
    sinon.stub(redis, "lpop").callsFake(((key: string) => {
      pops++;
      return pops > done ? Promise.reject(new Error(faker.lorem.word())) : lpop(key);
    }) as any);
    const counts = { success: 0, failed: 0, retried: 0 };

    const error = await queue
      .work(async () => {}, undefined, 1, counts)
      .then(
        () => null,
        err => err
      );

    expect(error).to.be.instanceOf(Error);
    expect(counts).to.deep.eq({ success: done, failed: 0, retried: 0 });
  });
});

describe("RedisQueue#work with an item callback", () => {
  it("should report each item's outcome as it finishes", async () => {
    const jobs = Array.from({ length: faker.datatype.number({ min: 1, max: 20 }) }).map(() => faker.datatype.number());
    const failing = new Set(jobs.filter(() => faker.datatype.boolean()));
    await queue.fill(jobs);
    const outcomes: string[] = [];

    await queue.work(
      async n => (failing.has(n) ? Promise.reject(new Error(faker.lorem.word())) : undefined),
      undefined,
      1,
      { success: 0, failed: 0, retried: 0 },
      outcome => outcomes.push(outcome)
    );

    expect(outcomes).to.deep.eq(jobs.map(n => (failing.has(n) ? "failed" : "success")));
  });
});

describe("RedisQueue#work when acknowledging an item fails", () => {
  afterEach(() => sinon.restore());

  it("should count the item as a success and reject with the redis error", async () => {
    const jobs = Array.from({ length: faker.datatype.number({ min: 2, max: 10 }) }).map(() => faker.datatype.number());
    const acked = faker.datatype.number({ min: 0, max: jobs.length - 1 });
    await queue.fill(jobs);
    const failure = new Error(faker.lorem.sentence());
    const hdel = redis.hdel.bind(redis);
    let calls = 0;
    sinon.stub(redis, "hdel").callsFake(((...args: [string, string]) => {
      calls++;
      return calls > acked ? Promise.reject(failure) : hdel(...args);
    }) as any);
    const counts = { success: 0, failed: 0, retried: 0 };

    const error = await queue
      .work(async () => {}, undefined, 1, counts)
      .then(
        () => null,
        err => err
      );

    expect(error).to.eq(failure);
    expect(counts).to.deep.eq({ success: acked + 1, failed: 0, retried: 0 });
  });
});

describe("RedisQueue#requeue", () => {
  it("should re-process failed jobs", async () => {
    const jobs = Array.from({ length: 10 }).map((_x, i) => i + 1);
    await queue.fill(jobs);

    await queue.work(async j => {
      if (j < 5) {
        throw new Error("exit");
      }
    });

    await expect(queue.requeue()).to.eventually.be.true;
    await expect(queue.length()).to.eventually.eq(4);

    const results: number[] = [];
    await queue.work(async j => {
      results.push(j);
    });

    results.forEach((e, i) => {
      expect(e).to.eq(i + 1);
    });
  });
});

describe("RedisQueue retrying from Redis", () => {
  const deadLetter = `${queueName}:dead-letter`;
  const retrySet = `${queueName}:retry`;
  let retryQueue: RedisQueue<number>;

  beforeAll(() => {
    retryQueue = new RedisQueue(queueName, redis, { retry: { max_attempts: 3, backoff: ["10s", "1m"], jitter: 0 } });
  });

  it("should hand a RetryError item to the retry set, due after the first delay, and count it retried", async () => {
    await retryQueue.fill([7]);
    const counts = { success: 0, failed: 0, retried: 0 };

    const before = Date.now();
    await retryQueue.work(
      async () => {
        throw new RetryError();
      },
      undefined,
      1,
      counts
    );
    const after = Date.now();

    expect(counts).to.deep.eq({ success: 0, failed: 0, retried: 1 });
    expect(await redis.hlen(deadLetter)).to.eq(0);

    const [[member, score]] = chunk(await redis.zrange(retrySet, 0, -1, "WITHSCORES"));
    const entry = JSON.parse(member);
    // the item is kept as the raw JSON it was queued as, so it can go back to dead-letter unchanged
    expect(entry).to.deep.include({ attempt: 2, item: "7" });
    expect(entry.id).to.be.a("string").with.length.greaterThan(0);
    expect(Number(score)).to.be.within(before + 10_000, after + 10_000);
  });

  it("should spread the retries of items that failed together, and hold them to max_delay", async () => {
    const spread = new RedisQueue<number>(queueName, redis, {
      retry: { max_attempts: 3, backoff: ["10s"], jitter: 0.5, max_delay: "12s" }
    });
    await spread.fill(Array.from({ length: 30 }, (_, i) => i));

    const before = Date.now();
    await spread.work(
      async () => {
        throw new RetryError();
      },
      undefined,
      30
    );
    const after = Date.now();

    const scores = chunk(await redis.zrange(retrySet, 0, -1, "WITHSCORES")).map(([, score]) => Number(score));
    expect(scores).to.have.length(30);
    // 10s spread by 50% runs from 5s to 15s, and the 12s limit holds at the top
    scores.forEach(score => expect(score).to.be.within(before + 5_000, after + 12_000));
    expect(new Set(scores).size).to.be.greaterThan(10);
  });

  it("should leave an item that throws a plain error in dead-letter and count it failed", async () => {
    await retryQueue.fill([7]);
    const counts = { success: 0, failed: 0, retried: 0 };

    await retryQueue.work(
      async () => {
        throw new Error("not a request to retry");
      },
      undefined,
      1,
      counts
    );

    expect(counts).to.deep.eq({ success: 0, failed: 1, retried: 0 });
    expect(await redis.zcard(retrySet)).to.eq(0);
    expect(await redis.hvals(deadLetter)).to.deep.eq(["7"]);
  });

  it("should leave an item that runs out of attempts in dead-letter as the JSON it was queued as", async () => {
    // the spacing and key order would change if anything decoded and encoded the item again
    const original = '{"b": 1,  "a":[1,2], "when":"2026-12-01T00:00:00.000Z"}';
    await redis.rpush(queueName, original);
    const exhausting = new RedisQueue<unknown>(queueName, redis, {
      retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 }
    });

    const attempts: number[] = [];
    const counts = { success: 0, failed: 0, retried: 0 };
    const handler = async (_item: unknown, attempt: number) => {
      attempts.push(attempt);
      throw new RetryError();
    };

    await exhausting.work(handler, undefined, 1, counts);
    await sleep(20);
    await exhausting.workDue(handler, undefined, counts);
    await sleep(20);
    await exhausting.workDue(handler, undefined, counts);

    expect(attempts).to.deep.eq([1, 2, 3]);
    expect(counts).to.deep.eq({ success: 0, failed: 1, retried: 2 });
    expect(await redis.zcard(retrySet)).to.eq(0);

    // the hash layout is unchanged: a random 32 character field to the raw item
    const entries = await redis.hgetall(deadLetter);
    expect(Object.keys(entries)).to.have.length(1);
    expect(Object.keys(entries)[0]).to.match(/^[0-9a-f]{32}$/);
    expect(Object.values(entries)).to.deep.eq([original]);

    // so requeue() still puts it back on the list as it was
    expect(await exhausting.requeue()).to.be.true;
    expect(await redis.lrange(queueName, 0, -1)).to.deep.eq([original]);
  });

  describe("workDue", () => {
    const policy = (delay: string) => ({ retry: { max_attempts: 3, backoff: [delay], jitter: 0 } });

    // work() fails every item with a RetryError, which hands it to the retry set due after `delay`
    async function scheduleRetries(items: number[], delay: string, on: Redis = redis) {
      const scheduler = new RedisQueue<number>(queueName, on, policy(delay));
      await scheduler.fill(items);
      await scheduler.work(async () => {
        throw new RetryError();
      });
    }

    it("should take only the items that are due, with their next attempt", async () => {
      await scheduleRetries([1], "1ms");
      await scheduleRetries([2], "1h");
      await sleep(20);

      const seen: [number, number][] = [];
      const counts = await retryQueue.workDue(async (item, attempt) => {
        seen.push([item, attempt]);
      });

      expect(seen).to.deep.eq([[1, 2]]);
      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
      // the item that is not due waits, and the one that ran is done
      expect(await redis.zcard(retrySet)).to.eq(1);
      expect(await redis.hlen(deadLetter)).to.eq(0);
    });

    it("should do nothing when no item is due", async () => {
      await scheduleRetries([1], "1h");

      const counts = await retryQueue.workDue(async () => {
        throw new Error("nothing was due");
      });

      expect(counts).to.deep.eq({ success: 0, failed: 0, retried: 0 });
      expect(await redis.zcard(retrySet)).to.eq(1);
    });

    it("should take no due item once the signal is aborted", async () => {
      await scheduleRetries([1, 2], "1ms");
      await sleep(20);
      const handler = sinon.stub().resolves();

      const counts = await retryQueue.workDue(handler, undefined, undefined, AbortSignal.abort());

      expect(handler.callCount).to.eq(0);
      expect(counts).to.deep.eq({ success: 0, failed: 0, retried: 0 });
      expect(await redis.zcard(retrySet)).to.eq(2);
    });

    it("should finish the item in progress when aborted, and leave the other due items", async () => {
      await scheduleRetries([1, 2, 3], "1ms");
      await sleep(20);
      const stopping = new AbortController();
      const handler = sinon.spy(async () => {
        stopping.abort();
        await sleep(50);
      });

      const counts = await retryQueue.workDue(handler, undefined, undefined, stopping.signal);

      expect(handler.callCount).to.eq(1);
      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
      expect(await redis.zcard(retrySet)).to.eq(2);
      expect(await redis.hlen(deadLetter)).to.eq(0);
    });

    it("should never give one due item to two concurrent callers", async () => {
      const other = new Redis(redisURL);
      try {
        const items = Array.from({ length: 40 }).map((_x, i) => i + 1);
        await scheduleRetries(items, "1ms");
        await sleep(20);

        const seen: number[] = [];
        const record = async (item: number) => {
          // give the other caller a chance to take the same item
          await sleep(1);
          seen.push(item);
        };
        const otherQueue = new RedisQueue<number>(queueName, other, policy("1ms"));
        const [a, b] = await Promise.all([retryQueue.workDue(record), otherQueue.workDue(record)]);

        expect(seen.slice().sort((x, y) => x - y)).to.deep.eq(items);
        expect(a.success + b.success).to.eq(items.length);
        expect(await redis.zcard(retrySet)).to.eq(0);
        expect(await redis.hlen(deadLetter)).to.eq(0);
      } finally {
        await other.quit();
      }
    });
  });
});

describe("RedisQueue retry failure paths", () => {
  const deadLetter = `${queueName}:dead-letter`;
  const retrySet = `${queueName}:retry`;
  let retrying: RedisQueue<number>;

  beforeAll(() => {
    retrying = new RedisQueue(queueName, redis, { retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 } });
  });

  afterEach(() => sinon.restore());

  const retryLater = async () => {
    throw new RetryError();
  };

  it("should leave the item in dead-letter and reject when handing it to the retry set fails", async () => {
    await retrying.fill([7]);
    const failure = new Error("redis went away");
    failScript("HEXISTS", failure);
    const counts = { success: 0, failed: 0, retried: 0 };

    const error = await retrying.work(retryLater, undefined, 1, counts).then(
      () => null,
      err => err
    );

    expect(error).to.eq(failure);
    // the item stays in dead-letter, so it is a failure and not a retry, and the caller keeps
    // that count although the run rejects
    expect(counts).to.deep.eq({ success: 0, failed: 1, retried: 0 });
    expect(await redis.hvals(deadLetter)).to.deep.eq(["7"]);
    expect(await redis.zcard(retrySet)).to.eq(0);
  });

  it("should leave the item in the retry set when popping it fails", async () => {
    await retrying.fill([7]);
    await retrying.work(retryLater);
    await sleep(20);
    const failure = new Error("redis went away");
    failScript("ZRANGEBYSCORE", failure);

    const error = await retrying
      .workDue(async () => {})
      .then(
        () => null,
        err => err
      );

    expect(error).to.eq(failure);
    expect(await redis.zcard(retrySet)).to.eq(1);
    expect(await redis.hlen(deadLetter)).to.eq(0);

    // it is not lost: the next poll works it
    sinon.restore();
    const seen: number[] = [];
    await retrying.workDue(async item => {
      seen.push(item);
    });
    expect(seen).to.deep.eq([7]);
  });

  // the scripts write the new copy before deleting the old one, so a script that fails halfway
  // cannot lose the item. Redis does not roll a script back, so the order is what protects it
  it("should keep the item in dead-letter when the handoff script cannot write the retry set", async () => {
    await retrying.fill([7]);
    await redis.set(retrySet, "not a sorted set");

    const error = await retrying.work(retryLater).then(
      () => null,
      err => err
    );

    expect(error)
      .to.be.an("error")
      .with.property("message")
      .that.matches(/WRONGTYPE/);
    expect(await redis.hvals(deadLetter)).to.deep.eq(["7"]);
  });

  it("should keep the item in the retry set when the pop script cannot write dead-letter", async () => {
    await retrying.fill([7]);
    await retrying.work(retryLater);
    await sleep(20);
    await redis.set(deadLetter, "not a hash");

    const error = await retrying
      .workDue(async () => {})
      .then(
        () => null,
        err => err
      );

    expect(error)
      .to.be.an("error")
      .with.property("message")
      .that.matches(/WRONGTYPE/);
    expect(await redis.zcard(retrySet)).to.eq(1);
  });

  it("should not schedule an item that was taken out of dead-letter before the handoff", async () => {
    await retrying.fill([7]);
    const counts = { success: 0, failed: 0, retried: 0 };

    await retrying.work(
      async () => {
        // as requeue() or a recovery job does while the item is still running
        await redis.del(deadLetter);
        throw new RetryError();
      },
      undefined,
      1,
      counts
    );

    // whoever took the item owns it now, so it is neither retried nor failed here
    expect(counts).to.deep.eq({ success: 0, failed: 0, retried: 0 });
    expect(await redis.zcard(retrySet)).to.eq(0);
    expect(await redis.exists(deadLetter)).to.eq(0);
  });
});

describe("RedisQueue per-key lease", () => {
  const leaseKey = (n: number) => `${queueName}:key:item-${n}`;
  let leasing: RedisQueue<number>;

  beforeAll(() => {
    leasing = new RedisQueue(queueName, redis, {
      retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 },
      key: n => `item-${n}`,
      lease: "30s"
    });
  });

  it("should hold the lease on the item's key while the handler runs and release it afterwards", async () => {
    await leasing.fill([7]);
    let token: string | null = null;
    let ttl = 0;

    await leasing.work(async () => {
      token = await redis.get(leaseKey(7));
      ttl = await redis.pttl(leaseKey(7));
    });

    expect(token).to.be.a("string").with.length.greaterThan(0);
    // the TTL is the lease, counting down from when it was taken
    expect(ttl).to.be.within(25_000, 30_000);
    expect(await redis.exists(leaseKey(7))).to.eq(0);
  });

  it("should release the lease whether the handler succeeds, fails or asks for a retry", async () => {
    const outcomes: [number, () => Promise<void>][] = [
      [1, async () => {}],
      [2, async () => Promise.reject(new Error("failed"))],
      [3, async () => Promise.reject(new RetryError())]
    ];

    for (const [n, handler] of outcomes) {
      await leasing.fill([n]);
      await leasing.work(handler);

      expect(await redis.exists(leaseKey(n))).to.eq(0);
    }
  });

  it("should take a new token on every attempt", async () => {
    await leasing.fill([7]);
    const tokens: (string | null)[] = [];
    const handler = async () => {
      tokens.push(await redis.get(leaseKey(7)));
      if (tokens.length < 3) {
        throw new RetryError();
      }
    };

    await leasing.work(handler);
    await sleep(20);
    await leasing.workDue(handler);
    await sleep(20);
    await leasing.workDue(handler);

    expect(tokens).to.have.length(3);
    expect(new Set(tokens).size).to.eq(3);
    tokens.forEach(token => expect(token).to.be.a("string").with.length.greaterThan(0));
  });

  describe("when another copy holds the lease", () => {
    const deadLetter = `${queueName}:dead-letter`;
    const retrySet = `${queueName}:retry`;
    const policy = (max_attempts: number, backoff: string[], spread: { jitter?: number; max_delay?: string } = {}) => ({
      retry: { max_attempts, backoff, jitter: 0, ...spread },
      key: (n: number) => `item-${n}`,
      lease: "30s"
    });
    const noCounts = () => ({ success: 0, failed: 0, retried: 0 });

    async function until(check: () => Promise<boolean>, timeout = 3000) {
      const end = Date.now() + timeout;
      while (!(await check())) {
        if (Date.now() > end) {
          throw new Error("timed out waiting");
        }
        await sleep(10);
      }
    }

    const deferrals: [string, string[], { jitter: number; max_delay?: string }, number, number][] = [
      // 10s spread by 50% is 5s to 15s, so the 2s limit is what the deferral waits
      ["held to max_delay", ["10s"], { jitter: 0.5, max_delay: "2s" }, 2000, 2000],
      // 10ms spread by 50% is 5ms to 15ms, so the second's floor is what the deferral waits
      ["floored at a second", ["10ms"], { jitter: 0.5 }, 1000, 1000]
    ];

    deferrals.forEach(([name, backoff, spread, min, max]) => {
      it(`should defer a copy for a delay that is ${name}`, async () => {
        const deferring = new RedisQueue<number>(queueName, redis, policy(3, backoff, spread));
        await deferring.fill([7, 7]);
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));

        const before = Date.now();
        const working = deferring.work(
          async () => {
            await gate;
          },
          undefined,
          2,
          noCounts()
        );
        await until(async () => (await redis.zcard(retrySet)) === 1);
        const after = Date.now();

        const [[, score]] = chunk(await redis.zrange(retrySet, 0, -1, "WITHSCORES"));
        expect(Number(score)).to.be.within(before + min, after + max);

        release();
        await working;
      });
    });

    it("should defer the second copy of a key while the first runs, and run it after the lease is released", async () => {
      const queue1s = new RedisQueue<number>(queueName, redis, policy(3, ["1s"]));
      await queue1s.fill([7, 7]);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const calls: number[] = [];
      const counts = noCounts();

      const before = Date.now();
      // two workers take the two copies at once, and the first holds its handler open
      const working = queue1s.work(
        async item => {
          calls.push(item);
          await gate;
        },
        undefined,
        2,
        counts
      );
      await until(async () => (await redis.zcard(retrySet)) === 1);
      const after = Date.now();

      expect(calls).to.deep.eq([7]);
      expect(counts).to.deep.eq(noCounts());
      const [[member, score]] = chunk(await redis.zrange(retrySet, 0, -1, "WITHSCORES"));
      // deferred on the attempt it was on, due after the first delay
      expect(JSON.parse(member)).to.deep.include({ attempt: 1, item: "7" });
      expect(Number(score)).to.be.within(before + 1000, after + 1000);
      // the running copy still holds its lease, and only its backup is in dead-letter
      expect(await redis.exists(leaseKey(7))).to.eq(1);
      expect(await redis.hlen(deadLetter)).to.eq(1);

      release();
      await working;
      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
      expect(await redis.exists(leaseKey(7))).to.eq(0);

      await sleep(1100);
      const seen: [number, number][] = [];
      await queue1s.workDue(
        async (item, attempt) => {
          seen.push([item, attempt]);
        },
        undefined,
        counts
      );

      expect(seen).to.deep.eq([[7, 1]]);
      expect(counts).to.deep.eq({ success: 2, failed: 0, retried: 0 });
    });

    it("should return from workDue while another copy still holds the lease, even with no backoff", async () => {
      const once = new RedisQueue<number>(queueName, redis, policy(1, []));
      await redis.set(leaseKey(7), "another-copy", "PX", 30_000);
      await once.fill([7]);
      const before = Date.now();
      await once.work(async () => {}, undefined, 1, noCounts());

      // a deferred copy is due again at once with no backoff, so a loop that works due items would
      // pop it, find the lease held and defer it again, without end, until the lease is released
      const outcome = await Promise.race([
        once.workDue(async () => {
          throw new Error("must not run while another copy holds the lease");
        }),
        sleep(1500).then(() => "spinning")
      ]);
      await redis.del(leaseKey(7));

      expect(outcome).to.deep.eq(noCounts());
      const [[, score]] = chunk(await redis.zrange(retrySet, 0, -1, "WITHSCORES"));
      expect(Number(score)).to.be.at.least(before + 1000);
    });

    it("should not use an attempt to defer, even when the item has none left to retry", async () => {
      const once = new RedisQueue<number>(queueName, redis, policy(1, []));
      // as if another replica were running a copy of the item
      await redis.set(leaseKey(7), "another-copy", "PX", 30_000);
      await once.fill([7]);
      const counts = noCounts();

      await once.work(
        async () => {
          throw new Error("must not run while another copy holds the lease");
        },
        undefined,
        1,
        counts
      );

      expect(counts).to.deep.eq(noCounts());
      const [[member]] = chunk(await redis.zrange(retrySet, 0, -1, "WITHSCORES"));
      expect(JSON.parse(member)).to.deep.include({ attempt: 1, item: "7" });
      // the other copy's lease is left alone
      expect(await redis.get(leaseKey(7))).to.eq("another-copy");

      await redis.del(leaseKey(7));
      // a deferral waits a moment, even with no backoff, so the copy is not due at once
      await sleep(1100);
      const seen: [number, number][] = [];
      await once.workDue(
        async (item, attempt) => {
          seen.push([item, attempt]);
        },
        undefined,
        counts
      );

      expect(seen).to.deep.eq([[7, 1]]);
      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
    });
  });

  describe("when the lease expires while the handler runs", () => {
    const shortLease = () =>
      new RedisQueue<number>(queueName, redis, {
        retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 },
        key: n => `item-${n}`,
        lease: "100ms"
      });

    it("should not remove the lease another attempt took after this one expired", async () => {
      const queue100ms = shortLease();
      await queue100ms.fill([7]);
      let tookOver: string | null = null;
      const counts = { success: 0, failed: 0, retried: 0 };

      await queue100ms.work(
        async () => {
          // outlast our own lease, then another replica takes the key over
          await sleep(250);
          tookOver = await redis.set(leaseKey(7), "other-copy", "PX", 30_000, "NX");
        },
        undefined,
        1,
        counts
      );

      expect(tookOver).to.eq("OK");
      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
      // releasing ours must leave theirs alone
      expect(await redis.get(leaseKey(7))).to.eq("other-copy");
      expect(await redis.pttl(leaseKey(7))).to.be.greaterThan(0);
    });

    it("should release without error when its own lease has already expired", async () => {
      const queue100ms = shortLease();
      await queue100ms.fill([7]);
      const counts = { success: 0, failed: 0, retried: 0 };

      await queue100ms.work(
        async () => {
          await sleep(250);
        },
        undefined,
        1,
        counts
      );

      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
      expect(await redis.exists(leaseKey(7))).to.eq(0);
    });
  });

  describe("when the lease fails", () => {
    const deadLetter = `${queueName}:dead-letter`;
    const retrySet = `${queueName}:retry`;
    const noCounts = () => ({ success: 0, failed: 0, retried: 0 });
    const rejection = async (queue: RedisQueue<number>, handler: (n: number) => Promise<void>, counts = noCounts()) => {
      try {
        await queue.work(handler, undefined, 1, counts);
        return null;
      } catch (err) {
        return err;
      }
    };

    afterEach(() => sinon.restore());

    it("should leave the item in dead-letter, count it failed and reject when taking the lease fails", async () => {
      await leasing.fill([7]);
      const failure = new Error("redis went away");
      sinon.stub(redis, "set").rejects(failure);
      const handler = sinon.fake.resolves(undefined);
      const counts = noCounts();

      const error = await rejection(leasing, handler, counts);

      expect(error).to.eq(failure);
      expect(handler.called).to.be.false;
      expect(counts).to.deep.eq({ success: 0, failed: 1, retried: 0 });
      expect(await redis.hvals(deadLetter)).to.deep.eq(["7"]);
    });

    it("should leave the item in dead-letter, count it failed and reject when deferring it fails", async () => {
      await redis.set(leaseKey(7), "another-copy", "PX", 30_000);
      await leasing.fill([7]);
      const failure = new Error("redis went away");
      failScript("HEXISTS", failure);
      const handler = sinon.fake.resolves(undefined);
      const counts = noCounts();

      const error = await rejection(leasing, handler, counts);

      expect(error).to.eq(failure);
      expect(handler.called).to.be.false;
      expect(counts).to.deep.eq({ success: 0, failed: 1, retried: 0 });
      expect(await redis.hvals(deadLetter)).to.deep.eq(["7"]);
      expect(await redis.zcard(retrySet)).to.eq(0);
      expect(await redis.get(leaseKey(7))).to.eq("another-copy");
    });

    it("should report the handler's outcome when releasing the lease fails", async () => {
      await leasing.fill([7]);
      failScript('redis.call("GET"', new Error("redis went away"));
      const counts = noCounts();

      const error = await rejection(leasing, async () => {}, counts);

      // the handler succeeded, so the item is done. The lease frees itself when its TTL ends
      expect(error).to.be.null;
      expect(counts).to.deep.eq({ success: 1, failed: 0, retried: 0 });
      expect(await redis.hlen(deadLetter)).to.eq(0);
      expect(await redis.pttl(leaseKey(7))).to.be.greaterThan(0);
    });

    it("should count an item failed, without running it, when its key is not a non-empty string", async () => {
      // each would name one shared lease (`...:key:undefined`) and so hold unrelated items off each other
      for (const key of [undefined, null, "", {}, 7]) {
        await redis.flushdb();
        const unnamed = new RedisQueue<number>(queueName, redis, {
          retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 },
          key: (() => key) as any,
          lease: "30s"
        });
        await unnamed.fill([7, 8]);
        const handler = sinon.fake.resolves(undefined);
        const counts = noCounts();

        const error = await rejection(unnamed, handler, counts);

        expect(error, `key ${JSON.stringify(key)}`).to.be.null;
        expect(handler.called).to.be.false;
        expect(counts).to.deep.eq({ success: 0, failed: 2, retried: 0 });
        expect(await redis.keys(`${queueName}:key:*`)).to.deep.eq([]);
      }
    });

    it("should count an item failed, without running it, when its key cannot be worked out", async () => {
      const unkeyable = new RedisQueue<number>(queueName, redis, {
        retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 },
        key: () => {
          throw new Error("cannot name this item");
        },
        lease: "30s"
      });
      await unkeyable.fill([7]);
      const handler = sinon.fake.resolves(undefined);
      const counts = noCounts();

      const error = await rejection(unkeyable, handler, counts);

      // a bad item is a failure of that item, like a handler that throws, and not of the run
      expect(error).to.be.null;
      expect(handler.called).to.be.false;
      expect(counts).to.deep.eq({ success: 0, failed: 1, retried: 0 });
      expect(await redis.hvals(deadLetter)).to.deep.eq(["7"]);
      expect(await redis.keys(`${queueName}:key:*`)).to.deep.eq([]);
    });
  });

  describe("when the queue has no key", () => {
    const retrySet = `${queueName}:retry`;

    // two copies of the same item, worked at once, with the first held open until both have started
    async function workTwoCopies(queue: RedisQueue<number>) {
      await queue.fill([7, 7]);
      const calls: number[] = [];
      const leases: string[][] = [];
      let bothStarted!: () => void;
      const gate = new Promise<void>(resolve => (bothStarted = resolve));

      await queue.work(
        async item => {
          calls.push(item);
          leases.push(await redis.keys(`${queueName}:key:*`));
          if (calls.length === 2) {
            bothStarted();
          }
          await gate;
        },
        undefined,
        2
      );
      return { calls, leases };
    }

    it("should take no lease and defer nothing when the retry form is given no key", async () => {
      const keyless = new RedisQueue<number>(queueName, redis, {
        retry: { max_attempts: 3, backoff: ["1ms"], jitter: 0 },
        lease: "30s"
      });

      const { calls, leases } = await workTwoCopies(keyless);

      expect(calls).to.deep.eq([7, 7]);
      expect(leases).to.deep.eq([[], []]);
      expect(await redis.zcard(retrySet)).to.eq(0);
    });

    it("should take no lease and defer nothing in the in-process form", async () => {
      const inProcess = new RedisQueue<number>(queueName, redis, 2);

      const { calls, leases } = await workTwoCopies(inProcess);

      expect(calls).to.deep.eq([7, 7]);
      expect(leases).to.deep.eq([[], []]);
      expect(await redis.zcard(retrySet)).to.eq(0);
    });
  });

  it("should refuse a lease that is not a positive duration", () => {
    // rounding to 0, and past what Redis accepts, would fail every item at its first lease
    ["soon", "0s", "-1m", "0.4ms", "100000000000y"].forEach(lease => {
      expect(() => new RedisQueue(queueName, redis, { retry: {}, key: String, lease })).to.throw(/lease/);
    });
  });
});

// fail only the calls that run the script containing `part`, so the rest of the queue still works
function failScript(part: string, failure: Error) {
  const run = redis.eval.bind(redis) as any;
  sinon
    .stub(redis, "eval")
    .callsFake(((script: string, ...args: any[]) =>
      script.includes(part) ? Promise.reject(failure) : run(script, ...args)) as any);
}

function chunk(withScores: string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i < withScores.length; i += 2) {
    pairs.push([withScores[i], withScores[i + 1]]);
  }
  return pairs;
}

describe("RedisQueue logging of item attempts", () => {
  const buffer = new Bunyan.RingBuffer({ limit: 100 });
  const logger = new Logger({ name: "queue.logs", buffer, serializers: defaultSerializers() });
  const INFO = 30;
  const ERROR = 50;
  const name = "logged_items";

  const policy = (maxAttempts: number) =>
    new RedisQueue<number>(name, redis, {
      retry: { max_attempts: maxAttempts, backoff: ["10ms"], jitter: 0 },
      key: n => `item-${n}`
    });
  const records = (level: number) => buffer.records.filter((r: { level: number }) => r.level === level);
  const failures = () => records(ERROR);
  const retries = () => records(INFO).filter((r: { outcome?: string }) => r.outcome === "retried");

  afterEach(() => {
    buffer.records = [];
  });

  it("should log an attempt that asks for a retry at info, with the fields to find it by", async () => {
    const queue = policy(3);
    await queue.fill([1]);

    await queue.work(async () => {
      throw new RetryError(new Error("provider down"));
    }, logger);

    expect(failures()).to.have.length(0);
    expect(retries()).to.have.length(1);
    expect(retries()[0]).to.include({
      outcome: "retried",
      key: "item-1",
      attempt: 1,
      max_attempts: 3,
      error: "provider down"
    });
  });

  it("should log the last attempt's RetryError as the failure, once, at error", async () => {
    const queue = policy(2);
    await queue.fill([1]);
    const handler = async () => {
      throw new RetryError(new Error("provider down"));
    };

    await queue.work(handler, logger);
    await sleep(50);
    await queue.workDue(handler, logger);

    expect(retries()).to.have.length(1);
    expect(failures()).to.have.length(1);
    expect(failures()[0].err.message).to.eq("provider down");
    expect(failures()[0]).to.include({ key: "item-1", attempt: 2, max_attempts: 2 });
  });

  it("should log the item's payload with the failure that ends its attempts", async () => {
    const queue = policy(2);
    await queue.fill([42]);
    const handler = async () => {
      throw new RetryError(new Error("provider down"));
    };

    await queue.work(handler, logger);
    await sleep(50);
    await queue.workDue(handler, logger);

    expect(failures()).to.have.length(1);
    expect(failures()[0].data).to.eq(42);
  });

  it("should name an item by its id in the logs when the queue has no key", async () => {
    const keyless = new RedisQueue<number>(name, redis, { retry: { max_attempts: 2, backoff: ["10ms"], jitter: 0 } });
    await keyless.fill([1]);
    const handler = async () => {
      throw new RetryError(new Error("provider down"));
    };

    await keyless.work(handler, logger);
    await sleep(50);
    await keyless.workDue(handler, logger);

    const [retried] = retries();
    const [failed] = failures();
    expect(retried.key).to.be.undefined;
    expect(retried.item_id).to.be.a("string").with.length.above(0);
    // the same item on its last attempt
    expect(failed.item_id).to.eq(retried.item_id);
  });

  it("should log an error that is not a retry once, at error", async () => {
    const queue = policy(3);
    await queue.fill([1]);

    await queue.work(async () => {
      throw new Error("boom");
    }, logger);

    expect(retries()).to.have.length(0);
    expect(failures()).to.have.length(1);
    expect(failures()[0].err.message).to.eq("boom");
    expect(failures()[0]).to.include({ key: "item-1", attempt: 1, max_attempts: 3 });
  });

  it("should not log a failure again that the handler's wrapper has logged", async () => {
    const queue = policy(3);
    await queue.fill([1]);

    await queue.work(async () => {
      const error = new Error("boom");
      markLogged(error);
      throw error;
    }, logger);

    expect(failures()).to.have.length(0);
  });

  it("should keep logging every failed attempt of a queue that retries in-process", async () => {
    const legacy = new RedisQueue<number>(name, redis, 1, "10ms");
    await legacy.fill([1]);

    await legacy.work(async () => {
      throw new Error("boom");
    }, logger);

    expect(failures().length).to.be.greaterThan(0);
  });
});
