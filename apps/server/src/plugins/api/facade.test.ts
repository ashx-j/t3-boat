import { assert, expect, it } from "@effect/vitest";
import { PluginError, PluginId } from "@t3tools/contracts/plugins";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  isServing,
  makePluginActivation,
  markStarted,
  notServing,
  type PluginPublication,
  whenStarted,
} from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import { makeFacadeContext, pluginCodeScope, runPluginCode } from "./facade.ts";

const pluginId = PluginId.make("example");
const setup = Effect.gen(function* () {
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const failures: Array<unknown> = [];
  const facade = makeFacadeContext({
    pluginId,
    activation,
    context: yield* Effect.context<never>(),
    onFailure: (error) => failures.push(error),
  });
  return { activation, facade, failures };
});

it.effect("only offers registrations after startup and until stop", () =>
  Effect.gen(function* () {
    const { activation, facade } = yield* setup;
    const registrations = new Set<string>();
    const register = (name: string) =>
      whenStarted(activation, () => {
        registrations.add(name);
        facade.onStop(() => registrations.delete(name));
      });
    const read = () => (isServing(activation) ? Promise.resolve([...registrations]) : notServing());

    register("early");
    assert.isEmpty(registrations);
    yield* Effect.promise(() => expect(read()).rejects.toThrow("not running"));
    markStarted(activation);
    register("late");
    assert.deepStrictEqual(yield* Effect.promise(read), ["early", "late"]);
    activation.controller.abort();
    register("stale");
    assert.isEmpty(registrations);
    assert.throws(facade.assertActive);
    yield* Effect.promise(() => expect(read()).rejects.toThrow("not running"));
  }),
);

it.effect("keeps plugin callbacks in their activation and server work outside it", () =>
  Effect.gen(function* () {
    const { activation, facade } = yield* setup;
    const origin = yield* runPluginCode(facade, async () => {
      const sender = await facade.call(
        Effect.gen(function* () {
          assert.isUndefined(pluginCodeScope.getStore());
          return yield* PluginHooks.PluginSendOrigin;
        }),
      );
      const stream = Stream.fromEffect(Effect.sync(() => pluginCodeScope.getStore()));
      for await (const owner of facade.iterate(stream)) assert.isUndefined(owner);
      assert.strictEqual(pluginCodeScope.getStore()?.activation, activation);
      return sender;
    });
    assert.strictEqual(origin, pluginId);
    assert.isUndefined(pluginCodeScope.getStore());
  }),
);

it.effect.each(["stop", "cancel"] as const)(
  "closes idle subscriptions and drops buffered values on %s",
  (reason) => {
    const cancel = new AbortController();
    return Effect.gen(function* () {
      const { activation, facade } = yield* setup;
      const closed = yield* Deferred.make<void>();
      const stream = Stream.make(1, 2).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
      const iterator = facade.iterate(stream, cancel.signal)[Symbol.asyncIterator]();
      const first = yield* Effect.promise(() => iterator.next());
      assert.strictEqual(first.value, 1);
      if (reason === "stop") activation.controller.abort();
      else cancel.abort();
      yield* Deferred.await(closed);
      assert.isTrue((yield* Effect.promise(() => iterator.next())).done);
    });
  },
);

it.effect.each(["stop", "deadline"] as const)(
  "aborts a hung callback at %s without waiting for it",
  (reason) =>
    Effect.gen(function* () {
      const { activation, facade } = yield* setup;
      const started = Promise.withResolvers<AbortSignal>();
      const fiber = yield* runPluginCode(
        facade,
        (signal) => {
          started.resolve(signal);
          return new Promise<never>(() => {});
        },
        { deadline: Duration.seconds(2) },
      ).pipe(Effect.flip, Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      if (reason === "stop") activation.controller.abort();
      else yield* TestClock.adjust("2 seconds");
      const error = yield* Fiber.join(fiber);
      assert.strictEqual(
        error._tag,
        reason === "stop" ? "PluginStoppedError" : "PluginCodeTimeoutError",
      );
      assert.isTrue(signal.aborted);
    }),
);

it.effect("skips a callback stopped before its scheduled invocation", () =>
  Effect.gen(function* () {
    const { activation, facade } = yield* setup;
    let called = false;
    const drained = Promise.withResolvers<void>();
    queueMicrotask(() => {
      activation.controller.abort();
      queueMicrotask(drained.resolve);
    });
    const error = yield* runPluginCode(facade, () => {
      called = true;
    }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "PluginStoppedError");
    yield* Effect.promise(() => drained.promise);
    assert.isFalse(called);
  }),
);

it.effect("discards a synchronous answer that beats an overdue timeout to the event loop", () =>
  Effect.gen(function* () {
    const { facade } = yield* setup;
    const clock = yield* Clock.Clock;
    let now = 0n;
    const started = Promise.withResolvers<AbortSignal>();
    const fiber = yield* runPluginCode(
      facade,
      (signal) => {
        now = 3_000_000_000n;
        started.resolve(signal);
        return "too late";
      },
      { deadline: Duration.seconds(2) },
    ).pipe(
      Effect.provideService(Clock.Clock, { ...clock, monotonicTimeNanosUnsafe: () => now }),
      Effect.flip,
      Effect.forkChild,
    );
    const signal = yield* Effect.promise(() => started.promise);
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual((yield* Fiber.join(fiber))._tag, "PluginCodeTimeoutError");
    assert.isTrue(signal.aborted);
  }),
);

it.effect("reports thrown callbacks but skips stopped ones and still permits cleanup", () =>
  Effect.gen(function* () {
    const { activation, facade, failures } = yield* setup;
    const fail = () => {
      throw new Error("broken hook");
    };
    assert.isUndefined(yield* facade.runOrSkip(fail));
    activation.controller.abort();
    assert.isUndefined(yield* facade.runOrSkip(fail));
    assert.lengthOf(failures, 1);
    expect(failures[0]).toMatchObject({ _tag: "PluginCodeError", message: "broken hook" });
    const saved = yield* runPluginCode(facade, () => facade.call(Effect.succeed("saved")), {
      afterStop: true,
    });
    assert.strictEqual(saved, "saved");
  }),
);

it.effect("keeps failed calls safe to ignore while preserving errors for awaiting plugins", () =>
  Effect.gen(function* () {
    const { activation, facade } = yield* setup;
    const unobserved: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => process.off("unhandledRejection", onUnhandled)),
    );

    const failed = facade.call(Effect.fail(new PluginError({ pluginId, message: "missing" })));
    activation.controller.abort();
    activation.ended.abort();
    const late = facade.call(Effect.void);
    yield* Effect.promise(async () => {
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Node reports unhandled rejections between macrotasks.
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepStrictEqual(unobserved, []);
      await expect(failed).rejects.toMatchObject({
        pluginId,
        code: "PluginError",
        message: "missing",
      });
      await expect(late).rejects.toMatchObject({ code: "PluginDeactivated" });
    });
  }),
);
