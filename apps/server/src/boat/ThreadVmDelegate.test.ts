import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLaunchDelegateInput } from "@t3tools/contracts/boat/delegate";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
} from "../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeRun,
  makeTurnItem,
  messageUpdatedEvent,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { stableOperationMessageId } from "../mcp/OrchestratorMcpService.ts";
import { requestNamespaceOf } from "./CloudFollowUps.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as ThreadVmDelegate from "./ThreadVmDelegate.ts";
import { DELIVERY_SESSION_FILE } from "./ThreadVmImport.ts";
import { startRef } from "./ThreadVmLocalWork.ts";
import { ThreadVmNewWork } from "./ThreadVmNewWork.ts";

const PROJECT = ProjectId.make("project-1");
const DELIVERY = AuthSessionId.make("delivery");
const FOLLOWER = AuthSessionId.make("follower");
const STARTER = EnvironmentId.make("starter");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = makeScriptedProviderAdapter({
  ...modelSelection,
  driver: ProviderDriverKind.make("codex"),
  cwd: "/project",
  capabilities: CodexProviderCapabilities,
  turns: [],
});

const layer = ThreadVmDelegate.layer.pipe(
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provide(DocumentText.layer),
  Layer.provideMerge(
    makeMcpTestBaseLayer({
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      settings: { providerInstances: { [instanceId]: { driver: adapter.driver, enabled: true } } },
    }),
  ),
  Layer.provide(
    Layer.succeed(ThreadVm.ThreadVm, {
      version: 1,
      environmentId: EnvironmentId.make("cloud"),
      project: {
        id: PROJECT,
        title: "App",
        scripts: [],
        environmentId: STARTER,
        source: "files",
        subdirectory: null,
      },
    }),
  ),
);

const THREAD = ThreadId.make("child");
const MESSAGE = MessageId.make("launch-1:message");
const parent = { environmentId: STARTER, threadId: ThreadId.make("parent"), title: "Parent" };
const delegate: BoatLaunchDelegateInput = {
  parent,
  launch: {
    commandId: CommandId.make("launch-1"),
    threadId: THREAD,
    projectId: PROJECT,
    title: "Review",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { messageId: MESSAGE, text: "Review the changes.", attachments: [] },
  },
};

/** The VM's project, and the session that the starter delivers with. */
const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  yield* fs.writeFileString(`${stateDir}/${DELIVERY_SESSION_FILE}`, DELIVERY);
  yield* (yield* ProjectService.ProjectService).create({
    commandId: CommandId.make("create-project"),
    projectId: PROJECT,
    title: "App",
    workspaceRoot: yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-delegate-" }),
  });
  const threads = yield* ThreadManagement.ThreadManagementService;
  const events = yield* EventStore.EventStoreV2;
  return {
    delegates: yield* ThreadVmDelegate.ThreadVmDelegate,
    threads,
    runs: threads.getThreadRecords(THREAD, ["runs"]).pipe(Effect.map(({ runs }) => runs)),
    lastEvent: events.latestApplicationSequence,
  };
});

it.effect("names what a task left once, whatever changes its files afterwards", () =>
  Effect.gen(function* () {
    const { delegates, runs } = yield* setUp;
    const { run } = yield* ProcessRunner.ProcessRunner;
    const fs = yield* FileSystem.FileSystem;
    const project = yield* (yield* ProjectService.ProjectService).getById(PROJECT);
    const { workspaceRoot: cwd } = Option.getOrThrow(project);
    const git = (...args: ReadonlyArray<string>) =>
      run({ command: "git", args: ["-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd });
    yield* git("init", "--quiet");
    yield* git("commit", "--quiet", "--allow-empty", "--message", "first");
    yield* git("update-ref", startRef(THREAD), "HEAD");
    const { runId } = yield* delegates.launch(delegate, DELIVERY);
    yield* fs.writeFileString(`${cwd}/new`, "1");
    const end = Effect.fnUntraced(function* (ended: OrchestrationV2Run) {
      const now = yield* DateTime.now;
      const payload = { ...ended, status: "completed" as const, completedAt: now };
      yield* (yield* EventSink.EventSinkV2).write({
        events: [runEvent(`ended:${ended.id}`, "run.updated", payload)],
      });
    });
    yield* end((yield* runs)[0]!);
    const left = delegates
      .wait(
        {
          parent,
          messageId: MESSAGE,
          input: { threadId: THREAD, timeoutMs: 1000, untilDelegatedWorkSettled: true },
        },
        FOLLOWER,
      )
      .pipe(Effect.map((waited) => [waited.resultRun?.runId, waited.checkout] as const));
    const [resultRunId, checkout] = yield* left;
    assert.equal(resultRunId, runId);
    assert.isString(checkout?.version);
    assert.equal(checkout?.base, (yield* git("rev-parse", "HEAD")).stdout.trim());

    yield* fs.writeFileString(`${cwd}/new`, "by a terminal");
    yield* delegates.send(
      { parent, input: { threadId: THREAD, message: "Also the tests.", mode: "queue" } },
      FOLLOWER,
    );
    assert.deepStrictEqual(yield* left, [runId!, checkout]);
  }).pipe(Effect.provide(layer)),
);

const codeOf = <A, R>(effect: Effect.Effect<A, OrchestratorMcpFailure, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ code }) => code),
  );

