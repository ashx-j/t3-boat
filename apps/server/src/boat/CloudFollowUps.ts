import {
  CommandId,
  MessageId,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatDelegateParent } from "@t3tools/contracts/boat/delegate";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2RunStatus,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { stableOperationMessageId } from "../mcp/OrchestratorMcpService.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { forkParked } from "../serverActivation.ts";
import type { OpenFollowUp } from "./BoatThreadSends.ts";
import * as CloudTasks from "./CloudTasks.ts";
import * as CloudTaskThreads from "./CloudTaskThreads.ts";

/** Without the session, so a retry through a new one finds what the first one did. */
export const requestNamespaceOf = (parent: BoatDelegateParent, threadId: ThreadId) =>
  `boat-delegate:${parent.environmentId}:${parent.threadId}:${threadId}`;

/** Where the message is now. Without `run`, only the VM can say whether it has it. */
interface Recorded {
  readonly messageId: MessageId;
  readonly run?: { readonly runId: RunId; readonly status: OrchestrationV2RunStatus };
}

/**
 * Messages to a cloud child after its first one. Each is saved here from before the VM is woken or
 * asked, until the parent's log has its task. From then on only the task says what came of it, and a
 * `clientRequestId` names one message for good: a repeat of one that ended without a run is refused.
 */
export class CloudFollowUps extends Context.Service<
  CloudFollowUps,
  {
    /** `t3_thread_send`, with the id of the task that waits for the answer. */
    readonly send: (
      parent: BoatDelegateParent,
      child: Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId">,
      input: OrchestratorMcpThreadSendInput,
    ) => Effect.Effect<
      OrchestratorMcpThreadSendResult,
      OrchestratorMcpFailure | CloudTaskThreads.CloudVmAway
    >;
  }
>()("t3/boat/CloudFollowUps") {}

const QUEUED_NEXT =
  "Not delivered yet: the child finishes its current turn without seeing this. Omit `mode` on your next message, so a running turn sees it, unless that one is later work too.";

const parentStopped = () =>
  new OrchestratorMcpFailure({
    code: "parent_not_active",
    message: "This thread was stopped, so nothing starts on the cloud VM for it.",
  });

const reused = (clientRequestId: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `clientRequestId ${clientRequestId} was already used for another message or mode, so this message was not sent. Use a new clientRequestId.`,
  });

const spent = (clientRequestId: string, { id, status }: OrchestrationV2Subagent) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `The message with clientRequestId ${clientRequestId} ended as ${status}, so it is not sent again. task_status with ${id} says why. To send it anyway, use a new clientRequestId.`,
  });

const isSpent = ({ remoteChild, result }: OrchestrationV2Subagent) =>
  result !== null && remoteChild?.runId === undefined;

const isThreadNotFound = Schema.is(ProjectionStore.ProjectionStoreThreadNotFoundError);

