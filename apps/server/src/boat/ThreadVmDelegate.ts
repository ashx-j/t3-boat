import type { AuthSessionId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatDelegateParent,
  BoatDelegateReceipt,
  BoatInterruptDelegateInput,
  BoatLaunchDelegateInput,
  BoatReadDelegateInput,
  BoatSendDelegateInput,
  BoatWaitDelegateInput,
} from "@t3tools/contracts/boat/delegate";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import { unavailable } from "../mcp/threadAccess.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ThreadVm from "./ThreadVm.ts";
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
    readonly wait: Call<BoatWaitDelegateInput, OrchestratorMcpThreadWaitResult>;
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
  const newWork = yield* ThreadVmNewWork;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const orchestrator = yield* OrchestratorMcp.OrchestratorMcpService;
  const isDeliverySession = yield* makeIsDeliverySession;
  const intake = yield* Effect.context<
    | ThreadManagement.ThreadManagementService
    | ThreadLaunch.ThreadLaunchService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
  >();

  /** Never the latest run, which can be the user's own or a follow-up. */
  const runOf = (threadId: ThreadId, messageId: MessageId) =>
    threads.getThreadRecords(threadId, ["runs"], { runForMessageId: messageId }).pipe(
      Effect.map(({ runs }) => runs[0]),
      Effect.mapError(unavailable),
    );

  /** What an earlier launch of this thread left, or null without one. Fails if it was another one. */
  const findLaunched = Effect.fn("ThreadVmDelegate.findLaunched")(function* ({
    parent,
    launch: { commandId, threadId, projectId, initialMessage },
  }: BoatLaunchDelegateInput) {
    const { messageId } = initialMessage;
    const found = yield* threads
      .getThreadRecords(threadId, ["messages"], { messageIds: [messageId] })
      .pipe(
        Effect.catchTags({
          OrchestratorProjectionError: (error) =>
            isThreadNotFound(error.cause) ? Effect.succeed(null) : Effect.fail(error),
        }),
        Effect.mapError(unavailable),
      );
    if (found === null) return null;
    const { thread, messages } = found;
    const receipt = yield* receipts
      .getByCommandId(commandId)
      .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
    if (
      !isParent(parent, thread.delegatedFrom) ||
      thread.projectId !== projectId ||
      receipt?.status !== "accepted" ||
      receipt.threadId !== threadId ||
      !messages.some(({ id }) => id === messageId)
    ) {
      return yield* otherLaunch();
    }
    if (thread.deletedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was deleted on the cloud VM.",
      });
    }
    const run = yield* runOf(threadId, messageId);
    return {
      threadId,
      messageId,
      runId: run?.id ?? null,
      modelSelection: run?.modelSelection ?? thread.modelSelection,
    } satisfies BoatDelegateReceipt;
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
    const earlier = yield* findLaunched(input);
    if (earlier !== null) return earlier;

    yield* newWork.await;
    const { commandId, threadId, projectId, title, modelSelection, runtimeMode, interactionMode } =
      launch;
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
      return yield* findLaunched(input);
    }).pipe(
      // It can fail after the thread is there, or because the same launch ran at the same time.
      Effect.catch((error) =>
        findLaunched(input).pipe(
          Effect.filterOrFail(
            (found) => found !== null,
            () => launchFailure(error),
          ),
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
      // Without the session, so a retry through a new one finds what the first one did.
      requestNamespace: `boat-delegate:${parent.environmentId}:${parent.threadId}:${threadId}`,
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
      { parent, messageId, input, questionCursor },
      sessionId,
    ) {
      const scope = yield* authorize(parent, input.threadId, sessionId);
      const runId =
        input.runId ??
        (messageId === undefined ? undefined : (yield* runOf(input.threadId, messageId))?.id);
      if (messageId !== undefined && runId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "run_not_found",
          message: "The thread on the cloud VM has no run for this message.",
        });
      }
      return yield* orchestrator.waitForThread(
        { ...scope, questionCursor },
        { ...input, ...(runId && { runId }) },
      );
    }),
    send: Effect.fn("ThreadVmDelegate.send")(function* ({ parent, input }, sessionId) {
      const scope = yield* authorize(parent, input.threadId, sessionId);
      yield* newWork.await;
      return yield* orchestrator.sendToThread(scope, input);
    }),
    interrupt: Effect.fn("ThreadVmDelegate.interrupt")(function* ({ parent, input }, sessionId) {
      const scope = yield* authorize(parent, input.threadId, sessionId);
      return yield* orchestrator.interruptThread(scope, input);
    }),
  });
});

/** Reads and waits write nothing, so `ThreadVmSleep` sees no work in them. */
export const layer = Layer.effect(ThreadVmDelegate, make).pipe(
  Layer.provide(OrchestratorMcp.layer),
);