it.effect("launches a delegated task once and answers a repeat with its first run", () =>
  Effect.gen(function* () {
    const { delegates, threads, runs, lastEvent } = yield* setUp;
    assert.equal(yield* codeOf(delegates.launch(delegate, FOLLOWER)), "capability_denied");
    assert.isNull(yield* threads.getThreadShell(THREAD));

    const receipt = yield* delegates.launch(delegate, DELIVERY);
    const [first] = yield* runs;
    assert.deepStrictEqual(receipt, {
      threadId: THREAD,
      messageId: MESSAGE,
      runId: first!.id,
      modelSelection,
    });
    const child = yield* threads.getThreadShell(THREAD);
    assert.deepStrictEqual(child?.delegatedFrom, parent);
    assert.isUndefined(child?.linkOrigin);

    const followUp = yield* delegates.send(
      { parent, input: { threadId: THREAD, message: "Also the tests.", mode: "queue" } },
      FOLLOWER,
    );
    assert.notEqual(followUp.runId, receipt.runId);
    const before = yield* lastEvent;
    assert.deepStrictEqual(yield* delegates.launch(delegate, DELIVERY), receipt);

    const { launch } = delegate;
    for (const other of [
      { ...delegate, parent: { ...parent, threadId: ThreadId.make("another") } },
      { ...delegate, launch: { ...launch, commandId: CommandId.make("launch-2") } },
      {
        ...delegate,
        launch: {
          ...launch,
          initialMessage: { ...launch.initialMessage, messageId: followUp.messageId },
        },
      },
    ]) {
      assert.equal(yield* codeOf(delegates.launch(other, DELIVERY)), "invalid_request");
    }
    assert.equal(yield* lastEvent, before);
    assert.lengthOf(yield* runs, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("serves a task to its own parent only, and a look at it is no activity", () =>
  Effect.gen(function* () {
    const { delegates, threads, lastEvent } = yield* setUp;
    const receipt = yield* delegates.launch(delegate, DELIVERY);
    const clientRequestId = "follow-up";
    const sendFollowUp = delegates.send(
      {
        parent,
        input: { threadId: THREAD, message: "Also the tests.", mode: "queue", clientRequestId },
      },
      FOLLOWER,
    );
    const followUp = yield* sendFollowUp;
    // The starter asks for the message by this id after it lost the answer.
    const expected = stableOperationMessageId({
      scope: { requestNamespace: requestNamespaceOf(parent, THREAD) },
      requestKey: clientRequestId,
      operation: "thread-send",
    });
    assert.equal(followUp.messageId, expected);
    const own = ThreadId.make("users-own");
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-own"),
      threadId: own,
      projectId: PROJECT,
      title: "The user's own",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    // The preparation of the launch goes on by itself until here.
    yield* threads
      .streamStoredEventsFrom({ threadId: THREAD, afterSequence: 0, eventType: "run.updated" })
      .pipe(Stream.runHead);
    // What `ThreadVmSleep` takes for output is an event.
    const before = yield* lastEvent;
    for (const [from, threadId] of [
      [{ ...parent, threadId: ThreadId.make("another") }, THREAD],
      [{ ...parent, environmentId: EnvironmentId.make("another") }, THREAD],
      [parent, own],
    ] as const) {
      const calls = [
        codeOf(delegates.read({ parent: from, input: { threadId } }, FOLLOWER)),
        codeOf(delegates.wait({ parent: from, input: { threadId, timeoutMs: 1 } }, FOLLOWER)),
        codeOf(
          delegates.send({ parent: from, input: { threadId, message: "Stop that." } }, FOLLOWER),
        ),
        codeOf(delegates.interrupt({ parent: from, input: { threadId, stop: true } }, FOLLOWER)),
      ];
      for (const call of calls) assert.equal(yield* call, "thread_not_found");
    }

    const read = yield* delegates.read({ parent, input: { threadId: THREAD } }, FOLLOWER);
    assert.deepStrictEqual(read.thread.delegatedFrom, parent);
    const wait = (messageId: MessageId) =>
      delegates.wait({ parent, messageId, input: { threadId: THREAD, timeoutMs: 1000 } }, FOLLOWER);
    assert.equal(yield* codeOf(wait(MessageId.make("unknown"))), "run_not_found");
    const waiting = yield* Effect.forkChild(wait(MESSAGE), { startImmediately: true });
    yield* TestClock.adjust("2 seconds");
    const waited = yield* Fiber.join(waiting);
    assert.isTrue(waited.timedOut);
    assert.equal(waited.runId, receipt.runId);
    assert.notEqual(waited.runId, followUp.runId);
    assert.deepStrictEqual(yield* sendFollowUp, followUp);
    assert.equal(yield* lastEvent, before);

    const stopped = yield* delegates.interrupt(
      { parent, input: { threadId: THREAD, runId: followUp.runId } },
      FOLLOWER,
    );
    assert.equal(stopped.runId, followUp.runId);
  }).pipe(Effect.provide(layer)),
);

it.effect("a look for a message waits while the VM still handles it", () =>
  Effect.gen(function* () {
    const { delegates } = yield* setUp;
    yield* delegates.launch(delegate, DELIVERY);
    yield* (yield* ThreadVmNewWork).close;
    const clientRequestId = "follow-up";
    const input = { threadId: THREAD, message: "Also the tests.", clientRequestId } as const;
    const sending = yield* Effect.forkChild(
      delegates.send({ parent, input: { ...input, mode: "queue" } }, FOLLOWER),
      { startImmediately: true },
    );
    const messageId = stableOperationMessageId({
      scope: { requestNamespace: requestNamespaceOf(parent, THREAD) },
      requestKey: clientRequestId,
      operation: "thread-send",
    });
    const look = delegates.wait(
      { parent, messageId, input: { threadId: THREAD, timeoutMs: 1000 } },
      FOLLOWER,
    );
    const early = yield* Effect.forkChild(look, { startImmediately: true });
    yield* TestClock.adjust("1 second");
    assert.deepInclude(yield* Fiber.join(early), { runId: null, timedOut: true });

    yield* (yield* ThreadVmNewWork).open;
    const sent = yield* Fiber.join(sending);
    const late = yield* Effect.forkChild(look, { startImmediately: true });
    yield* TestClock.adjust("1 second");
    assert.equal((yield* Fiber.join(late)).runId, sent.runId);
  }).pipe(Effect.provide(layer), Effect.provideServiceEffect(ThreadVmNewWork, Latch.make(true))),
);

it.effect("names the run that a message launched, and stops the later runs of its work", () =>
  Effect.gen(function* () {
    const { delegates, threads, runs } = yield* setUp;
    const sink = yield* EventSink.EventSinkV2;
    const receipt = yield* delegates.launch(delegate, DELIVERY);
    const [launched] = yield* runs;
    const now = launched!.requestedAt;
    const later = (id: string, ordinal: number, fields: Partial<OrchestrationV2Run>) =>
      makeRun(THREAD, RunId.make(id), now, {
        ...launched,
        id: RunId.make(id),
        ordinal,
        userMessageId: MessageId.make(`${id}:message`),
        completedAt: null,
        ...fields,
      });
    const steer = MessageId.make("steer");
    const limited = later("limited", 2, {
      status: "failed",
      completedAt: now,
      restartContinuationOfRunId: launched!.id,
    });
    const goesOn = later("goes-on", 3, {
      status: "queued",
      startedAt: null,
      usageLimitContinuationOfRunId: limited.id,
    });
    const ofUser = later("by-user", 4, { status: "queued", startedAt: null });
    const message = (id: MessageId, runId: RunId) =>
      messageUpdatedEvent(
        `message:${id}`,
        makeMessage(THREAD, id, now, { role: "user", runId, text: "Go on." }),
      );
    yield* sink.write({
      events: [
        runEvent("launched", "run.updated", {
          ...launched!,
          status: "interrupted",
          completedAt: now,
        }),
        ...[limited, goesOn, ofUser].flatMap((run) => [
          message(run.userMessageId, run.id),
          runEvent(`run:${run.id}`, "run.created", run),
        ]),
        message(steer, limited.id),
        turnItemUpdatedEvent(
          "item:steer",
          makeTurnItem(THREAD, TurnItemId.make("steer"), now, {
            type: "user_message",
            createdBy: "agent",
            creationSource: "mcp",
            messageId: steer,
            inputIntent: "steer",
            text: "Go on.",
            attachments: [],
            runId: limited.id,
            ordinal: 99,
          }),
        ),
      ],
    });
    const messageOf = (messageId: MessageId) =>
      TestClock.withLive(
        delegates.wait({ parent, messageId, input: { threadId: THREAD, timeoutMs: 1 } }, FOLLOWER),
      ).pipe(Effect.map((waited) => waited.message));
    assert.deepStrictEqual(yield* messageOf(MESSAGE), {
      runId: receipt.runId!,
      status: "interrupted",
      joined: false,
    });
    assert.deepStrictEqual(yield* messageOf(steer), {
      runId: limited.id,
      status: "failed",
      joined: true,
    });

    yield* TestClock.withLive(
      delegates.interrupt(
        { parent, input: { threadId: THREAD, runId: receipt.runId!, clientRequestId: "stop" } },
        FOLLOWER,
      ),
    );
    const statusOf = Effect.map(threads.getThreadRecords(THREAD, ["runs"]), ({ runs }) =>
      Object.fromEntries(runs.map(({ id, status }) => [id, status])),
    );
    assert.deepInclude(yield* statusOf, { [goesOn.id]: "interrupted", [ofUser.id]: "queued" });
  }).pipe(Effect.provide(layer)),
);

it.effect("prepares a launch that stopped after its run, and ends a wait when that fails", () =>
  Effect.gen(function* () {
    const { delegates, threads, runs } = yield* setUp;
    const { launch } = delegate;
    // The project is no repository, so this workspace cannot be prepared.
    const workspaceStrategy = { type: "worktree", baseRef: "main" } as const;
    yield* threads.dispatch({
      ...launch,
      type: "thread.create",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "mcp",
      delegatedFrom: parent,
      initialMessage: { ...launch.initialMessage, workspaceStrategy },
    });
    const wait = (messageId: MessageId) =>
      delegates.wait(
        {
          parent,
          messageId,
          input: { threadId: THREAD, timeoutMs: 1000, untilDelegatedWorkSettled: true },
        },
        FOLLOWER,
      );
    const waiting = yield* Effect.forkChild(wait(MESSAGE), { startImmediately: true });

    const receipt = yield* delegates.launch(
      { ...delegate, launch: { ...launch, workspaceStrategy } },
      DELIVERY,
    );
    const ended = yield* Fiber.join(waiting);
    assert.isFalse(ended.timedOut);
    assert.equal(ended.status, "failed");
    assert.equal(ended.runId, receipt.runId);
    assert.lengthOf(yield* runs, 1);

    const { messages } = yield* threads.getThreadRecords(THREAD, ["messages"]);
    const unstarted = { ...messages[0]!, id: MessageId.make("unstarted"), runId: null };
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("unstarted"),
          type: "message.updated",
          threadId: THREAD,
          occurredAt: unstarted.updatedAt,
          payload: unstarted,
        },
      ],
    });
    const early = yield* Effect.forkChild(wait(unstarted.id), { startImmediately: true });
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(yield* Fiber.join(early), {
      threadId: THREAD,
      runId: null,
      status: "queued",
      timedOut: true,
    });
  }).pipe(Effect.provide(layer)),
);