const make = Effect.gen(function* () {
  const { followUps } = yield* CloudTasks.CloudTasks;
  const cloudThreads = yield* CloudTaskThreads.CloudTaskThreads;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const followRetry = yield* RemoteDelegation.FollowRetrySchedule;
  const scope = yield* Scope.Scope;

  const isParentStopped = Effect.fn("CloudFollowUps.isParentStopped")(function* ({
    parent: { threadId },
    followUp: { parentRunId },
  }: OpenFollowUp) {
    const thread = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.map((found) => found.thread),
      Effect.catchTags({
        OrchestratorProjectionError: (error) =>
          isThreadNotFound(error.cause) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (thread === null || thread.deletedAt !== null) return true;
    return yield* projections.hasRunInterruptRequest(threadId, parentRunId);
  });

  /** Fails once the turn that sends is stopped. The caller checks what came before `afterSequence`. */
  const failOnStop = (open: OpenFollowUp, afterSequence: number) =>
    threads
      .streamStoredEventsFrom({
        threadId: open.parent.threadId,
        afterSequence,
        eventType: "turn-item.updated",
      })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "run_interrupt_request" &&
            event.payload.runId === open.followUp.parentRunId,
        ),
        Stream.runHead,
        Effect.ignore({ log: true }),
        Effect.andThen(isParentStopped(open).pipe(Effect.orElseSucceed(() => false))),
        Effect.flatMap((stopped) => (stopped ? Effect.fail(parentStopped()) : Effect.never)),
      );

  const findTask = ({ environmentId, threadId, parent, followUp }: OpenFollowUp) =>
    threads
      .getThreadRecords(parent.threadId, ["subagents"])
      .pipe(
        Effect.map(({ subagents }) =>
          subagents.find(
            ({ remoteChild }) =>
              remoteChild?.cloud?.messageId === followUp.messageId &&
              remoteChild.environmentId === environmentId &&
              remoteChild.threadId === threadId,
          ),
        ),
      );

  /** Records the task of the message in the parent's log. Refused for a turn that was stopped. */
  const record = Effect.fn("CloudFollowUps.record")(function* (
    open: OpenFollowUp,
    { messageId, run }: Recorded,
  ) {
    const { environmentId, threadId, followUp } = open;
    const parentThreadId = open.parent.threadId;
    if (yield* isParentStopped(open)) return yield* parentStopped();
    const { runs, subagents } = yield* threads.getThreadRecords(
      parentThreadId,
      ["runs", "subagents"],
      { runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES, includeLatestExecutedRun: true },
    );
    const parentRun = followUpOwnerRun(runs);
    const children = subagents.filter(
      ({ remoteChild }) =>
        remoteChild?.cloud !== undefined &&
        remoteChild.environmentId === environmentId &&
        remoteChild.threadId === threadId,
    );
    // All tasks there share the thread. One that was launched knows the model it got.
    const child = children.find(({ remoteChild }) => remoteChild?.runId) ?? children[0];
    if (!parentRun?.rootNodeId || !child?.remoteChild?.cloud || child.model === null) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "This thread cannot take the task of a message to its cloud child.",
      });
    }
    const { label, title, cloud } = child.remoteChild;
    const key = [parentThreadId, environmentId, messageId].map(encodeURIComponent).join(":");
    return yield* remoteDelegation.recordCloudTask({
      type: "delegated_task.remote.request",
      commandId: CommandId.make(`command:remote-followup:${key}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId,
      task: followUp.message,
      ...(child.title === null ? {} : { title: child.title }),
      driver: child.driver,
      modelSelection: child.modelSelection ?? {
        instanceId: child.providerInstanceId,
        model: child.model,
      },
      remoteChild: {
        environmentId,
        threadId,
        label,
        ...(title === undefined ? {} : { title }),
        ...(run === undefined ? {} : { runId: run.runId }),
        cloud: { ...cloud, messageId },
      },
      completionWake: "always",
      ...(run === undefined || run.status === "queued" ? { queued: true } : {}),
    });
  });

  const end = (open: OpenFollowUp) => followUps.end(open, open.followUp.messageId);

  /** What the VM made of the message, or why it cannot say. Starts and wakes nothing. */
  const findOnVm = (open: OpenFollowUp) => {
    const { environmentId, threadId, parent, followUp } = open;
    const { messageId, message, mode, clientRequestId } = followUp;
    return Effect.gen(function* () {
      const { runId, status } = yield* cloudThreads.wait(environmentId, {
        parent,
        messageId,
        input: { threadId, timeoutMs: 1 },
      });
      if (runId === null || status === "idle") {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The cloud VM has the message, but no run for it yet.",
        });
      }
      // It is there, so this only repeats the first answer, which says whether the message steered.
      const first = yield* cloudThreads
        .sendAgain(environmentId, {
          parent,
          input: { threadId, message, ...(mode && { mode }), clientRequestId },
        })
        .pipe(
          // Archived since, for example. The run can still have an answer.
          Effect.catchTags({ OrchestratorMcpFailure: () => Effect.undefined }),
        );
      return { run: { runId, status }, steered: first && first.delivery === "steered" };
    }).pipe(
      Effect.catchTags({
        CloudVmAway: (away) =>
          away.state === "unreachable" ? Effect.fail(away) : Effect.succeed(away.state),
        OrchestratorMcpFailure: (error) =>
          error.code === "run_not_found" || error.code === "thread_not_found"
            ? Effect.succeed("absent" as const)
            : Effect.fail(error),
      }),
    );
  };

  /** Tells the parent that its message is lost, as its agent got no answer to the send. */
  const reportLost = Effect.fn("CloudFollowUps.reportLost")(function* (open: OpenFollowUp) {
    const parentThreadId = open.parent.threadId;
    const taskId = yield* record(open, { messageId: open.followUp.messageId });
    const {
      subagents: [task],
    } = yield* threads.getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] });
    if (task?.result !== null) return;
    yield* threads.dispatch({
      type: "delegated_task.remote.complete",
      commandId: CommandId.make(`command:remote-task-complete:${taskId}:${yield* random.uuidV4()}`),
      parentThreadId,
      taskId,
      status: "failed",
      result: RemoteDelegation.NEVER_ARRIVED,
      stoppedThere: "ran-out",
    });
  });

  const findOpen = (messageId: MessageId) =>
    Effect.map(followUps.open, (all) =>
      all.find(({ followUp }) => followUp.messageId === messageId),
    );

  /** Only with the message's lock. False while a VM sleeps that may have work to stop. */
  const settleOnce = Effect.fn("CloudFollowUps.settleOnce")(function* (
    messageId: MessageId,
    unanswered: boolean,
  ) {
    const open = yield* findOpen(messageId);
    // A repeated send took care of it.
    if (open === undefined) return true;
    const { environmentId, threadId, parent, followUp } = open;
    const task = yield* findTask(open);
    if (task !== undefined) {
      yield* follow(open, task.id);
      yield* end(open);
      return true;
    }
    const stopped = yield* isParentStopped(open);
    const onVm = yield* findOnVm(open);
    // One that did not leave can still be there, if it only repeated a message that steered.
    const found = typeof onVm === "string" && !followUp.contacted ? "absent" : onVm;
    if (found === "asleep" || found === "gone") {
      if (stopped && found === "asleep") return false;
      // Its follower looks once the VM is awake, and the parent sees what the task waits for.
      if (!stopped) yield* follow(open, yield* record(open, { messageId }));
    } else if (found === "absent") {
      if (unanswered && !stopped) yield* reportLost(open);
    } else if (stopped) {
      if (found.steered === undefined) {
        yield* Effect.logWarning("Left a run on a cloud VM that may be another message's", {
          environmentId,
          runId: found.run.runId,
        });
      } else if (!found.steered) {
        yield* cloudThreads.interrupt(environmentId, {
          parent,
          input: {
            threadId,
            runId: found.run.runId,
            reason: "Stopped with its parent.",
            clientRequestId: canonicalJsonDigest(["stop", messageId]),
          },
        });
      }
    } else if (!found.steered) {
      yield* follow(open, yield* record(open, { messageId, run: found.run }));
    }
    yield* end(open);
    return true;
  });

  const follow = (open: OpenFollowUp, taskId: NodeId) =>
    remoteDelegation.follow(open.parent.threadId, taskId);

  /**
   * Until it is certain what came of the message. Waits out a VM that sleeps or does not answer. A
   * lost one is reported only if `unanswered`: otherwise the agent knows that the send failed.
   */
  const settle = ({ environmentId, followUp: { messageId } }: OpenFollowUp, unanswered: boolean) =>
    followUps.withLock(messageId, settleOnce(messageId, unanswered)).pipe(
      Effect.tap((settled) => (settled ? Effect.void : cloudThreads.awaitAwake(environmentId))),
      Effect.repeat({ while: (settled) => !settled }),
      Effect.retry(followRetry),
      Effect.ignoreCause({ log: true }),
    );

  const sendLocked = Effect.fn("CloudFollowUps.sendLocked")(function* (
    open: OpenFollowUp,
    input: OrchestratorMcpThreadSendInput,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const { environmentId, parent, followUp } = open;
    const { messageId, clientRequestId } = followUp;
    const unreadable = () =>
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Unable to read this thread, so the message was not sent.",
      });
    const afterSequence = yield* threads
      .getThreadEventSequence(parent.threadId)
      .pipe(Effect.mapError(unreadable));
    const assertNotStopped = isParentStopped(open).pipe(
      Effect.mapError(unreadable),
      Effect.flatMap((stopped) => (stopped ? Effect.fail(parentStopped()) : Effect.void)),
    );
    yield* assertNotStopped;
    const task = yield* findTask(open).pipe(Effect.mapError(unreadable));
    const earlier = (yield* findOpen(messageId))?.followUp;
    if (
      (task !== undefined && task.prompt !== followUp.message) ||
      (earlier !== undefined &&
        (earlier.message !== followUp.message ||
          (earlier.mode ?? "auto") !== (followUp.mode ?? "auto")))
    ) {
      return yield* reused(clientRequestId);
    }
    if (task !== undefined && isSpent(task)) return yield* spent(clientRequestId, task);
    let current = { ...open, followUp: { ...followUp, contacted: earlier?.contacted ?? false } };
    if (task === undefined) yield* followUps.save(current);
    const assertWanted = Effect.gen(function* () {
      yield* assertNotStopped;
      if (task === undefined) return;
      const {
        subagents: [now],
      } = yield* threads
        .getThreadRecords(parent.threadId, ["subagents"], { subagentIds: [task.id] })
        .pipe(Effect.mapError(unreadable));
      if (now !== undefined && isSpent(now)) return yield* spent(clientRequestId, now);
    });
    const beforeContact = Effect.gen(function* () {
      yield* assertWanted;
      if (task !== undefined || current.followUp.contacted) return;
      const contacted = { ...open, followUp: { ...followUp, contacted: true } };
      yield* followUps.save(contacted);
      current = contacted;
    });
    const settleLater = (unanswered: boolean) =>
      settle(open, unanswered).pipe(Effect.forkIn(scope), Effect.asVoid);

    const exit = yield* cloudThreads
      .send(
        environmentId,
        { parent, input: { ...input, clientRequestId } },
        { beforeWake: assertWanted, beforeContact: Effect.uninterruptible(beforeContact) },
      )
      .pipe(Effect.raceFirst(failOnStop(open, afterSequence)), restore, Effect.exit);
    const answer = (sent: OrchestratorMcpThreadSendResult, taskId: NodeId) => ({
      ...sent,
      taskId,
      ...(sent.delivery === "queued" && { next: QUEUED_NEXT }),
    });
    if (task !== undefined) {
      const sent = yield* exit;
      yield* follow(open, task.id);
      return answer(sent, task.id);
    }
    if (Exit.isFailure(exit)) {
      const unanswered = Cause.hasInterrupts(exit.cause);
      yield* unanswered || current.followUp.contacted ? settleLater(unanswered) : end(current);
      return yield* exit;
    }
    const sent = exit.value;
    if (sent.delivery === "steered") {
      yield* end(current);
      return sent;
    }
    const taskId = yield* record(current, { messageId: sent.messageId, run: sent }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to record a follow-up on a cloud VM", {
          parentThreadId: parent.threadId,
          cause,
        }).pipe(Effect.andThen(settleLater(false))),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The cloud VM has the message, but this thread has no task for it yet. This server tries that again, and stops the work if this thread was stopped. Do not send the message again, unless with clientRequestId "${clientRequestId}".`,
          }),
      ),
    );
    yield* end(current);
    yield* follow(current, taskId);
    return answer(sent, taskId);
  });

  const send: CloudFollowUps["Service"]["send"] = Effect.fn("CloudFollowUps.send")(function* (
    parent,
    { environmentId, threadId },
    input,
  ) {
    const clientRequestId = input.clientRequestId ?? (yield* random.uuidV4().pipe(Effect.orDie));
    const { runs } = yield* threads
      .getThreadRecords(parent.threadId, ["runs"], {
        runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
        includeLatestExecutedRun: true,
      })
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    const parentRun = followUpOwnerRun(runs);
    if (parentRun === null) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "This thread has no turn that could take the answer, so nothing was sent.",
      });
    }
    const messageId = stableOperationMessageId({
      scope: { requestNamespace: requestNamespaceOf(parent, threadId) },
      requestKey: clientRequestId,
      operation: "thread-send",
    });
    const open: OpenFollowUp = {
      environmentId,
      threadId,
      parent,
      followUp: {
        messageId,
        parentRunId: parentRun.id,
        clientRequestId,
        message: input.message,
        ...(input.mode && { mode: input.mode }),
        contacted: false,
      },
    };
    return yield* followUps.withLock(
      messageId,
      Effect.uninterruptibleMask((restore) => sendLocked(open, input, restore)),
    );
  });

  yield* followUps.open.pipe(
    Effect.flatMap((open) =>
      Effect.forEach(open, (followUp) => settle(followUp, true), {
        concurrency: "unbounded",
        discard: true,
      }),
    ),
    forkParked,
  );

  return CloudFollowUps.of({ send });
});

export const layer = Layer.effect(CloudFollowUps, make);
