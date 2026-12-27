import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { isThreadGone, threadSends } from "../boat/threadSends";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentServerConfigLoaded } from "./entities";
import { awaitSleepingMachine } from "./machineSleep";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "./session";
import { canSendToMachine } from "./threadPermission";
import { sentThreads, threadEnvironment } from "./threads";

export { isThreadGone };

const isThreadId = Schema.is(ThreadId);

type CommandTarget = { readonly environmentId: EnvironmentId; readonly input?: unknown };

const threadOf = ({ environmentId, input }: CommandTarget): ScopedThreadRef | null =>
  typeof input === "object" && input !== null && "threadId" in input && isThreadId(input.threadId)
    ? { environmentId, threadId: input.threadId }
    : null;

/** Whether a command is for a thread that no machine can change any more. */
export function isForGoneThread(target: CommandTarget): boolean {
  const thread = threadOf(target);
  return thread !== null && isThreadGone(thread);
}

/** Also true for a VM that this client has not paired with, once the VM has its thread. */
const canWake = (environmentId: EnvironmentId) =>
  Option.exists(
    AsyncResult.value(appAtomRegistry.get(threadSends.connectionStateAtom(environmentId))),
    ({ sleep }) => canSendToMachine(sleep),
  );

/** Whether the machine takes changes, now or once it is awake. */
export const takesChanges = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
  (canWake(environmentId) &&
    !readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope));

/** Whether to offer the user a change of this thread, which wakes its machine. */
export const readCanChangeThread = (thread: ScopedThreadRef) =>
  !isThreadGone(thread) && takesChanges(thread.environmentId);

/** Whether to offer what the server has to know, such as Settle. A machine that sleeps knows it. */
export const readSupportsThreadActions = (environmentId: EnvironmentId) =>
  readEnvironmentServerConfigLoaded(environmentId) || canWake(environmentId);

const TRIAGES = ["settle", "unsettle", "snooze", "unsnooze"] as const;

/** Whether settling, snoozing or undoing it waits on this device until the machine is on anyway. */
const canSortWhileAway = (target: CommandTarget, command: unknown): boolean => {
  const triage = TRIAGES.find((type) => threadEnvironment[type] === command);
  const thread = threadOf(target);
  return (
    triage !== undefined &&
    thread !== null &&
    appAtomRegistry.get(threadEnvironment.canQueueTriageAtom(thread, triage)) &&
    appAtomRegistry.get(sentThreads.canSortWhileAwayAtom(thread))
  );
};

/** These wake the machine themselves, with the thread already where the user put it. */
const WAKES_ITSELF: ReadonlyArray<unknown> = [
  threadEnvironment.archive,
  threadEnvironment.unarchive,
];

/**
 * Wakes the machine of a thread before `command` goes to it. Null once it is ready, or the failure.
 * A change of where the thread is listed mostly waits instead.
 */
export function wakeForCommand(target: CommandTarget, command: unknown) {
  const { environmentId } = target;
  return !canWake(environmentId) ||
    WAKES_ITSELF.includes(command) ||
    canSortWhileAway(target, command)
    ? null
    : awaitSleepingMachine(environmentId);
}
