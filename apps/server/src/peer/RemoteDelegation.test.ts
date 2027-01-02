import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadReadInput } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as CloudVmFake from "../../testkit/CloudVmFake.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudDelegation from "../boat/CloudDelegation.ts";
import * as CloudFollowUps from "../boat/CloudFollowUps.ts";
import * as CloudTaskCalls from "../boat/CloudTaskCalls.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeNextPage: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeNextPage: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

const boxRepository = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
} as const;

/** The box's projects: more than a page, with an archived clone first and this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  {
    id: ProjectId.make("project:box-archived"),
    title: "old app",
    workspaceRoot: "/srv/old-app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    archivedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

interface BoxOptions {
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly workspaceRoot?: string;
}

const serveBox = (thread: BoxThread, options?: BoxOptions) =>
  servePeer(box, boxToolkitLayer(thread, options)).pipe(
    Effect.tap((peer) =>
      options?.defaultThreadEnvMode === undefined
        ? Effect.void
        : peer.settings.updateSettings({ defaultThreadEnvMode: options.defaultThreadEnvMode }),
    ),
  );

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (thread: BoxThread, options?: BoxOptions) => {
  const workspaceRoot = options?.workspaceRoot;
  const projects =
    workspaceRoot === undefined
      ? boxProjects
      : boxProjects.map((project) =>
          project.id === boxProject ? { ...project, workspaceRoot } : project,
        );
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (
    status: OrchestrationV2Run["status"],
    id: RunId = runId,
    ordinal = 1,
    userMessageId: MessageId = MessageId.make(`msg:${id}`),
  ): OrchestrationV2Run => ({
    id,
    threadId: ThreadId.make("thread:box"),
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId: null,
    activeAttemptId: RunAttemptId.make("attempt:box"),
    status,
    requestedAt: DateTime.makeUnsafe(0),
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  });
  const providerTurnOf = (model: string): OrchestrationV2ProviderTurn => ({
    id: ProviderTurnId.make("turn:box"),
    providerThreadId: ProviderThreadId.make("provider-thread:box"),
    nodeId: NodeId.make("node:box"),
    runAttemptId: RunAttemptId.make("attempt:box"),
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: DateTime.makeUnsafe(0),
    completedAt: DateTime.makeUnsafe(0),
    model,
  });
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      if (shell === null) return null;
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return {
        ...idleThreadProjection(shell),
        runs: runless
          ? []
          : [
              runOf(status),
              ...(sent.length === 0
                ? []
                : [runOf(laterEnded ? "completed" : "running", boxLaterRunId, 2)]),
            ],
        providerTurns: model === null ? [] : [providerTurnOf(model)],
      };
    });
  const requireThreadRecords = (threadId: ThreadId) =>
    projectionOf(threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () => new Orchestrator.OrchestratorProjectionError({ threadId }),
      ),
    );
  const requireProjectThreadRecords = (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
  }) =>
    projectionOf(input.threadId).pipe(
      Effect.filterOrFail(
        (projection): projection is NonNullable<typeof projection> => projection !== null,
        () =>
          new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: input.projectId,
            threadId: input.threadId,
          }),
      ),
    );
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => requireProjectThreadRecords(input),
    getThreadRecords: (threadId) => requireThreadRecords(threadId),
    getRunCount: (threadId) =>
      requireThreadRecords(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
            yield* Deferred.await(thread.laterFinished);
            return {
              threadId: input.threadId,
              run: runOf("completed", boxLaterRunId),
              timedOut: false,
            };
          }
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: runOf("running", boxQueuedRunId),
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          return {
            threadId: input.threadId,
            run: runOf(Option.isSome(laterDone) ? "completed" : "running", boxLaterRunId),
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: runOf("completed", yield* Ref.get(thread.nestedRunId)),
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: runOf(yield* Ref.get(thread.status), runId),
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled) ? { resultRun: runOf("completed", boxLaterRunId) } : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: runOf(
            later ? "completed" : yield* Ref.get(thread.status),
            later ? boxLaterRunId : runId,
          ),
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        const { beforePosition } = options;
        if (beforePosition !== undefined && beforePosition < Number.MAX_SAFE_INTEGER) {
          yield* Ref.getAndSet(thread.beforeNextPage, Effect.void).pipe(Effect.flatten);
        }
        if (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill))) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const pageSize = yield* Ref.get(thread.pageSize);
        const matching =
          beforePosition === undefined
            ? visible
                .filter((entry) => entry.position > (options.afterPosition ?? -1))
                .slice(0, pageSize)
            : visible.filter((entry) => entry.position < beforePosition).slice(-pageSize);
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => {
            const baseItem = {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
            };
            const item: OrchestrationV2TurnItem =
              type === "error"
                ? {
                    ...baseItem,
                    type: "error",
                    failure: {
                      class: "provider_error",
                      message: text,
                      code: null,
                      retryable: null,
                    },
                  }
                : {
                    ...baseItem,
                    type: "assistant_message",
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  };
            return {
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: id,
              item,
            };
          }),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier:
            beforePosition !== undefined &&
            matching.length > 0 &&
            visible[0]!.position < matching[0]!.position,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({
          type: "interrupt_requested" as const,
          run: runOf("running"),
          dispatch: { sequence: 0, storedEvents: [] },
        }),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.as({ sequence: 0, storedEvents: [] }),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as({
          dispatch: { sequence: 0, storedEvents: [] },
          message: {
            id: input.messageId,
            threadId: input.threadId,
            runId: input.mode === "queue" ? boxQueuedRunId : boxLaterRunId,
            nodeId: null,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            role: "user" as const,
            text: input.text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          },
          run:
            input.mode === "queue"
              ? runOf("queued", boxQueuedRunId, 2, input.messageId)
              : runOf("running", boxLaterRunId, 2, input.messageId),
          turnItem: null,
          delivery: input.mode === "queue" ? ("queued" as const) : ("started" as const),
        }),
      ),
  } satisfies Partial<Threads>;
  const layerBoxCore = (() => {
    const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
    const layerStores = Layer.mergeAll(
      layerDatabase,
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "remote-delegation-box" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-remote-delegation-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  })();
  const layerBoxThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (base) =>
      ThreadManagement.ThreadManagementService.of({
        ...base,
        getThreadShell: (threadId) =>
          there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
        getProjectThreadRecords: (input, kinds, options) =>
          there(requireProjectThreadRecords(input), (real) =>
            real.getProjectThreadRecords(input, kinds, options),
          ),
        getThreadRecords: (threadId, kinds, options) =>
          there(requireThreadRecords(threadId), (real) =>
            real.getThreadRecords(threadId, kinds, options),
          ),
        getRunCount: (threadId) =>
          there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
        waitForThread: (input) =>
          there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
        getTimelinePage: (threadId, options) =>
          there(mocked.getTimelinePage(threadId, options), (real) =>
            real.getTimelinePage(threadId, options),
          ),
        getMessagesById: (threadId, ids) =>
          there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
        interruptThread: (input) =>
          there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
        dispatch: (command) =>
          there(mocked.dispatch(command), (real) =>
            recordStop(command.commandId, "thread.stop").pipe(
              Effect.when(Effect.succeed(command.type === "thread.stop")),
              Effect.andThen(real.dispatch(command)),
            ),
          ),
        stopDelegatedTasks: (input) =>
          there(mocked.stopDelegatedTasks(input), (real) =>
            recordStop(input.commandId, "delegated-tasks").pipe(
              Effect.andThen(real.stopDelegatedTasks(input)),
            ),
          ),
        sendToThread: (input) =>
          there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
      }),
    ),
  );
  const layerBoxLaunches = Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.get(thread.runless).pipe(
            Effect.flatMap((runless) =>
              Ref.set(thread.launched, input.threadId!).pipe(
                Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
                Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
                Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
                Effect.andThen(
                  Ref.set(thread.launchedWith, {
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                    workspaceStrategy: input.workspaceStrategy,
                  }),
                ),
                Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
                Effect.as({
                  threadId: input.threadId!,
                  projection: {
                    ...idleThreadProjection({
                      ...liveThreadShell(input.threadId!, {
                        runtimeMode: input.runtimeMode,
                        interactionMode: input.interactionMode,
                      }),
                      projectId: input.projectId,
                      title: input.title,
                      modelSelection: input.modelSelection ?? modelSelection,
                    }),
                    runs:
                      input.initialMessage?.messageId && !runless
                        ? [runOf("running", runId, 1, input.initialMessage.messageId)]
                        : [],
                  },
                  resumed: false,
                }),
              ),
            ),
          ),
      }),
    ),
  );
  const boxClaudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: boxClaude.instanceId,
    driver: boxClaude.driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  };
  const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(box.environmentId),
    getDescriptor: Effect.succeed(box),
  });
  const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provide(layerBoxPeerLinks),
    Layer.provide(layerBoxEnv),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.effect(
        ManagedProjectFolders.ManagedProjectFolders,
        Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
          ManagedProjectFolders.ManagedProjectFolders.of({ ...real, namedProjectsRoot: "/p" }),
        ),
      ),
    ),
    Layer.provide(ProviderRegistryMock.layer([boxClaude])),
    Layer.provide(ProviderAdapterRegistry.layerFromAdapters([boxClaudeAdapter])),
    Layer.provide(
      Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
            // More than a page, so finding the project with this repository pages.
            listPage: ({ cursor, limit }) =>
              Effect.succeed({
                projects: projects.slice(cursor, cursor + limit),
                nextCursor: cursor + limit < projects.length ? cursor + limit : null,
              }),
          }),
        ),
      ),
    ),
    Layer.provide(layerBoxSupport),
    Layer.provide(layerBoxCore),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

/** The laptop's provider, which a cloud child runs on too. */
const laptopCodex: ServerProvider = {
  ...boxClaude,
  instanceId,
  driver,
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

type CloudVm = Effect.Success<ReturnType<typeof CloudVmFake.make>>;

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  /** Boat, for a laptop with a key and cloud delegation turned on. */
  cloud?: CloudVm,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const laptopProject: Project = {
      id: ProjectId.make("project:laptop"),
      title: "app",
      workspaceRoot: "/home/me/app",
      // A cold enrichment cache: the project itself reports no identity yet.
      repositoryIdentity: null,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    };
    const laptopRepoIdentity: RepositoryIdentity = {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    };
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        Layer.merge(
          CloudDelegation.layer,
          CloudTaskCalls.layer.pipe(Layer.provide(CloudFollowUps.layer)),
        ),
      ),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.effect(
              ProjectService.ProjectService,
              Effect.map(ProjectService.ProjectService, (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () => Effect.succeedSome(laptopProject),
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.effect(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              Effect.map(RepositoryIdentityResolver.RepositoryIdentityResolver, (real) =>
                RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                  ...real,
                  resolve: (cwd) =>
                    Effect.succeed(cwd === "/home/me/app" ? laptopRepoIdentity : null),
                }),
              ),
            ),
          ),
        ),
      ),
      Layer.provide(cloud?.layer ?? Layer.empty),
      Layer.provide(
        Layer.merge(
          ProviderRegistryMock.layer([laptopCodex]),
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
        ),
      ),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      tools: server.tools,
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  /** True drops the read; a message refuses it as an invalid call. */
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean | string | undefined,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        const dropped = dropRead?.(rpc.params.arguments);
        if (typeof dropped === "string") {
          const error = { code: -32602, message: dropped };
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: rpc.id, error }));
        }
        if (dropped) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly box?: BoxOptions;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread, options?.box);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(database, offers);
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection);
    return { thread, b, offers, database, a };
  });

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("preserves remote observation guards with no active parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.reply, "Remote result remains available.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );

      const parent = yield* a.projections.getThreadRecords(parentThreadId, ["runs", "subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      const parentRun = parent.runs.find((run) => run.id === parentRunId);
      if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
      const now = yield* DateTime.now;
      const completedParentRun: OrchestrationV2Run = {
        ...parentRun,
        status: "completed",
        completedAt: now,
      };
      yield* a.sink.write({
        commandId: CommandId.make("command:change-remote-result-observer"),
        events: [
          {
            id: EventId.make("event:change-remote-result-observer"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: completedParentRun.id,
            providerInstanceId: completedParentRun.providerInstanceId,
            occurredAt: now,
            payload: completedParentRun,
          },
        ],
      });

      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.isError).toBe(true);
      expect(status.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "parent_not_active",
            message: "The calling provider no longer owns an active thread run.",
          }),
        },
      ]);
      const unacknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
      expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      // The parent runs with full access; the link allows less.
      const { thread, a } = yield* setupDelegation({
        access: "auto-accept-edits",
        parentModelSelection,
      });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        const { thread, a } = yield* setupDelegation({
          access,
          parentModelSelection: { ...modelSelection, options: [effort, mode] },
        });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there runs on it with the options saved there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b } = yield* setupDelegation();
      const saved = {
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      yield* b.settings.updateSettings({ defaultModelSelection: saved });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(saved);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, b, a } = yield* setupDelegation();

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupDelegation();

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports the failed remote run's error instead of its earlier reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Working before the provider failed.");
      const error = "Provider failed: authentication expired on the destination.";
      yield* Ref.set(thread.error, error);
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        result: error,
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "failed",
        summary: error,
        latestTerminalStatus: "failed",
        latestTerminalSummary: null,
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const { thread, a } = yield* setupDelegation();
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          expect(pages[0]).toMatchObject({ view: "activity", maxCharsPerItem: 20_000 });
          // Only the newest page carries whole texts; a result further back is read on its own.
          for (const read of pages.slice(1)) expect(read.maxCharsPerItem).toBe(1);
          const cursors = pages.map((read) => read.beforePosition ?? -1);
          expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
          expect(cursors).toEqual([...new Set(cursors)].sort((left, right) => right - left));
          if (scenario === "tail-error") expect(pages).toHaveLength(1);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

