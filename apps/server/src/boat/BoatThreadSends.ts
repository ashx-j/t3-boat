import {
  BoatThreadSendError,
  type BoatCloudState,
  type BoatDiscardSendInput,
  type BoatDiscardSendResult,
  type BoatRetrySendInput,
  type BoatSendThreadInput,
} from "@t3tools/contracts/boat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as BoatThreadVms from "./BoatThreadVms.ts";

/** Keeps the first message of a cloud thread on this server's disk until the thread's VM has it. */
export class BoatThreadSends extends Context.Service<
  BoatThreadSends,
  {
    /** The VMs and the sends together, so a client never sees one without the other. */
    readonly changes: Stream.Stream<Pick<BoatCloudState, "threadVms" | "sends">>;
    /** Returns once everything is on disk. The rest goes on without the caller. */
    readonly send: (input: BoatSendThreadInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly retry: (input: BoatRetrySendInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly discard: (
      input: BoatDiscardSendInput,
    ) => Effect.Effect<BoatDiscardSendResult, BoatThreadSendError>;
  }
>()("t3/boat/BoatThreadSends") {}

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const notBuilt = Effect.fail(new BoatThreadSendError({ failure: { reason: "not-saved" } }));
  return BoatThreadSends.of({
    changes: vms.changes.pipe(Stream.map((threadVms) => ({ threadVms, sends: [] }))),
    send: Effect.fn("BoatThreadSends.send")(() => notBuilt),
    retry: Effect.fn("BoatThreadSends.retry")(() => notBuilt),
    discard: Effect.fn("BoatThreadSends.discard")(() => notBuilt),
  });
});

export const layer = Layer.effect(BoatThreadSends, make);
