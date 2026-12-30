import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2InternalCommand,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { IdAllocatorV2Derive } from "@t3tools/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";

export type CommandReply = Extract<
  OrchestrationV2InternalCommand,
  { type: "thread.command-reply.record" }
>;

export function commandReplyEvents(
  command: CommandReply,
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "providerThreads">,
  derive: IdAllocatorV2Derive,
  ordinal: number,
  itemOrdinal: number,
  now: DateTime.Utc,
) {
  const { threadId, messageId, reply } = command;
  // A new selection must still trigger a context handoff on the next provider turn.
  const active = projection.providerThreads.find(
    (provider) => provider.id === projection.thread.activeProviderThreadId,
  )?.providerInstanceId;
  const selected = command.modelSelection ?? projection.thread.modelSelection;
  const modelSelection =
    active === undefined || active === selected.instanceId
      ? selected
      : (projection.runs.findLast((run) => run.providerInstanceId === active)?.modelSelection ??
        projection.thread.modelSelection);
  const run: OrchestrationV2Run = {
    id: derive.run({ threadId, ordinal }),
    threadId,
    ordinal,
    providerInstanceId: active ?? modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: messageId,
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    commandReply: true,
  };
  const sent = {
    createdBy: command.createdBy,
    creationSource: command.creationSource,
    ...(command.scheduledTaskId === undefined ? {} : { scheduledTaskId: command.scheduledTaskId }),
    ...(command.senderThreadId === undefined ? {} : { senderThreadId: command.senderThreadId }),
    ...(command.linkedSender === undefined ? {} : { linkedSender: command.linkedSender }),
    text: command.text,
    ...(command.context ? { context: command.context } : {}),
    attachments: command.attachments,
  };
  const common = { threadId, runId: run.id, nodeId: null, updatedAt: now };
  const message = { ...common, streaming: false, createdAt: now };
  const userMessage: OrchestrationV2ConversationMessage = {
    ...message,
    ...sent,
    id: messageId,
    role: "user",
  };
  const replyMessage: OrchestrationV2ConversationMessage = {
    ...message,
    createdBy: "system",
    creationSource: "server",
    id: reply.messageId,
    role: "assistant",
    text: reply.text,
    attachments: [],
  };
  const item = {
    ...common,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
  } as const;
  const userItem: OrchestrationV2TurnItem = {
    ...item,
    ...sent,
    id: derive.userTurnItem({ messageId }),
    ordinal: itemOrdinal,
    type: "user_message",
    messageId,
    inputIntent: "turn_start",
  };
  const replyItem: OrchestrationV2TurnItem = {
    ...item,
    id: derive.userTurnItem({ messageId: reply.messageId }),
    ordinal: itemOrdinal + 1,
    type: "assistant_message",
    messageId: reply.messageId,
    text: reply.text,
    streaming: false,
    commandReply: true,
  };
  const event = {
    threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  return [
    { ...event, type: "run.created", payload: run },
    { ...event, type: "message.updated", payload: userMessage },
    { ...event, type: "turn-item.updated", payload: userItem },
    { ...event, type: "message.updated", payload: replyMessage },
    { ...event, type: "turn-item.updated", payload: replyItem },
  ] as const;
}
