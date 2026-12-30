import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeScheduleApi } from "./schedule.ts";

const setup = Effect.gen(function* () {
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  yield* Effect.addFinalizer(() => Effect.sync(() => activation.controller.abort()));
  const failures: Array<unknown> = [];
  const facade = makeFacadeContext({
    pluginId: PluginId.make("example"),
    activation,
    context: yield* Effect.context<never>(),
    onFailure: (error) => failures.push(error),
  });
  return { schedule: makeScheduleApi(facade), activation, failures };
});

it.effect("waits a full interval after a slow handler fails and stops on cancellation", () =>
  Effect.gen(function* () {
    const { schedule, failures } = yield* setup;
    const first = Promise.withResolvers<void>();
    let runs = 0;
    const cancel = schedule.every(1000, () => {
      runs++;
      if (runs === 1) return first.promise;
    });
    yield* TestClock.adjust(999);
    assert.strictEqual(runs, 0);
    yield* TestClock.adjust(3501);
    assert.strictEqual(runs, 1);
    first.reject(new Error("failed run"));
    yield* TestClock.adjust(999);
    assert.lengthOf(failures, 1);
    assert.strictEqual(runs, 1);
    yield* TestClock.adjust(1);
    assert.strictEqual(runs, 2);
    cancel();
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(runs, 2);
  }),
);

it.effect("uses server-local weekdays and stops timers before plugin cleanup", () =>
  Effect.gen(function* () {
    const { schedule, activation } = yield* setup;
    const now = DateTime.makeZonedUnsafe(
      { year: 2026, month: 7, day: 1, hour: 9, minute: 28, second: 30, millisecond: 0 },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    );
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const runs: Array<string> = [];
    const record = (name: string) => () => {
      runs.push(name);
    };
    schedule.at({ time: "09:30", weekdays: [3] }, record("Wednesday"));
    schedule.at({ time: "09:30", weekdays: [4] }, record("Thursday"));
    schedule.at({ time: "09:31" }, record("daily"));
    yield* TestClock.adjust("89 seconds");
    assert.isEmpty(runs);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(runs, ["Wednesday"]);
    activation.controller.abort();
    yield* TestClock.adjust("2 minutes");
    assert.deepStrictEqual(runs, ["Wednesday"]);
    assert.throws(() => schedule.every(1000, record("late")), "ended");
  }),
);

it.effect("moves a pending daily callback when the server changes time zones", () =>
  Effect.gen(function* () {
    vi.stubEnv("TZ", "Asia/Shanghai");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    yield* TestClock.setTime(Date.parse("2026-07-01T01:29:00Z"));
    const { schedule } = yield* setup;
    let runs = 0;
    schedule.at({ time: "09:30" }, () => {
      runs++;
    });
    yield* TestClock.adjust("30 seconds");
    vi.stubEnv("TZ", "Asia/Bangkok");
    yield* TestClock.adjust("30 seconds");
    assert.strictEqual(runs, 0);
    yield* TestClock.adjust("1 hour");
    assert.strictEqual(runs, 1);
  }),
);

it.effect("rejects unsafe intervals and invalid local times and weekdays at registration", () =>
  Effect.gen(function* () {
    const { schedule } = yield* setup;
    const handler = () => undefined;
    assert.throws(() => schedule.every(999, handler), RangeError);
    assert.throws(() => schedule.every(NaN, handler), RangeError);
    assert.throws(() => schedule.at({ time: "25:00" }, handler), RangeError);
    assert.throws(() => schedule.at({ time: "09:30", weekdays: [7] }, handler), RangeError);
  }),
);
