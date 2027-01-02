import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type NodeId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { BoatMachineSize } from "@t3tools/contracts/boat/machineSize";
import type {
  BoatThreadSendError,
  BoatThreadSendFailure,
} from "@t3tools/contracts/boat/threadSend";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DelegatedFrom,
  OrchestrationV2RemoteTaskChild,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { BoatDelegateReceipt } from "@t3tools/contracts/boat/delegate";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import { failureText } from "./sendFailureText.ts";

/** An agent waits for the answer, and Boat can be away. */
const CAPABILITY_LIMIT = "5 seconds";

/** What a cloud child needs, resolved by the caller. Nothing here is read again on a retry. */
export interface CloudTaskRequest {
  readonly ids: CloudTaskIds;
  readonly parent: OrchestrationV2DelegatedFrom;
  /** A digest of what the caller asked for, before defaults. */
  readonly fingerprint: string;
  readonly prompt: string;
  readonly title: string;
  /** Without one, the size that this server is set to now. */
  readonly size: BoatMachineSize | undefined;
  readonly isolation: "shared" | "worktree";
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface CloudTaskIds {
  /** Of `delegated_task.remote.request`. */
  readonly commandId: CommandId;
  readonly taskId: NodeId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly launchCommandId: CommandId;
}

/**
 * The ids of one request of one parent. The provider session is left out on purpose: an agent that
 * reconnects has a new one, and its retry has to find the task that it already paid for.
 */
export const cloudTaskIds = Effect.fn("CloudTasks.cloudTaskIds")(function* (request: {
  readonly environmentId: EnvironmentId;
  readonly parentThreadId: ThreadId;
  readonly clientRequestId: string;
}) {
  const digest = yield* Digest.Digest;
  const id = yield* digest
    .digest(
      Digest.sha256,
      new TextEncoder().encode(
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- JSON keeps the parts apart.
        JSON.stringify([request.environmentId, request.parentThreadId, request.clientRequestId]),
      ),
    )
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const commandId = CommandId.make(`command:cloud-task:${id}`);
  const launchCommandId = CommandId.make(`cloud-task:launch:${id}`);
  return {
    commandId,
    taskId: IdAllocator.derive.delegatedTaskNode({ commandId }),
    environmentId: EnvironmentId.make(`cloud-${id}`),
    threadId: ThreadId.make(id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5")),
    messageId: MessageId.make(`${launchCommandId}:message`),
    launchCommandId,
  } satisfies CloudTaskIds;
});

/** Whether the message of this task started the thread. One that came later has no delivery. */
export const isLaunch = ({ environmentId, cloud }: OrchestrationV2RemoteTaskChild) =>
  cloud?.messageId === `cloud-task:launch:${environmentId.slice("cloud-".length)}:message`;

/** How the delivery to the VM ended. */
export type CloudTaskDelivery =
  | { readonly state: "launched"; readonly receipt: BoatDelegateReceipt }
  /** `mayRun` is true when the VM can have the message although no answer came. */
  | { readonly state: "failed"; readonly message: string; readonly mayRun: boolean }
  /** This server no longer has the files of a task that was not delivered. */
  | { readonly state: "lost" };

/**
 * `stage` saves the files, then the caller records the task in the parent's log, which accepts it,
 * then `release` starts the VM. In another order a crash leaves a paid VM that nobody asked for.
 */
export class CloudTasks extends Context.Service<
  CloudTasks,
  {
    /** What an agent can ask for, or null without a key or a working template. Starts nothing. */
    readonly capability: Effect.Effect<{
      readonly sizes: ReadonlyArray<BoatMachineSize>;
      readonly defaultSize: BoatMachineSize;
    } | null>;
    /** A repeated call gives the first one's answer, also when files or settings changed since. */
    readonly stage: (
      request: CloudTaskRequest,
    ) => Effect.Effect<OrchestrationV2RemoteTaskChild, OrchestratorMcpFailure>;
    /**
     * Also resumes a delivery after a restart, which waits for this call, so call it once per start
     * for each open task. It asks the VM again after a failure with `mayRun`. Does nothing while the
     * delivery runs or for a task that `withdraw` took back. Pays for nothing if it cannot save that
     * the task was released, and can then be repeated.
     */
    readonly release: (
      child: OrchestrationV2RemoteTaskChild,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    /** Waits for the delivery to end. After a restart that needs another `release`. */
    readonly delivery: (child: OrchestrationV2RemoteTaskChild) => Effect.Effect<CloudTaskDelivery>;
    /**
     * Stops a delivery and gives the VM back, if the VM cannot have the message. `mayRun` means that
     * it can, so the caller still has to stop the thread there. It also means that the withdrawal
     * could not be saved. The delivery is stopped then. A repeated call or the next hour ends it.
     */
    readonly withdraw: (
      child: OrchestrationV2RemoteTaskChild,
    ) => Effect.Effect<"withdrawn" | "mayRun">;
    /** Ends a delivery without an answer, because the VM's disk shows `runId` for its message. */
    readonly confirm: (child: OrchestrationV2RemoteTaskChild, runId: RunId) => Effect.Effect<void>;
    /**
     * Once per start of the server, with the threads of the open cloud tasks of every parent log.
     * Drops what was staged before the start and never recorded, and withdraws what was released
     * before it and is no longer open.
     */
    readonly reconcile: (open: ReadonlySet<ThreadId>) => Effect.Effect<void>;
    /** Later messages to a child, kept until the parent's log has their tasks. See `CloudFollowUps`. */
    readonly followUps: {
      readonly save: (
        open: BoatThreadSends.OpenFollowUp,
      ) => Effect.Effect<void, OrchestratorMcpFailure>;
      readonly end: BoatThreadSends.BoatThreadSends["Service"]["endFollowUp"];
      readonly open: BoatThreadSends.BoatThreadSends["Service"]["openFollowUps"];
      /** For who sends a message and who decides that it never arrived. Not reentrant. */
      readonly withLock: KeyedLock.KeyedLock<MessageId>["withLock"];
    };
  }
>()("t3/boat/CloudTasks") {}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

function stageFailure({ failure, message }: BoatThreadSendError, isolation: string) {
  switch (failure.reason) {
    case "other-send":
      return invalid(
        "This clientRequestId was already used for another cloud task. Use a new one for a new task.",
      );
    case "invalid-workspace":
      return invalid(
        isolation === "worktree"
          ? 'isolation "worktree" starts from a commit, and this project has none. Use "shared".'
          : message,
      );
    case "not-saved":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message });
    default:
      return invalid(message);
  }
}

function deliveryFailure(failure: BoatThreadSendFailure | null, mayRun: boolean) {
  if (failure === null) return "The cloud task was taken back, or its thread was deleted.";
  if (mayRun) return "The cloud VM stopped answering, so the task may run there.";
  return failureText(failure);
}

const make = Effect.gen(function* () {
  const sends = yield* BoatThreadSends.BoatThreadSends;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagementService;
  const followUpLocks = yield* KeyedLock.make<MessageId>();

  const notSaved = ({ message }: BoatThreadSendError) =>
    new OrchestratorMcpFailure({ code: "orchestration_error", message });
  const readBoatSettings = settings.getSettings.pipe(Effect.map(({ boat }) => boat));

  return CloudTasks.of({
    capability: Effect.gen(function* () {
      const { apiKey, machineSize } = yield* readBoatSettings;
      if (!apiKey) return null;
      yield* templates.find;
      return { sizes: BoatMachineSize.literals, defaultSize: machineSize };
    }).pipe(
      Effect.timeout(CAPABILITY_LIMIT),
      Effect.orElseSucceed(() => null),
      Effect.withSpan("CloudTasks.capability"),
    ),
    stage: Effect.fn("CloudTasks.stage")(function* (request) {
      const { fingerprint, ids, isolation, parent, title } = request;
      const unreadable = () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "T3 Code could not read the calling thread or its settings.",
        });
      const thread = yield* threads
        .getThreadShell(parent.threadId)
        .pipe(Effect.mapError(unreadable));
      if (!thread) return yield* unreadable();
      const size =
        request.size ?? (yield* readBoatSettings.pipe(Effect.mapError(unreadable))).machineSize;
      const saved = yield* sends
        .stage({
          environmentId: ids.environmentId,
          projectId: thread.projectId,
          fingerprint,
          parent,
          size,
          isolation,
          launch: {
            commandId: ids.launchCommandId,
            creationSource: "mcp",
            threadId: ids.threadId,
            title,
            modelSelection: request.modelSelection,
            runtimeMode: request.runtimeMode,
            interactionMode: request.interactionMode,
            initialMessage: { messageId: ids.messageId, text: request.prompt, attachments: [] },
          },
        })
        .pipe(Effect.mapError((error) => stageFailure(error, isolation)));
      return {
        environmentId: ids.environmentId,
        threadId: ids.threadId,
        label: "Cloud",
        title: saved.title,
        cloud: {
          messageId: ids.messageId,
          size: saved.delegate.size,
          isolation: saved.delegate.isolation,
          fingerprint: saved.fingerprint,
        },
      };
    }),
    release: Effect.fn("CloudTasks.release")((child) =>
      sends.release(child).pipe(Effect.mapError(notSaved)),
    ),
    delivery: Effect.fn("CloudTasks.delivery")(function* (child) {
      const outcome = yield* sends.outcomeOf(child);
      // Without its record nothing is saved that `withdraw` could stop, so it only asks for the VM.
      if (outcome.state === "lost" && (yield* sends.withdraw(child)) === "mayRun") {
        return {
          state: "failed" as const,
          message: "This server lost its record of the cloud task, so the task may run on its VM.",
          mayRun: true,
        };
      }
      if (outcome.state !== "failed") return outcome;
      const { failure, mayRun } = outcome;
      return { state: "failed" as const, message: deliveryFailure(failure, mayRun), mayRun };
    }),
    withdraw: sends.withdraw,
    confirm: sends.confirm,
    reconcile: sends.reconcile,
    followUps: {
      save: (open) => sends.saveFollowUp(open).pipe(Effect.mapError(notSaved)),
      end: sends.endFollowUp,
      open: sends.openFollowUps,
      withLock: followUpLocks.withLock,
    },
  });
});

export const layer = Layer.effect(CloudTasks, make);
