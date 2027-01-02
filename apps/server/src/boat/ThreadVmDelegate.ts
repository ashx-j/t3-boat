import type { AuthSessionId, CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatDelegateParent,
  BoatDelegateReceipt,
  BoatInterruptDelegateInput,
  BoatLaunchDelegateInput,
  BoatReadDelegateInput,
  BoatSendDelegateInput,
  BoatWaitDelegateInput,
  BoatWaitDelegateResult,
} from "@t3tools/contracts/boat/delegate";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, unavailable } from "../mcp/threadAccess.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as CloudFollowUps from "./CloudFollowUps.ts";
import { forkParked } from "../serverActivation.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as ThreadVmCheckouts from "./ThreadVmCheckouts.ts";
import { makeIsDeliverySession } from "./ThreadVmImport.ts";
import { ThreadVmNewWork } from "./ThreadVmNewWork.ts";

type Call<Input, Result> = (
  input: Input,
  sessionId: AuthSessionId,
) => Effect.Effect<Result, OrchestratorMcpFailure>;

/** The delegated tasks that this VM runs for the server that started it. */
export class ThreadVmDelegate extends Context.Service<
  ThreadVmDelegate,
  {
    /** Only for the session that delivers the thread. A repeat gives the first call's receipt. */
    readonly launch: Call<BoatLaunchDelegateInput, BoatDelegateReceipt>;
    readonly read: Call<BoatReadDelegateInput, OrchestratorMcpThreadReadResult>;
    readonly wait: Call<BoatWaitDelegateInput, BoatWaitDelegateResult>;
    readonly send: Call<BoatSendDelegateInput, OrchestratorMcpThreadSendResult>;
    readonly interrupt: Call<BoatInterruptDelegateInput, OrchestratorMcpThreadInterruptResult>;
  }
>()("t3/boat/ThreadVmDelegate") {}

const isThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);
const isReadResult = Schema.is(OrchestratorMcpThreadReadResult);

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const otherLaunch = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "This cloud VM has that thread from another launch.",
  });

/** A launch error's own message often says only that it failed. The one that says why is inside. */
const launchFailure = (error: Error) => {
  let text = error.message;
  let cause = error.cause;
  while (Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)) {
    if (cause.message !== "") text = cause.message;
    cause = Predicate.hasProperty(cause, "cause") ? cause.cause : undefined;
  }
  if (Predicate.isString(cause) && cause !== "") text = cause;
  return new OrchestratorMcpFailure({ code: "orchestration_error", message: text.slice(0, 1000) });
};

const isParent = (
  { environmentId, threadId }: BoatDelegateParent,
  delegatedFrom: BoatDelegateParent | undefined,
) => delegatedFrom?.environmentId === environmentId && delegatedFrom.threadId === threadId;

