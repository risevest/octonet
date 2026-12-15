import { BatchObservableResult, Counter, Histogram, Meter, ObservableGauge, metrics } from "@opentelemetry/api";
import parser from "cron-parser";
import { Redis } from "ioredis";
import ms from "ms";

import { Logger } from "../logging/logger";
import { retriesOn } from "../retry";
import { Job } from "./decorators";

export const RUN_OUTCOMES = ["success", "failed", "query_failed", "partial", "abandoned", "retried"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export interface ItemCounts {
  success: number;
  failed: number;
  /**
   * items handed to the retry set to be worked again
   */
  retried: number;
}

export const DURATION_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 14400];

const RECORD_START = `
local start = redis.call("HGET", KEYS[1], "start")
if start and tonumber(start) >= tonumber(ARGV[1]) then
  return 0
end
local running = redis.call("HGET", KEYS[1], "running")
redis.call("HSET", KEYS[1], "start", ARGV[1], "running", ARGV[1], "items_success", 0, "items_failed", 0, "items_retried", 0)
if running and running ~= "0" then
  return 1
end
return 0`;

const RECORD_ITEMS = `
local start = redis.call("HGET", KEYS[1], "start")
if start and tonumber(start) > tonumber(ARGV[1]) then
  return
end
if not start or tonumber(start) < tonumber(ARGV[1]) then
  redis.call("HSET", KEYS[1], "start", ARGV[1], "items_success", 0, "items_failed", 0, "items_retried", 0)
end
redis.call("HINCRBY", KEYS[1], "items_success", ARGV[2])
redis.call("HINCRBY", KEYS[1], "items_failed", ARGV[3])
redis.call("HINCRBY", KEYS[1], "items_retried", ARGV[4])`;

const RECORD_END = `
local start = redis.call("HGET", KEYS[1], "start")
if start and tonumber(start) > tonumber(ARGV[1]) then
  return 0
end
redis.call("HSET", KEYS[1], "start", ARGV[1], "running", 0, "duration", ARGV[2])
if ARGV[3] ~= "" then
  redis.call("HSET", KEYS[1], "success", ARGV[3])
end
redis.call("HINCRBY", KEYS[1], "runs_done", 1)
redis.call("HINCRBYFLOAT", KEYS[1], "duration_total", ARGV[2])
for i = 4, #ARGV do
  if tonumber(ARGV[2]) <= tonumber(ARGV[i]) then
    redis.call("HINCRBY", KEYS[1], "duration_le_" .. ARGV[i], 1)
  end
end
return 1`;

type Reply = [Error | null, unknown];

// the commands queued for every job: its run state and the size of its dead-letter hash
const STATE_COMMANDS = 2;
// the commands queued besides for a job that retries: the size and the oldest entry of the retry
// set, and the due time of the run's retry
const RETRY_COMMANDS = 3;

export class JobTelemetry {
  private runs: Counter;
  private items: Counter;
  private duration: Histogram;
  private lastStart: ObservableGauge;
  private lastSuccess: ObservableGauge;
  private nextDue: ObservableGauge;
  private runningSince: ObservableGauge;
  private lastDuration: ObservableGauge;
  private lastRunItems: ObservableGauge;
  private runDurationsCount: ObservableGauge;
  private runDurationsSum: ObservableGauge;
  private runDurationsBucket: ObservableGauge;
  private maxComputeTime: ObservableGauge;
  private deadLetter: ObservableGauge;
  private retryItems: ObservableGauge;
  private retryOldestDue: ObservableGauge;
  private retryMaxAttempts: ObservableGauge;
  private startedAt = Date.now();
  private observables: ObservableGauge[];
  private callback = (result: BatchObservableResult) => this.observe(result);

