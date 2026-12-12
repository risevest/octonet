import { ConfirmChannel, Connection, ConsumeMessage, connect } from "amqplib";
import { Container } from "inversify";
import ms from "ms";

import { Logger } from "../../logging/logger";
import { RetryError } from "../../retry";
import { dateReviver } from "../../strings";
import { groupDecorator, handlerDecorator, parseHandlers } from "../decorators";
import { DeliveryInfo, collapse } from "../handlers";
import { reconnectDelay } from "./factory";

export const groupKey = Symbol.for("amqp.job.groups");
export const handlerKey = Symbol.for("amqp.job.handler");

const attemptHeader = "x-octonet-attempt";
const publishIdHeader = "x-octonet-publish-id";
const reservedQueue = /_(RETRY_\d+|DEAD)$/;
const defaultMaxAttempts = 5;
const defaultBackoff = ["10s", "1m", "5m", "15m"];

/**
 * Declares a class has command handlers
 * @param tag there for decorative reasons
 * @param middleware optional list of middleware to run on all commands
 */
export const worker = groupDecorator(groupKey);
/**
 * Create handler for a queue.
 * @param tag queue name which can either be in dot format (my.queue) or just standard name(MY_QUEUE).
 * all names are uppercased and `.` is converted to `_`
 * @param middleware middleware to run on the subscriber. Not that stream middleware are run
 * first
 */
export const command = handlerDecorator(handlerKey);

/**
 * Configuration for retrying jobs whose handlers throw `RetryError`
 */
export interface RetryConfig {
  /**
   * maximum number of times a job is run before it is moved to its `_DEAD` queue.
   * Defaults to 5
   */
  max_attempts?: number;
  /**
   * delays in `ms` format before each rerun of the job. The last delay is reused
   * once the list runs out. Defaults to ["10s", "1m", "5m", "15m"]
   */
  backoff?: string[];
}

/**
 * Link workers and their corresponding commands to rabbitmq.
 */
export class Workers {
  private connected: boolean;
  private stopping = false;
  private conn: Connection;
  private channel: ConfirmChannel;
  private commands = new Map<string, Function>();
  private returns = new Set<string>();
  private publishSeq = 0;
  private maxAttempts = defaultMaxAttempts;
  private backoff: number[] = defaultBackoff.map(t => ms(t));

  /**
   * Build up the command handlers. Each command runs their group middleware first
   * and then their command middleware, all in LTR.
   * @param container for loading dependencies
   */
  constructor(container: Container) {
    const handlers = parseHandlers(container, groupKey, handlerKey);
    handlers.forEach(({ handler_tag: tag, handler, group_middleware, handler_middleware }) => {
      const middleware = [...group_middleware, ...handler_middleware];
      this.commands.set(tag, collapse(handler, middleware));
    });
  }

  /**
   * Connect the handlers to their AMQP queues. The workers reconnect and resume
   * consuming when RabbitMQ drops the connection.
   * @param url AMQP connection string
   * @param logger for keeping track of workers
   * @param parallel how many jobs requests to receive simultaneously
   * @param retry how to retry jobs that throw `RetryError`
   */
  async start(url: string, logger: Logger, parallel?: number, retry?: RetryConfig): Promise<void>;
  /**
   * Connect the handlers to their AMQP queues.
   * @param conn AMQP connection managed externally
   * @param logger for keeping track of workers
   * @param parallel how many jobs requests to receive simultaneously
   * @param retry how to retry jobs that throw `RetryError`
   */
  async start(conn: Connection, logger: Logger, parallel?: number, retry?: RetryConfig): Promise<void>;
  async start(connUrl: string | Connection, logger: Logger, parallel = 5, retry: RetryConfig = {}): Promise<void> {
    this.maxAttempts = retry.max_attempts ?? defaultMaxAttempts;
    this.backoff = parseBackoff(retry.backoff);

    if (typeof connUrl === "string") {
      await this.consume(await connect(connUrl), logger, parallel, connUrl);
    } else {
      await this.consume(connUrl, logger, parallel);
    }
  }

  /**
   * Tracks the health status of connection to RabbitMQ. Returns false while
   * the connection is lost
   */
  isRunning() {
    return this.connected;
  }

