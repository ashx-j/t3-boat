import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { PluginId } from "@t3tools/contracts/plugins";
import type { PluginRuntimeRequest, PluginRuntimeRequestAnswer } from "@t3tools/plugin-sdk/server";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeThread,
  makeTurnItem,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { applyToProjection, emptyProjection } from "../../orchestration-v2/ProjectionStore.ts";
import { makeRuntimeRequestHooks } from "./runtimeRequests.ts";

const now = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("thread:runtime-requests");
const thread = makeThread(threadId, now);
const requestId = RuntimeRequestId.make("request:deploy");
const request = {
  id: requestId,
  nodeId: NodeId.make("node:deploy"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("session:deploy"),
    supportsFeedback: true,
  },
  createdAt: now,
  resolvedAt: null,
} satisfies OrchestrationV2RuntimeRequest;
const item = makeTurnItem(threadId, TurnItemId.make("item:deploy"), now, {
  type: "approval_request",
  requestId,
  requestKind: "command",
  prompt: "./deploy.sh",
  status: "waiting",
  options: [
    { decision: "accept", label: "Approve" },
    { decision: "decline", label: "Decline" },
  ],
});
const pending = {
  id: EventId.make("event:pending"),
  occurredAt: now,
  type: "runtime-request.updated",
  threadId,
  payload: request,
} satisfies OrchestrationV2DomainEvent;
const response = { type: "runtime-request.respond", threadId, requestId } as const;

const harness = Effect.fn(function* (
  options: {
    readonly subscribe?: (
      events: Queue.Queue<OrchestrationV2DomainEvent>,
    ) => Stream.Stream<OrchestrationV2DomainEvent, Orchestrator.OrchestratorV2Error>;
    readonly respond?: (
      command: OrchestrationV2ServerCommand,
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly unreadableThread?: ThreadId;
    readonly initial?: ReadonlyArray<OrchestrationV2DomainEvent>;
  } = {},
) {
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const responded = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
  const firstRead = Promise.withResolvers<void>();
  let projection = (options.initial ?? [turnItemUpdatedEvent("event:approval", item)]).reduce(
    applyToProjection,
    emptyProjection({ payload: thread, occurredAt: now }),
  );
  const hooks = makeRuntimeRequestHooks({
    context: yield* Effect.context<never>(),
    crypto: yield* SecureRandom.SecureRandom,
    orchestrator: {
      streamDomainEvents: Stream.suspend(
        () => options.subscribe?.(events) ?? Stream.fromQueue(events),
      ).pipe(
        Stream.map((event) => {
          projection = applyToProjection(projection, event);
          return event;
        }),
      ),
      listActiveShellIndex: () =>
        Effect.succeed([
          ...(options.unreadableThread === undefined
            ? []
            : [
                { ...thread, id: options.unreadableThread, mayBeLive: true, hasRemoteTasks: false },
              ]),
          { ...thread, mayBeLive: projection.runtimeRequests.length > 0, hasRemoteTasks: false },
        ]),
      getThreadRecords: (id) => {
        if (id === options.unreadableThread) {
          return Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId: id }));
        }
        firstRead.resolve();
        return Effect.succeed(projection);
      },
    },
    threads: {
      dispatch: (command) =>
        (options.respond?.(command) ?? Effect.void).pipe(
          Effect.andThen(Queue.offer(responded, command)),
          Effect.as({ sequence: 1, storedEvents: [] }),
        ),
    },
  });
  const asked: Array<string> = [];
  const removals: Array<() => void> = [];
  yield* Effect.addFinalizer(() => Effect.sync(() => removals.forEach((remove) => remove())));
  const hook = (
    name: string,
    answer: (
      request: PluginRuntimeRequest,
      signal: AbortSignal,
    ) => Promise<PluginRuntimeRequestAnswer>,
  ) => {
    const remove = hooks.add({
      pluginId: PluginId.make(name),
      answer: (input, signal) => {
        asked.push(name);
        return answer(input, signal);
      },
    });
    removals.push(remove);
    return remove;
  };
  return { events, responded, asked, hook, firstRead: Effect.promise(() => firstRead.promise) };
});