  /**
   * Metrics for scheduled jobs. Run times are kept in Redis so replicas agree once
   * a job has run; until then each replica reports its own start time as the last start.
   * @param redis redis holding the run times
   * @param jobs jobs to report on
   * @param logger logs failures to read run times
   * @param meter defaults to the global meter set up by the service's OTel SDK
   */
  constructor(
    private redis: Redis,
    private jobs: Job<any>[],
    private logger: Logger,
    private meter: Meter = metrics.getMeter("@risemaxi/octonet")
  ) {
    this.runs = meter.createCounter("job.runs", { description: "Scheduled job runs by outcome" });
    this.items = meter.createCounter("job.items", { description: "Query job items by outcome" });
    this.duration = meter.createHistogram("job.duration", {
      unit: "s",
      description: "Scheduled job run duration",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS }
    });
    this.lastStart = meter.createObservableGauge("job.last_start.timestamp", { unit: "s" });
    this.lastSuccess = meter.createObservableGauge("job.last_success.timestamp", { unit: "s" });
    this.nextDue = meter.createObservableGauge("job.next_due_after_start.timestamp", { unit: "s" });
    this.runningSince = meter.createObservableGauge("job.running_since.timestamp", { unit: "s" });
    this.lastDuration = meter.createObservableGauge("job.last_duration", {
      unit: "s",
      description: "How long the most recently finished run took"
    });
    this.runDurationsCount = meter.createObservableGauge("job.run_durations.count", {
      description: "Runs that finished, across all replicas and restarts"
    });
    this.runDurationsSum = meter.createObservableGauge("job.run_durations.sum", {
      unit: "s",
      description: "Total duration of the runs that finished"
    });
    this.runDurationsBucket = meter.createObservableGauge("job.run_durations.bucket", {
      description: "Finished runs that took at most le seconds"
    });
    this.lastRunItems = meter.createObservableGauge("job.last_run.items", {
      description: "Items the most recent run worked, by outcome, across all replicas"
    });
    this.maxComputeTime = meter.createObservableGauge("job.max_compute_time", { unit: "s" });
    this.deadLetter = meter.createObservableGauge("job.dead_letter.items", {
      description: "Items in the dead-letter hash: failed items plus items being worked"
    });
    this.retryItems = meter.createObservableGauge("job.retry.items", {
      description: "Items waiting in the retry set to be worked again"
    });
    this.retryOldestDue = meter.createObservableGauge("job.retry.oldest_due.timestamp", {
      unit: "s",
      description: "When the oldest pending retry, of an item or a run, is due. 0 when none is pending"
    });
    this.retryMaxAttempts = meter.createObservableGauge("job.retry.max_attempts", {
      description: "How many times the job's work is attempted before it is given up on. 1 when retries are off"
    });

    this.observables = [
      this.lastStart,
      this.lastSuccess,
      this.nextDue,
      this.runningSince,
      this.lastDuration,
      this.lastRunItems,
      this.runDurationsCount,
      this.runDurationsSum,
      this.runDurationsBucket,
      this.maxComputeTime,
      this.deadLetter,
      this.retryItems,
      this.retryOldestDue,
      this.retryMaxAttempts
    ];
    meter.addBatchObservableCallback(this.callback, this.observables);

