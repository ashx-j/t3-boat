import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type NodeId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatMachineSize } from "@t3tools/contracts/boat/machineSize";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DelegatedFrom,
  OrchestrationV2RemoteTaskChild,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { BoatDelegateReceipt } from "@t3tools/contracts/boat/delegate";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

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
    /** Repeated calls do nothing. Does nothing for a task that `withdraw` took back. */
    readonly release: (child: OrchestrationV2RemoteTaskChild) => Effect.Effect<void>;
    /** Waits for the delivery to end. Survives a restart, as a started delivery goes on then. */
    readonly delivery: (child: OrchestrationV2RemoteTaskChild) => Effect.Effect<CloudTaskDelivery>;
    /**
     * Stops a delivery and gives the VM back, if the VM cannot have the message. `mayRun` means that
     * it can, so the caller still has to stop the thread there.
     */
    readonly withdraw: (
      child: OrchestrationV2RemoteTaskChild,
    ) => Effect.Effect<"withdrawn" | "mayRun">;
    /**
     * Once per start of the server, with the threads of the open cloud tasks of every parent log.
     * Drops what was staged before the start and never recorded.
     */
    readonly reconcile: (open: ReadonlySet<ThreadId>) => Effect.Effect<void>;
  }
>()("t3/boat/CloudTasks") {}

// Replaced by the starter's side of cloud delegation.
export const layer = Layer.mock(CloudTasks)({ capability: Effect.succeed(null) });