const refusals = {
  "older-peer":
    "Invalid parameters for tool 't3_thread_read': Unknown argument \"beforePosition\". Accepted arguments: threadId, afterPosition.",
  "oldest-peer":
    "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"beforePosition\"]",
};

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "late-item",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "interrupted",
  "older-peer",
  "oldest-peer",
] as const)("reads a task's reply from the newest page back (%s)", (scenario) =>
  Effect.gen(function* () {
    const refusal =
      scenario === "older-peer" || scenario === "oldest-peer" ? refusals[scenario] : undefined;
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch, (input) =>
      input.beforePosition === undefined ? undefined : refusal,
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a } = yield* setupDelegation();
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: "assistant_message",
          }));
        const last = ["terminal", "long", "no-run", "interrupted"].includes(scenario);
        const timeline: Array<TimelineEntry> = [
          ...history(150, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          // One full page, so the reply is the first item of the next.
          ...(last ? [] : history(scenario === "late-item" ? 10 : 200, boxLaterRunId, "later")),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, scenario === "late-item" ? 10 : 100);
        const changed =
          scenario === "growing"
            ? [...timeline, ...history(101, boxLaterRunId, "growth")]
            : scenario === "shrinking"
              ? timeline.slice(0, 151)
              : scenario === "late-item"
                ? [...history(1, boxRunId, "late"), ...timeline]
                : undefined;
        if (changed !== undefined) {
          yield* Ref.set(thread.beforeNextPage, Ref.set(thread.timeline, changed));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeNextPage,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status = scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:next-page"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        const cursors = pages.map((read) => read.beforePosition);
        expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
        if (last) expect(pages).toHaveLength(1);
        if (refusal !== undefined) {
          // Asked once, then scanned from the start with the cursor every peer accepts.
          expect(cursors.slice(1).every((cursor) => cursor === undefined)).toBe(true);
          expect(pages.at(1)?.afterPosition).toBe(0);
        }
        // Positions that moved between two pages start the read over.
        const restarts = cursors.filter((cursor) => cursor === Number.MAX_SAFE_INTEGER).length;
        expect(restarts).toBe(scenario === "late-item" || scenario === "shrinking" ? 2 : 1);
        const refills = reads.filter((read) => read.itemId !== undefined);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation();

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { database, a } = yield* setupDelegation();

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up is still a task when an old run of its parent cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, database, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      const now = yield* DateTime.now;
      const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = runs.find((candidate) => candidate.id === parentRunId)!;
      const oldRunId = RunId.make("run:laptop-parent:old");
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-old-run"),
        events: [
          {
            id: EventId.make("event:seed-old-run:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: oldRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              id: oldRunId,
              ordinal: run.ordinal + 1,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${oldRunId}`;

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toHaveProperty("taskId");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const { thread, b, a } = yield* setupDelegation({ startRemote: true });
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect("a linked question wakes its parent once and an answer withdraws the queued wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request:node-version"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:box"),
        },
        createdAt: now,
        resolvedAt: null,
      } as const;
      const event = {
        id: EventId.make("event:question"),
        type: "runtime-request.updated",
        threadId: remoteThreadId,
        runId: run.id,
        occurredAt: now,
        payload: request,
      } as const;
      yield* a.sink.write({ events: [event] });
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      yield* a.sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:answered"),
            payload: { ...request, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === wake.id &&
              event.payload.status === "cancelled",
          ),
          Stream.runHead,
        );
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents.find((task) => task.id === started)?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued" });

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther(true, true);
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued", workState: "working" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, "started");
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, queued } = yield* followUpsBehindEachOther();
        reads.length = 0;
        yield* Ref.set(thread.pageSize, 100);
        // A different turn gave the same answer. It still gets its own delivery.
        yield* Ref.set(thread.laterReply, "All green.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
        for (const task of tasks) {
          expect(task).toMatchObject({ status: "completed", result: "All green." });
        }
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const deliveries = parent.runs.flatMap(
          (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
        );
        expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
        expect(reads).toHaveLength(1);
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delegations stay in the peer project root unless worktree isolation is asked for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-remote-delegation-repo-",
      });
      const runGit = (args: ReadonlyArray<string>) =>
        spawner
          .exitCode(ChildProcess.make("git", [...args], { cwd: repo }))
          .pipe(Effect.tap((code) => Effect.sync(() => expect(code).toBe(0))));
      yield* runGit(["init", "-b", "main"]);
      yield* runGit([
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ]);
      // The peer defaults new threads to worktrees, which a task without worktree isolation must not inherit.
      const { thread, a } = yield* setupDelegation({
        box: { defaultThreadEnvMode: "worktree", workspaceRoot: repo },
      });
      const target = {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      };

      const shared = yield* a.call("delegate_task", {
        task: "Inspect the repo in place.",
        target,
        isolation: "shared",
        clientRequestId: "shared",
      });
      expect(shared.isError, JSON.stringify(shared.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const omitted = yield* a.call("delegate_task", {
        task: "Inspect the repo with default isolation.",
        target,
        clientRequestId: "omitted",
      });
      expect(omitted.isError, JSON.stringify(omitted.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const worktree = yield* a.call("delegate_task", {
        task: "Edit in a separate worktree.",
        target,
        isolation: "worktree",
        clientRequestId: "worktree",
      });
      expect(worktree.isError, JSON.stringify(worktree.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toMatchObject({
        type: "worktree",
        startFromOrigin: true,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

/** A laptop that may delegate to Cloud, with its parent mid-turn, and the VM it gets. */
const setupCloud = Effect.gen(function* () {
  const cloud = yield* CloudVmFake.make();
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const openLaptop = makeLaptop(database, offers, undefined, undefined, cloud);
  const a = yield* openLaptop;
  yield* seedParent(a);
  /** A row of the log that cannot be decoded between `corrupt` and `repair`. */
  const unreadableRow = Effect.fnUntraced(function* (
    table: "nodes" | "provider_threads",
    id: string,
  ) {
    const sql = Context.get(database, SqlClient.SqlClient);
    const rows = sql.literal(`orchestration_v2_projection_${table}`);
    const key = sql.literal(table === "nodes" ? "node_id" : "provider_thread_id");
    const write = (payload: string) =>
      sql`UPDATE ${rows} SET payload_json = ${payload} WHERE ${key} = ${id}`.pipe(Effect.orDie);
    const [row] = yield* sql<{
      readonly payload_json: string;
    }>`SELECT payload_json FROM ${rows} WHERE ${key} = ${id}`;
    return { corrupt: write("{}"), repair: write(row!.payload_json) };
  });
  return { cloud, openLaptop, a, unreadableRow };
});

const cloudScope = { ...parentScope, boatKey: true, cloudDelegation: true };

const delegateToCloud = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  args: Record<string, unknown> = {},
  scope: McpInvocationContext.McpInvocationScope = cloudScope,
) =>
  laptopEnv.call(
    "delegate_task",
    {
      task: "Review the checkout.",
      target: { environmentId: "Cloud", size: "small" },
      clientRequestId: "review-17",
      ...args,
    },
    scope,
  );

interface CloudDelegated {
  readonly taskId: NodeId;
  readonly status: string;
  readonly clientRequestId: string;
  readonly remoteChild: { readonly environmentId: string; readonly threadId: ThreadId };
}
const acceptedByCloud = (result: {
  readonly isError?: boolean | undefined;
  readonly content: unknown;
}) => {
  expect(result.isError, JSON.stringify(result.content)).toBe(false);
  return (result as unknown as { readonly structuredContent: CloudDelegated }).structuredContent;
};

const vmRunId = RunId.make("run:vm-1");
/** The VM took the launch, but its answer got lost. */
const runOnVm = Effect.fnUntraced(function* (
  cloud: CloudVm,
  status: "running" | "completed",
  reply: string | null = null,
) {
  const [request] = (yield* Ref.get(cloud.staged)).values();
  if (request === undefined) return yield* Effect.die("Nothing was staged.");
  const run = { runId: vmRunId, messageId: request.ids.messageId, status, reply };
  yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, runs: [run] }));
  return request.ids;
});
/** The VM answers for the launch, with a run that is in `status`. */
const launchOnVm = Effect.fnUntraced(function* (
  cloud: CloudVm,
  status: "running" | "completed",
  reply: string | null = null,
) {
  const { threadId, messageId } = yield* runOnVm(cloud, status, reply);
  yield* SubscriptionRef.update(cloud.vm, (state) => ({
    ...state,
    delivery: {
      state: "launched" as const,
      receipt: {
        threadId,
        messageId,
        runId: vmRunId,
        modelSelection: { ...modelSelection, model: "gpt-5.4-on-vm" },
      },
    },
  }));
});
const finishOnVm = (cloud: CloudVm, reply: string) =>
  SubscriptionRef.update(cloud.vm, (state) => ({
    ...state,
    runs: state.runs.map((run) =>
      run.status === "running" ? { ...run, status: "completed" as const, reply } : run,
    ),
  }));

const tasksOf = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv.projections
    .getThreadRecords(parentThreadId, ["subagents"])
    .pipe(Effect.map(({ subagents }) => subagents));

/** The task once `done` holds for it. */
const taskWhen = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  done: (task: OrchestrationV2Subagent) => boolean,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filterMap(({ event }) =>
        event.type === "subagent.updated" && done(event.payload)
          ? Result.succeed(event.payload)
          : Result.failVoid,
      ),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

it.effect("a cloud task is recorded before its VM starts, and keeps the run that answered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const recorded: Array<[string, number]> = [];
      const count = (call: string) =>
        tasksOf(a).pipe(
          Effect.orDie,
          Effect.map((tasks) => recorded.push([call, tasks.length])),
        );
      yield* Ref.set(cloud.during, { stage: count("stage"), release: count("release") });

      const delegated = acceptedByCloud(yield* delegateToCloud(a));
      expect(delegated).toMatchObject({
        status: "queued",
        childThreadId: null,
        clientRequestId: "review-17",
        remoteChild: { label: "Cloud" },
      });
      // It ended before the laptop heard that it started.
      const checkout = { version: "version-1", base: "commit-1" };
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, checkout }));
      yield* launchOnVm(cloud, "completed", "No findings.");
      const { taskId } = delegated;
      const task = yield* taskResult(a, taskId);
      expect(recorded).toEqual([
        ["stage", 0],
        ["release", 1],
      ]);
      expect(task).toMatchObject({
        status: "completed",
        result: "No findings.",
        model: "gpt-5.4-on-vm",
        remoteCheckout: checkout,
        remoteChild: {
          runId: vmRunId,
          stoppedThere: true,
          cloud: { size: "small", isolation: "shared" },
        },
      });
      const status = yield* a.call("task_status", { taskId }, cloudScope);
      expect(status.structuredContent).toMatchObject({
        summary: "No findings.",
        next: expect.stringContaining(`t3_cloud_get_task_work with taskId "${taskId}"`),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud task that cannot be recorded starts no VM until a repeat records it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a, unreadableRow } = yield* setupCloud;
      const parentRow = yield* unreadableRow("provider_threads", "provider-thread:laptop-parent");
      yield* Ref.set(cloud.during, { stage: parentRow.corrupt });
      const refused = yield* delegateToCloud(a);
      expect(refused.isError).toBe(true);
      expect(yield* tasksOf(a)).toEqual([]);
      // The repeat still needs the files, so nothing takes them back.
      expect(yield* SubscriptionRef.get(cloud.calls)).toEqual(["stage"]);

      yield* Ref.set(cloud.during, {});
      yield* parentRow.repair;
      const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
      expect((yield* tasksOf(a)).map((task) => task.id)).toEqual([taskId]);
      yield* launchOnVm(cloud, "completed", "No findings.");
      expect(yield* taskResult(a, taskId)).toMatchObject({ result: "No findings." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a cloud task starts although its release and its start could not be saved at first",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cloud, openLaptop, unreadableRow } = yield* setupCloud;
        const retries = yield* steppedRetries;
        const a = yield* openLaptop.pipe(
          Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        );
        yield* Ref.set(cloud.refusesRelease, true);
        const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
        yield* Queue.take(retries.failed);
        yield* Ref.set(cloud.refusesRelease, false);
        yield* Queue.offer(retries.retry, undefined);
        const taskNode = yield* unreadableRow("nodes", taskId);
        yield* taskNode.corrupt;
        yield* launchOnVm(cloud, "running");
        yield* Queue.take(retries.failed);
        yield* taskNode.repair;
        yield* Queue.offer(retries.retry, undefined);
        const task = yield* taskWhen(a, ({ status }) => status === "running");
        expect(task.remoteChild?.runId).toBe(vmRunId);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a message to a busy cloud child is a task once, also after a failed record", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a, unreadableRow } = yield* setupCloud;
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "running");
      yield* taskWhen(a, ({ status }) => status === "running");
      const send = (args: object) =>
        a.call(
          "t3_thread_send",
          {
            environmentId: remoteChild.environmentId,
            threadId: remoteChild.threadId,
            message: "Check the tests too.",
            mode: "queue",
            ...args,
          },
          cloudScope,
        );
      const parentRow = yield* unreadableRow("provider_threads", "provider-thread:laptop-parent");
      yield* Ref.set(cloud.during, { send: parentRow.corrupt });
      const unrecorded = yield* send({});
      expect(unrecorded.isError).toBe(true);
      const clientRequestId = /clientRequestId \W*([\w-]+)/.exec(
        JSON.stringify(unrecorded.content),
      )?.[1];
      expect(clientRequestId).toBeDefined();

      yield* Ref.set(cloud.during, {});
      yield* parentRow.repair;
      const repeats = [yield* send({ clientRequestId }), yield* send({ clientRequestId })];
      const followUps = (yield* tasksOf(a)).filter((task) => task.id !== taskId);
      expect(followUps).toMatchObject([{ status: "pending", remoteChild: { runId: "run:vm-2" } }]);
      const followUpId = followUps[0]!.id;
      expect(repeats.map((sent) => sent.structuredContent)).toMatchObject([
        { taskId: followUpId },
        { taskId: followUpId },
      ]);

      // Only the run of the cancelled task ends, and cancelling it again reaches nothing.
      yield* a.call("task_cancel", { taskId }, cloudScope);
      yield* a.call("task_cancel", { taskId }, cloudScope);
      const interrupts = yield* Ref.get(cloud.interrupts);
      expect(interrupts).toMatchObject([{ runId: vmRunId }]);
      expect(interrupts[0]?.stop).toBeUndefined();
      yield* SubscriptionRef.update(cloud.vm, (state) => ({
        ...state,
        runs: state.runs.map((run) => ({
          ...run,
          status: "completed" as const,
          reply: "The tests pass.",
        })),
      }));
      expect(yield* taskResult(a, followUpId)).toMatchObject({
        status: "completed",
        result: "The tests pass.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A cloud child that ended, and a laptop that stops while it sends the child other messages. */
const crashDuringSend = Effect.fnUntraced(function* (
  { cloud, openLaptop }: Effect.Success<typeof setupCloud>,
  at: "send" | "answer",
  messages = ["Check the tests."],
) {
  const first = yield* Scope.fork(yield* Effect.scope);
  const before = yield* openLaptop.pipe(Scope.provide(first));
  const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(before));
  yield* launchOnVm(cloud, "completed", "No findings.");
  yield* taskResult(before, taskId);
  yield* Ref.set(cloud.during, { [at]: Effect.never });
  const { environmentId, threadId } = remoteChild;
  for (const [index, message] of messages.entries()) {
    const clientRequestId = `message-${index + 1}`;
    yield* before
      .call("t3_thread_send", { environmentId, threadId, message, clientRequestId }, cloudScope)
      .pipe(Effect.forkIn(first));
    yield* cloud.awaitCall(at, index + 1);
  }
  yield* Scope.close(first, Exit.void);
  yield* Ref.set(cloud.during, {});
  yield* SubscriptionRef.set(cloud.calls, []);
  return { taskId, remoteChild };
});
const isFollowUpOf =
  (taskId: NodeId) =>
  ({ id }: OrchestrationV2Subagent) =>
    id !== taskId;

it.effect("a message that the cloud child got right before a crash still gets its task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const setup = yield* setupCloud;
      const { cloud, openLaptop } = setup;
      const { taskId } = yield* crashDuringSend(setup, "answer");
      const after = yield* openLaptop;
      const followUp = yield* taskWhen(after, isFollowUpOf(taskId));
      expect(followUp.remoteChild?.runId).toBe("run:vm-2");
      yield* finishOnVm(cloud, "The tests pass.");
      expect(yield* taskResult(after, followUp.id)).toMatchObject({ result: "The tests pass." });
      expect(yield* tasksOf(after)).toHaveLength(2);
      expect((yield* SubscriptionRef.get(cloud.calls)).includes("send")).toBe(false);
      yield* cloud.followUpsSettled;
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a message that never left before a crash is reported as lost", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const setup = yield* setupCloud;
      const { taskId } = yield* crashDuringSend(setup, "send");
      const after = yield* setup.openLaptop;
      const lost = yield* taskWhen(
        after,
        (task) => isFollowUpOf(taskId)(task) && task.result !== null,
      );
      expect(lost).toMatchObject({ status: "failed", prompt: "Check the tests." });
      expect(lost.result).toContain("did not get the message");
      expect((yield* SubscriptionRef.get(setup.cloud.calls)).includes("send")).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The newest run there, which the message started, becomes one of the user's that it only steered. */
const steersUsersRun = (cloud: CloudVm) =>
  SubscriptionRef.update(cloud.vm, (state) => ({
    ...state,
    runs: state.runs.map((run, index) =>
      index === state.runs.length - 1
        ? { ...run, messageId: MessageId.make("message:by-user"), joined: [run.messageId] }
        : run,
    ),
  }));

it.effect("a queued message found after a crash keeps waiting, and a cancel ends it for good", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const setup = yield* setupCloud;
      const { cloud, openLaptop } = setup;
      const { taskId, remoteChild } = yield* crashDuringSend(setup, "answer");
      yield* SubscriptionRef.update(cloud.vm, (state) => ({
        ...state,
        away: "asleep" as const,
        runs: state.runs.map((run) =>
          run.status === "running" ? { ...run, status: "queued" as const } : run,
        ),
      }));
      const after = yield* openLaptop;
      const followUp = yield* taskWhen(after, isFollowUpOf(taskId));
      yield* cloud.awaitCall("awaitAwake");
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: null }));
      const bound = yield* taskWhen(
        after,
        ({ id, remoteChild }) => id === followUp.id && remoteChild?.runId !== undefined,
      );
      expect(bound).toMatchObject({ status: "pending", remoteChild: { runId: "run:vm-2" } });

      yield* after.call("task_cancel", { taskId: followUp.id }, cloudScope);
      const { environmentId, threadId } = remoteChild;
      const repeated = yield* after.call(
        "t3_thread_send",
        { environmentId, threadId, message: "Check the tests.", clientRequestId: "message-1" },
        cloudScope,
      );
      expect(JSON.stringify(repeated.content)).toContain("ended as cancelled");
      expect((yield* SubscriptionRef.get(cloud.calls)).includes("send")).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "after a crash, a message that only steered the user's run takes nothing from it, cancelled %s",
  (isCancelled) =>
    Effect.scoped(
      Effect.gen(function* () {
        const setup = yield* setupCloud;
        const { cloud, openLaptop } = setup;
        const { taskId } = yield* crashDuringSend(setup, "answer");
        yield* steersUsersRun(cloud);
        yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "asleep" as const }));
        const after = yield* openLaptop;
        const { id } = yield* taskWhen(after, isFollowUpOf(taskId));
        yield* cloud.awaitCall("awaitAwake");
        if (isCancelled) yield* after.call("task_cancel", { taskId: id }, cloudScope);
        yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: null }));
        const ended = yield* taskWhen(
          after,
          (task) => task.id === id && task.remoteChild?.stoppedThere === true,
        );
        expect(ended.status).toBe(isCancelled ? "cancelled" : "completed");
        expect(ended.result).toContain(isCancelled ? "Cancelled" : "no answer of its own");
        expect(ended.remoteChild?.runId).toBeUndefined();
        expect(yield* Ref.get(cloud.interrupts)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([true, false])(
  "after a crash, a message to a VM that sleeps since waits for it to wake, arrived %s",
  (arrived) =>
    Effect.scoped(
      Effect.gen(function* () {
        const setup = yield* setupCloud;
        const { cloud, openLaptop } = setup;
        const { taskId, remoteChild } = yield* crashDuringSend(setup, "answer");
        yield* SubscriptionRef.update(cloud.vm, (state) => ({
          ...state,
          away: "asleep" as const,
          runs: arrived ? state.runs : state.runs.slice(0, 1),
        }));
        const after = yield* openLaptop;
        const followUp = yield* taskWhen(after, isFollowUpOf(taskId));
        expect(followUp).toMatchObject({ status: "pending", result: null });
        yield* cloud.awaitCall("awaitAwake");
        const status = yield* after.call("task_status", { taskId: followUp.id }, cloudScope);
        expect(status.structuredContent).toMatchObject({
          status: "queued",
          next: expect.stringContaining("not known"),
        });
        expect((yield* SubscriptionRef.get(cloud.calls)).includes("send")).toBe(false);

        yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: null }));
        yield* finishOnVm(cloud, "The tests pass.");
        const ended = yield* taskResult(after, followUp.id);
        expect(ended?.status).toBe(arrived ? "completed" : "failed");
        expect(ended?.result).toContain(arrived ? "The tests pass." : "did not get the message");
        if (arrived) return;
        // A lost message has its answer. Another attempt is another message, with its own task.
        yield* Ref.set(cloud.sends, new Map());
        const { environmentId, threadId } = remoteChild;
        const send = (clientRequestId: string) =>
          after.call(
            "t3_thread_send",
            { environmentId, threadId, message: "Check the tests.", clientRequestId },
            cloudScope,
          );
        expect(JSON.stringify((yield* send("message-1")).content)).toContain("ended as failed");
        const again = yield* send("message-2");
        expect(again.isError, JSON.stringify(again.content)).toBe(false);
        expect(yield* tasksOf(after)).toHaveLength(3);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("messages cancelled while the VM sleeps are not sent again, and each run ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const setup = yield* setupCloud;
      const { cloud, openLaptop } = setup;
      const messages = ["Check the tests.", "And the docs."];
      const { taskId, remoteChild } = yield* crashDuringSend(setup, "answer", messages);
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "asleep" as const }));
      const after = yield* openLaptop;
      const followUps = yield* Effect.forEach(messages, (message) =>
        taskWhen(after, ({ prompt }) => prompt === message),
      );
      const { environmentId, threadId } = remoteChild;
      const send = (message: string, clientRequestId: string) =>
        after.call(
          "t3_thread_send",
          { environmentId, threadId, message, clientRequestId },
          cloudScope,
        );
      const other = yield* send("Check the types.", "message-1");
      expect(JSON.stringify(other.content)).toContain("already used for another message");
      for (const { id } of followUps) yield* after.call("task_cancel", { taskId: id }, cloudScope);
      const repeated = yield* send("Check the tests.", "message-1");
      expect(JSON.stringify(repeated.content)).toContain("ended as cancelled");
      expect((yield* SubscriptionRef.get(cloud.calls)).includes("send")).toBe(false);

      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: null }));
      for (const { id } of followUps) {
        yield* taskWhen(after, (task) => task.id === id && task.remoteChild?.stoppedThere === true);
      }
      const stopped = (yield* Ref.get(cloud.interrupts)).map(({ runId }) => runId);
      expect(stopped.toSorted()).toEqual(["run:vm-2", "run:vm-3"]);
      expect((yield* tasksOf(after)).filter(isFollowUpOf(taskId))).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a crash during the repeat of a delivered message leaves its task alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, openLaptop } = yield* setupCloud;
      const first = yield* Scope.fork(yield* Effect.scope);
      const before = yield* openLaptop.pipe(Scope.provide(first));
      const { remoteChild } = acceptedByCloud(yield* delegateToCloud(before));
      yield* launchOnVm(cloud, "running");
      yield* taskWhen(before, ({ status }) => status === "running");
      const { environmentId, threadId } = remoteChild;
      const message = "Check the tests.";
      const send = before.call(
        "t3_thread_send",
        { environmentId, threadId, message, mode: "queue", clientRequestId: "message-1" },
        cloudScope,
      );
      expect((yield* send).isError).toBe(false);
      // Recovery cannot ask the VM either, so only the log knows that the message arrived.
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "asleep" as const }));
      yield* Ref.set(cloud.during, { send: Effect.never });
      yield* send.pipe(Effect.forkIn(first));
      yield* cloud.awaitCall("send", 2);
      yield* Scope.close(first, Exit.void);
      yield* Ref.set(cloud.during, {});

      const after = yield* openLaptop;
      yield* cloud.followUpsSettled;
      const followUp = yield* taskWhen(after, ({ prompt }) => prompt === message);
      yield* SubscriptionRef.update(cloud.vm, (state) => ({
        ...state,
        away: null,
        runs: state.runs.map((run) => ({ ...run, status: "completed" as const, reply: "Passed." })),
      }));
      yield* after.remote.start();
      expect(yield* taskResult(after, followUp.id)).toMatchObject({ result: "Passed." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent deleted while its message looks at a sleeping VM does not wake it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "completed", "No findings.");
      yield* taskResult(a, taskId);
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "asleep" as const }));
      const deleteParent = a.threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete-parent"),
        threadId: parentThreadId,
      });
      yield* Ref.set(cloud.during, { send: deleteParent.pipe(Effect.orDie) });
      const { environmentId, threadId } = remoteChild;
      const sent = yield* a.call(
        "t3_thread_send",
        { environmentId, threadId, message: "Check the tests." },
        cloudScope,
      );
      expect(sent.isError).toBe(true);
      const calls = yield* SubscriptionRef.get(cloud.calls);
      expect(calls).toContain("send");
      expect(calls).not.toContain("wake");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stopped parent leaves a run alone that its message only steered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "completed", "No findings.");
      yield* taskResult(a, taskId);
      const stop = a.threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-parent"),
        threadId: parentThreadId,
      });
      yield* Ref.set(cloud.during, {
        answer: steersUsersRun(cloud).pipe(
          Effect.andThen(stop),
          Effect.orDie,
          Effect.andThen(Effect.never),
        ),
      });
      const { environmentId, threadId } = remoteChild;
      yield* a.call(
        "t3_thread_send",
        { environmentId, threadId, message: "Check the tests." },
        cloudScope,
      );
      yield* cloud.followUpsSettled;
      expect(yield* Ref.get(cloud.interrupts)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("nothing goes on in the cloud child for a parent that was stopped during its send", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "completed", "No findings.");
      yield* taskResult(a, taskId);
      const stop = a.threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop-parent"),
        threadId: parentThreadId,
      });
      yield* Ref.set(cloud.during, {
        answer: stop.pipe(Effect.orDie, Effect.andThen(Effect.never)),
      });
      const { environmentId, threadId } = remoteChild;
      const send = (message: string) =>
        a.call("t3_thread_send", { environmentId, threadId, message }, cloudScope);
      expect(JSON.stringify((yield* send("Check the tests.")).content)).toContain("was stopped");
      yield* cloud.followUpsSettled;
      expect(yield* Ref.get(cloud.interrupts)).toMatchObject([{ runId: "run:vm-2" }]);
      expect(yield* tasksOf(a)).toHaveLength(1);

      yield* SubscriptionRef.set(cloud.calls, []);
      expect((yield* send("And the docs.")).isError).toBe(true);
      expect((yield* SubscriptionRef.get(cloud.calls)).includes("send")).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("one cloud request makes one task, also from a new provider session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const [first, second] = yield* Effect.all([delegateToCloud(a), delegateToCloud(a)], {
        concurrency: "unbounded",
      });
      const reconnected = yield* delegateToCloud(
        a,
        {},
        {
          ...cloudScope,
          requestNamespace: "provider-session:reconnected",
          thread: { ...cloudScope.thread!, providerSessionId: "provider-session:reconnected" },
        },
      );
      const { taskId } = acceptedByCloud(first);
      expect(acceptedByCloud(second).taskId).toBe(taskId);
      expect(acceptedByCloud(reconnected).taskId).toBe(taskId);
      expect((yield* tasksOf(a)).map((task) => task.id)).toEqual([taskId]);
      expect((yield* SubscriptionRef.get(cloud.calls)).filter((call) => call === "stage")).toEqual([
        "stage",
      ]);

      const changed = yield* delegateToCloud(a, { task: "Fix the checkout." });
      expect(JSON.stringify(changed.content)).toContain("already used for another cloud task");
      const another = yield* delegateToCloud(a, { clientRequestId: "review-18" });
      expect(acceptedByCloud(another).taskId).not.toBe(taskId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { ends: "task_cancel", withdraws: "withdrawn", status: "cancelled" },
  { ends: "the parent's Stop", withdraws: "mayRun", status: "interrupted" },
] as const)(
  "$ends before the launch takes the VM back, which is $withdraws",
  ({ ends, withdraws, status }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cloud, openLaptop, a } = yield* setupCloud;
        yield* Ref.set(cloud.withdraws, withdraws);
        const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
        yield* cloud.awaitCall("release");
        if (withdraws === "mayRun") {
          // It ran to its end there, and then the user went on in the same thread.
          yield* runOnVm(cloud, "completed", "No findings.");
          const messageId = MessageId.make("message:by-user");
          const ofUser = { runId: RunId.make("run:by-user"), messageId, reply: null };
          yield* SubscriptionRef.update(cloud.vm, (state) => ({
            ...state,
            runs: [...state.runs, { ...ofUser, status: "running" as const }],
          }));
        }
        if (ends === "task_cancel") {
          yield* a.call("task_cancel", { taskId }, cloudScope);
        } else {
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop-cloud-task"),
          });
        }
        const task = yield* taskWhen(a, ({ remoteChild }) => remoteChild?.stoppedThere === true);
        expect(task.status).toBe(status);
        const calls = yield* SubscriptionRef.get(cloud.calls);
        expect(calls.filter((call) => call === "withdraw")).toEqual(["withdraw"]);
        const interrupts = yield* Ref.get(cloud.interrupts);
        expect(interrupts).toMatchObject(withdraws === "withdrawn" ? [] : [{ runId: vmRunId }]);
        expect(interrupts.some(({ stop }) => stop)).toBe(false);

        // A late answer of the VM and a restart leave it ended.
        yield* launchOnVm(cloud, "running");
        const restarted = yield* openLaptop;
        yield* SubscriptionRef.set(cloud.calls, []);
        yield* restarted.remote.start();
        yield* cloud.awaitCall("reconcile");
        expect(yield* SubscriptionRef.get(cloud.calls)).toEqual(["reconcile"]);
        expect((yield* Ref.get(cloud.reconciled)).at(-1)?.size).toBe(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a restarted laptop goes on with a cloud task that was not launched yet", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, openLaptop, a } = yield* setupCloud;
      const first = yield* Scope.fork(yield* Effect.scope);
      const before = yield* openLaptop.pipe(Scope.provide(first));
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(before));
      yield* cloud.awaitCall("release");
      yield* Scope.close(first, Exit.void);

      yield* SubscriptionRef.set(cloud.calls, []);
      yield* a.remote.start();
      yield* cloud.awaitCall("release");
      expect(yield* SubscriptionRef.get(cloud.calls)).toEqual(["reconcile", "look", "release"]);
      expect(yield* Ref.get(cloud.reconciled)).toEqual([new Set([remoteChild.threadId])]);
      yield* launchOnVm(cloud, "completed", "No findings.");
      expect(yield* taskResult(a, taskId)).toMatchObject({ result: "No findings." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud delivery that may still go on owes its stop until it is taken back", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, openLaptop } = yield* setupCloud;
      const retries = yield* steppedRetries;
      const a = yield* openLaptop.pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
      yield* cloud.awaitCall("release");
      yield* Ref.set(cloud.withdraws, "mayRun");
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "gone" as const }));
      yield* a.call("task_cancel", { taskId }, cloudScope);
      yield* Queue.take(retries.failed);
      expect((yield* tasksOf(a))[0]?.remoteChild?.stoppedThere).not.toBe(true);

      yield* Ref.set(cloud.withdraws, "withdrawn");
      yield* Queue.offer(retries.retry, undefined);
      const task = yield* taskWhen(a, ({ remoteChild }) => remoteChild?.stoppedThere === true);
      expect(task.status).toBe("cancelled");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud task cancelled right before a crash is taken back, not released again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, openLaptop, a } = yield* setupCloud;
      const first = yield* Scope.fork(yield* Effect.scope);
      const before = yield* openLaptop.pipe(Scope.provide(first));
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(before));
      yield* cloud.awaitCall("release");
      yield* Ref.set(cloud.during, { withdraw: Effect.never });
      yield* before.call("task_cancel", { taskId }, cloudScope);
      yield* cloud.awaitCall("withdraw");
      yield* Scope.close(first, Exit.void);

      yield* Ref.set(cloud.during, {});
      yield* SubscriptionRef.set(cloud.calls, []);
      yield* a.remote.start();
      const task = yield* taskWhen(a, (seen) => seen.remoteChild?.stoppedThere === true);
      expect(task.status).toBe("cancelled");
      const calls = yield* SubscriptionRef.get(cloud.calls);
      expect(calls.slice(0, 2)).toEqual(["withdraw", "reconcile"]);
      expect(calls).not.toContain("release");
      expect(yield* Ref.get(cloud.reconciled)).toEqual([new Set([remoteChild.threadId])]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    delivery: { state: "failed", message: "Boat refused the VM.", mayRun: false },
    result: "Boat refused the VM.",
    status: "failed",
    stops: false,
  },
  {
    delivery: { state: "failed", message: "The VM stopped answering.", mayRun: true },
    result: "The VM stopped answering.",
    status: "interrupted",
    stops: true,
  },
  {
    delivery: { state: "lost" },
    result: "no longer has the files",
    status: "failed",
    stops: false,
  },
] as const)("a cloud delivery whose answer is $result ends its task", (ended) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      yield* Ref.set(cloud.withdraws, "mayRun");
      const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
      yield* runOnVm(cloud, "running");
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, delivery: ended.delivery }));
      const task = yield* taskWhen(
        a,
        ({ id, remoteChild }) => id === taskId && remoteChild?.stoppedThere === true,
      );
      expect(task.status).toBe(ended.status);
      expect(task.result).toContain(ended.result);
      expect((yield* SubscriptionRef.get(cloud.calls)).includes("interrupt")).toBe(ended.stops);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a sleeping cloud VM holds its task without being asked again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "running");
      yield* cloud.awaitCall("wait");
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "asleep" as const }));
      yield* cloud.awaitCall("awaitAwake");
      const asked = yield* SubscriptionRef.get(cloud.calls);
      yield* TestClock.adjust("2 hours");
      expect(yield* SubscriptionRef.get(cloud.calls)).toEqual(asked);

      const status = yield* a.call("task_status", { taskId }, cloudScope);
      expect(status.structuredContent).toMatchObject({
        status: "running",
        next: expect.stringContaining("asleep"),
      });

      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: null }));
      yield* finishOnVm(cloud, "No findings.");
      expect(yield* taskResult(a, taskId)).toMatchObject({
        status: "completed",
        result: "No findings.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud child's question wakes its parent, and task_status shows its approval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "running");
      yield* SubscriptionRef.update(cloud.vm, (state) => ({
        ...state,
        pendingQuestions: [RuntimeRequestId.make("request:1")],
      }));
      const asked = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "message.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "message.updated" && event.payload.text.includes(taskId)
              ? Result.succeed(event.payload.text)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      expect(asked).not.toContain("t3_pending_request");
      const status = yield* a.call("task_status", { taskId }, cloudScope);
      expect(status.structuredContent).toMatchObject({
        status: "running",
        hasPendingQuestion: true,
        pendingApproval: null,
        next: expect.stringContaining("user"),
      });

      const approval = {
        requestId: RuntimeRequestId.make("request:2"),
        kind: "command" as const,
        runId: vmRunId,
      };
      const needs = (pendingApproval: typeof approval | null) =>
        SubscriptionRef.update(cloud.vm, (state) => ({ ...state, pendingApproval }));
      yield* needs(approval);
      yield* cloud.awaitKnownApproval(approval.requestId);
      const blocked = yield* a.call("task_status", { taskId }, cloudScope);
      expect(blocked.structuredContent).toMatchObject({
        status: "running",
        pendingApproval: approval,
      });
      yield* needs(null);
      yield* cloud.awaitKnownApproval(null);
      const freed = yield* a.call("task_status", { taskId }, cloudScope);
      expect(freed.structuredContent).toMatchObject({ pendingApproval: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an approval on a cloud VM ends the parent's waits with the way to the child", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      yield* delegateToCloud(a);
      yield* launchOnVm(cloud, "running");
      const running = yield* taskWhen(a, ({ status }) => status === "running");
      // From here on nothing in the parent's log can wake the wait.
      const waiting = yield* delegateToCloud(a, { mode: "wait" }).pipe(Effect.forkScoped);
      yield* cloud.awaitCall("read");
      // Its first look has to end before the VM needs the approval.
      yield* a.call("task_status", { taskId: running.id }, cloudScope);
      const approval = {
        requestId: RuntimeRequestId.make("request:1"),
        kind: "command" as const,
        runId: vmRunId,
      };
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, pendingApproval: approval }));
      const { remoteChild, ...blocked } = acceptedByCloud(yield* Fiber.join(waiting));
      expect(blocked).toMatchObject({
        status: "running",
        pendingApproval: approval,
        waitTimedOut: false,
        link: expect.stringContaining(remoteChild.threadId),
      });
      const { environmentId, threadId } = remoteChild;
      yield* cloud.awaitKnownApproval(approval.requestId);
      const waited = yield* a.call(
        "t3_thread_wait",
        { environmentId, threadId, runId: vmRunId },
        cloudScope,
      );
      expect(waited.isError, JSON.stringify(waited.content)).toBe(false);
      expect(waited.structuredContent).toMatchObject({
        pendingApproval: approval,
        next: expect.stringContaining(threadId),
      });
      yield* SubscriptionRef.update(cloud.vm, (state) => ({
        ...state,
        away: "unreachable" as const,
      }));
      const unread = yield* a.call("task_status", { taskId: running.id }, cloudScope);
      expect(unread.structuredContent).toMatchObject({ pendingApproval: approval });
      const other = yield* a.call("t3_thread_list", { environmentId }, cloudScope);
      expect(JSON.stringify(other.content)).toContain("does not work on the VM");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud child's question reaches its parent although the log refused it at first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, openLaptop, unreadableRow } = yield* setupCloud;
      const retries = yield* steppedRetries;
      const first = yield* Scope.fork(yield* Effect.scope);
      const a = yield* openLaptop.pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
        Scope.provide(first),
      );
      const { taskId } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "running");
      yield* cloud.awaitKnownApproval(null);
      const parentRow = yield* unreadableRow("provider_threads", "provider-thread:laptop-parent");
      yield* parentRow.corrupt;
      yield* SubscriptionRef.update(cloud.vm, (state) => ({
        ...state,
        pendingQuestions: [RuntimeRequestId.make("request:1")],
      }));
      yield* Queue.take(retries.failed);
      yield* parentRow.repair;
      yield* Queue.offer(retries.retry, undefined);
      const asked = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "message.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) => event.type === "message.updated" && event.payload.text.includes(taskId),
          ),
          Stream.runHead,
        );
      expect(Option.isSome(asked)).toBe(true);

      // Once the parent no longer waits with it, a restart does not ask it again.
      yield* Scope.close(first, Exit.void);
      const after = yield* openLaptop;
      const { runs } = yield* after.projections.getThreadRecords(parentThreadId, ["runs"], {
        runStatuses: ["queued"],
      });
      yield* after.threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:drop-question"),
        threadId: parentThreadId,
        runId: runs[0]!.id,
      });
      const before = yield* after.threads.getThreadEventSequence(parentThreadId);
      yield* SubscriptionRef.set(cloud.calls, []);
      yield* after.remote.start();
      yield* cloud.awaitCall("wait", 2);
      expect(yield* after.threads.getThreadEventSequence(parentThreadId)).toBe(before);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** What the VM's disk says of the message with this id. */
const leftOnVm = (child: CloudDelegated["remoteChild"], messageId: string, text: string) => ({
  threadId: child.threadId,
  messageId: MessageId.make(messageId),
  launchRunId: vmRunId,
  resultRunId: vmRunId,
  status: "completed" as const,
  text,
});

it.effect(
  "a cloud child that finished while this server was off answers once, without a wake",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cloud, openLaptop, a } = yield* setupCloud;
        const first = yield* Scope.fork(yield* Effect.scope);
        const before = yield* openLaptop.pipe(Scope.provide(first));
        const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(before));
        yield* launchOnVm(cloud, "running");
        const bound = yield* taskWhen(before, (task) => task.remoteChild?.runId === vmRunId);
        yield* Scope.close(first, Exit.void);

        yield* finishOnVm(cloud, "No findings.");
        yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "asleep" as const }));
        // A newer reply of the thread and its copy say nothing about this task.
        yield* SubscriptionRef.set(cloud.left, {
          results: [leftOnVm(remoteChild, "message:follow-up", "Another answer.")],
          missing: "no-proof",
          copy: { savedAt: "2026-12-01T10:00:00.000Z", workSavedAt: null },
        });
        yield* SubscriptionRef.set(cloud.calls, []);
        yield* a.remote.start();
        yield* cloud.awaitCall("awaitAwake");
        const open = yield* a.call("task_status", { taskId }, cloudScope);
        expect(open.structuredContent).toMatchObject({
          status: "running",
          summary: null,
          next: expect.stringContaining("shows no result"),
        });

        yield* SubscriptionRef.update(cloud.left, (left) => ({
          ...left,
          results: [
            ...left.results,
            {
              ...leftOnVm(remoteChild, bound.remoteChild!.cloud!.messageId, "No findings."),
              checkout: { version: null, base: null },
            },
          ],
        }));
        expect(yield* taskResult(a, taskId)).toMatchObject({
          status: "completed",
          result: "No findings.",
          remoteResultRunId: vmRunId,
          remoteChild: { stoppedThere: true },
        });
        expect(new Set(yield* SubscriptionRef.get(cloud.calls))).toEqual(
          new Set(["reconcile", "wait", "awaitAwake", "read"]),
        );

        // A VM that runs again and a later start find nothing left to do.
        yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: null }));
        const again = yield* openLaptop;
        expect(yield* again.projections.getOpenRemoteDelegatedTasks).toEqual([]);
        const { runs } = yield* again.projections.getThreadRecords(parentThreadId, ["runs"]);
        expect(runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? [])).toEqual([
          taskId,
        ]);
        // It left no files, so there is nothing to bring back.
        const status = yield* again.call("task_status", { taskId }, cloudScope);
        expect(status.structuredContent).not.toHaveProperty("next");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud task whose launch never answered takes its saved result after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, openLaptop, a } = yield* setupCloud;
      const first = yield* Scope.fork(yield* Effect.scope);
      const before = yield* openLaptop.pipe(Scope.provide(first));
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(before));
      yield* cloud.awaitCall("release");
      yield* Scope.close(first, Exit.void);

      const [request] = (yield* Ref.get(cloud.staged)).values();
      // Nothing of the disk is here until this server looks at it.
      const arrives = SubscriptionRef.update(cloud.left, (left) => ({
        ...left,
        results: [leftOnVm(remoteChild, request!.ids.messageId, "No findings.")],
      }));
      yield* Ref.set(cloud.during, { look: arrives });
      yield* SubscriptionRef.set(cloud.calls, []);
      yield* a.remote.start();
      expect(yield* taskResult(a, taskId)).toMatchObject({
        status: "completed",
        result: "No findings.",
        remoteResultRunId: vmRunId,
        remoteChild: { runId: vmRunId },
      });
      // A delivery would wake the VM.
      expect(yield* SubscriptionRef.get(cloud.calls)).toEqual(["reconcile", "look", "confirm"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { left: "Only a style issue.", status: "completed", result: "Only a style issue." },
  { left: null, status: "interrupted", result: "work as of 2026-12-02" },
] as const)("a cloud task whose VM is gone ends as $status", ({ left, result, status }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const { taskId, remoteChild } = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "running");
      yield* cloud.awaitCall("wait");
      const [request] = (yield* Ref.get(cloud.staged)).values();
      yield* SubscriptionRef.set(cloud.left, {
        results: left === null ? [] : [leftOnVm(remoteChild, request!.ids.messageId, left)],
        missing: "no-proof",
        copy: { savedAt: "2026-12-03T10:00:00.000Z", workSavedAt: "2026-12-02T10:00:00.000Z" },
      });
      yield* SubscriptionRef.update(cloud.vm, (state) => ({ ...state, away: "gone" as const }));
      expect(yield* taskResult(a, taskId)).toMatchObject({
        status,
        result: expect.stringContaining(result),
        remoteChild: { stoppedThere: true },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("only the parent of a cloud child reaches it, and a follow-up is a new task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const delegated = acceptedByCloud(yield* delegateToCloud(a));
      yield* launchOnVm(cloud, "completed", "No findings.");
      const first = yield* taskResult(a, delegated.taskId);
      const { environmentId, threadId } = delegated.remoteChild;

      const read = yield* a.call("t3_thread_read", { environmentId, threadId }, cloudScope);
      expect(JSON.stringify(read.structuredContent)).toContain("No findings.");

      yield* SubscriptionRef.set(cloud.calls, []);
      const strangerId = ThreadId.make("thread:stranger");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:create:stranger"),
        threadId: strangerId,
        projectId: ProjectId.make("project:laptop"),
        title: "Stranger",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const stranger = { ...cloudScope, thread: { ...cloudScope.thread!, threadId: strangerId } };
      const refusals = [
        yield* a.call("t3_thread_read", { environmentId, threadId }, stranger),
        yield* a.call("t3_thread_read", { environmentId, threadId: "thread:other" }, cloudScope),
      ];
      expect(refusals.map(({ isError }) => isError)).toEqual([true, true]);
      expect(yield* SubscriptionRef.get(cloud.calls)).toEqual([]);

      const sent = yield* a.call(
        "t3_thread_send",
        { environmentId, threadId, message: "Check the tests too." },
        cloudScope,
      );
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = (yield* tasksOf(a)).find((task) => task.id !== delegated.taskId);
      expect(sent.structuredContent).toMatchObject({ taskId: followUp?.id });
      expect(followUp?.remoteChild).toMatchObject({
        environmentId,
        threadId,
        runId: "run:vm-2",
        cloud: { ...first?.remoteChild?.cloud, messageId: expect.stringContaining("thread-send") },
      });
      yield* finishOnVm(cloud, "The tests pass.");
      expect(yield* taskResult(a, followUp!.id)).toMatchObject({ result: "The tests pass." });

      // The child kept full access, which its parent no longer has.
      yield* a.orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("command:lower-parent"),
        threadId: parentThreadId,
        runtimeMode: "approval-required",
      });
      const lowered = yield* a.call(
        "t3_thread_send",
        { environmentId, threadId, message: "Delete the repository." },
        cloudScope,
      );
      expect(JSON.stringify(lowered.content)).toContain("full-access");
      const delegatedLower = yield* delegateToCloud(a, { clientRequestId: "lowered" });
      expect(JSON.stringify(delegatedLower.content)).toContain("full-access");
      const cancelledLower = yield* a.call("task_cancel", { taskId: followUp!.id }, cloudScope);
      expect(JSON.stringify(cancelledLower.content)).toContain("full-access");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cloud request never runs anywhere else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cloud, a } = yield* setupCloud;
      const vm = `cloud-${"a".repeat(64)}`;
      const messages = yield* Effect.forEach(
        [
          { target: { size: "small" } },
          { target: { environmentId: box.environmentId, size: "small" } },
          { target: { environmentId: vm } },
          { target: { environmentId: "Cloud", projectId: "project:other" } },
          { target: { environmentId: "Cloud", model: "gpt-unknown" } },
        ],
        (args) =>
          delegateToCloud(a, args).pipe(
            Effect.map((result) => {
              expect(result.isError).toBe(true);
              return JSON.stringify(result.content);
            }),
          ),
      );
      expect(messages[0]).toContain("target.size");
      expect(messages[1]).toContain("target.size");
      expect(messages[2]).toContain("not supported yet");
      expect(messages[3]).toContain("target.projectId");
      expect(messages[4]).toContain("gpt-unknown");
      expect(yield* tasksOf(a)).toEqual([]);
      expect(yield* SubscriptionRef.get(cloud.calls)).toEqual([]);

      const delegateTool = a.tools.find(({ tool }) => tool.name === "delegate_task")!.tool;
      const shown = (scope: McpInvocationContext.McpInvocationScope) =>
        Effect.sync(() => JSON.stringify(delegateTool.inputSchema) + delegateTool.description).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        );
      expect(yield* shown(cloudScope)).toMatch(/"size".*target\.size/s);
      expect(yield* shown(parentScope)).not.toMatch(/"size"|Cloud/);
      const offered = yield* a.call("orchestrator_capabilities", {}, cloudScope);
      expect(offered.structuredContent).toMatchObject({
        cloud: { sizes: ["small", "default"], defaultSize: "default", canJoin: false },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