    for (const j of jobs) {
      RUN_OUTCOMES.forEach(outcome => this.runs.add(0, { job_name: j.name, outcome }));
      if (j.query) {
        this.countItems(j.name, { success: 0, failed: 0, retried: 0 });
      }
    }
  }

  /**
   * Stop reporting the gauges, so a replaced instance doesn't keep reading Redis.
   */
  close() {
    this.meter.removeBatchObservableCallback(this.callback, this.observables);
  }

  /**
   * Record that a run started. If the previous run is still marked running, it never finished
   * (killed, or it outlived its lock) and is counted as abandoned.
   */
  async recordStart(name: string, at: number) {
    const previousUnfinished = await this.redis.eval(RECORD_START, 1, stateKey(name), at);
    if (previousUnfinished === 1) {
      this.runs.add(1, { job_name: name, outcome: "abandoned" });
    }
  }

  /**
   * Count a pending run retry that the next scheduled run replaced before it was claimed.
   * It should have run before that tick, so it counts as a failed run
   */
  async recordSuperseded(name: string) {
    this.runs.add(1, { job_name: name, outcome: "failed" });
  }

  /**
   * Record how a run ended. `startedAt` must be the value given to `recordStart`: a run
   * that outlived its lock and was replaced doesn't overwrite the replacement's run times or
   * count its outcome (it was counted as abandoned when the replacement started), and a run
   * whose start write failed still saves its start along with its end.
   */
  async recordEnd(name: string, startedAt: number, outcome: RunOutcome, durationSeconds: number) {
    this.duration.record(durationSeconds, { job_name: name });

    const success = outcome === "success" ? Date.now() : "";
    let replaced = false;
    try {
      replaced =
        (await this.redis.eval(
          RECORD_END,
          1,
          stateKey(name),
          startedAt,
          durationSeconds,
          success,
          ...DURATION_BUCKETS
        )) === 0;
    } finally {
      if (!replaced) {
        this.runs.add(1, { job_name: name, outcome });
      }
    }
  }

  /**
   * Count items worked by this replica, and add them to a run's totals in Redis, which
   * `recordStart` resets.
   * @param run the `recordStart` time of the run the items belong to: skipped if a newer run has
   * started, and starting that run's totals if its start write was lost. Without it only the
   * cumulative counters change.
   */
  async recordItems(name: string, counts: ItemCounts, run?: number) {
    this.countItems(name, counts);
    if (run === undefined) {
      return;
    }
    await this.redis.eval(RECORD_ITEMS, 1, stateKey(name), run, counts.success, counts.failed, counts.retried);
  }

  /**
   * The `recordStart` time of the latest run, if any.
   */
  async latestStart(name: string): Promise<number | undefined> {
    const start = await this.redis.hget(stateKey(name), "start");
    return start === null ? undefined : Number(start);
  }

  private countItems(name: string, counts: ItemCounts) {
    this.items.add(counts.success, { job_name: name, outcome: "success" });
    this.items.add(counts.failed, { job_name: name, outcome: "failed" });
    this.items.add(counts.retried, { job_name: name, outcome: "retried" });
  }

  /**
   * Report the pending retries of a job that retries: the items in the retry set, and the earliest
   * due time of the oldest item and of the run's retry, or 0 when none is pending
   */
  private observeRetries(
    result: BatchObservableResult,
    name: string,
    [countErr, count]: Reply,
    [oldestErr, oldest]: Reply,
    [runErr, runDue]: Reply
  ) {
    const failure = countErr ?? oldestErr ?? runErr;
    if (failure) {
      this.logger.error(failure, { job_name: name });
      return;
    }

    const due = [(oldest as string[])[1], runDue as string | null]
      .filter((t): t is string => t !== undefined && t !== null)
      .map(Number);
    result.observe(this.retryItems, count as number, { job_name: name });
    result.observe(this.retryOldestDue, due.length === 0 ? 0 : Math.min(...due) / 1000, { job_name: name });
  }

  private async observe(result: BatchObservableResult) {
    const pipeline = this.redis.pipeline();
    // where each job's replies start, since a job that retries has more than other jobs
    const layout: { at: number; retries: boolean }[] = [];
    let queued = 0;
    for (const j of this.jobs) {
      const retries = retriesOn(j.retry);
      layout.push({ at: queued, retries });
      queued += STATE_COMMANDS + (retries ? RETRY_COMMANDS : 0);
      pipeline.hmget(
        stateKey(j.name),
        "start",
        "success",
        "running",
        "duration",
        "items_success",
        "items_failed",
        "items_retried",
        "runs_done",
        "duration_total",
        ...DURATION_BUCKETS.map(le => `duration_le_${le}`)
      );
      pipeline.hlen(`${j.name}:dead-letter`);
      if (retries) {
        pipeline.zcard(`${j.name}:retry`);
        pipeline.zrange(`${j.name}:retry`, 0, 0, "WITHSCORES");
        pipeline.hget(`${j.name}:run-retry`, "due");
      }
    }

    let replies: Reply[];
    try {
      replies = await pipeline.exec();
    } catch (err) {
      this.logger.error(err, "failed to read job run times");
      return;
    }

    this.jobs.forEach((j, i) => {
      const { at, retries } = layout[i];
      const [stateErr, state] = replies[at];
      const [deadErr, dead] = replies[at + 1];
      const [countReply, oldestReply, runDueReply] = retries
        ? replies.slice(at + STATE_COMMANDS, at + STATE_COMMANDS + RETRY_COMMANDS)
        : [];
      // a retry that cannot be read leaves the lock expiry alone
      const pendingRunDue = runDueReply?.[1];
      const runRetryDue = typeof pendingRunDue === "string" ? Number(pendingRunDue) : null;
      if (stateErr || deadErr) {
        this.logger.error(stateErr ?? deadErr, { job_name: j.name });
        return;
      }

      const [
        start,
        success,
        running,
        duration,
        itemsSuccess,
        itemsFailed,
        itemsRetried,
        runsDone,
        durationTotal,
        ...buckets
      ] = (state as (string | null)[]).map(v => (v === null ? null : Number(v)));
      const attrs = { job_name: j.name };
      const lastStart = start ?? this.startedAt;

      result.observe(this.lastStart, lastStart / 1000, attrs);
      // runJob never releases the lock, so the next run can only start once it expires. A run that
      // is waiting to be retried cut its lock short, to the retry's due time
      const lockExpiry = start === null ? null : Math.min(start + ms(j.maxComputeTime), runRetryDue ?? Infinity);
      const nextDue = nextDueAfter(j.schedule, lockExpiry === null ? lastStart : lockExpiry - 1);
      if (nextDue !== null) {
        result.observe(this.nextDue, nextDue / 1000, attrs);
      }
      result.observe(this.runningSince, (running ?? 0) / 1000, attrs);
      result.observe(this.maxComputeTime, ms(j.maxComputeTime) / 1000, attrs);
      if (success !== null) {
        result.observe(this.lastSuccess, success / 1000, attrs);
      }
      if (duration !== null) {
        result.observe(this.lastDuration, duration, attrs);
      }
      result.observe(this.runDurationsCount, runsDone ?? 0, attrs);
      result.observe(this.runDurationsSum, durationTotal ?? 0, attrs);
      DURATION_BUCKETS.forEach((le, b) =>
        result.observe(this.runDurationsBucket, buckets[b] ?? 0, { ...attrs, le: String(le) })
      );
      result.observe(this.runDurationsBucket, runsDone ?? 0, { ...attrs, le: "+Inf" });
      if (j.query && itemsSuccess !== null) {
        result.observe(this.lastRunItems, itemsSuccess, { ...attrs, outcome: "success" });
        result.observe(this.lastRunItems, itemsFailed ?? 0, { ...attrs, outcome: "failed" });
        result.observe(this.lastRunItems, itemsRetried ?? 0, { ...attrs, outcome: "retried" });
      }
      if (j.query) {
        result.observe(this.deadLetter, dead as number, attrs);
      }

      result.observe(this.retryMaxAttempts, j.retry.max_attempts, attrs);
      if (retries) {
        this.observeRetries(result, j.name, countReply, oldestReply, runDueReply);
      }
    });
  }
}

