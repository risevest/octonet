import "reflect-metadata";

import { expect } from "chai";
import { Container } from "inversify";
import { keyBy } from "lodash";
import sinon from "sinon";

import {
  CronMetadata,
  Job,
  JobConfig,
  JobMetadata,
  QueryMetadata,
  cron,
  getJobs,
  job,
  query
} from "../../src/jobs/decorators";
import {
  CronGroup,
  GROUP_NAME,
  GroupTag,
  NeedsCronGroup,
  NeedsGroupTag,
  cronKey,
  jobKey,
  normalSpy,
  queryKey
} from "./helpers/decorators";

afterEach(() => {
  sinon.resetHistory();
});

describe("Decorators#cron", () => {
  it("should save a class as a cron group", () => {
    const groups: CronMetadata[] = Reflect.getMetadata(cronKey, Reflect);

    expect(groups).to.have.length(1);
    const [group] = groups;

    expect(group.name).to.eq(GROUP_NAME);
    expect(group.constructor).to.be.a("function");
  });

  it("should make the class injectable", () => {
    const container = new Container();
    container.bind<CronGroup>(GroupTag).to(CronGroup);
    container.bind<NeedsCronGroup>(NeedsGroupTag).to(NeedsCronGroup);

    const needsGroupInstance = container.get<NeedsCronGroup>(NeedsGroupTag);
    expect(needsGroupInstance.cron).to.be.instanceOf(CronGroup);
  });
});

describe("Decorators#query", () => {
  it("should save a method as a query", () => {
    const queries: QueryMetadata[] = Reflect.getMetadata(queryKey, CronGroup);

    expect(queries.length).to.eq(2);
    const [query] = queries;

    expect(query.name).to.eq("data");
    expect(query.method).to.eq("generateData");
  });
});

describe("Decorators#job", () => {
  it("should capture methods as jobs", () => {
    const jobs: JobMetadata[] = Reflect.getMetadata(jobKey, CronGroup);

    expect(jobs.length).to.eq(8);
    const jobMap = keyBy(jobs, "name");

    expect(jobMap["normal"].method).to.eq("normalJob");
    expect(jobMap["normal"].schedule).to.eq("0 0 * * *");

    expect(jobMap["data"].method).to.eq("scheduledJob");
    expect(jobMap["data"].schedule).to.eq("0 23 * * *");
  });
});

describe("Decorators#job validation", () => {
  const invalid: [string, JobConfig][] = [
    ["max_attempts is 0", { retry: { max_attempts: 0 } }],
    ["max_attempts is negative", { retry: { max_attempts: -1 } }],
    ["max_attempts is a fraction", { retry: { max_attempts: 1.5 } }],
    ["max_attempts is NaN", { retry: { max_attempts: NaN } }],
    ["max_attempts is Infinity", { retry: { max_attempts: Infinity } }],
    ["a delay does not parse", { retry: { backoff: ["10s", "soon"] } }],
    ["a delay is negative", { retry: { backoff: ["-5s"] } }],
    ["backoff is not a list", { retry: { backoff: "10s" as any } }],
    ["backoff has empty slots", { retry: { backoff: new Array<string>(2) } }],
    ["backoff has a slot that is not a string", { retry: { backoff: ["10s", undefined as any] } }],
    ["jitter is negative", { retry: { jitter: -0.1 } }],
    ["jitter is above 1", { retry: { jitter: 1.5 } }],
    ["jitter is NaN", { retry: { jitter: NaN } }],
    ["jitter is not a number", { retry: { jitter: "20%" as any } }],
    ["max_delay does not parse", { retry: { max_delay: "soon" } }],
    ["max_delay is negative", { retry: { max_delay: "-5s" } }],
    ["max_delay is not a string", { retry: { max_delay: 5000 as any } }],
    ["retries is negative", { retries: -1 }],
    ["retries is a fraction", { retries: 1.5 }],
    ["timeout does not parse", { retries: 1, timeout: "soon" }],
    ["timeout is negative", { retries: 1, timeout: "-5s" }]
  ];

  invalid.forEach(([reason, config]) => {
    it(`should throw at boot when ${reason}`, () => {
      // a named field in the message, not a crash from reading a bad value
      expect(() => job("invalid", "0 0 * * *", config)).to.throw(
        Error,
        /max_attempts|backoff|jitter|max_delay|retries|timeout/
      );
    });
  });

  it("should accept the smallest valid policies", () => {
    expect(() => job("valid", "0 0 * * *", { retry: { max_attempts: 1, backoff: [] } })).not.to.throw();
    expect(() => job("valid", "0 0 * * *", { retry: { backoff: ["0s", "1ms"] } })).not.to.throw();
    expect(() => job("valid", "0 0 * * *", { retries: 0, timeout: "0s" })).not.to.throw();
  });
});

