import { CLOUD_TARGET, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { EnvironmentId, NodeId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { taskPrompt } from "../mcp/delegatedTaskModes.ts";
import { callerLinkOrigin } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { assertFullAccess, dispatchFailure, readCaller } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as CloudTasks from "./CloudTasks.ts";
import { ThreadVm } from "./ThreadVm.ts";

/**
 * Whether agents here may ask for a cloud child. Off until results survive a server that was closed
 * and the apps show such a child. See docs/boat/delegation.md.
 */
export const enabled = Effect.gen(function* () {
  // A VM has no Boat key, so it cannot start another one.
  if ((yield* ThreadVm) !== undefined) return false;
  return yield* Config.Boolean("T3CODE_BOAT_DELEGATION").pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false),
  );
});

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ONLY_FULL_ACCESS =
  "Only a thread with full-access/default access can use a cloud VM, because the VM has no limits from here.";

/** Refuses a caller that could reach more through a VM than it can here. */
export const assertMayUseCloud = Effect.fn("CloudDelegation.assertMayUseCloud")(function* (
  scope: McpInvocationContext.McpInvocationScope,
) {
  const caller = yield* readCaller().pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );
  if (callerLinkOrigin(caller) !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Work that a linked environment started cannot use a cloud VM.",
    });
  }
  yield* assertFullAccess(
    scope.runtimeModeCeiling === undefined || scope.runtimeModeCeiling === "full-access"
      ? caller
      : { ...caller, limits: { ...caller.limits, runtimeMode: scope.runtimeModeCeiling } },
    ONLY_FULL_ACCESS,
  );
});

/** What the caller asked for, before defaults. How long it waits for the answer is left out. */
const fingerprintOf = ({ target, ...input }: CloudDelegateInput) =>
  canonicalJsonDigest({
    prompt: taskPrompt(input),
    title: input.title,
    isolation: input.isolation ?? "shared",
    runtimeMode: input.runtimeMode ?? "inherit",
    interactionMode: input.interactionMode ?? "inherit",
    providerInstanceId: target.providerInstanceId,
    driverKind: target.driverKind,
    model: target.model,
    options: target.options,
    size: target.size,
  });

type CloudDelegateInput = OrchestratorMcpDelegateTaskInput & {
  readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]>;
};