  /**
   * Shutdown all workers
   */
  async stop() {
    this.stopping = true;
    if (!this.connected) {
      return;
    }

    await this.channel.close();
    await this.conn.close();
    return;
  }

  private async consume(conn: Connection, logger: Logger, parallel: number, url?: string) {
    conn.on("error", err => {
      this.connected = false;
      logger.error(err);
    });

    // a confirm channel so a requeue can be acked only after the broker confirms the copy
    const channel = await conn.createConfirmChannel();
    // RabbitMQ can close a channel and keep the connection (e.g. an ack with a stale
    // delivery tag). Treat it like a lost connection: drop the connection so the
    // reconnect below rebuilds the channel and its consumers.
    channel.on("error", err => logger.error(err));
    channel.on("close", () => {
      this.connected = false;
      if (url && !this.stopping) {
        conn.close().catch(() => undefined);
      }
    });
    // mandatory publishes the broker can't route to a queue come back as returns; record
    // them so a copy that is confirmed but discarded is still treated as a failure
    channel.on("return", msg => {
      const id = msg.properties.headers?.[publishIdHeader];
      if (id) {
        this.returns.add(id);
      }
    });
    await channel.prefetch(parallel);

    for (const [job, handler] of this.commands.entries()) {
      const queue = job.split(".").join("_").toUpperCase();
      if (reservedQueue.test(queue)) {
        throw new Error(
          `command "${job}" maps to reserved queue ${queue}; rename it so it can't collide with octonet's _RETRY_<ms>/_DEAD queues`
        );
      }
      const wrapped = wrapHandler(queue, logger, handler);
      await channel.assertQueue(queue, { durable: true });
      await this.assertRetryQueues(channel, queue);

      await channel.consume(queue, async msg => {
        if (msg === null) {
          return;
        }

        // coerce the header to a non-negative integer: a stale string ("1") would concat to
        // "11" and a negative value would pick a _RETRY_undefined queue
        const previous = Number(msg.properties.headers?.[attemptHeader]);
        const attempt = (Number.isInteger(previous) && previous >= 0 ? previous : 0) + 1;
        try {
          await wrapped(msg, { attempt, max_attempts: this.maxAttempts });
          settle(() => channel.ack(msg), logger, queue);
        } catch (err) {
          if (!(err instanceof RetryError)) {
            // normal errors drop the job
            settle(() => channel.ack(msg), logger, queue);
            return;
          }

          try {
            // copy to a retry/dead queue and ack the original only once the broker
            // confirms the copy, so a failed publish can never silently lose the job
            await this.requeue(channel, queue, msg, attempt, logger);
            settle(() => channel.ack(msg), logger, queue);
          } catch (pubErr) {
            // the copy still can't be placed after recovery attempts. Leave the delivery unacked
            // instead of nack(requeue): that would re-run the handler immediately with the same
            // attempt, looping forever. RabbitMQ redelivers unacked messages when consumers rebuild.
            logger.error(pubErr, {
              queue,
              attempt,
              message: "could not requeue job after retries; left unacked for redelivery on reconnect"
            });
          }
        }
      });
    }

    this.conn = conn;
    this.channel = channel;
    this.connected = true;

    conn.on("close", () => {
      this.connected = false;
      if (url && !this.stopping) {
        this.reconnect(url, logger, parallel);
      }
    });
  }

  private reconnect(url: string, logger: Logger, parallel: number) {
    setTimeout(async () => {
      if (this.stopping) {
        return;
      }

      let conn: Connection | undefined;
      try {
        conn = await connect(url);
        await this.consume(conn, logger, parallel, url);
        // stop() ran while we were connecting
        if (this.stopping) {
          this.connected = false;
          await conn.close();
          return;
        }

        logger.log("reconnected the workers to rabbitmq");
      } catch (err) {
        logger.error(err);
        conn?.close().catch(() => undefined);
        this.reconnect(url, logger, parallel);
      }
    }, reconnectDelay);
  }