describe("Decorators#getJobs", () => {
  let jobs: Job<any>[];

  beforeAll(() => {
    jobs = getJobs(new Container());
  });

  it("generate jobs from loaded code", () => {
    expect(jobs).to.have.length(8);
    const jobMap = keyBy(jobs, "name");

    expect(jobMap[`${GROUP_NAME}.normal`].query).to.undefined;
    expect(jobMap[`${GROUP_NAME}.normal`].schedule).to.eq("0 0 * * *");
    expect(jobMap[`${GROUP_NAME}.normal`].retries).to.eq(2);
    expect(jobMap[`${GROUP_NAME}.normal`].timeout).to.eq("5s");
    expect(jobMap[`${GROUP_NAME}.normal`].maxComputeTime).to.eq("1h");

    expect(jobMap[`${GROUP_NAME}.data`].query).to.be.a("function");
    expect(jobMap[`${GROUP_NAME}.data`].schedule).to.eq("0 23 * * *");
    expect(jobMap[`${GROUP_NAME}.data`].retries).to.eq(3);
    expect(jobMap[`${GROUP_NAME}.data`].timeout).to.eq("10s");
    expect(jobMap[`${GROUP_NAME}.data`].maxComputeTime).to.eq("5s");
  });

  describe("retry policy", () => {
    const policyOf = (name: string) => keyBy(jobs, "name")[`${GROUP_NAME}.${name}`].retry;

    it("should not retry a job that sets neither retry nor the legacy fields", () => {
      expect(policyOf("plain").max_attempts).to.eq(1);
    });

    it("should map retries and timeout to a policy with max_attempts = retries + 1", () => {
      // retries: 2, timeout: "5s" doubles the delay on each retry: 5s then 10s
      expect(policyOf("normal")).to.deep.eq({ max_attempts: 3, backoff: ["5000ms", "10000ms"], jitter: 0 });
      // retries: 3 with the default 10s timeout: 10s, 20s, 40s
      expect(policyOf("data")).to.deep.eq({ max_attempts: 4, backoff: ["10000ms", "20000ms", "40000ms"], jitter: 0 });
    });

    it("should let retry override the legacy fields", () => {
      expect(policyOf("override")).to.deep.eq({ max_attempts: 3, backoff: ["1s", "2s"], jitter: 0.2 });
    });

    it("should fill missing retry fields with the defaults", () => {
      expect(policyOf("partial")).to.deep.eq({ max_attempts: 2, backoff: ["10s", "1m", "5m", "15m"], jitter: 0.2 });
      expect(policyOf("default_policy")).to.deep.eq({
        max_attempts: 5,
        backoff: ["10s", "1m", "5m", "15m"],
        jitter: 0.2
      });
    });

    it("should treat a field set to undefined as missing", () => {
      expect(policyOf("unset_fields")).to.deep.eq({
        max_attempts: 5,
        backoff: ["10s", "1m", "5m", "15m"],
        jitter: 0.2
      });
    });

    it("should give each job its own backoff list", () => {
      policyOf("default_policy").backoff.push("1h");

      expect(policyOf("partial").backoff).to.deep.eq(["10s", "1m", "5m", "15m"]);
      expect(policyOf("unset_fields").backoff).to.deep.eq(["10s", "1m", "5m", "15m"]);
    });
  });

  describe("key", () => {
    // groups are global metadata, so register one for the test and restore what was there
    function jobsOf(setup: (target: any) => void) {
      const original = Reflect.getMetadata(cronKey, Reflect);
      try {
        class Temp {
          async run() {}
          async load() {
            return [1];
          }
        }
        cron("temp")(Temp);
        setup(Temp);
        return getJobs(new Container());
      } finally {
        Reflect.defineMetadata(cronKey, original, Reflect);
      }
    }
    const config = { retry: { max_attempts: 2 }, key: (n: number) => `${n}` };

    it("should require a key on a job with a query and retry", () => {
      expect(() =>
        jobsOf(t => {
          query("work")(t.prototype, "load", {});
          job("work", "0 0 * * *", { retry: { max_attempts: 2 } })(t.prototype, "run", {});
        })
      ).to.throw(/key/);
    });

    it("should reject a key on a job without a query", () => {
      expect(() =>
        jobsOf(t => {
          job("work", "0 0 * * *", config)(t.prototype, "run", {});
        })
      ).to.throw(/key/);
    });

    it("should allow a key with a query, with or without retry", () => {
      const jobs = jobsOf(t => {
        query("work")(t.prototype, "load", {});
        query("plain")(t.prototype, "load", {});
        job("work", "0 0 * * *", config)(t.prototype, "run", {});
        job("plain", "0 0 * * *", { key: config.key })(t.prototype, "run", {});
      });
      expect(jobs.filter(j => j.name.startsWith("temp."))).to.have.length(2);
    });
  });

  it("should ensure the handler still acts like a method", () => {
    const jobMap = keyBy(jobs, "name");

    const normalJob = jobMap[`${GROUP_NAME}.normal`];

    normalJob.job();
    expect(normalSpy.called).to.be.true;
    expect(normalSpy.firstCall.firstArg).to.eq(0);
  });
});
