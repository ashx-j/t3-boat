import {
  CommandId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type BoatWaitDelegateResult, isCloudLaunch } from "@t3tools/contracts/boat/delegate";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2RemoteCheckout,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpPendingApproval,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
} from "@t3tools/contracts/orchestratorMcp";
import { type ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tool from "effect/ai/Tool";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";

import type * as BoatThreadCopies from "../boat/BoatThreadCopies.ts";
import * as CloudTasks from "../boat/CloudTasks.ts";
import * as CloudTaskResults from "../boat/CloudTaskResults.ts";
import * as CloudTaskThreads from "../boat/CloudTaskThreads.ts";
import type { DelegatedResult } from "../boat/ThreadCopyFormat.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { type ProjectListRow, ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { MAX_WAIT_TIMEOUT_MS } from "../mcp/threadAccess.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import {
  cloudQuestionNotice,
  REMOTE_QUESTION_MESSAGE_PREFIX,
  remoteQuestionNotice,
  remoteQuestionPrefix,
} from "./remoteQuestion.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

type InThread<Input> = Omit<Input, "environmentId" | "threadId">;
type Call<Input, Result, Extra extends ReadonlyArray<unknown> = []> = (
  scope: ThreadScope,
  remote: OrchestrationV2RemoteTaskChild,
  input: InThread<Input>,
  ...extra: Extra
) => Effect.Effect<Result, OrchestratorMcpFailure | CloudTaskThreads.CloudVmAway>;

/** How the thread of a task is reached: through a link, or on the cloud VM this server started. */
interface Transport {
  readonly read: Call<OrchestratorMcpThreadReadInput, OrchestratorMcpThreadReadResult>;
  readonly wait: Call<
    OrchestratorMcpThreadWaitInput,
    BoatWaitDelegateResult,
    [questionCursor: string, approvalCursor: RuntimeRequestId | null]
  >;
  readonly interrupt: Call<OrchestratorMcpThreadInterruptInput, unknown>;
}

type ThreadManagementDispatch = ThreadManagement.ThreadManagementService["Service"]["dispatch"];
type RemoteTaskRequest = Extract<
  Parameters<ThreadManagementDispatch>[0],
  { readonly type: "delegated_task.remote.request" }
>;

/** What the VM says about an open cloud task. Nulls and zeros when it cannot be asked. */
export interface CloudTaskState {
  readonly status: OrchestratorMcpThreadRun["status"] | null;
  readonly asleep: boolean;
  /** The send broke off, and nobody could ask the VM since whether it has the message. */
  readonly unconfirmed: boolean;
  /** Of a VM that sleeps: why its disk shows no result for the task. Null once it shows one. */
  readonly unproven: Extract<CloudTaskResults.CloudTaskResult, { state: "none" }>["reason"] | null;
  readonly pendingQuestions: number;
  /** Requests of any kind, questions included. */
  readonly pendingRequests: number;
  readonly pendingApproval: OrchestratorMcpPendingApproval | null;
}

/**
 * `delegate_task` to a linked environment. The child is an ordinary thread there and has none here.
 * A follower completes the task when that thread ends, so the parent wakes as for a local child.
 * It also follows the cloud tasks that `CloudDelegation` records, without a link to their VMs.
 */
export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /** The same for an open cloud task, with what it waits for. Never wakes the VM. */
    readonly cloudState: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<CloudTaskState>;
    /** Emits when a cloud child starts to wait for an approval, at once if it already does. */
    readonly approvalNeeded: (taskId: NodeId) => Stream.Stream<OrchestratorMcpPendingApproval>;
    /**
     * Records the task of one message to a cloud child, once however often it is asked. An earlier
     * refusal does not count, because its cause can be gone.
     */
    readonly recordCloudTask: (
      request: RemoteTaskRequest,
    ) => Effect.Effect<NodeId, Effect.Error<ReturnType<ThreadManagementDispatch>>>;
    /** Follows a recorded task until it ends. Repeated calls follow it once. */
    readonly follow: (parentThreadId: ThreadId, taskId: NodeId) => Effect.Effect<void>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/RemoteDelegation") {}

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure | CloudTaskThreads.CloudVmAway) =>
  error._tag === "OrchestratorMcpFailure" &&
  (error.code === "runtime_mode_escalation_denied" ||
    error.code === "interaction_mode_escalation_denied");

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  const resultLocks = yield* KeyedLock.make<string>();
  const recordLocks = yield* KeyedLock.make<string>();
  /** What a cloud child waits for. Only its own follower, which reports it, changes it. */
  const approvals = yield* SubscriptionRef.make<
    ReadonlyMap<NodeId, OrchestratorMcpPendingApproval>
  >(new Map());
  const setApproval = (taskId: NodeId, approval: OrchestratorMcpPendingApproval | null) =>
    SubscriptionRef.update(approvals, (known) => {
      const next = new Map(known);
      if (approval === null) next.delete(taskId);
      else next.set(taskId, approval);
      return next;
    });
  /** The cloud tasks of an earlier start of this server that nobody followed yet. */
  const foundOpen = new Set<NodeId>();
  const cloudTasks = yield* CloudTasks.CloudTasks;
  const cloudThreads = yield* CloudTaskThreads.CloudTaskThreads;
  const cloudResults = yield* CloudTaskResults.CloudTaskResults;

  const overLink: Transport = {
    read: (scope, { environmentId, threadId }, input) =>
      forwarding.readThread(scope, environmentId, { ...input, threadId }),
    wait: (scope, { environmentId, threadId }, input, questionCursor) =>
      forwarding.waitForThread(scope, environmentId, { ...input, threadId }, questionCursor),
    interrupt: (scope, { environmentId, threadId }, input) =>
      forwarding.interruptThread(scope, environmentId, { ...input, threadId }),
  };
  const cloudParent = (scope: ThreadScope) => ({
    environmentId: hereId,
    threadId: scope.thread.threadId,
  });
  const onCloudVm: Transport = {
    read: (scope, { environmentId, threadId }, input) =>
      cloudThreads.read(environmentId, {
        parent: cloudParent(scope),
        input: { ...input, threadId },
      }),
    wait: (
      scope,
      { environmentId, threadId, runId, cloud },
      input,
      questionCursor,
      approvalCursor,
    ) =>
      cloudThreads.wait(environmentId, {
        parent: cloudParent(scope),
        ...(runId === undefined && cloud !== undefined ? { messageId: cloud.messageId } : {}),
        input: {
          ...input,
          threadId,
          timeoutMs: Math.min(MAX_WAIT_TIMEOUT_MS, input.timeoutMs ?? MAX_WAIT_TIMEOUT_MS),
        },
        questionCursor,
        approvalCursor,
      }),
    interrupt: (scope, { environmentId, threadId, cloud }, input) =>
      cloudThreads.interrupt(environmentId, {
        parent: cloudParent(scope),
        input: {
          ...input,
          threadId,
          // Tasks share the thread there, and the VM answers a known id without stopping anything.
          ...(input.clientRequestId !== undefined && {
            clientRequestId: canonicalJsonDigest([cloud?.messageId ?? null, input.clientRequestId]),
          }),
        },
      }),
  };
  const transportOf = (remote: OrchestrationV2RemoteTaskChild) =>
    remote.cloud === undefined ? overLink : onCloudVm;

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey;
    if (key === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const rows: Array<ProjectListRow> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      rows.push(...listed.projects);
      cursor = listed.nextCursor;
    }
    const matches = projectsWithRepository(rows, key);
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${key}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  /** The instance there of the driver the caller named, preferring the one this thread runs on, as a task here does. */
  const resolveRemoteInstance = Effect.fn("RemoteDelegation.resolveRemoteInstance")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: {
      readonly driverKind: ProviderDriverKind;
      readonly providerInstanceId: ProviderInstanceId | undefined;
      readonly inheritedInstanceId: ProviderInstanceId;
    },
  ) {
    const { providers } = yield* forwarding.call(scope, RemoteCapabilitiesTool, environmentId, {});
    if (requested.providerInstanceId !== undefined) {
      const named = providers.find(
        (provider) => provider.providerInstanceId === requested.providerInstanceId,
      );
      if (named !== undefined && named.driverKind !== requested.driverKind) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${named.providerInstanceId} there uses driver ${named.driverKind}, not ${requested.driverKind}.`,
        });
      }
      return requested.providerInstanceId;
    }
    const candidates = providers.filter(
      (provider) => provider.driverKind === requested.driverKind && provider.canRunChildTask,
    );
    const chosen =
      candidates.find(
        (provider) => provider.providerInstanceId === requested.inheritedInstanceId,
      ) ?? candidates[0];
    if (chosen === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: `No instance of driver ${requested.driverKind} there can run a child task. orchestrator_capabilities with this environmentId lists its providers.`,
      });
    }
    return chosen.providerInstanceId;
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const parent = yield* threads
        .getThreadRecords(scope.thread.threadId, ["runs"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
        })
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; any failed read is reported as thread not found
              new OrchestratorMcpFailure({
                code: "thread_not_found",
                message: "The calling thread was not found.",
              }),
          ),
        );
      const parentRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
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
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      // The provider and model inherit as they do for a task here. Another
      // provider there has no model to inherit, so the caller names one.
      const inherited = parent.thread.modelSelection;
      const instanceId =
        target.driverKind === undefined
          ? (target.providerInstanceId ?? inherited.instanceId)
          : yield* resolveRemoteInstance(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              inheritedInstanceId: inherited.instanceId,
            });
      const model =
        target.model ?? (instanceId === inherited.instanceId ? inherited.model : undefined);
      if (model === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "target_required",
          message: "Pass target.model from orchestrator_capabilities with this environmentId.",
        });
      }
      const inheritedOptions =
        instanceId === inherited.instanceId && model === inherited.model
          ? // Unset here stays unset there, where omitted options mean the ones saved there.
            (inherited.options ?? [])
          : undefined;
      // Only full access may pick an agent's own mode there, and the other side cannot see
      // that this thread already runs in one. Below that the task starts in the agent's default.
      const options =
        target.options ??
        (inheritedOptions === undefined ||
        (parent.thread.runtimeMode === "full-access" &&
          (yield* links.get(target.environmentId).pipe(
            Effect.map((link) => Option.getOrUndefined(link)?.access === "full-access"),
            Effect.orElseSucceed(() => false),
          )))
          ? inheritedOptions
          : withoutAgentModePicks(
              inheritedOptions,
              providerOptionDescriptors(
                (yield* providerRegistry.getProviders).find(
                  (provider) => provider.instanceId === instanceId,
                ),
              ),
            ));
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      const launched = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_thread_launch, target.environmentId, {
          projectId,
          title,
          modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
          ...(interactionMode === undefined ? {} : { interactionMode }),
          // A remote worktree branches from the peer project's default branch, fetching only its configured remote.
          // Shared is explicit so the peer's own new-thread default (possibly worktree) does not apply.
          workspaceStrategy:
            input.isolation === "worktree"
              ? { type: "worktree" as const, startFromOrigin: true }
              : { type: "root" as const },
          message: task,
          clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
          // The thread there shows it is this thread's subagent, with a way back.
          delegatedFrom: {
            environmentId: hereId,
            threadId: parent.thread.id,
            title: parent.thread.title,
          },
        })
        .pipe(
          Effect.catchIf(
            (error) =>
              input.isolation === "worktree" &&
              error.code === "invalid_request" &&
              error.message.includes("baseRef"),
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  'This linked environment does not yet support isolation "worktree" on delegate_task. Update the peer, omit isolation, or use t3_thread_launch with environmentId and an explicit workspaceStrategy.baseRef.',
              }),
          ),
        );
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const commandId = CommandId.make(
        `command:mcp:${encodeURIComponent(scope.requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
      );
      const remoteChild: OrchestrationV2RemoteTaskChild = {
        environmentId: target.environmentId,
        threadId: launched.threadId,
        label: link?.label ?? target.environmentId,
        title,
        ...(launched.runId === null ? {} : { runId: launched.runId }),
      };
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId: scope.thread.threadId,
          parentRunId: parentRun.id,
          parentNodeId,
          task,
          ...(input.title === undefined ? {} : { title: input.title }),
          // The driver runs there; this side only labels the task with it.
          driver: ProviderDriverKind.make("remote"),
          modelSelection: launched.modelSelection,
          remoteChild,
          completionWake: input.mode === "wait" ? "settled_only" : "always",
        })
        .pipe(
          // The cause goes to the log; the caller learns only that recording failed.
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.record-failed", {
              parentThreadId: scope.thread.threadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to record the delegated task.",
              }),
          ),
          // Nothing here follows a thread the task was never recorded for, so stop it there.
          // A crash between the launch and this record still leaves it running there
          // until a retry with the same clientRequestId records it.
          Effect.tapError(() =>
            stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
              Effect.ignoreCause({ log: true }),
            ),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => task.remoteChild?.threadId === launched.threadId)?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The delegated task was not recorded.",
        });
      }
      yield* followInBackground(scope.thread.threadId, taskId);
      return { taskId };
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"], {
          runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
          includeLatestExecutedRun: true,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        // `CloudFollowUps` already recorded one on a cloud VM.
        task.remoteChild?.cloud === undefined &&
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: { instanceId: finished.providerInstanceId, model: finished.model },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            runId: sent.runId,
          },
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followInBackground(parentThreadId, taskId);
      return { ...sent, taskId };
    },
  );

  /** A receipt keeps a refusal for good, also one from a failed read, so a repeat needs a new id. */
  const dispatchPastRefusal: ThreadManagementDispatch = (command) =>
    threads.dispatch(command).pipe(
      Effect.catchTags({
        OrchestratorCommandPreviouslyRejectedError: () =>
          random.uuidV4().pipe(
            Effect.orDie,
            Effect.flatMap((attempt) =>
              threads.dispatch({
                ...command,
                commandId: CommandId.make(`${command.commandId}:${attempt}`),
              }),
            ),
          ),
      }),
    );

  const recordCloudTask: RemoteDelegation["Service"]["recordCloudTask"] = Effect.fn(
    "RemoteDelegation.recordCloudTask",
  )(function* (request) {
    const { parentThreadId, remoteChild } = request;
    const messageId = remoteChild.cloud?.messageId;
    const recorded = threads
      .getThreadRecords(parentThreadId, ["subagents"])
      .pipe(
        Effect.map(
          ({ subagents }) =>
            subagents.find(
              (task) =>
                task.remoteChild?.cloud !== undefined &&
                task.remoteChild.environmentId === remoteChild.environmentId &&
                task.remoteChild.threadId === remoteChild.threadId &&
                (task.remoteChild.cloud.messageId === messageId ||
                  (remoteChild.runId !== undefined &&
                    task.remoteChild.runId === remoteChild.runId)),
            )?.id,
        ),
      );
    const record = dispatchPastRefusal(request).pipe(
      Effect.map(
        ({ storedEvents }) =>
          storedEvents.flatMap(({ event }) =>
            event.type === "subagent.updated" ? [event.payload.id] : [],
          )[0],
      ),
      // An error can follow the commit, and a task in the log is recorded.
      Effect.catch((error) =>
        recorded.pipe(
          Effect.filterOrFail(
            (taskId) => taskId !== undefined,
            () => error,
          ),
        ),
      ),
    );
    return yield* recordLocks.withLock(
      canonicalJsonDigest([parentThreadId, remoteChild.environmentId, messageId ?? null]),
      Effect.gen(function* () {
        return (
          (yield* recorded) ??
          (yield* record) ??
          IdAllocator.derive.delegatedTaskNode({ commandId: request.commandId })
        );
      }),
    );
  });

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    answer?: {
      readonly runId: RunId;
      readonly executedModel: string | undefined;
      readonly checkout: OrchestrationV2RemoteCheckout | undefined;
    },
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(answer === undefined ? {} : { remoteResultRunId: answer.runId }),
        ...(answer?.executedModel === undefined ? {} : { executedModel: answer.executedModel }),
        ...(answer?.checkout === undefined ? {} : { remoteCheckout: answer.checkout }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    transportOf(remote)
      .interrupt(scope, remote, {
        stop: true,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);

  /**
   * Stops the task there: as `stopThere` does, or only its run if that is still queued or too old
   * to be listed. On a cloud VM also if another run is there, a newer task's or the user's.
   * A run whose status cannot be read fails the stop rather than stopping the whole thread.
   */
  const stopTaskThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) => {
    const runId = remote.runId;
    if (runId === undefined) return stopThere(scope, remote, key, reason);
    return transportOf(remote)
      .read(scope, remote, { limit: 1, runLimit: 50 })
      .pipe(
        Effect.map(
          (read) =>
            read.recentRuns.find((run) => run.runId === runId)?.status === "queued" ||
            (read.thread.activeRunId !== runId &&
              !read.recentRuns.some((run) => run.runId === runId)) ||
            (remote.cloud !== undefined &&
              read.recentRuns.some((run) => run.runId !== runId && !isTerminal(run.status))),
        ),
        Effect.flatMap((runScoped) =>
          runScoped
            ? transportOf(remote)
                .interrupt(scope, remote, {
                  runId,
                  ...(reason === undefined ? {} : { reason }),
                  clientRequestId: `${key}:${remote.threadId}`,
                })
                .pipe(Effect.asVoid)
            : stopThere(scope, remote, key, reason),
        ),
      );
  };

  /** What became of the message of a cloud task that does not know its run. */
  const findRunThere = Effect.fn("RemoteDelegation.findRunThere")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
  ) {
    const noQuestions = canonicalJsonDigest([]);
    const { message } = yield* onCloudVm.wait(scope, remote, { timeoutMs: 1 }, noQuestions, null);
    return message ?? (yield* unsettledDelivery());
  });

  /**
   * Finds the last reply and error of `runId` on the task's thread there, newest page first.
   * Items are stored in run order, so the read ends at the result or at an earlier run's item.
   */
  const findNewestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    let run: OrchestratorMcpThreadRun | undefined;
    let olderRuns: ReadonlySet<RunId> = new Set();
    let seen = false;
    let oldest: OrchestratorMcpThreadTimelineItem | undefined;
    let beforePosition = Number.MAX_SAFE_INTEGER;
    while (true) {
      const read = yield* transportOf(remote).read(scope, remote, {
        view: failed ? "activity" : "messages",
        limit: 100,
        beforePosition,
        // Only the newest page is likely to hold the result; a later one is read for its ids.
        ...(oldest === undefined
          ? { runLimit: 50, maxCharsPerItem: 20_000 }
          : { maxCharsPerItem: 1 }),
      });
      // Pages overlap by one item. Without it, a late item of an older run moved the positions.
      if (oldest !== undefined && !read.items.some((item) => item.itemId === oldest?.itemId)) {
        reply = undefined;
        seen = false;
        oldest = undefined;
        beforePosition = Number.MAX_SAFE_INTEGER;
        continue;
      }
      // Nothing is newer than the newest page, so this peer ignored the cursor and read forward.
      if (beforePosition === Number.MAX_SAFE_INTEGER && read.hasMore) return undefined;
      const current = read.recentRuns.find((candidate) => candidate.runId === runId);
      if (current !== undefined) {
        run = current;
        olderRuns = new Set(
          read.recentRuns
            .filter((candidate) => candidate.ordinal < current.ordinal)
            .map((candidate) => candidate.runId),
        );
      }
      const own = read.items.filter((item) => runId === null || item.runId === runId);
      reply ??= own.findLast((item) => item.type === "assistant_message");
      if (failed) error = own.findLast((item) => item.type === "error");
      if ((failed ? error : reply) !== undefined) break;
      // A steer can wait among another run's items, so a user message marks no boundary.
      const placed = read.items.filter(
        (item) => item.runId !== null && item.type !== "user_message",
      );
      seen ||= placed.some((item) => item.runId === runId);
      if (placed.some((item) => item.runId !== null && olderRuns.has(item.runId))) break;
      if (runId !== null && seen && placed[0] !== undefined && placed[0].runId !== runId) break;
      oldest = read.items[0];
      if (oldest === undefined || read.earlierPosition == null) break;
      // An item too large to share a page with the next one is stepped over instead.
      if (oldest.position + 1 < beforePosition) beforePosition = oldest.position + 1;
      else {
        beforePosition = oldest.position;
        oldest = undefined;
      }
    }
    return { reply, error, run };
  });

  /** The same for a peer too old to page backwards: scans the thread from its start. */
  const findOldestFirst = Effect.fnUntraced(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed: boolean,
    probeSuccess: boolean,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const read = yield* transportOf(remote).read(scope, remote, {
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        afterPosition,
      });
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* transportOf(remote).read(scope, remote, {
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    return { reply, error, run };
  });

  /**
   * The last reply `runId` gave on the task's thread there, which is its
   * result, read whole however long it is. A failed run prefers its error
   * from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    const newestFirst = yield* findNewestFirst(scope, remote, runId, failed).pipe(
      Effect.catchIf(
        (error) =>
          error._tag === "OrchestratorMcpFailure" && PeerForwarding.refusesBeforePosition(error),
        () => Effect.undefined,
      ),
    );
    const { run, error, ...found } =
      newestFirst ?? (yield* findOldestFirst(scope, remote, runId, failed, probeSuccess));
    const reply = error ?? found.reply;
    const executedModel = run?.executedModel ?? undefined;
    if (reply === undefined) return { text: undefined, executedModel };
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* transportOf(remote).read(scope, remote, {
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
        runLimit: 1,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel,
    };
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      if (task?.remoteChild?.cloud !== undefined) return undefined;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = (remote: OrchestrationV2RemoteTaskChild) =>
    remote.cloud === undefined
      ? "(The thread in the linked environment ended without a reply.)"
      : "(The cloud thread ended without a reply.)";

  const syncQuestions = Effect.fn("RemoteDelegation.syncQuestions")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    known: Set<RuntimeRequestId>,
    pending: readonly RuntimeRequestId[],
  ) {
    const prefix = remoteQuestionPrefix(taskId);
    for (const id of known) {
      if (pending.includes(id)) continue;
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { runs } = yield* threads.getThreadRecords(parentThreadId, ["runs"], {
        runForMessageId: messageId,
      });
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued) {
        yield* dispatchPastRefusal({
          type: "queued-run.cancel",
          commandId: CommandId.make(`cancel:${prefix}${id}`),
          threadId: parentThreadId,
          runId: queued.id,
        });
      }
      known.delete(id);
    }
    if (!pending.some((id) => !known.has(id))) return;
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (remote === undefined || task?.result !== null) return;
    for (const id of pending) {
      if (known.has(id)) continue;
      if (thread.archivedAt !== null || thread.deletedAt !== null) {
        known.add(id);
        continue;
      }
      const messageId = MessageId.make(`message:${prefix}${id}`);
      const { messages } = yield* threads.getThreadRecords(parentThreadId, ["messages"], {
        messageIds: [messageId],
      });
      if (messages.length > 0) {
        known.add(id);
        continue;
      }
      yield* dispatchPastRefusal({
        type: "message.dispatch",
        commandId: CommandId.make(`server:${prefix}${id}`),
        threadId: parentThreadId,
        messageId,
        text:
          remote.cloud === undefined
            ? remoteQuestionNotice(taskId, remote.environmentId, remote.threadId, id)
            : cloudQuestionNotice(taskId, remote),
        notification: {
          source: { kind: "delegated_task", taskIds: [taskId] },
          ...(task.runId === null ? {} : { sourceRunId: task.runId }),
          outcome: "updated",
          summary: "Delegated task has a question",
          threads: [
            {
              environmentId: remote.environmentId,
              threadId: remote.threadId,
              ...(remote.title === undefined ? {} : { title: remote.title }),
            },
          ],
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      known.add(id);
    }
  });

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId, questions).pipe(
        Effect.catchTags({ CloudVmAway: (away) => followAway(parentThreadId, taskId, away) }),
        Effect.tap(noDefect),
        // `false` means it is still running there: follow again straight away.
        Effect.repeat({ while: (done) => !done }),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() =>
          syncQuestions(parentThreadId, taskId, questions, []).pipe(
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * Completes the task with the answer of `run` there. Promoting queued sends can give several tasks
   * one answer. Serialize only that answer through the first commit so late followers (including
   * after restart) can reuse it.
   */
  const completeWithAnswer = <E>(
    parentThreadId: ThreadId,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
    {
      checkout,
      runId,
      status,
    }: Pick<OrchestratorMcpThreadRun, "runId" | "status"> &
      Pick<BoatWaitDelegateResult, "checkout">,
    readReply: Effect.Effect<
      { readonly text: string | undefined; readonly executedModel: string | undefined },
      E
    >,
  ) => {
    const { environmentId, threadId } = remote;
    return resultLocks.withLock(
      canonicalJsonDigest([parentThreadId, environmentId, threadId, runId]),
      Effect.gen(function* () {
        const {
          subagents: [owner],
        } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentRemoteResult: { environmentId, threadId, runId },
        });
        const reply =
          owner?.result == null
            ? yield* readReply
            : { text: owner.result, executedModel: owner.executedModel };
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(status),
          reply.text ?? noReply(remote),
          "ran-out",
          undefined,
          { runId, executedModel: reply.executedModel, checkout },
        );
      }),
    );
  };

  /** What the VM of a task left about it before it stopped, which ends the task like an answer. */
  const completeRecovered = Effect.fn("RemoteDelegation.completeRecovered")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
    { checkout, executedModel, launchRunId, resultRunId, status, text }: DelegatedResult,
  ) {
    if (remote.runId === undefined) {
      // Before the task ends, or the next start takes its open delivery for one to take back.
      if (isUndelivered(remote)) yield* cloudTasks.confirm(remote, launchRunId);
      const bound = { runId: launchRunId, modelSelection: undefined };
      yield* startHere(parentThreadId, taskId, remote, bound);
    }
    const answer = { runId: resultRunId, status, ...(checkout && { checkout }) };
    const reply = Effect.succeed({ text, executedModel });
    yield* completeWithAnswer(parentThreadId, taskId, remote, answer, reply);
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * A VM that sleeps holds its task until it wakes or its disk shows the result. Only a VM that is
   * gone ends the task without one. A task that ended here waits for the VM, which it owes a stop.
   */
  const followAway = Effect.fn("RemoteDelegation.followAway")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    away: CloudTaskThreads.CloudVmAway,
  ) {
    if (away.state === "unreachable") return yield* away;
    if (away.state === "asleep") {
      const { task } = yield* readTask(parentThreadId, taskId);
      if (task?.remoteChild === undefined) return true;
      const { remoteChild } = task;
      const next = yield* Effect.raceFirst(
        cloudThreads.awaitAwake(remoteChild.environmentId),
        task.result === null ? cloudResults.await(remoteChild) : Effect.never,
      );
      if (next === "awake") return false;
      if (next !== "gone") {
        return yield* completeRecovered(parentThreadId, taskId, remoteChild, next);
      }
    }
    const { task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const { remoteChild, result } = task;
    const left = result === null ? yield* cloudResults.find(remoteChild) : undefined;
    if (left?.state === "verified") {
      return yield* completeRecovered(parentThreadId, taskId, remoteChild, left.result);
    }
    yield* complete(
      parentThreadId,
      taskId,
      result === null ? "interrupted" : terminalStatus(task.status),
      result ?? goneWithoutResult(left?.copy ?? null),
      "stopped",
      remoteChild.stopCount,
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Runs a pending task here, with the run there if this task was recorded before it had one. With
   * `queued` the task learns its run and stays pending.
   */
  const startHere = Effect.fn("RemoteDelegation.startHere")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    remote: OrchestrationV2RemoteTaskChild,
    bound?: {
      readonly runId: RunId;
      readonly modelSelection: ModelSelection | undefined;
      readonly queued?: boolean;
    },
  ) {
    const dispatch = remote.cloud === undefined ? threads.dispatch : dispatchPastRefusal;
    yield* dispatch({
      type: "delegated_task.remote.start",
      commandId: CommandId.make(
        `command:remote-task-start:${taskId}${bound === undefined ? "" : `:${bound.runId}`}`,
      ),
      parentThreadId,
      taskId,
      ...(bound === undefined ? {} : { remoteRunId: bound.runId }),
      ...(bound?.queued && { queued: true }),
      ...(bound?.modelSelection === undefined ? {} : { modelSelection: bound.modelSelection }),
    }).pipe(
      // A result or a cancel recorded meanwhile ended it here first.
      Effect.catch((error) =>
        readTask(parentThreadId, taskId).pipe(
          Effect.flatMap(({ task }) =>
            task?.status !== "pending" ? Effect.void : Effect.fail(error),
          ),
        ),
      ),
    );
  });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions: Set<RuntimeRequestId>,
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        // A task with a run was launched, so there is no delivery left to take back.
        const undelivered = isUndelivered(remote);
        const withdrawn = undelivered && (yield* cloudTasks.withdraw(remote)) === "withdrawn";
        const stop = isUnbound(remote)
          ? // A repeat that is still on its way arrives first. None starts after the task ended.
            cloudTasks.followUps
              .withLock(remote.cloud!.messageId, findRunThere(scope, remote))
              .pipe(
                // A run that the message only joined is not the task's to stop.
                Effect.flatMap(({ joined, runId }) =>
                  joined ? Effect.void : stopTaskThere(scope, { ...remote, runId }, key),
                ),
              )
          : stopTaskThere(scope, remote, key);
        yield* (
          withdrawn
            ? Effect.void
            : undelivered
              ? stop.pipe(Effect.catchIf(isNotThere, () => Effect.fail(unsettledDelivery())))
              : stop
        ).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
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
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const pending = task.status === "pending";
    const unbound = isUnbound(remote);
    let launchedWith: ModelSelection | undefined;
    if (unbound && !isUndelivered(remote)) {
      const own = yield* cloudTasks.followUps.withLock(
        remote.cloud!.messageId,
        findRunThere(scope, remote).pipe(
          Effect.tap(({ joined }) =>
            joined
              ? complete(parentThreadId, taskId, "completed", JOINED_RUN, "ran-out")
              : Effect.void,
          ),
          Effect.catchIf(
            (error) => error._tag === "OrchestratorMcpFailure" && error.code === "run_not_found",
            () =>
              Effect.as(
                complete(parentThreadId, taskId, "failed", NEVER_ARRIVED, "ran-out"),
                undefined,
              ),
          ),
        ),
      );
      if (own === undefined || own.joined) return yield* settled(parentThreadId, taskId);
      const { runId, status } = own;
      const bound = { runId, modelSelection: undefined, queued: status === "queued" };
      yield* startHere(parentThreadId, taskId, remote, bound);
      return false;
    }
    if (unbound) {
      // The VM can have the message although this server stopped before it knew. A delivery wakes it.
      if (foundOpen.delete(taskId)) {
        const left = yield* cloudResults.findOnDisk(remote).pipe(Effect.raceFirst(endedHere));
        if ("endedHere" in left) return false;
        if (left.state === "verified") {
          return yield* completeRecovered(parentThreadId, taskId, remote, left.result);
        }
      }
      yield* cloudTasks.release(remote);
      const delivery = yield* cloudTasks.delivery(remote).pipe(Effect.raceFirst(endedHere));
      if ("endedHere" in delivery) return false;
      if (delivery.state !== "launched") {
        // A result for the message proves that it arrived, whatever the delivery knows.
        const left = yield* cloudResults.find(remote);
        if (left.state === "verified") {
          return yield* completeRecovered(parentThreadId, taskId, remote, left.result);
        }
        if (delivery.state === "failed" && delivery.mayRun) {
          // An interrupted task without a confirmed stop owes one, also after a crash right here.
          const result = `${delivery.message} This server stops it there as soon as the VM answers.`;
          yield* complete(parentThreadId, taskId, "interrupted", result, undefined);
        } else {
          const result = delivery.state === "lost" ? DELIVERY_LOST : delivery.message;
          yield* complete(parentThreadId, taskId, "failed", result, "ran-out");
        }
        return yield* settled(parentThreadId, taskId);
      }
      const { runId, modelSelection } = delivery.receipt;
      if (runId !== null) {
        yield* startHere(parentThreadId, taskId, remote, { runId, modelSelection });
        return false;
      }
      launchedWith = modelSelection;
    }
    const waited = yield* transportOf(remote)
      .wait(
        scope,
        remote,
        {
          ...(remote.runId === undefined ? {} : { runId: remote.runId }),
          // A queued run is looked at again soon to see it start.
          timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          // A thread there whose run ended may still be waiting on its own
          // tasks to wake it for the answer, which a task here waits for too.
          // An older peer ignores this and reports the run alone.
          untilDelegatedWorkSettled: true,
        },
        canonicalJsonDigest([...questions].toSorted()),
        (yield* SubscriptionRef.get(approvals)).get(taskId)?.requestId ?? null,
      )
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    if (waited.pendingQuestionRequestIds !== undefined) {
      yield* syncQuestions(parentThreadId, taskId, questions, waited.pendingQuestionRequestIds);
    }
    if (waited.pendingApproval !== undefined) yield* setApproval(taskId, waited.pendingApproval);
    // With a request in the answer the child goes on, whatever `status` says.
    const stillRuns =
      waited.timedOut ||
      waited.pendingQuestionRequestIds !== undefined ||
      waited.pendingApproval !== undefined;
    if (unbound) {
      const own = waited.message;
      if (own === undefined) {
        if (stillRuns) return false;
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The cloud VM has no run for the task yet.",
        });
      }
      // Also for a run that ended already: the result names the run that it came from.
      if (!stillRuns || own.status !== "queued") {
        yield* startHere(parentThreadId, taskId, remote, {
          runId: own.runId,
          modelSelection: launchedWith,
        });
      }
    }
    if (stillRuns) {
      if (!unbound && pending && waited.status !== "queued") {
        yield* startHere(parentThreadId, taskId, remote);
      }
      return false;
    }
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        reply.text ?? "The thread in the linked environment has no run to follow.",
        "ran-out",
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    // A peer without `runScopedThreadWait` names the thread's latest answer, which may be another
    // open follow-up's run or its restart, and no run id here names a restart. While another task
    // shares the thread, this task's answer is then its own run's latest restart, the one waited on.
    const sharedThread =
      remote.cloud === undefined &&
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      )) &&
      // A lookup that fails is retried with the wait rather than read as an older peer.
      !(yield* links
        .resolve(remote.environmentId)
        .pipe(Effect.map((peer) => peer.capabilities.runScopedThreadWait === true)));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    const { runId, status } = resultRun;
    yield* completeWithAnswer(
      parentThreadId,
      taskId,
      remote,
      { ...resultRun, ...(waited.checkout && { checkout: waited.checkout }) },
      lastReply(scope, remote, runId, status === "failed", status === "completed"),
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<
    NodeId,
    { again: boolean; readonly questions: Set<RuntimeRequestId> }
  >();

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    questions = new Set<RuntimeRequestId>(),
  ) =>
    Effect.suspend(() => {
      const running = following.get(taskId);
      if (running !== undefined) {
        for (const id of questions) running.questions.add(id);
        running.again = true;
        return Effect.void;
      }
      const state = { again: false, questions: new Set(questions) };
      following.set(taskId, state);
      return follow(parentThreadId, taskId, state.questions).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (state.again) {
              state.again = false;
              return true;
            }
            following.delete(taskId);
            return false;
          },
        }),
        Effect.ensuring(setApproval(taskId, null)),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(taskId) === state) following.delete(taskId);
          }),
        ),
      );
    });

  const followInBackground: RemoteDelegation["Service"]["follow"] = (parentThreadId, taskId) =>
    followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers), Effect.asVoid);

  type OpenTask = Effect.Success<typeof projections.getOpenRemoteDelegatedTasks>[number];
  /** Undefined unless every task could be read. */
  const readCloudTasks = (open: ReadonlyArray<OpenTask>) =>
    Effect.forEach(
      Map.groupBy(open, (task) => task.parentThreadId),
      ([parentThreadId, ofParent]) =>
        threads.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: ofParent.map(({ taskId }) => taskId),
        }),
    ).pipe(
      Effect.map((parents) =>
        parents.flatMap(({ subagents }) =>
          subagents.flatMap(({ id, remoteChild, result }) =>
            remoteChild?.cloud === undefined ? [] : [{ id, remoteChild, ended: result !== null }],
          ),
        ),
      ),
      Effect.tapCause((cause) => Effect.logWarning("Unable to read the open cloud tasks", cause)),
      Effect.orElseSucceed(() => undefined),
    );

  /**
   * Compares the saved deliveries with the log, which drops those of no open task. What was
   * cancelled is taken back first, and only the followers release, so they start after this.
   */
  const reconcileCloudTasks = Effect.fn("RemoteDelegation.reconcileCloudTasks")(
    function* (tasks: NonNullable<Effect.Success<ReturnType<typeof readCloudTasks>>>) {
      yield* Effect.forEach(
        tasks.filter(({ ended, remoteChild }) => ended && isUndelivered(remoteChild)),
        ({ remoteChild }) => cloudTasks.withdraw(remoteChild),
        { concurrency: "unbounded", discard: true },
      );
      yield* cloudTasks.reconcile(new Set(tasks.map(({ remoteChild }) => remoteChild.threadId)));
    },
    Effect.ignoreCause({ log: true }),
  );

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      const ended = {
        taskId: task.id,
        status:
          task.status === "completed" || task.status === "failed" || task.status === "interrupted"
            ? task.status
            : "cancelled",
      } satisfies OrchestratorMcpTaskCancelResult;
      // What runs in the cloud thread now belongs to a newer task or to the user.
      if (task.result !== null && remote.cloud !== undefined) return ended;
      if (task.result !== null) {
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          Effect.andThen(
            complete(
              task.threadId,
              task.id,
              terminalStatus(task.status),
              task.result,
              "stopped",
              remote.stopCount,
            ),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return ended;
      }
      // Nothing has to run there yet. The follower takes the delivery back, or finds the run, once the
      // cancel is recorded, so a crash in between cannot leave a task that starts again.
      const launching = isUnbound(remote);
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = launching
        ? undefined
        : yield* stopTaskThere(there, remote, key, reason).pipe(
            Effect.as(undefined),
            Effect.catch((error) => Effect.succeed(error.message)),
          );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined && !launching ? "stopped" : undefined,
        remote.stopCount,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      if (launching) yield* followInBackground(task.threadId, task.id);
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const unknownState: CloudTaskState = {
    status: null,
    asleep: false,
    unconfirmed: false,
    unproven: null,
    pendingQuestions: 0,
    pendingRequests: 0,
    pendingApproval: null,
  };
  /** What is known without the VM. An approval that its follower saw stands until the follower sees it end. */
  const unreadState = ({ id }: OrchestrationV2Subagent) =>
    SubscriptionRef.get(approvals).pipe(
      Effect.map((known) => known.get(id) ?? null),
      Effect.map((pendingApproval) => ({
        ...unknownState,
        pendingApproval,
        pendingRequests: pendingApproval === null ? 0 : 1,
      })),
    );
  const cloudState = Effect.fn("RemoteDelegation.cloudState")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.cloud === undefined || isUndelivered(remote)) return unknownState;
      const unconfirmed = remote.runId === undefined;
      const { recentRuns, thread } = yield* onCloudVm.read(scope, remote, {
        limit: 1,
        runLimit: 50,
      });
      return {
        status: recentRuns.find((run) => run.runId === remote.runId)?.status ?? null,
        asleep: false,
        unconfirmed,
        unproven: null,
        pendingQuestions: thread.pendingQuestionRequestIds?.length ?? 0,
        pendingRequests: thread.pendingRequestCount,
        pendingApproval: (yield* SubscriptionRef.get(approvals)).get(task.id) ?? null,
      };
    },
    (effect, _scope, task) =>
      Effect.catchTags(effect, {
        CloudVmAway: Effect.fnUntraced(function* ({ state }) {
          const { remoteChild } = task;
          const unconfirmed = remoteChild !== undefined && remoteChild.runId === undefined;
          if (state !== "asleep" || remoteChild === undefined) {
            return { ...(yield* unreadState(task)), unconfirmed };
          }
          const left = yield* cloudResults.find(remoteChild);
          const unproven = left.state === "none" ? left.reason : null;
          return { ...unknownState, asleep: true, unconfirmed, unproven };
        }),
        OrchestratorMcpFailure: () => unreadState(task),
      }),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamReactorEvents("lifecycle"), (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        const followOpen = (tasks: ReadonlyArray<OpenTask>) =>
          Effect.forEach(
            Map.groupBy(tasks, (task) => task.parentThreadId),
            Effect.fn("RemoteDelegation.recoverParent")(function* ([parentThreadId, tasks]) {
              // An answer while this server was down must also withdraw the queued wake.
              const { runs } = yield* threads
                .getThreadRecords(parentThreadId, ["runs"], {
                  runStatuses: ["queued"],
                })
                .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
              const prefix = REMOTE_QUESTION_MESSAGE_PREFIX;
              const queued = new Map<string, Set<RuntimeRequestId>>();
              for (const { userMessageId } of runs) {
                if (!userMessageId?.startsWith(prefix)) continue;
                const separator = userMessageId.indexOf(":", prefix.length);
                if (separator < 0) continue;
                const key = userMessageId.slice(prefix.length, separator);
                const id = userMessageId.slice(separator + 1);
                if (!id.trim()) continue;
                const ids = queued.get(key) ?? new Set<RuntimeRequestId>();
                ids.add(RuntimeRequestId.make(id));
                queued.set(key, ids);
              }
              yield* Effect.forEach(
                tasks,
                ({ taskId }) =>
                  followOne(parentThreadId, taskId, queued.get(encodeURIComponent(taskId))),
                { concurrency: "unbounded", discard: true },
              );
            }),
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        const cloud = yield* readCloudTasks(open);
        if (cloud === undefined) return yield* followOpen(open);
        const cloudIds = new Set(cloud.map(({ id }) => id));
        for (const id of cloudIds) foundOpen.add(id);
        yield* Effect.all(
          [
            // A VM that does not answer must not hold up the linked environments.
            followOpen(open.filter(({ taskId }) => !cloudIds.has(taskId))),
            reconcileCloudTasks(cloud).pipe(
              Effect.andThen(followOpen(open.filter(({ taskId }) => cloudIds.has(taskId)))),
            ),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return RemoteDelegation.of({
    delegate,
    followUp,
    recordCloudTask,
    cancel,
    runStatus,
    cloudState,
    approvalNeeded: (taskId) =>
      SubscriptionRef.changes(approvals).pipe(
        Stream.map((known) => known.get(taskId)),
        Stream.changes,
        Stream.filter((approval) => approval !== undefined),
      ),
    follow: followInBackground,
    start,
  });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

/** A cloud task whose message no run is known to carry. */
const isUnbound = (remote: OrchestrationV2RemoteTaskChild) =>
  remote.cloud !== undefined && remote.runId === undefined;

/** One whose message starts the thread, so its delivery decides what happens. */
const isUndelivered = (remote: OrchestrationV2RemoteTaskChild) =>
  isUnbound(remote) && isCloudLaunch(remote);

const isNotThere = (error: OrchestratorMcpFailure | CloudTaskThreads.CloudVmAway) =>
  error._tag === "CloudVmAway"
    ? error.state === "gone"
    : error.code === "thread_not_found" || error.code === "run_not_found";

/** Retried until the delivery counts as taken back: until then, it could still reach a VM. */
const unsettledDelivery = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The delivery of the cloud task is not taken back yet.",
  });

/** Of a later message to a cloud child, when this server or the connection broke off during the send. */
export const NEVER_ARRIVED =
  "The send broke off, and the cloud child did not get the message. Nothing runs for it. If it still matters, send it again with a new clientRequestId.";

const JOINED_RUN =
  "The cloud child got this message while it worked on something else, so the message has no answer of its own. t3_thread_read shows what the child did since.";

const DELIVERY_LOST =
  "This server no longer has the files of the task, so it never started. Delegate it again with a new clientRequestId.";

const goneWithoutResult = (copy: BoatThreadCopies.DelegatedResults["copy"]) => {
  const gone = "The cloud VM no longer exists, so the task ended without its result.";
  if (copy === null) return `${gone} This server has nothing of the child.`;
  const saved = `${gone} This server still has the child's conversation as of ${copy.savedAt}`;
  return copy.workSavedAt === null
    ? `${saved}, but no files of it.`
    : `${saved} and its work as of ${copy.workSavedAt}. The user gets both in the child's thread.`;
};

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
