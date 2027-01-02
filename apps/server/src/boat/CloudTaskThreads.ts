import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatInterruptDelegateInput,
  BoatReadDelegateInput,
  BoatSendDelegateInput,
  BoatWaitDelegateInput,
} from "@t3tools/contracts/boat/delegate";
import type {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** The VM cannot be asked right now. Says nothing about whether the task there ended. */
export class CloudVmAway extends Schema.TaggedError<CloudVmAway>()("CloudVmAway", {
  state: Schema.Literals(["asleep", "gone", "unreachable"]),
}) {
  override get message(): string {
    switch (this.state) {
      case "asleep":
        return "The cloud VM is asleep.";
      case "gone":
        return "The cloud VM no longer exists.";
      case "unreachable":
        return "The cloud VM did not answer.";
    }
  }
}

type Call<Input, Result> = (
  environmentId: EnvironmentId,
  input: Input,
) => Effect.Effect<Result, OrchestratorMcpFailure | CloudVmAway>;

/**
 * The thread of a delegated task on a VM that this server started. Only `send` wakes the VM: a look
 * at a task must not keep a VM running, or start one again.
 */
export class CloudTaskThreads extends Context.Service<
  CloudTaskThreads,
  {
    readonly read: Call<BoatReadDelegateInput, OrchestratorMcpThreadReadResult>;
    readonly wait: Call<BoatWaitDelegateInput, OrchestratorMcpThreadWaitResult>;
    readonly interrupt: Call<BoatInterruptDelegateInput, OrchestratorMcpThreadInterruptResult>;
    readonly send: Call<BoatSendDelegateInput, OrchestratorMcpThreadSendResult>;
    /** Returns once Boat reports the VM as running, or as gone. Asks Boat no more than others do. */
    readonly awaitAwake: (environmentId: EnvironmentId) => Effect.Effect<"awake" | "gone">;
  }
>()("t3/boat/CloudTaskThreads") {}

// Replaced by the calls to the VM.
export const layer = Layer.mock(CloudTaskThreads)({});
