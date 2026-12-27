import {
  type CopyKeeper,
  deleteCopies,
  deleteLeftCopies,
} from "@t3tools/client-runtime/boat/thread-copies";
import {
  deleteThroughHosts,
  needsOtherKey,
  threadDeleteErrorText,
} from "@t3tools/client-runtime/boat/thread-delete";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";
import { createElement } from "react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { removeVmConnection, showKeptVm } from "./keptVm";
import { listedThreads, readHasLosses, ThreadLosses } from "./ThreadLosses";
import {
  hideDeletedThread,
  isConnectedAtom,
  isMachineGone,
  isOnThreadVm,
  setDeleting,
  threadSends,
} from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };

const REFUSED = {
  "not-connected": msg("Connect to one of your machines first."),
  "not-permitted": msg("This connection cannot change threads."),
  older: msg("Update T3 Code on your machine first."),
};

type DeleteCapability = "boatThreadCopies" | "boatThreadDelete";

const deletesOf = (hostId: EnvironmentId, capability: DeleteCapability): CopyKeeper["deletes"] => {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(hostId));
  if (config?.environment.capabilities[capability] !== true) return "older";
  return appAtomRegistry.get(boatEnvironment.deleteThreadCopy.permissionAtom(hostId))
    ? "yes"
    : "not-permitted";
};

/** The user's connected machines. */
const readKeepers = (capability: DeleteCapability) =>
  [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].flatMap(
    ([hostId, entry]) => {
      const connection = appAtomRegistry.get(environmentCatalog.stateAtom(hostId));
      return entry.enabled &&
        !isThreadMachine(entry) &&
        AsyncResult.isSuccess(connection) &&
        connection.value.phase === "connected"
        ? [{ hostId, deletes: deletesOf(hostId, capability) }]
        : [];
    },
  );

const copiesOf = ({ environmentId, threadId }: ScopedThreadRef, forgetsVm: boolean) => ({
  keepers: readKeepers("boatThreadCopies"),
  deleteCopy: async (hostId: EnvironmentId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.deleteThreadCopy,
      {
        environmentId: hostId,
        input: { environmentId, threadId, ...(forgetsVm ? { forgetsVm } : {}) },
      },
      QUIET,
    );
    return result._tag === "Failure" ? result : null;
  },
  hideThread: () => hideDeletedThread(threadId),
});

const refusalError = async (why: keyof typeof REFUSED) =>
  new Error((await getMessages())(REFUSED[why]));

const refusal = async (why: keyof typeof REFUSED) =>
  AsyncResult.failure(Cause.fail(await refusalError(why)));

/**
 * Deletes what the user's machines keep of a cloud thread, and lets none of them collect it again.
 * A machine that is not connected keeps its copy, which this client no longer shows.
 */
export async function deleteThreadCopies(target: ScopedThreadRef) {
  const result = await deleteCopies(copiesOf(target, false));
  if (result._tag === "Failed") return result.failure;
  return result._tag === "Deleted" ? AsyncResult.success(undefined) : refusal(result.why);
}

/** Deletes the copies of a thread that its VM has deleted. */
export async function deleteCopiesAfterVm(target: ScopedThreadRef) {
  if (!(await deleteLeftCopies(copiesOf(target, false)))) await warnOfLeftCopy();
}

async function warnOfLeftCopy() {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("One of your machines may still have a copy of the thread")),
      description: m(msg("Other devices can show it again.")),
    }),
  );
}

/** What a VM that runs says of itself. Null when it cannot. */
async function askVm({ environmentId, threadId }: ScopedThreadRef) {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (config?.environment.capabilities.boatThreadDelete !== true) return null;
  const answer = await executeAtomQuery(
    appAtomRegistry,
    boatEnvironment.threadLosses({ environmentId, input: { threadId } }),
    { ...QUIET, label: "owner of a cloud machine" },
  );
  return answer._tag === "Success" ? answer.value : null;
}

