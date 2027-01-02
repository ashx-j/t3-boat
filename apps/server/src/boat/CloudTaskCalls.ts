import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadWaitInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { validateThreadWaitTimeoutMs } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import { assertMayUseCloud, isCloudVmId } from "./CloudDelegation.ts";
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
  const remoteDelegation = yield* RemoteDelegation.RemoteDelegation;
  const random = yield* SecureRandom.SecureRandom;

  const find: CloudTaskCalls["Service"]["find"] = Effect.fn("CloudTaskCalls.find")(
    function* (scope, tool, environmentId, params) {
      if (scope.thread === undefined || !isCloudTool(tool) || !isCloudVmId(environmentId)) {
        return undefined;
      }
      const { thread } = scope;
      // `tool` names the input that its schema decoded.
      const call = { tool, input: params } as {
        [Name in keyof Inputs]: { readonly tool: Name; readonly input: Inputs[Name] };
      }[keyof Inputs];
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
      const tasks = subagents.filter(
        ({ remoteChild }) =>
          remoteChild?.cloud !== undefined &&
          remoteChild.environmentId === environmentId &&
          remoteChild.threadId === call.input.threadId,
      );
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
      // All tasks there share the thread. One that was launched knows the model it got.
      const child = tasks.find(({ remoteChild }) => remoteChild?.runId) ?? tasks[0]!;
      const sendAndRecord = (input: OrchestratorMcpThreadSendInput) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const clientRequestId =
              input.clientRequestId ?? (yield* random.uuidV4().pipe(Effect.orDie));
            const request = { ...input, clientRequestId };
            const sent = yield* restore(
              cloudThreads.send(environmentId, { parent, input: request }),
            );
            return yield* remoteDelegation.followUpOnCloudVm(child, request, sent);
          }),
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
                cloudThreads.wait(environmentId, { parent, input: { ...call.input, timeoutMs } }),
              ),
            );
          // The child can run with full access, so only a caller that still has it may steer it.
          case "t3_thread_send":
            return Effect.andThen(mayWrite, sendAndRecord(call.input));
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
