import {
  BoatThreadVmError,
  type BoatPairThreadVmInput,
  type BoatPairThreadVmResult,
  type BoatStartThreadVmInput,
  type BoatThreadVm,
} from "@t3tools/contracts/boat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/** The VMs this server starts for threads. `ThreadVm.ts` is the other side, on such a VM. */
export class BoatThreadVms extends Context.Service<
  BoatThreadVms,
  {
    /** Every VM started since this server did, then again after each change. */
    readonly changes: Stream.Stream<ReadonlyArray<BoatThreadVm>>;
    /** Returns at once; `changes` has the progress and a failure. A repeated call joins the first. */
    readonly start: (input: BoatStartThreadVmInput) => Effect.Effect<void>;
    /** Creates a new one-time code on the VM, which may have been started by another server. */
    readonly pair: (
      input: BoatPairThreadVmInput,
    ) => Effect.Effect<BoatPairThreadVmResult, BoatThreadVmError>;
  }
>()("t3/boat/BoatThreadVms") {}

export const layer = Layer.succeed(
  BoatThreadVms,
  BoatThreadVms.of({
    changes: Stream.concat(Stream.make<[ReadonlyArray<BoatThreadVm>]>([]), Stream.never),
    start: Effect.fn("BoatThreadVms.start")(() => Effect.void),
    pair: Effect.fn("BoatThreadVms.pair")(() =>
      Effect.fail(new BoatThreadVmError({ failure: { reason: "vm-failed" } })),
    ),
  }),
);