/** Whether the VM was made for this thread, so that it goes with it. */
async function ownsVm(target: ScopedThreadRef): Promise<boolean> {
  const { environmentId, threadId } = target;
  const madeFor =
    appAtomRegistry.get(threadSends.copyAtom(environmentId))?.copy.threadId ??
    appAtomRegistry.get(threadSends.sendAtom(environmentId))?.send.threadId;
  if (madeFor === threadId) return true;
  const listed = listedThreads(environmentId);
  // Somebody can have deleted that thread on the VM since, or archived it, which only the VM knows.
  if (
    appAtomRegistry.get(isConnectedAtom(environmentId)) &&
    !listed.some(({ id }) => id === madeFor)
  ) {
    const owner = (await askVm(target))?.threadId;
    if (owner) return owner === threadId;
  }
  if (madeFor !== undefined) return false;
  const [oldest] = listed.sort(
    (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
  );
  return oldest === undefined || oldest.id === threadId;
}

/** Whether one of the user's machines can delete the VM of a cloud thread, or could once it is allowed to. */
export function canDeleteVm(environmentId: EnvironmentId): boolean {
  if (!isOnThreadVm(environmentId)) return false;
  const keepers = readKeepers("boatThreadDelete");
  return keepers.length === 0 || keepers.some(({ deletes }) => deletes !== "older");
}

/** Whether a delete of this thread asks the user by itself, and takes the thread's VM along. */
export const deletesVm = async (target: ScopedThreadRef) =>
  canDeleteVm(target.environmentId) && (await ownsVm(target));

/** Why no connected machine can delete the VM. Null when one can. */
export async function vmDeleteRefusal() {
  const keepers = readKeepers("boatThreadDelete");
  if (keepers.some(({ deletes }) => deletes === "yes")) return null;
  return refusal(keepers.length === 0 ? "not-connected" : "not-permitted");
}

/**
 * Asks before a cloud thread and its VM go, and says what exists only there. Unless it `asksAlways`,
 * it asks only when there is something to lose.
 */
export async function confirmVmDelete(
  target: ScopedThreadRef,
  { asksAlways, title }: { readonly asksAlways: boolean; readonly title: string | null },
): Promise<boolean> {
  if (!asksAlways && !(await readHasLosses(target))) return true;
  const m = await getMessages();
  const confirmed = await requestConfirmDialog(
    [
      title === null
        ? m(msg('Delete thread "this thread"?'))
        : m(msg`Delete thread "${{ title }}"?`),
      isMachineGone(target.environmentId)
        ? m(msg("This permanently clears conversation history for this thread."))
        : m(msg("This permanently deletes the conversation and its cloud machine.")),
    ].join("\n"),
    { variant: "destructive", details: createElement(ThreadLosses, { threadRef: target }) },
  );
  return confirmed ?? false;
}

/** The machine that started the VM comes first, because its key can delete it. */
function vmHosts(environmentId: EnvironmentId) {
  const sender = appAtomRegistry.get(threadSends.hostAtom(environmentId));
  return readKeepers("boatThreadDelete")
    .flatMap(({ deletes, hostId }) => (deletes === "yes" ? [hostId] : []))
    .sort((a, b) => Number(b === sender) - Number(a === sender));
}

/** Resolves with what went wrong, or null. */
async function deleteThroughBoat(target: ScopedThreadRef, hosts: ReadonlyArray<EnvironmentId>) {
  const { environmentId, threadId } = target;
  const deletion = await deleteThroughHosts(hosts, async (hostId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.deleteThread,
      { environmentId: hostId, input: { environmentId, threadId } },
      QUIET,
    );
    return result._tag === "Success"
      ? { _tag: "Success", value: result.value }
      : { _tag: "Failure", error: squashAtomCommandFailure(result) };
  });
  if (deletion === null) return refusalError("not-connected");
  if (deletion._tag === "Failed") return deletion.error;
  const copies = copiesOf(target, true);
  const keepers = copies.keepers.filter(({ hostId }) => !deletion.doneOn.includes(hostId));
  copies.hideThread();
  if (keepers.length > 0 && !(await deleteLeftCopies({ ...copies, keepers }))) {
    await warnOfLeftCopy();
  }
  if (deletion.result.vm === "kept") await showKeptVm(deletion.result);
  return null;
}

/** Resolves with what went wrong, or null. */
async function deleteInT3(target: ScopedThreadRef) {
  const result = await deleteCopies(copiesOf(target, true));
  if (result._tag === "Deleted") return null;
  return result._tag === "Failed"
    ? squashAtomCommandFailure(result.failure)
    : refusalError(result.why);
}

/**
 * Deletes a cloud thread with its VM. The thread leaves every list at once, and comes back with the
 * reason when no machine could do it. `onDeleted` runs once it is gone for good.
 */
export async function deleteWithVm(
  target: ScopedThreadRef,
  onDeleted: () => void,
  { keepsVm = isMachineGone(target.environmentId) } = {},
) {
  // A hidden thread has no host any more.
  const hosts = vmHosts(target.environmentId);
  setDeleting(target, true);
  try {
    const error = await (keepsVm ? deleteInT3(target) : deleteThroughBoat(target, hosts));
    if (error !== null) return void showDeleteFailure(target, onDeleted, error);
    await removeVmConnection(target.environmentId);
    onDeleted();
  } finally {
    setDeleting(target, false);
  }
}

async function showDeleteFailure(target: ScopedThreadRef, onDeleted: () => void, error: unknown) {
  const m = await getMessages();
  const skipsBoat = needsOtherKey(error);
  const reason = threadDeleteErrorText(error, m);
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title: m(msg("Failed to delete thread")),
      description: skipsBoat
        ? `${reason} ${m(msg("Without Boat, its cloud machine stays in your account."))}`
        : reason,
      timeout: 0,
      actionProps: {
        children: skipsBoat ? m(msg("Delete without Boat")) : m(msg("Try again")),
        onClick: () => {
          toastManager.close(toastId);
          void deleteWithVm(target, onDeleted, skipsBoat ? { keepsVm: true } : {});
        },
      },
    }),
  );
}

/** Forgets a VM that never comes back, unless this client still shows another thread of it. */
export async function forgetThreadVm({ environmentId, threadId }: ScopedThreadRef) {
  if (listedThreads(environmentId).every(({ id }) => id === threadId)) {
    await removeVmConnection(environmentId);
  }
}