const MAX_DAYS = 3660;

const toNodeCronFields = loadNodeCronExpansion();

/**
 * node-cron expands names, ranges and steps its own way (e.g. 1-59/2 is the even minutes), so
 * cron-parser reads node-cron's expansion instead of the raw schedule. The expansion isn't public
 * API: if a node-cron upgrade moves it, fall back to the raw schedule rather than fail to load.
 */
function loadNodeCronExpansion(): (schedule: string) => string {
  try {
    return require("node-cron/src/convert-expression");
  } catch (err) {
    return schedule => schedule;
  }
}

/**
 * First scheduled time strictly after `after`, in epoch milliseconds, or null if
 * the schedule never runs.
 * @param schedule cron expression of the job
 * @param after epoch milliseconds to search from
 */
export function nextDueAfter(schedule: string, after: number): number | null {
  let fields: string;
  try {
    fields = toNodeCronFields(schedule);
  } catch (err) {
    return null;
  }

  let from = new Date(after);
  for (let day = 0; day < MAX_DAYS; day++) {
    let interval: parser.CronExpression;
    try {
      interval = parser.parseExpression(fields, { currentDate: from });
    } catch (err) {
      return null;
    }

    const next = interval.next().toDate();
    // cron-parser runs when either day field matches, node-cron only when both do
    const days = new Set<number | string>(interval.fields.dayOfMonth);
    const weekdays = new Set<number>(interval.fields.dayOfWeek.map(d => d % 7));
    if (days.has(next.getDate()) && weekdays.has(next.getDay())) {
      return next.getTime();
    }

    from = new Date(new Date(next.getFullYear(), next.getMonth(), next.getDate() + 1).getTime() - 1);
  }
  return null;
}

function stateKey(name: string) {
  return `${name}:telemetry`;
}
