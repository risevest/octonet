import { Container } from "inversify";
import ms from "ms";
import {
  JSONCodec,
  JetStreamClient,
  JetStreamManager,
  JetStreamPullSubscription,
  JsMsg,
  MsgHdrs,
  NatsConnection,
  StorageType,
  consumerOpts,
  headers
} from "nats";

import { Logger } from "../../logging/logger";
import { RetryError } from "../../retry";
import { dateReviver } from "../../strings";
import { groupDecorator, handlerDecorator, parseHandlers } from "../decorators";
import { DeliveryInfo, collapse } from "../handlers";

export const groupKey = Symbol.for("nats.streams");
export const handlerKey = Symbol.for("nats.streams.subscribers");

const defaultMaxDeliver = 5;
const defaultBackoff = ["10s", "1m", "5m", "15m"];

/**
 * Create a stream for all subscriptions starting with `tag`
 * @param tag the name of the stream. It must not contain anything other than a-z.
 * @param middleware optional list of middleware to run on all subscribers
 */
export const stream = groupDecorator(groupKey);
/**
 * Subscribe to an event or wildcard event under a given stream
 * @param tag the subscription topic. Not that this will be prefixed by `$stream.`
 * @param middleware middleware to run on the subscriber. Not that stream middleware are run
 * first
 */
export const subscribe = handlerDecorator(handlerKey);
/**
 * Configuration for a nats subscriber
 */
export interface NatsConfig {
  /**
   * namespace of all subscriptions in this application
   */
  namespace: string;
  /**
   * maximum number of messages this subscription should request for. Change this
   * based on how fast your subscriber can deal with messages
   */
  batch_size: number;
  /**
   * timeout before retrying the message in `ms` format(e.g. 1m, 2h)
   */
  timeout: string;
  /**
   * maximum number of times a message is delivered before it is given up on.
   * Defaults to 5
   */
  max_deliver?: number;
  /**
   * delays in `ms` format before each redelivery of a message whose handler threw
   * `RetryError`. The last delay is reused once the list runs out. Defaults to
   * ["10s", "1m", "5m", "15m"]
   */
  backoff?: string[];
}

export class Consumers {
  private streams: Set<string> = new Set();
  private subsribers: Map<string, Function> = new Map();

  constructor(container: Container) {
    const handlers = parseHandlers(container, groupKey, handlerKey);
    handlers.forEach(({ handler_tag, group_tag, handler, group_middleware, handler_middleware }) => {
      const middleware = [...group_middleware, ...handler_middleware];
      this.streams.add(group_tag);
      this.subsribers.set(`${group_tag}.${handler_tag}`, collapse(handler, middleware));
    });
  }

  /**
   * Create subscriptions for the handlers that have been setup.
   * @param nats the nats connection to link with
   * @param cfg configuration for the subscribers
   */
  async start(nats: NatsConnection, logger: Logger, cfg: NatsConfig) {
    const manager = await nats.jetstreamManager();
    const client = nats.jetstream();
    for (const stream of this.streams) {
      const info = await manager.streams.info(stream);
      await ensureDeadStream(manager, stream, info.config.storage, info.config.num_replicas);
    }

    const ackWait = ms(cfg.timeout);
    const maxDeliver = cfg.max_deliver ?? defaultMaxDeliver;
    const backoff = parseBackoff(cfg.backoff);

    for (const [topic, handler] of this.subsribers.entries()) {
      const [stream] = topic.split(".");
      const durable = durableName(stream, cfg.namespace, topic);
      const opts = consumerOpts();
      opts.ackExplicit();
      opts.ackWait(ackWait);
      // a non-positive max_deliver means "unlimited"; leave the server default (-1) in place
      if (maxDeliver > 0) {
        opts.maxDeliver(maxDeliver);
      }
      opts.manualAck();
      opts.deliverNew();
      opts.replayInstantly();
      opts.sample(100);
      opts.filterSubject(topic);
      opts.durable(durable);

      // existing durables are attached to as they are: we never rewrite a running
      // consumer's limits, so upgrading octonet doesn't silently change its retry behaviour
      const sub = await client.pullSubscribe(topic, opts);
      // an existing durable keeps its own max_deliver, which may differ from the config;
      // gate and report on the limit that actually applies so we dead-letter on the real
      // last delivery instead of waiting for a redelivery the server will never make
      const limit = await effectiveLimit(manager, stream, durable, maxDeliver);
      const done = pullSmart(cfg.batch_size, sub);
      const retry = { max_deliver: limit, backoff };
      const deadLetter = deadLetterFor(client, stream);
      runSub(sub, wrapHandler(topic, logger, handler, limit), done, retry, logger.child({ topic }), deadLetter);

      // first pull 😁
      sub.pull({ batch: cfg.batch_size });
    }
  }
}

export function durableName(stream: string, namespace: string, topic: string) {
  const invalidChars = { ".": "_", "*": "opts", ">": "spread" };
  const safeTopic = topic.replace(/[\.\*\>]/g, c => invalidChars[c]);
  return `${stream}_${namespace}_${safeTopic}`;
}

interface RetryPolicy {
  max_deliver: number;
  backoff: number[];
}

/**
 * Parse `ms`-format backoff delays into milliseconds, falling back to the default
 * when none are given and rejecting values that don't parse to a positive number.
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

function deadStreamName(stream: string) {
  return `${stream}_dead`;
}

/**
 * Ensure the dead-letter stream for `stream` exists, created with the same storage so it
 * survives the same way. Exhausted messages go here rather than back into the source
 * stream, so no subscriber — not even a `>` or `*.*` wildcard — can pick one up and
 * reprocess it into an endless loop.
 */