interface CloudDelegateRequest {
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly input: CloudDelegateInput;
  readonly parent: Pick<OrchestrationV2AppThread, "id" | "title" | "projectId">;
  readonly parentRun: OrchestrationV2Run | undefined;
  /** Asked only for a new task: a retry has to work after the settings changed. */
  readonly resolve: Effect.Effect<
    {
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    },
    OrchestratorMcpFailure
  >;
  /** Makes the slow part interruptible. The caller holds the rest together with its own wait. */
  readonly restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** `delegate_task` to a VM of its own, up to the point where the task is accepted. */
export class CloudDelegation extends Context.Service<
  CloudDelegation,
  {
    /** For `orchestrator_capabilities`. Undefined for a caller that `delegate` would refuse. */
    readonly capability: (
      scope: McpInvocationContext.McpInvocationScope,
    ) => Effect.Effect<OrchestratorMcpCapabilitiesResult["cloud"]>;
    /** Returns once the task is recorded, before the VM starts. */
    readonly delegate: (
      request: CloudDelegateRequest,
    ) => Effect.Effect<
      { readonly taskId: NodeId; readonly clientRequestId: string },
      OrchestratorMcpFailure
    >;
    /** Refuses the id of a cloud VM as a target. A VM that the user linked is a linked environment. */
    readonly refuseJoin: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
  }
>()("t3/boat/CloudDelegation") {}

/** The form that `cloudTaskIds` and `t3_cloud_thread_start` give a VM's environment id. */
export const isCloudVmId = (environmentId: EnvironmentId) =>
  /^cloud-[0-9a-f]{64}$/.test(environmentId);

const make = Effect.gen(function* () {
  const isEnabled = yield* enabled;
  const cloudTasks = yield* CloudTasks.CloudTasks;
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const locks = yield* KeyedLock.make<string>();

  const mayUse = (scope: McpInvocationContext.McpInvocationScope) =>
    assertMayUseCloud(scope).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  const capability: CloudDelegation["Service"]["capability"] = Effect.fn(
    "CloudDelegation.capability",
  )(function* (scope) {
    if (!isEnabled || scope.thread === undefined) return undefined;
    if (!(yield* mayUse(scope).pipe(Effect.isSuccess))) return undefined;
    const offered = yield* cloudTasks.capability;
    return offered === null ? undefined : { ...offered, canJoin: false };
  });

  const delegate: CloudDelegation["Service"]["delegate"] = Effect.fn("CloudDelegation.delegate")(
    function* ({ scope, input, parent, parentRun, resolve, restore }) {
      if (!isEnabled) return yield* invalid("This server cannot delegate to Cloud.");
      yield* mayUse(scope);
      if (input.target.projectId !== undefined && input.target.projectId !== parent.projectId) {
        return yield* invalid(
          "A cloud task gets the files of this thread's project. Omit target.projectId.",
        );
      }
      const clientRequestId = input.clientRequestId ?? (yield* random.uuidV4());
      const ids = yield* CloudTasks.cloudTaskIds({
        environmentId: scope.environmentId,
        parentThreadId: parent.id,
        clientRequestId,
      }).pipe(Effect.provideService(Digest.Digest, digest));
      const fingerprint = fingerprintOf(input);
      const unreadable = () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Unable to read the delegated tasks of this thread.",
        });
      const recordedTask = threads
        .getThreadRecords(parent.id, ["subagents"], { subagentIds: [ids.taskId] })
        .pipe(Effect.map(({ subagents }) => subagents[0]));
      const accepted = { taskId: ids.taskId, clientRequestId };

      const acceptOnce = Effect.gen(function* () {
        const earlier = yield* recordedTask.pipe(Effect.mapError(unreadable));
        if (earlier !== undefined) {
          if (earlier.remoteChild?.cloud?.fingerprint !== fingerprint) {
            return yield* invalid(
              "This clientRequestId was already used for another cloud task. Use a new one for a new task.",
            );
          }
          return;
        }
        if (yield* threads.hasReceipt(ids.commandId)) {
          return yield* invalid(
            "The task with this clientRequestId was refused. Use a new one to delegate it again.",
          );
        }
        const offered = yield* cloudTasks.capability;
        if (offered === null) {
          return yield* invalid(
            "Cloud is not ready on this server. t3_cloud_set_up says what is missing.",
          );
        }
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.thread.providerInstanceId
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "parent_not_active",
            message: "Delegated tasks require an active run owned by this MCP provider session.",
          });
        }
        const resolved = yield* restore(resolve);
        const prompt = taskPrompt(input);
        const remoteChild = yield* restore(
          cloudTasks.stage({
            ids,
            parent: {
              environmentId: scope.environmentId,
              threadId: parent.id,
              title: parent.title,
            },
            fingerprint,
            prompt,
            title: input.title ?? parent.title,
            size: input.target.size,
            isolation: input.isolation ?? "shared",
            ...resolved,
          }),
        );
        yield* threads
          .dispatch({
            type: "delegated_task.remote.request",
            commandId: ids.commandId,
            parentThreadId: parent.id,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId,
            task: prompt,
            ...(input.title === undefined ? {} : { title: input.title }),
            driver: ProviderDriverKind.make("remote"),
            modelSelection: resolved.modelSelection,
            remoteChild,
            completionWake: input.mode === "wait" ? "settled_only" : "always",
            queued: true,
          })
          .pipe(
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                // An error can follow the commit, and a task in the log is accepted. An unreadable
                // log says neither, so the files stay until the next start compares them with it.
                const recorded = yield* recordedTask.pipe(Effect.mapError(unreadable));
                if (recorded !== undefined) return;
                yield* cloudTasks.withdraw(remoteChild);
                return yield* dispatchFailure(error);
              }),
            ),
          );
      });
      yield* locks.withLock(ids.commandId, acceptOnce);
      // The follower releases the delivery, after it has seen that the task is still open.
      yield* remoteDelegation.follow(parent.id, ids.taskId);
      return accepted;
    },
  );

  const refuseJoin: CloudDelegation["Service"]["refuseJoin"] = Effect.fn(
    "CloudDelegation.refuseJoin",
  )(function* (environmentId) {
    if (!isCloudVmId(environmentId)) return;
    const link = yield* links.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(link)) return;
    return yield* invalid(
      `Another task on the same cloud VM is not supported yet. Use t3_thread_send to go on in the thread there, or environmentId "${CLOUD_TARGET}" for a new VM.`,
    );
  });

  return CloudDelegation.of({ capability, delegate, refuseJoin });
});

export const layer = Layer.effect(CloudDelegation, make);
