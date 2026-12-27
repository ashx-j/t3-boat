import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";

/** T3 Code skips a run at a fixed time that is 10 minutes late, and a VM needs up to 1 to wake. */
const LOOK_INTERVAL_MS = Duration.toMillis("5 minutes");

/**
 * Wakes each VM that sleeps until a timer of its own is due. Several machines can do this at once:
 * each looks at Boat right before, and a VM that runs already is left alone.
 */
export const makeSweep = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const threadVms = yield* BoatThreadVms.BoatThreadVms;
  const scope = yield* Scope.Scope;
  let lookAt = 0;
  const tries = new Map<
    EnvironmentId,
    { readonly wakesAt: string; readonly count: number; readonly againAt: number }
  >();

  return Effect.fn("BoatThreadVmTimers.sweep")(function* () {
    const now = yield* Clock.currentTimeMillis;
    // The clock can have been set back since.
    if (now < lookAt && lookAt - now <= LOOK_INTERVAL_MS) return;
    lookAt = now + LOOK_INTERVAL_MS;
    if (!(yield* settings.getSettings).boat.apiKey) return;
    const answer = yield* Effect.option(threadVms.read);
    // The Cloud page says why Boat cannot be asked.
    if (Option.isNone(answer)) return;
    const vms = answer.value;
    for (const { environmentId, power, wakesAt } of vms) {
      if (power !== "asleep" || wakesAt === null) continue;
      const dueAt = Date.parse(wakesAt);
      if (dueAt > now) {
        lookAt = Math.min(lookAt, dueAt);
        continue;
      }
      // A VM that a timer woke writes a new label when it stops itself. One that ends otherwise
      // keeps this one, and must not be woken for it all day.
      const last = tries.get(environmentId);
      const count = last?.wakesAt === wakesAt ? last.count : 0;
      if (last !== undefined && count > 0 && now < last.againAt) continue;
      tries.set(environmentId, {
        wakesAt,
        count: count + 1,
        againAt: now + LOOK_INTERVAL_MS * 2 ** count,
      });
      yield* Effect.logInfo("Waking a cloud VM for its timer", { environmentId, wakesAt });
      yield* threadVms.wake({ environmentId }).pipe(
        Effect.catch(({ failure }) =>
          Effect.logWarning("Could not wake a cloud VM for its timer", {
            environmentId,
            reason: failure.reason,
          }),
        ),
        Effect.forkIn(scope),
      );
    }
    const ids = new Set(vms.map(({ environmentId }) => environmentId));
    for (const id of tries.keys()) if (!ids.has(id)) tries.delete(id);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("boat-thread-vm-timers", sweep());
  }),
);
