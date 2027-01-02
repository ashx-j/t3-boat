import * as Schema from "effect/Schema";

import { EnvironmentId, MessageId, RunId, RuntimeRequestId, ThreadId } from "../baseSchemas.ts";
import { ModelSelection } from "../modelSelection.ts";
import {
  OrchestrationV2DelegatedFrom,
  OrchestrationV2RemoteCheckout,
  type OrchestrationV2RemoteTaskChild,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchInput,
} from "../orchestrationV2.ts";
import {
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
} from "../orchestratorMcp.ts";

/**
 * The calls of the server that started a VM for a delegated task, served on that VM. The VM checks
 * each one against `delegatedFrom` of the thread it names, so a sign-in alone reaches no other thread.
 */
const { reuseExistingThread: _reuseExistingThread, ...LaunchFields } =
  OrchestrationV2ThreadLaunchInput.fields;

/** A repeated call starts nothing. It answers for the thread and the run that the first one made. */
export const BoatLaunchDelegateInput = Schema.Struct({
  parent: OrchestrationV2DelegatedFrom,
  launch: Schema.Struct({
    ...LaunchFields,
    threadId: ThreadId,
    initialMessage: LaunchFields.initialMessage.schema.members[0].mapFields((fields) => ({
      ...fields,
      messageId: MessageId,
    })),
  }),
});
export type BoatLaunchDelegateInput = typeof BoatLaunchDelegateInput.Type;

/** Proof that the VM has the message. `runId` is null while the launch there still prepares. */
export const BoatDelegateReceipt = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  runId: Schema.NullOr(RunId),
  modelSelection: ModelSelection,
});
export type BoatDelegateReceipt = typeof BoatDelegateReceipt.Type;

export const BoatDelegateParent = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type BoatDelegateParent = typeof BoatDelegateParent.Type;

export const BoatReadDelegateInput = Schema.Struct({
  parent: BoatDelegateParent,
  input: OrchestratorMcpThreadReadInput,
});
export type BoatReadDelegateInput = typeof BoatReadDelegateInput.Type;

export const BoatWaitDelegateInput = Schema.Struct({
  parent: BoatDelegateParent,
  /** Names the run while the caller does not know its id yet. Never falls back to the latest run. */
  messageId: Schema.optionalKey(MessageId),
  input: OrchestratorMcpThreadWaitInput,
  /** As `questionCursor` of a wait through a link. */
  questionCursor: Schema.optionalKey(Schema.String),
  /**
   * The request id of the pending approval that the caller knows, or null for none. The wait also ends
   * when another one is the oldest, or none is. Its result then has `pendingApproval`, even as null.
   */
  approvalCursor: Schema.optionalKey(Schema.NullOr(RuntimeRequestId)),
});
export type BoatWaitDelegateInput = typeof BoatWaitDelegateInput.Type;

export const BoatWaitDelegateResult = Schema.Struct({
  ...OrchestratorMcpThreadWaitResult.fields,
  /**
   * Of the message that the call names, once it has a run. That is the run it launched, not one that
   * continued it. With `joined`, it only steered a run that was there for something else.
   */
  message: Schema.optionalKey(
    Schema.Struct({ runId: RunId, status: OrchestrationV2RunStatus, joined: Schema.Boolean }),
  ),
  /**
   * With `resultRun`, while nobody asked the thread for anything else. Also absent when the VM could
   * not read its checkout in time.
   */
  checkout: Schema.optionalKey(OrchestrationV2RemoteCheckout),
});
export type BoatWaitDelegateResult = typeof BoatWaitDelegateResult.Type;

/** Whether the message of this cloud task started its thread. One that came later has no delivery. */
export const isCloudLaunch = ({ environmentId, cloud }: OrchestrationV2RemoteTaskChild) =>
  cloud?.messageId === `cloud-task:launch:${environmentId.slice("cloud-".length)}:message`;

export const BoatSendDelegateInput = Schema.Struct({
  parent: BoatDelegateParent,
  input: OrchestratorMcpThreadSendInput,
});
export type BoatSendDelegateInput = typeof BoatSendDelegateInput.Type;

export const BoatInterruptDelegateInput = Schema.Struct({
  parent: BoatDelegateParent,
  input: OrchestratorMcpThreadInterruptInput,
});
export type BoatInterruptDelegateInput = typeof BoatInterruptDelegateInput.Type;
