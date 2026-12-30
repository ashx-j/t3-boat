import { assert, expect, it } from "@effect/vitest";
import { EventId, NodeId, RunId, ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeSecretsApi } from "./secrets.ts";

const layer = McpToolkitSupport.makeMcpTestBaseLayer({ name: "plugin-secrets" });
const threadId = ThreadId.make("thread:deploy");
const input = {
  threadId,
  label: "Deploy token",
  reason: "Deploy to staging.",
  placeholder: "Token",
};

const deleted = (now: DateTime.Utc) => ({
  id: EventId.make("event:deleted"),
  type: "thread.deleted" as const,
  threadId,
  occurredAt: now,
  payload: { ...makeThread(threadId, now), deletedAt: now },
});

const setup = Effect.gen(function* () {
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const facade = makeFacadeContext({
    pluginId: PluginId.make("deploy"),
    activation,
    context: yield* Effect.context<never>(),
  });
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const now = yield* DateTime.now;
  const run = makeRun(threadId, RunId.make("run:deploy"), now, {
    status: "running",
    rootNodeId: NodeId.make("node:deploy"),
  });
  yield* sink.write({
    events: [
      threadCreatedEvent("event:thread", makeThread(threadId, now)),
      runEvent("event:run", "run.created", run),
    ],
  });
  const asked = yield* Deferred.make<TurnItemId>();
  let failRead = false;
  let missSavedRef = false;
  let rejectedClosures = 0;
  const rejected = new Set<string>();
  const api = makeSecretsApi(facade, {
    crypto: yield* SecureRandom.SecureRandom,
    secretRequests: {
      ...secretRequests,
      savedRef: (target) => {
        if (!missSavedRef) return secretRequests.savedRef(target);
        missSavedRef = false;
        return Effect.succeedNone;
      },
    },
    threads: {
      ...threads,
      getProjectThreadRecords: (target, fields, filter) =>
        Effect.suspend(() =>
          failRead
            ? Effect.fail(
                new ThreadManagementService.ThreadManagementProjectionLoadError({
                  ...target,
                  cause: "Projection unavailable",
                }),
              )
            : threads.getProjectThreadRecords(target, fields, filter),
        ),
      dispatch: (command) => {
        if (
          command.type === "secret_request.record" &&
          command.secretStatus === "cancelled" &&
          (rejected.size < rejectedClosures || rejected.has(command.commandId))
        ) {
          rejected.add(command.commandId);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
            }),
          );
        }
        return threads
          .dispatch(command)
          .pipe(
            Effect.tap(() =>
              command.type === "secret_request.record" && command.secretStatus === "pending"
                ? Deferred.succeed(asked, command.turnItemId)
                : Effect.void,
            ),
          );
      },
    },
  });
  const records = threads.getThreadRecords(threadId, ["messages", "turnItems"]);
  return {
    api,
    activation,
    asked,
    secretRequests,
    records,
    sink,
    run,
    rejectClosures: (count: number) => {
      rejectedClosures = count;
    },
    failNextLookup: () => {
      missSavedRef = true;
    },
    failNextRead: () => {
      failRead = true;
    },
  };
});

it.effect("only hands the plugin the user's saved value once and keeps it out of the thread", () =>
  Effect.gen(function* () {
    const { api, asked, secretRequests, records, run } = yield* setup;
    const untrusted = { ...input, projectId: "other", value: "ignored", delivery: "file" };
    const request = api.request(untrusted);
    const turnItemId = yield* Deferred.await(asked);
    const { turnItems } = yield* records;
    expect(turnItems[0]).not.toHaveProperty("delivery");
    expect(turnItems).toMatchObject([
      {
        type: "secret_request",
        id: turnItemId,
        runId: run.id,
        nodeId: run.rootNodeId,
        label: `Plugin deploy · ${input.label}`,
        reason: `The deploy plugin will receive this secret.\n${input.reason}`,
        placeholder: input.placeholder,
        secretStatus: "pending",
      },
    ]);
    const secret = "synthetic-staging-value";
    yield* secretRequests.answer({ threadId, turnItemId, answer: { type: "save", secret } });
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Effect.promise(() => request), {
      status: "saved",
      value: secret,
    });
    assert.isTrue(Option.isNone(yield* secretRequests.savedRef({ threadId, turnItemId })));
    assert.notInclude(JSON.stringify(yield* records), secret);
  }).pipe(Effect.provide(layer)),
);

