import { BoatThreadVmError, type BoatTemplate } from "@t3tools/contracts/boat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/** The stopped VM on Boat that every thread VM is a fork of. */
export class BoatTemplateVm extends Context.Service<
  BoatTemplateVm,
  {
    /** The current state, then each change. */
    readonly changes: Stream.Stream<BoatTemplate>;
    /** Starts to build the template, or to replace an outdated one. Joins a build that runs. */
    readonly setUp: Effect.Effect<void>;
    /** Asks Boat for the template that this server's version can fork. */
    readonly find: Effect.Effect<{ readonly sandboxId: string }, BoatThreadVmError>;
  }
>()("t3/boat/BoatTemplateVm") {}

export const layer = Layer.succeed(
  BoatTemplateVm,
  BoatTemplateVm.of({
    changes: Stream.concat(Stream.make<[BoatTemplate]>({ status: "missing" }), Stream.never),
    setUp: Effect.void,
    find: Effect.fail(new BoatThreadVmError({ failure: { reason: "template-missing" } })),
  }),
);