async function ensureDeadStream(manager: JetStreamManager, stream: string, storage: StorageType, numReplicas: number) {
  const name = deadStreamName(stream);
  try {
    await manager.streams.info(name);
  } catch (err) {
    if (err.code === "404") {
      // match the source stream's replica count so dead-lettering doesn't move replicated work
      // into a less durable, single-replica stream
      await manager.streams.add({ name, subjects: [`${name}.>`], storage, num_replicas: numReplicas });
      return;
    }

    throw err;
  }
}

/**
 * Build the dead-letter publisher for a stream. An exhausted message is republished to
 * `<stream>_dead.<original subject>` on the dedicated dead-letter stream, keeping its real
 * subject and headers so the original routing can be recovered on replay, mirroring AMQP's
 * `<QUEUE>_DEAD`.
 */
function deadLetterFor(client: JetStreamClient, stream: string) {
  const deadStream = deadStreamName(stream);
  return (event: JsMsg) =>
    client.publish(`${deadStream}.${event.subject}`, event.data, { headers: forwardableHeaders(event.headers) });
}

/**
 * Copy a message's application headers for the dead-letter publish, dropping every `Nats-*`
 * header. Those are protocol control headers — publish preconditions like `Nats-Expected-Stream`
 * and `Nats-Expected-Last-Sequence`, dedup ids, rollups — and replaying them onto the
 * dead-letter publish would make the server reject it.
 */
function forwardableHeaders(src?: MsgHdrs): MsgHdrs | undefined {
  if (!src) {
    return undefined;
  }

  const copy = headers();
  let any = false;
  for (const [key, values] of src) {
    if (/^nats-/i.test(key)) {
      continue;
    }

    for (const value of values) {
      copy.append(key, value);
      any = true;
    }
  }

  return any ? copy : undefined;
}

/**
 * The number of deliveries that will actually happen, used both for the give-up gate and the
 * `max_attempts` handlers see. This is the durable's own `max_deliver` — the value we set when we
 * created it, or the preserved value of a pre-existing durable (which we never rewrite) — so the
 * gate matches the server's real delivery budget. `configured` is only a fallback if the lookup
 * fails.
 */
async function effectiveLimit(manager: JetStreamManager, stream: string, durable: string, configured: number) {
  try {
    const { config } = await manager.consumers.info(stream, durable);
    // the durable's own server-side limit is the real delivery budget: the value we set on a
    // durable we just created, or the preserved value of one that already existed — including an
    // unlimited (-1) durable, which we never silently cap. Gating on it means we dead-letter on
    // the actual last delivery and never wait for one the server won't make.
    return config.max_deliver;
  } catch (err) {
    return configured;
  }
}

async function runSub(
  sub: JetStreamPullSubscription,
  handler: Function,
  done: Function,
  retry: RetryPolicy,
  logger: Logger,
  deadLetter: (event: JsMsg) => Promise<unknown>
) {
  for await (const event of sub) {
    const attempt = event.info.redeliveryCount;
    try {
      await handler(event);
      event.ack();
    } catch (err) {
      if (!(err instanceof RetryError)) {
        event.ack();
      } else if (retry.max_deliver <= 0 || attempt < retry.max_deliver) {
        event.nak(retryDelay(retry.backoff, attempt));
      } else {
        await giveUp(event, deadLetter, logger);
      }
    } finally {
      done();
    }
  }
}

/**
 * Move an exhausted message to its dead-letter stream, then terminate it so the server stops
 * redelivering. The dead-letter publish is retried (the delivery budget is already spent, so a
 * `nak` here would never trigger another delivery); the message is terminated only once that
 * publish is confirmed. If every attempt fails it is left untouched in the source stream —
 * still recoverable by resetting the consumer — rather than terminated and lost.
 */
async function giveUp(event: JsMsg, deadLetter: (event: JsMsg) => Promise<unknown>, logger: Logger) {
  try {
    await publishDeadLetter(event, deadLetter);
  } catch (err) {
    logger.error(err, {
      subject: event.subject,
      message: "could not move exhausted message to its dead-letter stream; left in the source stream for recovery"
    });
    return;
  }

  logger.error(new Error("retries exhausted, giving up"), {
    subject: event.subject,
    attempt: event.info.redeliveryCount
  });
  event.term();
}

async function publishDeadLetter(event: JsMsg, deadLetter: (event: JsMsg) => Promise<unknown>, tries = 3) {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      await deadLetter(event);
      return;
    } catch (err) {
      lastErr = err;
      await sleep(100 * (i + 1));
    }
  }

  throw lastErr;
}

function sleep(delay: number) {
  return new Promise(resolve => setTimeout(resolve, delay));
}

function retryDelay(backoff: number[], attempt: number) {
  if (backoff.length === 0) {
    return undefined;
  }

  return backoff[Math.min(attempt, backoff.length) - 1];
}

function pullSmart(batch: number, sub: JetStreamPullSubscription) {
  let count = 0;
  return () => {
    count++;
    if (count === batch) {
      count = 0;
      sub.pull({ batch }); // do this asynchronously so it doesn't interfere with sub
    }
  };
}

function wrapHandler(topic: string, logger: Logger, handler: Function, maxDeliver: number) {
  const childLogger = logger.child({ topic });
  const codec = JSONCodec(dateReviver);

  return async function (msg: JsMsg) {
    const data = codec.decode(msg.data);
    childLogger.log({ data, subject: msg.subject });
    try {
      const info: DeliveryInfo = { attempt: msg.info.redeliveryCount, max_attempts: maxDeliver };
      await handler(data, info);
    } catch (err) {
      childLogger.error(err, { data, subject: msg.subject });
      throw err;
    }
  };
}
