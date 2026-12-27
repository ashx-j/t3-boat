import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { isMachineGone, threadSends } from "../boat/threadSends";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentServerConfigLoaded } from "./entities";
import { awaitSleepingMachine } from "./machineSleep";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "./session";
import { canSendToMachine } from "./threadPermission";
import { sentThreads, threadEnvironment } from "./threads";

export { isMachineGone };

const isThreadId = Schema.is(ThreadId);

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

/** Whether settling, snoozing or undoing it waits on this device until the machine is on anyway. */
const canSortWhileAway = (
  environmentId: EnvironmentId,
  { input }: { readonly input?: unknown },
): boolean =>
  typeof input === "object" &&
  input !== null &&
  "threadId" in input &&
  isThreadId(input.threadId) &&
  !(
    "snoozedUntil" in input &&
    appAtomRegistry.get(threadEnvironment.pendingUnsettleAtom(environmentId)).has(input.threadId)
  ) &&
  appAtomRegistry.get(
    sentThreads.canSortWhileAwayAtom({ environmentId, threadId: input.threadId }),
  );

/**
 * Wakes the machine of a thread before a command goes to it. Null once it is ready, or the failure.
 * `isTriage` says that the command only changes where the thread is listed.
 */
export function wakeForCommand(
  target: { readonly environmentId: EnvironmentId; readonly input?: unknown },
  isTriage: boolean,
) {
  const { environmentId } = target;
  return !canWake(environmentId) || (isTriage && canSortWhileAway(environmentId, target))
    ? null
    : awaitSleepingMachine(environmentId);
}
