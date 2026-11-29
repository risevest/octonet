# Publish and consume a RabbitMQ message

This example sends a receipt request through RabbitMQ and prints the order ID when the worker receives it. Use a local RabbitMQ broker and the TypeScript decorator settings in [Getting Started](../README.md#getting-started).

Install the dependencies in your TypeScript project.

```bash
yarn add @risemaxi/octonet inversify reflect-metadata
```

If you have Docker and need a local broker, start one in a separate terminal.

```bash
docker run --rm -p 127.0.0.1:5672:5672 rabbitmq:4
```

Use the same broker URL in both processes. The example sets `frameMax` explicitly because RabbitMQ 4 requires at least 8192 bytes and older amqplib versions default to 4096 bytes.

## Start the worker

Save this as `worker.ts`. Import or declare your decorated classes before creating `Workers` so it can discover the handlers.

```ts
import "reflect-metadata";

import { command, defaultSerializers, Logger, worker, Workers } from "@risemaxi/octonet";
import { Container } from "inversify";

type ReceiptRequest = { orderId: string };

@worker("receipts")
class ReceiptWorker {
  @command("receipt.requested")
  printReceipt({ orderId }: ReceiptRequest): void {
    console.log("Receipt requested for order " + orderId);
  }
}

const logger = new Logger({ name: "receipt-worker", serializers: defaultSerializers() });
const workers = new Workers(new Container());

async function main(): Promise<void> {
  await workers.start("amqp://localhost:5672?frameMax=131072", logger);
  console.log("Listening for receipt requests");
  process.once("SIGINT", () => {
    workers.stop().catch(reportError);
  });
}

function reportError(error: unknown): void {
  console.error(error);
  process.exitCode = 1;
}

main().catch(reportError);
```

## Publish a message

Save this as `publish.ts`. Octonet converts dots to underscores and uppercases the `@command` value when deciding which queue to consume. Use that resulting name, `RECEIPT_REQUESTED`, when creating the publisher queue.

```ts
import { defaultSerializers, Logger, QueueFactory } from "@risemaxi/octonet";

type ReceiptRequest = { orderId: string };

const logger = new Logger({ name: "receipt-publisher", serializers: defaultSerializers() });

async function main(): Promise<void> {
  const factory = await QueueFactory.connect("amqp://localhost:5672?frameMax=131072", logger);
  try {
    const queue = await factory.queue<ReceiptRequest>("RECEIPT_REQUESTED");
    queue.push({ orderId: "order-123" });
  } finally {
    await factory.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
```

Compile the project with your TypeScript configuration. Run the compiled `worker.js` first, then run the compiled `publish.js` in another terminal. The worker prints `Receipt requested for order order-123`.

The `@worker` decorator groups related handlers. Any middleware passed to it runs before middleware on an individual `@command`. The worker acknowledges the message after the handler completes.
