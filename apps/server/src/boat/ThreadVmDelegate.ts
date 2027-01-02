import type {
  AuthSessionId,
  CommandId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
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
import { checkoutOf } from "./ThreadCopyRecord.ts";
import * as ThreadVm from "./ThreadVm.ts";
import { makeIsDeliverySession } from "./ThreadVmImport.ts";
import { ThreadVmNewWork } from "./ThreadVmNewWork.ts";
import { askedRuns } from "./ThreadVmResults.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";

/** The parent waits for the answer, which must not wait long for a large checkout. */
const CHECKOUT_LIMIT = "10 seconds";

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
  const vm = request && (yield* makeThreadVmThreads(request));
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

  /** The run of this message, or undefined if it gets none within the time. */
  const awaitRunOf = Effect.fn("ThreadVmDelegate.awaitRunOf")(function* (
    threadId: ThreadId,
    messageId: MessageId,
    timeoutMs: number,
  ) {
    const afterSequence = yield* threads
      .getThreadEventSequence(threadId)
      .pipe(Effect.mapError(unavailable));
    const read = threads
      .getThreadRecords(threadId, ["messages", "runs"], {
        messageIds: [messageId],
        runForMessageId: messageId,
      })
      .pipe(Effect.mapError(unavailable));
    const { messages, runs } = yield* read;
    if (messages.length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "run_not_found",
        message: "The thread on the cloud VM has no such message.",
      });
    }
    if (runs[0]) return runs[0].id;
    return yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.mapError(unavailable),
      Stream.filter(
        ({ event }) => event.type === "run.created" || event.type === "message.updated",
      ),
      Stream.mapEffect(() => read),
      Stream.map(({ runs }) => runs[0]?.id),
      Stream.filter((runId) => runId !== undefined),
      Stream.runHead,
      Effect.timeoutOption(timeoutMs),
      Effect.map(Option.flatten),
      Effect.map(Option.getOrUndefined),
    );
  });

  /** What a settled run left, or undefined once the thread was asked for anything else. */
  const readCheckout = Effect.fn("ThreadVmDelegate.readCheckout")(
    function* (threadId: ThreadId, runId: RunId) {
      const isNewest = threads
        .getThreadRecords(threadId, ["messages", "runs"], { messageRoles: ["user"] })
        .pipe(
          Effect.map(({ messages, runs }) => {
            const asked = askedRuns(messages, runs);
            const { messageId } = asked.find(({ launchRunId }) => launchRunId === runId) ?? {};
            return messageId !== undefined && messageId === asked.at(-1)?.messageId;
          }),
        );
      const thread = yield* threads.getThreadShell(threadId);
      if (!vm || !thread || !(yield* isNewest)) return undefined;
      const { work } = yield* vm.readWork(thread, null, null);
      return (yield* isNewest) ? checkoutOf(work) : undefined;
    },
    Effect.timeout(CHECKOUT_LIMIT),
    Effect.catch((cause) =>
      Effect.logWarning("Could not name the work of a delegated task", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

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
      if (runId === undefined && messageId !== undefined) {
        timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, timeoutMs));
        const until = (yield* Clock.currentTimeMillis) + timeoutMs;
        runId = yield* awaitRunOf(input.threadId, messageId, timeoutMs);
        if (runId === undefined) {
          return { threadId: input.threadId, runId: null, status: "queued", timedOut: true };
        }
        timeoutMs = until - (yield* Clock.currentTimeMillis);
      }
      const waited = yield* orchestrator.waitForThread(
        { ...scope, questionCursor, approvalCursor },
        { ...input, timeoutMs, ...(runId && { runId }) },
      );
      const checkout =
        waited.resultRun && waited.runId !== null
          ? yield* readCheckout(input.threadId, waited.runId)
          : undefined;
      return { ...waited, ...(checkout && { checkout }) };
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
