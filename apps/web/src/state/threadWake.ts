import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { openThreadVm } from "../boat/connectThreadVms";
import { isMachineGone, threadSends } from "../boat/threadSends";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentServerConfigLoaded } from "./entities";
import { awaitSleepingMachine } from "./machineSleep";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "./session";
import { canSendToMachine } from "./threadPermission";

export { isMachineGone };

/** Also true for a VM that this client has not paired with, once the VM has its thread. */
const canWake = (environmentId: EnvironmentId) =>
  Option.exists(
    AsyncResult.value(appAtomRegistry.get(threadSends.connectionStateAtom(environmentId))),
    ({ sleep }) => canSendToMachine(sleep),
  );

/** Whether to offer the user a change of this thread, which wakes its machine. */
export const readCanChangeThread = (environmentId: EnvironmentId) =>
  !isMachineGone(environmentId) &&
  (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
    (canWake(environmentId) &&
      !readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope)));

/** Whether to offer what the server has to know, such as Settle. A machine that sleeps knows it. */
export const readSupportsThreadActions = (environmentId: EnvironmentId) =>
  readEnvironmentServerConfigLoaded(environmentId) || canWake(environmentId);

/**
 * Wakes the machine of a thread before a command goes to it. Null once it is ready, or the failure.
 * A command that waits for the machine by itself only needs this client to be paired with it.
 */
export function wakeForCommand(environmentId: EnvironmentId, waitsByItself: boolean) {
  if (!canWake(environmentId)) return null;
  return waitsByItself ? openThreadVm({ environmentId }) : awaitSleepingMachine(environmentId);
}
