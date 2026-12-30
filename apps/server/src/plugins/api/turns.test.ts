import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { PluginId } from "@t3tools/contracts/plugins";
import type { PluginRuntimeRequest } from "@t3tools/plugin-sdk/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { makeRun, makeThread, runEvent } from "../../../testkit/PersistenceFixtures.ts";
import { OrchestratorDomainEventStreamError } from "../../orchestration-v2/Orchestrator.ts";
import { emptyProjection } from "../../orchestration-v2/ProjectionStore.ts";
import { makePluginActivation, markStarted, type PluginPublication } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import { PluginStoragePersistenceError } from "../PluginStorage.ts";
import { makeFacadeContext } from "./facade.ts";
import type { RuntimeRequestHooks } from "./runtimeRequests.ts";
import { makeTurnsApi } from "./turns.ts";

const now = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("thread:hooks");
const thread = makeThread(threadId, now);
const projection = emptyProjection({ payload: thread, occurredAt: now });
const request: PluginRuntimeRequest = {
  threadId,
  requestId: "request:deploy",
  runId: null,
  kind: "command",
  decisions: ["accept", "decline"],
  canDeclineWithFeedback: false,
  questions: [],
};

const setup = (subscribe?: () => Stream.Stream<never, OrchestratorDomainEventStreamError>) => {
  const saved = new Map<string, Schema.Json>();
  const writes: { failNext?: () => void } = {};
  const history: Array<OrchestrationV2StoredEvent> = [];
  const update = (id: string, status: OrchestrationV2RunStatus) => {
    const sequence = history.length + 1;
    const run = makeRun(threadId, RunId.make(id), now, { status });
    history.push({
      sequence,
      commandId: null,
      event: runEvent(`event:${sequence}`, "run.updated", run),
    });
  };
  const activate = Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
    yield* Effect.addFinalizer(() => Effect.sync(() => activation.controller.abort()));
    const failures: Array<unknown> = [];
    const facade = makeFacadeContext({
      pluginId: PluginId.make("hooked"),
      activation,
      context: yield* Effect.context<never>(),
      onFailure: (error) => failures.push(error),
    });
    const runtimeHooks = new Set<Parameters<RuntimeRequestHooks["add"]>[0]>();
    const live = Promise.withResolvers<void>();
    const turns = makeTurnsApi(
      facade,
      {
        hooks,
        runtimeRequests: {
          add: (hook) => {
            runtimeHooks.add(hook);
            return () => runtimeHooks.delete(hook);
          },
        },
        storage: {
          get: (_, key) => Effect.succeed(Option.fromUndefinedOr(saved.get(key))),
          set: (pluginId, key, value) => {
            if (writes.failNext) {
              writes.failNext();
              delete writes.failNext;
              return Effect.fail(
                new PluginStoragePersistenceError({
                  pluginId,
                  operation: "set",
                  cause: new Error(),
                }),
              );
            }
            return Effect.sync(() => void saved.set(key, value));
          },
        },
        eventStore: {
          latestAgentSequence: () => Effect.succeed(history.length),
          readAgentEvents: ({ afterSequence = 0, throughSequence } = {}) =>
            Stream.fromIterable(history.slice(afterSequence, throughSequence)),
        },
        orchestrator: {
          getThreadRecords: () => Effect.succeed(projection),
          streamStoredEventsFrom: () => {
            live.resolve();
            return subscribe?.() ?? Stream.never;
          },
        },
      },
      "Hooked",
    );
    const send = (text: string) =>
      hooks.beforeDispatch(
        {
          threadId,
          messageId: MessageId.make("message:hooks"),
          text,
          createdBy: "user",
          creationSource: "web",
          attachments: [{ type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 4 }],
          model: { instanceId: thread.providerInstanceId, model: "original" },
        },
        Effect.succeed(false),
        Effect.succeed({
          projectId: thread.projectId,
          providerInstanceId: thread.providerInstanceId,
        }),
      );
    return {
      turns,
      activation,
      hooks,
      runtimeHooks,
      failures,
      send,
      caughtUp: Effect.promise(() => live.promise),
    };
  });
  const replay = Effect.gen(function* () {
    const { activation, turns, caughtUp } = yield* activate;
    markStarted(activation);
    const seen: Array<string> = [];
    turns.afterRunCompleted((run) => {
      seen.push(`${run.runId}:${run.status}`);
    });
    yield* caughtUp;
    activation.controller.abort();
    return seen;
  });
  return { activate, update, replay, saved, writes };
};

