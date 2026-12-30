import { MessageId, type CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import type { PluginId } from "@t3tools/contracts/plugins";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { McpSendIdentity, mcpSendDigest } from "../orchestration-v2/mcpSendIdentity.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PluginHooks from "./PluginHooks.ts";

const attachmentsSeen = (attachments: ReadonlyArray<ChatAttachment>) =>
  attachments.map(({ type, name, mimeType, sizeBytes }) => ({ type, name, mimeType, sizeBytes }));

const modelSeen = (selection: ModelSelection | undefined) =>
  selection === undefined
    ? {}
    : { model: { instanceId: selection.instanceId, model: selection.model } };

const replyTo = (messageId: MessageId, text: string) => ({
  messageId: MessageId.make(`${messageId}:reply`),
  text,
});

export const makePluginSendHooks = Effect.gen(function* () {
  const hooks = yield* PluginHooks.PluginHooks;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const sends = yield* KeyedLock.make<ThreadId>();
  const launches = yield* KeyedLock.make<CommandId>();

  const hasReceipt = (commandId: CommandId) =>
    receipts.getByCommandId(commandId).pipe(
      Effect.map(Option.isSome),
      Effect.orElseSucceed(() => false),
    );

  // A missed steer resends the recorded message under a new command id.
  const acceptedMessage = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>,
  ) {
    if (yield* hasReceipt(command.commandId)) return true;
    return yield* orchestrator.getMessagesById(command.threadId, [command.messageId]).pipe(
      Effect.map((messages) => messages.has(command.messageId)),
      Effect.orElseSucceed(() => false),
    );
  });

  const queuedMessage = Effect.fnUntraced(function* (command: Orchestrator.QueuedRunEditCommand) {
    const { threadId, runId } = command;
    const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"], {
      runIds: [runId],
    });
    const run = runs.find((candidate) => candidate.id === runId);
    if (run?.userMessageId == null) return undefined;
    const messageId = run.userMessageId;
    const message = (yield* orchestrator.getMessagesById(threadId, [messageId])).get(messageId);
    if (
      message === undefined ||
      message.createdBy === "system" ||
      message.delegatedCompletion !== undefined ||
      message.notification !== undefined ||
      message.context?.guest !== undefined
    ) {
      return undefined;
    }
    const selection = message.followsThreadSelection ? thread.modelSelection : run.modelSelection;
    return {
      threadId,
      projectId: thread.projectId,
      messageId,
      text: message.text,
      createdBy: message.createdBy,
      creationSource: message.creationSource,
      attachments: attachmentsSeen(command.attachments ?? message.attachments),
      ...modelSeen(command.modelSelection ?? selection),
    };
  });

  const withHooks = Effect.fnUntraced(function* (
    command: OrchestrationV2ServerCommand,
    sentByPlugin: PluginId | undefined,
  ): Effect.fn.Return<OrchestrationV2ServerCommand, PluginHooks.PluginMessageBlockedError> {
    switch (command.type) {
      case "message.dispatch": {
        if (command.createdBy === "system") return command;
        const result = yield* hooks.beforeDispatch(
          {
            sentByPlugin,
            threadId: command.threadId,
            messageId: command.messageId,
            text: command.text,
            createdBy: command.createdBy,
            creationSource: command.creationSource,
            attachments: attachmentsSeen(command.attachments),
            ...modelSeen(command.modelSelection),
          },
          acceptedMessage(command),
          orchestrator.getThreadRecords(command.threadId, []).pipe(
            Effect.map(({ thread }) => ({
              projectId: thread.projectId,
              providerInstanceId: (command.modelSelection ?? thread.modelSelection).instanceId,
            })),
            Effect.orElseSucceed(() => undefined),
          ),
        );
        if (typeof result === "string") {
          return result === command.text ? command : { ...command, text: result };
        }
        // Keep the command id so a retry replays the reply without starting a turn.
        return {
          type: "thread.command-reply.record",
          commandId: command.commandId,
          threadId: command.threadId,
          messageId: command.messageId,
          text: command.text,
          context: command.context,
          attachments: command.attachments,
          modelSelection: command.modelSelection,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          scheduledTaskId: command.scheduledTaskId,
          senderThreadId: command.senderThreadId,
          linkedSender: command.linkedSender,
          reply: replyTo(command.messageId, result.reply),
        };
      }
      case "thread.create": {
        const message = command.initialMessage;
        if (message === undefined || command.createdBy === "system") return command;
        const outgoing = {
          sentByPlugin,
          threadId: command.threadId,
          messageId: message.messageId,
          text: message.text,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          attachments: attachmentsSeen(message.attachments),
          ...modelSeen(command.modelSelection),
        };
        const accepted = hasReceipt(command.commandId);
        const remoteTask = command.linkOrigin !== undefined && command.delegatedFrom !== undefined;
        const result = yield* remoteTask
          ? hooks.beforeRewrite(
              message.text,
              Effect.succeed({ ...outgoing, projectId: command.projectId }),
              accepted,
            )
          : hooks.beforeDispatch(
              outgoing,
              accepted,
              Effect.succeed({
                projectId: command.projectId,
                providerInstanceId: command.modelSelection.instanceId,
              }),
            );
        if (result === message.text) return command;
        return {
          ...command,
          initialMessage:
            typeof result === "string"
              ? { ...message, text: result }
              : { ...message, reply: replyTo(message.messageId, result.reply) },
        };
      }
      case "queued-run.edit": {
        const text = yield* hooks.beforeRewrite(
          command.text,
          queuedMessage(command).pipe(Effect.orElseSucceed(() => undefined)),
          hasReceipt(command.commandId),
        );
        return text === command.text ? command : { ...command, text };
      }
      case "delegated_task.request": {
        if (command.createdBy === "system") return command;
        const message = {
          threadId: derive.delegatedTaskThread(command),
          messageId: derive.delegatedTaskMessage(command),
          text: command.task,
          createdBy: command.createdBy,
          creationSource: command.creationSource,
          attachments: [],
          ...modelSeen(command.modelSelection),
        };
        const text = yield* hooks.beforeRewrite(
          command.task,
          orchestrator.getThreadRecords(command.parentThreadId, []).pipe(
            Effect.map(({ thread }) => thread.projectId),
            Effect.orElseSucceed(() => null),
            Effect.map((projectId) => ({ ...message, projectId })),
          ),
          hasReceipt(command.commandId),
        );
        return text === command.task ? command : { ...command, task: text.trim() };
      }
      default:
        return command;
    }
  });

  return Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    const threadId =
      command.type === "queued-run.edit" ||
      (command.type === "message.dispatch" &&
        command.notification === undefined &&
        command.delegatedCompletion === undefined &&
        command.guestMessageId === undefined &&
        command.createdBy !== "system") ||
      (command.type === "thread.create" &&
        command.initialMessage !== undefined &&
        command.createdBy !== "system")
        ? command.threadId
        : undefined;
    if (threadId === undefined && command.type !== "delegated_task.request") {
      return yield* orchestrator.dispatch(command);
    }
    const launch = command.type === "thread.create" || command.type === "delegated_task.request";
    // The last plugin can stop while a send or launch is still in progress.
    if (
      !hooks.handlesMessages() &&
      (threadId === undefined || !(yield* sends.activeKeys).includes(threadId)) &&
      (!launch || !(yield* launches.activeKeys).includes(command.commandId))
    ) {
      return yield* orchestrator.dispatch(command);
    }
    const origin = yield* PluginHooks.PluginSendOrigin;
    const send = Effect.suspend(() =>
      !hooks.handlesMessages()
        ? orchestrator.dispatch(command)
        : withHooks(command, origin).pipe(
            Effect.mapError(
              (cause) =>
                new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause,
                }),
            ),
            Effect.flatMap((next) => {
              const dispatch = orchestrator.dispatch(next);
              if (
                command.type !== "message.dispatch" ||
                command.creationSource !== "mcp" ||
                next.type !== "message.dispatch" ||
                command.text === next.text
              )
                return dispatch;
              return dispatch.pipe(
                Effect.provideService(McpSendIdentity, {
                  commandId: command.commandId,
                  messageId: command.messageId,
                  digest: mcpSendDigest(command.text),
                }),
              );
            }),
          ),
    );
    // Concurrent retries can allocate different thread ids before the first launch commits.
    const dispatch = launch ? launches.withLock(command.commandId, send) : send;
    // A command handler may await a send to the very thread whose lock it holds.
    return yield* threadId !== undefined && origin === undefined
      ? sends.withLock(threadId, dispatch)
      : dispatch;
  });
});