  /**
   * Create the delay queues that send jobs back to `queue` once they expire, and
   * the dead queue for jobs that run out of attempts.
   */
  private async assertRetryQueues(channel: ConfirmChannel, queue: string) {
    for (const delay of new Set(this.backoff)) {
      await channel.assertQueue(retryQueue(queue, delay), {
        durable: true,
        messageTtl: delay,
        deadLetterExchange: "",
        deadLetterRoutingKey: queue
      });
    }

    await channel.assertQueue(deadQueue(queue), { durable: true });
  }

  private async requeue(channel: ConfirmChannel, queue: string, msg: ConsumeMessage, attempt: number, logger: Logger) {
    let target: string;
    // a non-positive max_attempts means "unlimited", so never give up on the job
    if (this.maxAttempts > 0 && attempt >= this.maxAttempts) {
      target = deadQueue(queue);
      logger.error(new Error("retries exhausted, moving job to dead queue"), { queue, attempt });
    } else if (this.backoff.length === 0) {
      target = queue;
    } else {
      target = retryQueue(queue, this.backoff[Math.min(attempt, this.backoff.length) - 1]);
    }

    const headers = { ...msg.properties.headers, [attemptHeader]: attempt };
    for (let i = 0; ; i++) {
      try {
        await this.publish(channel, target, msg.content, headers);
        return;
      } catch (err) {
        if (i >= 2) {
          throw err;
        }

        // the target may have been deleted at runtime (the publish comes back as unroutable);
        // re-create the queues and retry the copy after a short delay, rather than redelivering
        // the original, which would re-run the handler with the same attempt in a tight loop
        await this.assertRetryQueues(channel, queue);
        await channel.assertQueue(queue, { durable: true });
        await sleep(100 * (i + 1));
      }
    }
  }

  /**
   * Publish to `target` on `channel` and wait for the broker to confirm it, so the caller
   * can safely ack the original only after the copy is durably accepted. Publishing is
   * `mandatory`: if the target queue is gone the broker returns the message instead of
   * silently dropping it, and a return for this publish is treated as a failure even though
   * the confirm still fires.
   */
  private publish(
    channel: ConfirmChannel,
    target: string,
    content: Buffer,
    headers: Record<string, unknown>
  ): Promise<void> {
    const id = `${++this.publishSeq}`;
    const withId = { ...headers, [publishIdHeader]: id };
    return new Promise((resolve, reject) => {
      channel.sendToQueue(target, content, { headers: withId, persistent: true, mandatory: true }, err => {
        if (err) {
          this.returns.delete(id);
          reject(err);
        } else if (this.returns.delete(id)) {
          reject(new Error(`job copy to ${target} was unroutable`));
        } else {
          resolve();
        }
      });
    });
  }
}

/**
 * Run a channel settlement (`ack`/`nack`) that must never throw out of the async consume
 * callback. A closed channel — e.g. mid-reconnect — makes these throw; swallow it, since
 * RabbitMQ requeues a channel's unacked deliveries once the consumers are rebuilt.
 */
function settle(op: () => void, logger: Logger, queue: string) {
  try {
    op();
  } catch (err) {
    logger.error(err, { queue, message: "could not settle delivery; it will be redelivered on reconnect" });
  }
}

function sleep(delay: number) {
  return new Promise(resolve => setTimeout(resolve, delay));
}

function retryQueue(queue: string, delay: number) {
  return `${queue}_RETRY_${delay}`;
}

function deadQueue(queue: string) {
  return `${queue}_DEAD`;
}

/**
 * Parse `ms`-format backoff delays into milliseconds, falling back to the default when
 * none are given and rejecting values that don't parse to a positive number.
 */
function parseBackoff(input?: string[]): number[] {
  const source = input && input.length > 0 ? input : defaultBackoff;
  return source.map(t => {
    const delay = ms(t);
    if (!Number.isFinite(delay) || delay <= 0) {
      throw new Error(`invalid backoff delay: ${t}`);
    }

    return delay;
  });
}

function wrapHandler(queue: string, logger: Logger, handler: Function) {
  const childLogger = logger.child({ queue });

  return async function (msg: ConsumeMessage, info: DeliveryInfo) {
    const data = JSON.parse(msg.content.toString(), dateReviver);
    childLogger.log({ data });
    try {
      await handler(data, info);
    } catch (err) {
      childLogger.error(err, { data });
      throw err;
    }
  };
}