it.effect(
  "resumes each ended run in order, distinguishing retries and rollbacks from late updates",
  () =>
    Effect.gen(function* () {
      const { update, replay } = setup();
      update("old", "completed");
      assert.deepStrictEqual(yield* replay, []);
      update("a", "failed");
      update("b", "running");
      update("c", "interrupted");
      update("c", "interrupted");
      assert.deepStrictEqual(yield* replay, ["a:failed", "c:interrupted"]);
      update("a", "failed");
      update("a", "preparing");
      update("b", "cancelled");
      assert.deepStrictEqual(yield* replay, ["b:cancelled"]);
      update("a", "completed");
      update("c", "interrupted");
      update("a", "rolled_back");
      assert.deepStrictEqual(yield* replay, ["a:completed", "a:rolled_back"]);
      update("a", "rolled_back");
      assert.deepStrictEqual(yield* replay, []);
    }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("keeps the first subscription position when the initial write fails", () =>
  Effect.gen(function* () {
    const { activate, update, writes } = setup();
    update("old", "completed");
    const failed = Promise.withResolvers<void>();
    writes.failNext = failed.resolve;
    const { turns, activation, caughtUp } = yield* activate;
    markStarted(activation);
    const seen: Array<string> = [];
    turns.afterRunCompleted(({ runId }) => {
      seen.push(runId);
    });
    yield* Effect.promise(() => failed.promise);
    update("during-retry", "completed");
    yield* TestClock.adjust("1 second");
    yield* caughtUp;
    assert.deepStrictEqual(seen, ["during-retry"]);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("resumes a saved T3 cursor without dropping offline runs or repeating checkpoints", () =>
  Effect.gen(function* () {
    const { update, replay, saved } = setup();
    update("old", "completed");
    saved.set("t3.turns.afterRunCompleted.1", { sequence: 1, runIds: ["old"] });
    update("old", "completed");
    update("offline", "completed");
    assert.deepStrictEqual(yield* replay, ["offline:completed"]);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("resumes from storage when the live stream fails while the plugin stays active", () =>
  Effect.gen(function* () {
    const { activate, update } = setup(() =>
      Stream.fail(new OrchestratorDomainEventStreamError({})),
    );
    const { activation, turns, caughtUp } = yield* activate;
    markStarted(activation);
    const delivered = Promise.withResolvers<string>();
    turns.afterRunCompleted((run) => delivered.resolve(run.runId));
    yield* caughtUp;
    update("offline", "completed");
    yield* TestClock.adjust("1 second");
    assert.strictEqual(yield* Effect.promise(() => delivered.promise), "offline");
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("limits the saved history to the most recent 256 ended runs", () =>
  Effect.gen(function* () {
    const { update, replay } = setup();
    yield* replay;
    for (let i = 0; i < 257; i++) update(`run:${i}`, "completed");
    assert.lengthOf(yield* replay, 257);
    update("run:1", "completed");
    update("run:0", "completed");
    assert.deepStrictEqual(yield* replay, ["run:0:completed"]);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("moves past failed and timed out handlers but replays a run interrupted by stop", () =>
  Effect.gen(function* () {
    const { activate, update, replay } = setup();
    yield* replay;
    update("slow", "completed");
    update("broken", "failed");
    update("stopped", "completed");
    const { turns, activation, failures } = yield* activate;
    markStarted(activation);
    const slow = Promise.withResolvers<AbortSignal>();
    const stopped = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    turns.afterRunCompleted((run, { signal }) => {
      if (run.runId === "broken") throw new Error("broken handler");
      (run.runId === "slow" ? slow : stopped).resolve(signal);
      return finish.promise;
    });
    const first = yield* Effect.promise(() => slow.promise);
    yield* TestClock.adjust("60 seconds");
    const last = yield* Effect.promise(() => stopped.promise);
    assert.isTrue(first.aborted);
    assert.isFalse(last.aborted);
    assert.lengthOf(failures, 2);
    activation.controller.abort();
    finish.resolve();
    assert.isTrue(last.aborted);
    assert.deepStrictEqual(yield* replay, ["stopped:completed"]);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("applies dispatch results in order and skips thrown, invalid and overdue results", () =>
  Effect.gen(function* () {
    const { turns, hooks, activation, send, failures } = yield* setup().activate;
    turns.beforeDispatch(() => ({ appendText: "first" }));
    turns.beforeDispatch(({ attachments, model }) => {
      Object.assign(attachments[0]!, { name: "changed.txt" });
      Object.assign(model!, { model: "changed" });
      throw new Error("broken hook");
    });
    turns.beforeDispatch(() => ({ text: " " }));
    turns.beforeDispatch(() => new Promise(() => {}));
    turns.beforeDispatch(({ text, attachments, model }) => {
      assert.strictEqual(attachments[0]?.name, "notes.txt");
      assert.strictEqual(model?.model, "original");
      return { text: text.toUpperCase() };
    });
    turns.beforeDispatch(async () => ({ appendText: "last" }));
    turns.beforeDispatch(({ text }) => (text.startsWith("HALT") ? { block: " " } : undefined));
    assert.isFalse(hooks.handlesMessages());
    markStarted(activation);
    const sending = yield* send("Go").pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    assert.strictEqual(yield* Fiber.join(sending), "GO\n\nFIRST\n\nlast");
    assert.lengthOf(failures, 1);
    const halting = yield* send("halt").pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(
      yield* Fiber.join(halting),
      new PluginHooks.PluginMessageBlockedError({
        pluginName: "Hooked",
        reason: "Blocked this message.",
      }),
    );
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("cancels a runtime answer with the request and releases activation listeners", () => {
  const deadline = new AbortController();
  return Effect.gen(function* () {
    const { turns, activation, runtimeHooks } = yield* setup().activate;
    const hanging = Promise.withResolvers<AbortSignal>();
    turns.onRuntimeRequest(({ requestId }, { signal }) => {
      if (requestId === request.requestId) return { decision: "accept" };
      hanging.resolve(signal);
      return new Promise(() => {});
    });
    assert.isEmpty([...runtimeHooks]);
    markStarted(activation);
    const [hook] = runtimeHooks;
    assert.isDefined(hook);
    using added = vi.spyOn(activation.controller.signal, "addEventListener");
    using removed = vi.spyOn(activation.controller.signal, "removeEventListener");
    const assertReleased = () =>
      assert.deepStrictEqual(
        removed.mock.calls.map(([, listener]) => listener),
        added.mock.calls.map(([, listener]) => listener),
      );
    assert.deepStrictEqual(yield* Effect.promise(() => hook.answer(request, deadline.signal)), {
      decision: "accept",
    });
    assertReleased();
    const answer = hook.answer({ ...request, requestId: "other" }, deadline.signal);
    const signal = yield* Effect.promise(() => hanging.promise);
    deadline.abort();
    yield* Effect.promise(() => answer.then(String, String));
    assert.isTrue(signal.aborted);
    assertReleased();
  }).pipe(Effect.provide(PluginHooks.layer));
});

it.effect("drops dispatch changes and runtime answers arriving after deactivation", () => {
  const requestController = new AbortController();
  return Effect.gen(function* () {
    const { turns, activation, runtimeHooks, send, hooks } = yield* setup().activate;
    markStarted(activation);
    const deciding = Promise.withResolvers<AbortSignal>();
    const sending = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    turns.onRuntimeRequest(async (_, { signal }) => {
      deciding.resolve(signal);
      await finish.promise;
      return { decision: "accept" };
    });
    turns.beforeDispatch(async () => {
      sending.resolve();
      await finish.promise;
      return { text: "Too late" };
    });
    const [hook] = runtimeHooks;
    assert.isDefined(hook);
    const answer = hook.answer(request, requestController.signal);
    const sent = yield* send("Go").pipe(Effect.forkChild);
    const signal = yield* Effect.promise(() => deciding.promise);
    yield* Effect.promise(() => sending.promise);
    activation.controller.abort();
    finish.resolve();
    assert.isTrue(signal.aborted);
    assert.isUndefined(yield* Effect.promise(() => answer));
    assert.strictEqual(yield* Fiber.join(sent), "Go");
    assert.isEmpty([...runtimeHooks]);
    assert.isFalse(hooks.handlesMessages());
  }).pipe(Effect.provide(PluginHooks.layer));
});
