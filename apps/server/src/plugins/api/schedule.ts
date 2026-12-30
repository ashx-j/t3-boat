import { ScheduledTaskSchedule } from "@t3tools/contracts/scheduledTask";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { nextScheduledRunAt, rezonedFixedTimeSlot } from "../../scheduledTasks/Schedule.ts";
import { type FacadeContext, pluginCodeScope } from "./facade.ts";

const MIN_INTERVAL_MS = 1000;
const WALL_CLOCK_CHECK_MS = 60_000;
const decodeSchedule = Schema.decodeUnknownOption(ScheduledTaskSchedule);
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

export const makeScheduleApi = (facade: FacadeContext): PluginApi["schedule"] => {
  const start = (wait: Effect.Effect<void>, handler: () => void | Promise<void>) => {
    const loop = wait.pipe(Effect.andThen(facade.runOrSkip(() => handler())), Effect.forever);
    const fiber = pluginCodeScope.exit(() =>
      Effect.runForkWith(facade.context)(loop, { signal: facade.activation.controller.signal }),
    );
    return () => fiber.interruptUnsafe();
  };
  return {
    every: (everyMs, handler) => {
      facade.assertActive();
      if (!Number.isFinite(everyMs) || everyMs < MIN_INTERVAL_MS) {
        throw new RangeError(`schedule.every needs an interval of at least ${MIN_INTERVAL_MS} ms.`);
      }
      return start(Effect.sleep(Duration.millis(everyMs)), handler);
    },
    at: (when, handler) => {
      facade.assertActive();
      const schedule = decodeSchedule({
        type: "fixed_time",
        timeOfDay: when.time,
        ...(when.weekdays === undefined ? {} : { weekdays: when.weekdays }),
      });
      if (Option.isNone(schedule)) {
        throw new RangeError(
          "schedule.at needs a time such as 09:30 and weekdays from 0 (Sunday) to 6 (Saturday).",
        );
      }
      const untilNextRun = Effect.gen(function* () {
        let now = yield* localNow;
        let next = nextScheduledRunAt(schedule.value, now);
        if (next === null) return yield* Effect.never;
        // Timers can fire early or pause during system sleep, so recheck the wall clock.
        while (true) {
          const remaining = DateTime.toEpochMillis(next) - DateTime.toEpochMillis(now);
          if (remaining <= 0) return;
          yield* Effect.sleep(Duration.millis(Math.min(remaining, WALL_CLOCK_CHECK_MS)));
          const previousZone = now.zone;
          now = yield* localNow;
          if (!Equal.equals(previousZone, now.zone)) {
            next = rezonedFixedTimeSlot(schedule.value, next, now) ?? next;
          }
        }
      });
      return start(untilNextRun, handler);
    },
  };
};
