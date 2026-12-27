import {
  BoatDeleteThreadError,
  BoatThreadCopyError,
  type BoatDeleteThreadInput,
  type BoatDeleteThreadResult,
} from "@t3tools/contracts/boat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";

/** Deletes the thread that a cloud VM was made for, and with it all that this server has of the VM. */
export class BoatThreadDeletes extends Context.Service<
  BoatThreadDeletes,
  {
    /** Deletes the VM too. It stays when T3 Code may not, or is not sure that it is this thread's. */
    readonly remove: (
      input: BoatDeleteThreadInput,
    ) => Effect.Effect<BoatDeleteThreadResult, BoatDeleteThreadError>;
    /** Leaves the VM alone, for a thread that another server deletes. */
    readonly forget: (input: BoatDeleteThreadInput) => Effect.Effect<void, BoatThreadCopyError>;
  }
>()("t3/boat/BoatThreadDeletes") {}

const notSaved = (cause: unknown) =>
  new BoatDeleteThreadError({ failure: { reason: "not-saved" }, cause });

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const sends = yield* BoatThreadSends.BoatThreadSends;
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const links = yield* PeerLinks.PeerLinks;
  const scope = yield* Scope.Scope;

  /** The VM can start others, and after a delete there its copy is of another thread. */
  const isOfAnotherThread = Effect.fnUntraced(function* ({
    environmentId,
    threadId,
  }: BoatDeleteThreadInput) {
    const owner = (yield* sends.threadOf(environmentId)) ?? (yield* copies.threadOf(environmentId));
    return owner !== null && owner !== threadId;
  });

  const dropAll = Effect.fn("BoatThreadDeletes.dropAll")(function* <E>(
    input: BoatDeleteThreadInput,
    removeVm: Effect.Effect<{ readonly isVmDeleted: boolean }, E>,
  ) {
    const { environmentId } = input;
    // A VM can claim the id of any machine that this server is linked to.
    const isLinkToVm = yield* copies.answersFor(environmentId);
    yield* sends.end(input, removeVm);
    yield* copies.remove(input);
    if (isLinkToVm) {
      // It also asks the VM to end the session, which can take a while and mostly fails.
      yield* links.unlink(environmentId).pipe(Effect.ignore({ log: true }), Effect.forkIn(scope));
    }
    // The records end with Boat's next list.
    yield* Effect.forkIn(Effect.ignore(vms.read), scope);
  });

  /** Half a delete would leave a thread that starts its VM again, so it goes on without its caller. */
  const toTheEnd = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.forkIn(Effect.uninterruptible(effect), scope), Fiber.join);

  return BoatThreadDeletes.of({
    remove: Effect.fn("BoatThreadDeletes.remove")(function* (input) {
      if (yield* isOfAnotherThread(input)) {
        return yield* new BoatDeleteThreadError({ failure: { reason: "other-thread" } });
      }
      let result: BoatDeleteThreadResult = { vm: "not-found", keptBecause: null };
      const removeVm = vms.remove(input.environmentId).pipe(
        Effect.map((removed) => {
          result = removed;
          return { isVmDeleted: removed.vm !== "kept" };
        }),
      );
      yield* dropAll(input, removeVm).pipe(
        Effect.catchTags({
          BoatThreadSendError: (cause) => Effect.fail(notSaved(cause)),
          BoatThreadCopyError: (cause) => Effect.fail(notSaved(cause)),
        }),
        toTheEnd,
      );
      return result;
    }),
    forget: Effect.fn("BoatThreadDeletes.forget")(function* (input) {
      if (yield* isOfAnotherThread(input)) return;
      const forgetVm = Effect.as(vms.forget(input.environmentId), { isVmDeleted: false });
      yield* dropAll(input, forgetVm).pipe(
        Effect.catchTags({
          BoatThreadSendError: (cause) =>
            Effect.fail(new BoatThreadCopyError({ environmentId: input.environmentId, cause })),
        }),
        toTheEnd,
      );
    }),
  });
});

export const layer = Layer.effect(BoatThreadDeletes, make);
