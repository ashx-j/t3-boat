import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadWaitInput,
} from "@t3tools/contracts/orchestratorMcp";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { validateThreadWaitTimeoutMs } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { assertMayUseCloud, isCloudVmId } from "./CloudDelegation.ts";
import * as CloudFollowUps from "./CloudFollowUps.ts";
import * as CloudTaskThreads from "./CloudTaskThreads.ts";

interface Inputs {
  readonly t3_thread_read: OrchestratorMcpThreadReadInput;
  readonly t3_thread_wait: OrchestratorMcpThreadWaitInput;
  readonly t3_thread_send: OrchestratorMcpThreadSendInput;
  readonly t3_thread_interrupt: OrchestratorMcpThreadInterruptInput;
}
const TOOLS: Record<keyof Inputs, true> = {
  t3_thread_read: true,
  t3_thread_wait: true,
  t3_thread_send: true,
  t3_thread_interrupt: true,
};
const isCloudTool = (name: string): name is keyof Inputs => Object.hasOwn(TOOLS, name);

/**
 * The thread tools for the cloud children of the calling thread. This server has no link to their
 * VMs, and only the task in the caller's own log lets it in.
 */
export class CloudTaskCalls extends Context.Service<
  CloudTaskCalls,
  {
    /** The call, or undefined unless `params` names a cloud child of the calling thread. */
    readonly find: (
      scope: McpInvocationContext.McpInvocationScope,
      tool: string,
      environmentId: EnvironmentId,
      params: object,
    ) => Effect.Effect<
      Effect.Effect<unknown, OrchestratorMcpFailure> | undefined,
      OrchestratorMcpFailure
    >;
  }
>()("t3/boat/CloudTaskCalls") {}

const awayFailure = ({ state, message }: CloudTaskThreads.CloudVmAway) =>
  new OrchestratorMcpFailure({
    code: state === "gone" ? "thread_not_found" : "orchestration_error",
    message:
      state === "asleep"
        ? `${message} This call does not wake it, t3_thread_send does. task_status still has the results of finished tasks.`
        : message,
  });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const cloudThreads = yield* CloudTaskThreads.CloudTaskThreads;
  const links = yield* PeerLinks.PeerLinks;
  const followUps = yield* CloudFollowUps.CloudFollowUps;

  const find: CloudTaskCalls["Service"]["find"] = Effect.fn("CloudTaskCalls.find")(
    function* (scope, tool, environmentId, params) {
      if (scope.thread === undefined || !isCloudVmId(environmentId)) return undefined;
      const { thread } = scope;
      const { subagents } = yield* threads.getThreadRecords(thread.threadId, ["subagents"]).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Unable to read the cloud tasks of a thread", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to read the delegated tasks of this thread.",
            }),
        ),
      );
      const onVm = subagents.filter(
        ({ remoteChild }) =>
          remoteChild?.cloud !== undefined && remoteChild.environmentId === environmentId,
      );
      const [first] = onVm;
      if (!first?.remoteChild) return undefined;
      const link = formatThreadLink(first.remoteChild, first.remoteChild.title);
      if (!isCloudTool(tool)) {
        // The user can have linked the VM, which then takes the call like any linked environment.
        if (
          yield* links.get(environmentId).pipe(
            Effect.map(Option.isSome),
            Effect.orElseSucceed(() => false),
          )
        )
          return undefined;
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            tool === "t3_pending_request"
              ? `Only the user can answer a cloud child. Tell them to open ${link}.`
              : `${tool} does not work on the VM of a cloud child. ${Object.keys(TOOLS).join(", ")} and task_cancel do.`,
        });
      }
      // `tool` names the input that its schema decoded.
      const call = { tool, input: params } as {
        [Name in keyof Inputs]: { readonly tool: Name; readonly input: Inputs[Name] };
      }[keyof Inputs];
      const tasks = onVm.filter(({ remoteChild }) => remoteChild?.threadId === call.input.threadId);
      if (tasks.length === 0) return undefined;
      if (tasks.every((task) => task.status === "pending" && !task.remoteChild?.runId)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "The cloud VM of this task still starts. Its completion wakes this thread, and task_cancel stops it.",
        });
      }
      const parent = { environmentId: scope.environmentId, threadId: thread.threadId };
      const mayWrite = assertMayUseCloud(scope).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      );
      const run = ((): Effect.Effect<
        unknown,
        OrchestratorMcpFailure | CloudTaskThreads.CloudVmAway
      > => {
        switch (call.tool) {
          case "t3_thread_read":
            return cloudThreads.read(environmentId, { parent, input: call.input });
          case "t3_thread_wait":
            return validateThreadWaitTimeoutMs(call.input.timeoutMs).pipe(
              Effect.flatMap((timeoutMs) =>
                cloudThreads.wait(environmentId, {
                  parent,
                  input: { ...call.input, timeoutMs },
                  // Any question or approval ends the wait, because only the user can answer it.
                  questionCursor: canonicalJsonDigest([]),
                  approvalCursor: null,
                }),
              ),
              Effect.map((result) =>
                result.pendingQuestionRequestIds || result.pendingApproval
                  ? {
                      ...result,
                      next: `It waits for the user to answer. Tell them to open ${link}.`,
                    }
                  : result,
              ),
            );
          // The child can run with full access, so only a caller that still has it may steer it.
          case "t3_thread_send":
            return Effect.andThen(
              mayWrite,
              followUps.send(parent, { environmentId, threadId: call.input.threadId }, call.input),
            );
          case "t3_thread_interrupt":
            return Effect.andThen(
              mayWrite,
              cloudThreads.interrupt(environmentId, { parent, input: call.input }),
            );
        }
      })();
      return run.pipe(Effect.catchTags({ CloudVmAway: (away) => Effect.fail(awayFailure(away)) }));
    },
  );

  return CloudTaskCalls.of({ find });
});

export const layer = Layer.effect(CloudTaskCalls, make);
