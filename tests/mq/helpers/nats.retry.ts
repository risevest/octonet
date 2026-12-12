import sinon from "sinon";

import { DeliveryInfo, RetryError, stream, subscribe } from "../../../src";

export const work = sinon.spy();

export interface Work {
  id: string;
  retry: boolean;
}

@stream("retries")
export class RetryConsumer {
  @subscribe("work")
  work(data: Work, info: DeliveryInfo) {
    work(data, info);
    if (data.retry) {
      throw new RetryError();
    }
  }

  // only registered so an existing durable exists to attach to; never published to
  @subscribe("preserve")
  preserve(_data: Work) {}

  // attaches to a durable pre-created with a lower max_deliver than the configured one
  @subscribe("capped")
  capped(data: Work, info: DeliveryInfo) {
    work(data, info);
    if (data.retry) {
      throw new RetryError();
    }
  }
}