it.layer(NodeCrypto.layer)("runtime request hooks", (it) => {
  it.effect("takes the first valid answer in plugin id order after timeout and failure", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      let nanos = 0n;
      const { events, responded, asked, hook } = yield* harness().pipe(
        Effect.provideService(Clock.Clock, { ...clock, monotonicTimeNanosUnsafe: () => nanos }),
      );
      hook("e-never-asked", async () => ({ decision: "decline" }));
      hook("d-answers", async () => ({ decision: "accept", feedback: "ignored" }));
      const hangs = Promise.withResolvers<AbortSignal>();
      hook("a-hangs", (_, signal) => {
        hangs.resolve(signal);
        return new Promise(() => undefined);
      });
      hook("b-fails", async () => {
        throw new Error("failed");
      });
      hook("c-late", async () => {
        nanos += 11_000_000_000n;
        return { decision: "decline" };
      });
      hook("c-unfit", async () => ({ decision: "acceptAlways" }));

      yield* Queue.offer(events, pending);
      const signal = yield* Effect.promise(() => hangs.promise);
      yield* TestClock.adjust("10 seconds");

      const command = yield* Queue.take(responded);
      assert.isTrue(signal.aborted);
      assert.deepInclude(command, { ...response, decision: "accept" });
      assert.notProperty(command, "feedback");
      assert.match(command.commandId, /^command:plugin:d-answers:/);
      assert.deepStrictEqual(asked, ["a-hangs", "b-fails", "c-late", "c-unfit", "d-answers"]);
    }),
  );

  it.effect("asks the next hook when the server refuses an answer to a pending request", () =>
    Effect.gen(function* () {
      const { events, responded, asked, hook } = yield* harness({
        respond: (command) =>
          command.type === "runtime-request.respond" && command.decision === "accept"
            ? Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Refused.",
                }),
              )
            : Effect.void,
      });
      hook("a-refused", async () => ({ decision: "accept" }));
      hook("b-declines", async () => ({ decision: "decline", feedback: "Check staging" }));

      yield* Queue.offer(events, pending);
      assert.deepInclude(yield* Queue.take(responded), {
        ...response,
        decision: "decline",
        feedback: "Check staging",
      });
      assert.deepStrictEqual(asked, ["a-refused", "b-declines"]);
    }),
  );

  it.effect("asks only about resumable requests already pending when the first hook arrives", () =>
    Effect.gen(function* () {
      const staleId = RuntimeRequestId.make("request:stale");
      const { responded, hook, asked } = yield* harness({
        unreadableThread: ThreadId.make("thread:unreadable"),
        initial: [
          {
            ...pending,
            id: EventId.make("event:stale"),
            payload: {
              ...request,
              id: staleId,
              responseCapability: { type: "not_resumable", reason: "Session ended" },
            },
          },
          turnItemUpdatedEvent("event:stale-item", {
            ...item,
            id: TurnItemId.make("item:stale"),
            requestId: staleId,
          }),
          pending,
          turnItemUpdatedEvent("event:approval", item),
        ],
      });
      hook("answers", async () => ({ decision: "accept" }));
      assert.deepInclude(yield* Queue.take(responded), { ...response, decision: "accept" });
      assert.deepStrictEqual(asked, ["answers"]);
    }),
  );

  it.effect("keeps answering after its event stream fails", () =>
    Effect.gen(function* () {
      let subscriptions = 0;
      const { events, responded, hook } = yield* harness({
        subscribe: (queue) => {
          subscriptions += 1;
          return subscriptions === 1
            ? Stream.fail(new Orchestrator.OrchestratorDomainEventStreamError({}))
            : Stream.fromQueue(queue);
        },
      });
      hook("answers", async () => ({ decision: "accept" }));

      yield* TestClock.adjust("1 second");
      yield* Queue.offer(events, pending);
      assert.deepInclude(yield* Queue.take(responded), { ...response, decision: "accept" });
      assert.strictEqual(subscriptions, 2);
    }),
  );

  it.effect("waits for the question item and dispatches answers by question id", () =>
    Effect.gen(function* () {
      const question = makeTurnItem(threadId, item.id, now, {
        type: "user_input_request",
        requestId,
        status: "waiting",
        questions: [
          {
            id: "targets",
            header: "Targets",
            question: "Deploy where?",
            options: [
              { label: "Staging", description: "Preview", value: " stage " },
              { label: "Test", description: "Test cluster", value: "test" },
              { label: "Production", description: "Blue", value: "blue" },
              { label: "Production", description: "Green", value: "green" },
            ],
            multiSelect: true,
            minSelections: 2,
            required: true,
            allowCustomAnswer: false,
          },
          {
            id: "region",
            header: "Region",
            question: "Which region?",
            options: [
              { label: "West", description: "West coast", value: "us-west" },
              { label: "East", description: "Virginia", value: "us-east-1" },
              { label: "East", description: "Ohio", value: "us-east-2" },
            ],
          },
          {
            id: "note",
            header: "Note",
            question: "Any notes?",
            options: [],
            required: false,
          },
        ],
      });
      const input = { ...request, kind: "user_input" } as const;
      const { events, responded, hook, asked, firstRead } = yield* harness({ initial: [] });
      const answers = { targets: ["Staging", "Test"], region: "West" };
      hook("a-approval", async () => ({ decision: "accept" }));
      hook("b-empty", async () => ({ answers: {} }));
      hook("c-partial", async () => ({ answers: { targets: answers.targets } }));
      hook("d-invalid", async () => ({ answers: { ...answers, targets: ["Staging", "Other"] } }));
      hook("e-short", async () => ({ answers: { ...answers, targets: ["Test"] } }));
      hook("f-ambiguous", async () => ({ answers: { ...answers, region: "East" } }));
      hook("f-hidden", async () => ({ answers: { ...answers, region: "us-east-1" } }));
      hook("g-ambiguous", async () => ({
        answers: { ...answers, targets: ["Test", "Production"] },
      }));
      const questions: Array<PluginRuntimeRequest> = [];
      hook("h-answers", async (value) => {
        questions.push(value);
        return { answers };
      });
      yield* Queue.offer(events, { ...pending, payload: input });
      yield* firstRead;
      assert.isEmpty(asked);
      yield* Queue.offer(events, turnItemUpdatedEvent("event:question", question));
      assert.deepInclude(yield* Queue.take(responded), {
        ...response,
        answers: { targets: [" stage ", "test"], region: "us-west" },
      });
      assert.deepStrictEqual(asked, [
        "a-approval",
        "b-empty",
        "c-partial",
        "d-invalid",
        "e-short",
        "f-ambiguous",
        "f-hidden",
        "g-ambiguous",
        "h-answers",
      ]);
      assert.deepInclude(questions[0]?.questions[0], { id: "targets", multiSelect: true });
      assert.isTrue(questions[0]?.questions[1]?.allowCustomAnswer);
    }),
  );

  it.effect("checks choice counts separately from free text before resolving a live question", () =>
    Effect.gen(function* () {
      const question = makeTurnItem(threadId, item.id, now, {
        type: "user_input_request",
        requestId,
        status: "waiting",
        questions: [
          {
            id: "areas",
            header: "Areas",
            question: "Which areas?",
            options: ["Web", "Server", "Mobile"].map((label) => ({ label, description: label })),
            multiSelect: true,
            required: true,
            allowCustomAnswer: true,
            answerLimits: { minSelections: 2, maxSelections: 2, maxTextLength: 500 },
          },
        ],
      });
      const { events, responded, hook, asked } = yield* harness({
        initial: [turnItemUpdatedEvent("event:question", question)],
      });
      hook("a-short", async () => ({ answers: { areas: ["Web"] } }));
      hook("b-long", async () => ({ answers: { areas: ["Web", "Server", "Mobile"] } }));
      hook("c-oversize", async () => ({ answers: { areas: "x".repeat(501) } }));
      hook("d-text", async () => ({ answers: { areas: "Other" } }));
      yield* Queue.offer(events, { ...pending, payload: { ...request, kind: "user_input" } });
      assert.deepInclude(yield* Queue.take(responded), {
        ...response,
        answers: { areas: "Other" },
      });
      assert.deepStrictEqual(asked, ["a-short", "b-long", "c-oversize", "d-text"]);
    }),
  );

  it.effect("leaves invalid numbers and incomplete multi-select answers to the next plugin", () =>
    Effect.gen(function* () {
      const question = makeTurnItem(threadId, item.id, now, {
        type: "user_input_request",
        requestId,
        status: "waiting",
        questions: [
          {
            id: "count",
            header: "Count",
            question: "How many?",
            options: [],
            answerLimits: { numeric: "integer" },
          },
          {
            id: "ratio",
            header: "Ratio",
            question: "What ratio?",
            options: [],
            answerLimits: { numeric: "number" },
          },
          {
            id: "targets",
            header: "Targets",
            question: "Where?",
            options: ["Web", "Server"].map((label) => ({ label, description: label })),
            multiSelect: true,
            required: true,
            allowCustomAnswer: true,
            answerLimits: { maxSelections: 1, requiresSelection: true },
          },
          {
            id: "extra",
            header: "Extra",
            question: "What else?",
            options: [{ label: "Default", description: "Default" }],
            multiSelect: true,
            allowCustomAnswer: true,
            answerLimits: { requiresText: true },
          },
        ],
      });
      const { events, responded, hook, asked } = yield* harness({
        initial: [turnItemUpdatedEvent("event:question", question)],
      });
      const answers = { count: "3", ratio: "0.5", targets: ["Web"], extra: "Notes" };
      hook("a-invalid", async () => ({ answers: { ...answers, count: "abc" } }));
      hook("b-rounded", async () => ({ answers: { ...answers, count: "9007199254740993" } }));
      hook("c-infinite", async () => ({ answers: { ...answers, ratio: "Infinity" } }));
      hook("d-many", async () => ({ answers: { ...answers, targets: ["Web", "Server"] } }));
      hook("e-no-selection", async () => ({ answers: { ...answers, targets: "Other" } }));
      hook("f-no-text", async () => ({ answers: { ...answers, extra: ["Default"] } }));
      hook("g-valid", async () => ({ answers }));
      yield* Queue.offer(events, { ...pending, payload: { ...request, kind: "user_input" } });
      assert.deepInclude(yield* Queue.take(responded), { ...response, answers });
      assert.deepStrictEqual(asked, [
        "a-invalid",
        "b-rounded",
        "c-infinite",
        "d-many",
        "e-no-selection",
        "f-no-text",
        "g-valid",
      ]);
    }),
  );

  it.effect(
    "replaces a pending approval when the provider changes its prompt under the same id",
    () =>
      Effect.gen(function* () {
        const { events, responded, hook } = yield* harness();
        const started = Promise.withResolvers<AbortSignal>();
        const prompts: Array<string | undefined> = [];
        hook("waiting", async (current, signal) => {
          prompts.push(current.prompt);
          if (current.prompt === item.prompt) {
            started.resolve(signal);
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
            return { decision: "accept" };
          }
          return { decision: "decline" };
        });
        yield* Queue.offer(events, pending);
        const original = yield* Effect.promise(() => started.promise);
        yield* Queue.offer(
          events,
          turnItemUpdatedEvent("event:duplicate", { ...item, updatedAt: DateTime.makeUnsafe(1) }),
        );
        yield* Queue.offer(
          events,
          turnItemUpdatedEvent("event:changed", { ...item, prompt: "./other.sh" }),
        );
        assert.deepInclude(yield* Queue.take(responded), { ...response, decision: "decline" });
        assert.isTrue(original.aborted);
        assert.deepStrictEqual(prompts, [item.prompt, "./other.sh"]);
        assert.strictEqual(yield* Queue.size(responded), 0);
      }),
  );

  it.effect(
    "waits for the matching approval item when a provider changes the request kind first",
    () =>
      Effect.gen(function* () {
        const { events, responded, hook, asked, firstRead } = yield* harness();
        hook("review", async (current) => ({
          decision: current.kind === "file-change" ? "decline" : "accept",
        }));
        yield* Queue.offer(events, { ...pending, payload: { ...request, kind: "file-change" } });
        yield* firstRead;
        yield* TestClock.adjust("1 second");
        assert.isEmpty(asked);
        yield* Queue.offer(
          events,
          turnItemUpdatedEvent("event:replacement", {
            ...item,
            requestKind: "file-change",
            prompt: "Edit config",
          }),
        );
        assert.deepInclude(yield* Queue.take(responded), { ...response, decision: "decline" });
        assert.deepStrictEqual(asked, ["review"]);
      }),
  );

  it.effect.each(["user answer", "last hook removal"] as const)(
    "aborts a pending hook on %s and ignores its late answer",
    (reason) =>
      Effect.gen(function* () {
        const { events, responded, hook, asked } = yield* harness();
        const started = Promise.withResolvers<void>();
        const aborted = Promise.withResolvers<void>();
        const remove = hook("waiting", async (_, signal) => {
          signal.addEventListener("abort", () => aborted.resolve(), { once: true });
          started.resolve();
          await aborted.promise;
          return { decision: "accept" };
        });
        yield* Queue.offer(events, pending);
        yield* Effect.promise(() => started.promise);
        if (reason === "user answer") {
          yield* Queue.offer(events, turnItemUpdatedEvent("event:duplicate", item));
          yield* Queue.offer(events, {
            ...pending,
            payload: { ...request, status: "resolved", decision: "decline", resolvedAt: now },
          });
        } else {
          remove();
        }
        yield* Effect.promise(() => aborted.promise);
        assert.deepStrictEqual(asked, ["waiting"]);
        assert.strictEqual(yield* Queue.size(responded), 0);
      }),
  );
});