it.effect("honors a decline and refuses to open another card after the run ends", () =>
  Effect.gen(function* () {
    const { api, asked, secretRequests, records, run, sink } = yield* setup;
    const request = api.request(input);
    const turnItemId = yield* Deferred.await(asked);
    yield* secretRequests.answer({ threadId, turnItemId, answer: { type: "decline" } });
    yield* sink.write({
      events: [
        runEvent("event:done", "run.updated", {
          ...run,
          status: "completed",
          completedAt: yield* DateTime.now,
        }),
      ],
    });
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Effect.promise(() => request), { status: "declined" });
    yield* Effect.promise(() =>
      expect(api.request(input)).rejects.toMatchObject({
        code: "PluginSecretRequestNoRunError",
      }),
    );
    assert.lengthOf((yield* records).turnItems, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["timeout", "stop", "signal", "restart", "deletion"] as const)(
  "closes the pending card on %s and refuses a late answer",
  (reason) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { api, activation, asked, secretRequests, run, sink, records } = yield* setup;
      const request = api.request({ ...input, signal: controller.signal, timeoutMs: 1000 });
      const turnItemId = yield* Deferred.await(asked);
      if (reason === "stop") activation.controller.abort();
      if (reason === "signal") controller.abort();
      if (reason === "restart") {
        yield* sink.write({
          events: [
            runEvent("event:restart", "run.updated", {
              ...run,
              rootNodeId: NodeId.make("node:restart"),
            }),
          ],
        });
      }
      if (reason === "deletion") yield* sink.write({ events: [deleted(yield* DateTime.now)] });
      if (reason !== "stop" && reason !== "signal") yield* TestClock.adjust("2 seconds");
      assert.deepStrictEqual(yield* Effect.promise(() => request), {
        status: reason === "timeout" ? "timed_out" : "cancelled",
      });
      expect((yield* records).turnItems).toMatchObject([
        { id: turnItemId, secretStatus: "cancelled" },
      ]);
      const error = yield* Effect.flip(
        secretRequests.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "synthetic-late-value" },
        }),
      );
      assert.strictEqual(error.reason, "already_answered");
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([1, 3])(
  "closes a timed out card or reports failure after %i rejections",
  (failures) =>
    Effect.gen(function* () {
      const { api, asked, rejectClosures, records } = yield* setup;
      rejectClosures(failures);
      const request = api.request({ ...input, timeoutMs: 1000 });
      const turnItemId = yield* Deferred.await(asked);
      yield* TestClock.adjust("2 seconds");
      if (failures === 3) {
        yield* Effect.promise(() =>
          expect(request).rejects.toMatchObject({ code: "OrchestratorDispatchError" }),
        );
        return;
      }
      assert.deepStrictEqual(yield* Effect.promise(() => request), { status: "timed_out" });
      expect((yield* records).turnItems).toMatchObject([
        { id: turnItemId, secretStatus: "cancelled" },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["completed", "deleted"] as const)(
  "retries a missed lookup for an answer saved before the thread is %s",
  (action) =>
    Effect.gen(function* () {
      const { api, asked, secretRequests, run, sink, failNextLookup } = yield* setup;
      const request = api.request(input);
      const turnItemId = yield* Deferred.await(asked);
      const secret = "synthetic";
      yield* secretRequests.answer({ threadId, turnItemId, answer: { type: "save", secret } });
      failNextLookup();
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          action === "completed"
            ? runEvent("event:done", "run.updated", {
                ...run,
                status: "completed",
                completedAt: now,
              })
            : deleted(now),
        ],
      });
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(
        yield* Effect.promise(() => request),
        action === "completed" ? { status: "saved", value: secret } : { status: "cancelled" },
      );
      assert.isTrue(Option.isNone(yield* secretRequests.savedRef({ threadId, turnItemId })));
    }).pipe(Effect.provide(layer)),
);

it.effect("discards a saved answer if reading the card fails", () =>
  Effect.gen(function* () {
    const { api, asked, secretRequests, failNextRead } = yield* setup;
    const request = api.request(input);
    const turnItemId = yield* Deferred.await(asked);
    yield* secretRequests.answer({
      threadId,
      turnItemId,
      answer: { type: "save", secret: "synthetic" },
    });
    failNextRead();
    yield* TestClock.adjust("1 second");
    yield* Effect.promise(() =>
      expect(request).rejects.toMatchObject({ code: "ThreadManagementProjectionLoadError" }),
    );
    assert.isTrue(Option.isNone(yield* secretRequests.savedRef({ threadId, turnItemId })));
  }).pipe(Effect.provide(layer)),
);

it.effect("discards a saved answer if the activation ends before delivery", () =>
  Effect.gen(function* () {
    const { api, activation, asked, secretRequests } = yield* setup;
    const request = api.request(input);
    const turnItemId = yield* Deferred.await(asked);
    yield* secretRequests.answer({
      threadId,
      turnItemId,
      answer: { type: "save", secret: "synthetic" },
    });
    activation.controller.abort();
    assert.deepStrictEqual(yield* Effect.promise(() => request), { status: "cancelled" });
    assert.isTrue(Option.isNone(yield* secretRequests.savedRef({ threadId, turnItemId })));
  }).pipe(Effect.provide(layer)),
);