const make = Effect.gen(function* () {
  const request = yield* ThreadVm.ThreadVm;
  const checkouts = request && (yield* ThreadVmCheckouts.make(request));
  const newWork = yield* ThreadVmNewWork;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const orchestrator = yield* OrchestratorMcp.OrchestratorMcpService;
  const isDeliverySession = yield* makeIsDeliverySession;
  /** Held while a message is handled, which a starter that lost the connection can ask for. */
  const sending = yield* KeyedLock.make<MessageId>();
  const intake = yield* Effect.context<
    | ThreadManagement.ThreadManagementService
    | ThreadLaunch.ThreadLaunchService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
  >();

  /** What an earlier launch of this thread left, or null without one. Fails if it was another one. */
  const findLaunched = Effect.fn("ThreadVmDelegate.findLaunched")(function* ({
    parent,
    launch: { commandId, threadId, projectId, initialMessage },
  }: BoatLaunchDelegateInput) {
    const found = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.catchTags({
        OrchestratorProjectionError: (error) =>
          isThreadNotFound(error.cause) ? Effect.succeed(null) : Effect.fail(error),
      }),
      Effect.mapError(unavailable),
    );
    if (found === null) return null;
    const { thread, runs } = found;
    const receipt = yield* receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
    // The run that the thread started with. A later one is the user's own or a follow-up.
    const run = runs.find(({ ordinal }) => ordinal === 1);
    if (
      !isParent(parent, thread.delegatedFrom) ||
      thread.projectId !== projectId ||
      receipt?.status !== "accepted" ||
      receipt.threadId !== threadId ||
      (run && run.userMessageId !== initialMessage.messageId)
    ) {
      return yield* otherLaunch();
    }
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was deleted on the cloud VM.",
      });
    }
    return run ?? null;
  });

  const receiptFor = ({
    threadId,
    userMessageId,
    id,
    modelSelection,
  }: OrchestrationV2Run): BoatDelegateReceipt => ({
    threadId,
    messageId: userMessageId,
    runId: id,
    modelSelection,
  });

  /** An earlier launch can have failed between the run and its preparation, which nothing else starts. */
  const resume = Effect.fn("ThreadVmDelegate.resume")(function* (
    commandId: CommandId,
    run: OrchestrationV2Run,
  ) {
    if (run.status === "preparing") {
      yield* newWork.await;
      // Does nothing while the first launch still prepares it.
      yield* launches.prepareRun({ commandId, threadId: run.threadId, runId: run.id });
    }
    return receiptFor(run);
  });

  const launch = Effect.fn("ThreadVmDelegate.launch")(function* (
    input: BoatLaunchDelegateInput,
    sessionId: AuthSessionId,
  ) {
    const { parent, launch } = input;
    const source = request?.project.environmentId;
    if (
      !request ||
      request.project.id !== launch.projectId ||
      parent.environmentId === request.environmentId ||
      (source !== undefined && source !== parent.environmentId) ||
      !(yield* isDeliverySession(sessionId))
    ) {
      return yield* refused("Only the starter's delivery session can delegate to this VM.");
    }
    const { commandId } = launch;
    const earlier = yield* findLaunched(input);
    if (earlier !== null) return yield* resume(commandId, earlier);

    yield* newWork.await;
    const { threadId, projectId, title, modelSelection, runtimeMode, interactionMode } = launch;
    return yield* Effect.gen(function* () {
      const workspaceStrategy = yield* launches.resolveClientWorkspaceStrategy(launch);
      yield* launches.checkWorktreeBase({ commandId, projectId, workspaceStrategy });
      // No link here, so the thread is the VM's own and its work is not fenced. It holds nothing that
      // leads to the starter.
      yield* ThreadMessageIntake.launchThread({
        commandId,
        threadId,
        projectId,
        title,
        ...(launch.generateTitle ? { generateTitle: true } : { titleRenamed: true }),
        modelSelection,
        runtimeMode,
        interactionMode,
        workspaceStrategy,
        ...(launch.group && { group: launch.group }),
        initialMessage: { ...launch.initialMessage, linkedSender: parent },
        createdBy: "agent",
        creationSource: "mcp",
        delegatedFrom: parent,
      }).pipe(Effect.provide(intake));
      const run = yield* findLaunched(input);
      if (run && checkouts) yield* checkouts.watch(threadId, run.id);
      return run && receiptFor(run);
    }).pipe(
      // It can fail after the thread is there, or because the same launch ran at the same time.
      Effect.catch((error) =>
        findLaunched(input).pipe(
          Effect.filterOrFail(
            (run) => run !== null,
            () => launchFailure(error),
          ),
          Effect.flatMap((run) => resume(commandId, run)),
        ),
      ),
      Effect.filterOrFail((receipt) => receipt !== null, unavailable),
    );
  });

  /** The limits of a linked machine with full access, for a thread that has this parent. */
  const authorize = Effect.fn("ThreadVmDelegate.authorize")(function* (
    parent: BoatDelegateParent,
    threadId: ThreadId,
    sessionId: AuthSessionId,
  ) {
    if (!request) return yield* refused("This machine runs no delegated tasks.");
    const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
    const delegatedFrom = thread?.delegatedFrom;
    if (thread?.deletedAt !== null || !delegatedFrom || !isParent(parent, delegatedFrom)) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "This cloud VM has no such thread from this parent.",
      });
    }
    return {
      environmentId: request.environmentId,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      requestNamespace: CloudFollowUps.requestNamespaceOf(parent, threadId),
      thread: undefined,
      client: {
        sessionId,
        label: "T3 Code",
        access: "full-access",
        linked: true,
        senderThread: delegatedFrom,
      },
    } satisfies McpInvocationScope;
  });

  /** The run of this message before any continuation, or undefined if it gets none within the time. */
  const awaitRunOf = Effect.fn("ThreadVmDelegate.awaitRunOf")(function* (
    threadId: ThreadId,
    messageId: MessageId,
    timeoutMs: number,
  ) {
    const afterSequence = yield* threads
      .getThreadEventSequence(threadId)
      .pipe(Effect.mapError(unavailable));
    const read = threads
      .getThreadRecords(threadId, ["messages", "runs", "turnItems"], {
        messageIds: [messageId],
        runForMessageId: messageId,
        firstUserMessageItemForMessageId: messageId,
      })
      .pipe(Effect.mapError(unavailable));
    const ownRun = ({
      runs: [run],
      turnItems: [item],
    }: Effect.Success<typeof read>): BoatWaitDelegateResult["message"] =>
      run && {
        runId: run.id,
        status: run.status,
        joined:
          item?.type === "user_message" &&
          item.runId === run.id &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
      };
    const first = yield* read;
    if (first.messages.length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "run_not_found",
        message: "The thread on the cloud VM has no such message.",
      });
    }
    const found = ownRun(first);
    if (found) return found;
    return yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.mapError(unavailable),
      Stream.filter(
        ({ event }) => event.type === "run.created" || event.type === "message.updated",
      ),
      Stream.mapEffect(() => read),
      Stream.map(ownRun),
      Stream.filter((run) => run !== undefined),
      Stream.runHead,
      Effect.timeoutOption(timeoutMs),
      Effect.map(Option.flatten),
      Effect.map(Option.getOrUndefined),
    );
  });

  if (checkouts) yield* forkParked(checkouts.watchAll);

  return ThreadVmDelegate.of({
    launch,
    read: Effect.fn("ThreadVmDelegate.read")(function* ({ parent, input }, sessionId) {
      const scope = yield* authorize(parent, input.threadId, sessionId);
      // Only an agent in a thread here gets the short form.
      return yield* orchestrator
        .readThread(scope, input)
        .pipe(Effect.filterOrFail(isReadResult, unavailable));
    }),
    wait: Effect.fn("ThreadVmDelegate.wait")(function* (
      { parent, messageId, input, questionCursor, approvalCursor },
      sessionId,
    ) {
      const scope = yield* authorize(parent, input.threadId, sessionId);
      let { runId, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = input;
      let message: BoatWaitDelegateResult["message"];
      if (runId === undefined && messageId !== undefined) {
        timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, timeoutMs));
        const until = (yield* Clock.currentTimeMillis) + timeoutMs;
        const isHandled = yield* sending
          .withLock(messageId, Effect.void)
          .pipe(Effect.timeoutOption(timeoutMs), Effect.map(Option.isSome));
        if (isHandled) {
          const left = Math.max(1, until - (yield* Clock.currentTimeMillis));
          message = yield* awaitRunOf(input.threadId, messageId, left);
        }
        if (message === undefined) {
          return { threadId: input.threadId, runId: null, status: "queued", timedOut: true };
        }
        ({ runId } = message);
        timeoutMs = until - (yield* Clock.currentTimeMillis);
      }
      const waited = yield* orchestrator.waitForThread(
        { ...scope, questionCursor, approvalCursor },
        { ...input, timeoutMs, ...(runId && { runId }) },
      );
      const checkout =
        waited.resultRun && waited.runId !== null
          ? yield* checkouts?.of(waited.runId) ?? Effect.undefined
          : undefined;
      return { ...waited, ...(message && { message }), ...(checkout && { checkout }) };
    }),
    send: Effect.fn("ThreadVmDelegate.send")(function* ({ parent, input }, sessionId) {
      const scope = yield* authorize(parent, input.threadId, sessionId);
      const sent = Effect.gen(function* () {
        yield* newWork.await;
        const result = yield* orchestrator.sendToThread(scope, input);
        // A repeated call can be about a run that ended long ago.
        if (checkouts && !ThreadManagement.isTerminalRunStatus(result.status)) {
          yield* checkouts.watch(input.threadId, result.runId);
        }
        return result;
      });
      if (input.clientRequestId === undefined) return yield* sent;
      const messageId = OrchestratorMcp.stableOperationMessageId({
        scope,
        requestKey: input.clientRequestId,
        operation: "thread-send",
      });
      return yield* sending.withLock(messageId, sent);
    }),
    interrupt: Effect.fn("ThreadVmDelegate.interrupt")(function* ({ parent, input }, sessionId) {
      const { threadId, runId, clientRequestId } = input;
      const scope = yield* authorize(parent, threadId, sessionId);
      let stopped = yield* orchestrator.interruptThread(scope, input);
      const thread = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      if (!thread || !runId || input.stop || stopped.status === "interrupt_requested")
        return stopped;
      // It ended, but runs that go on with its work can still be there, which a wait counts as its own.
      const { openRuns = [] } = yield* threads
        .waitForThread({
          projectId: thread.projectId,
          threadId,
          runId,
          timeoutMs: 1,
          untilDelegatedWorkSettled: true,
        })
        .pipe(Effect.mapError(unavailable));
      for (const open of openRuns) {
        stopped = yield* orchestrator.interruptThread(scope, {
          ...input,
          runId: open.id,
          ...(clientRequestId && {
            clientRequestId: canonicalJsonDigest([clientRequestId, open.id]),
          }),
        });
      }
      return stopped;
    }),
  });
});

/** Reads and waits write nothing, so `ThreadVmSleep` sees no work in them. */
export const layer = Layer.effect(ThreadVmDelegate, make).pipe(
  Layer.provide(OrchestratorMcp.layer),
);
