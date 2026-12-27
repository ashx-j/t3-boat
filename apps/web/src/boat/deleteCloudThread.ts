import {
  type CopyKeeper,
  deleteCopies,
  deleteLeftCopies,
} from "@t3tools/client-runtime/boat/thread-copies";
import {
  deleteThroughHosts,
  hasLosses,
  keptVmText,
  threadDeleteErrorText,
  vmDeleteProblemsText,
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
import * as Equal from "effect/Equal";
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
import { listedThreads, lookForLosses, ThreadLosses } from "./ThreadLosses";
import {
  hideDeletedThread,
  isConnectedAtom,
  isMachineGone,
  isOnThreadVm,
  readUnsentSend,
  threadSends,
  whileDeleting,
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

const readMachines = () =>
  [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].flatMap(
    ([hostId, entry]) => {
      if (isThreadMachine(entry)) return [];
      const connection = appAtomRegistry.get(environmentCatalog.stateAtom(hostId));
      const isConnected =
        entry.enabled &&
        AsyncResult.isSuccess(connection) &&
        connection.value.phase === "connected";
      return [{ hostId, name: entry.target.label, isConnected }];
    },
  );

/** The user's connected machines. */
const readKeepers = (capability: DeleteCapability) =>
  readMachines().flatMap(({ hostId, isConnected }) =>
    isConnected ? [{ hostId, deletes: deletesOf(hostId, capability) }] : [],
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

const refusal = async (why: keyof typeof REFUSED) =>
  AsyncResult.failure(Cause.fail(new Error((await getMessages())(REFUSED[why]))));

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

/** What the user is about to lose, or already agreed to. */
type Losses = ReturnType<ReturnType<typeof lookForLosses>["current"]>;

interface VmDeleteQuestion {
  /** Unless it asks always, it asks only when there is something to lose. */
  readonly asksAlways: boolean;
  readonly title: string | null;
  /** What the user agreed to before. It asks again only when that changed. */
  readonly agreedTo?: Losses;
}

/** Asks before a cloud thread and its VM go, and says what exists only there. False if the user cancels. */
export async function confirmVmDelete(
  target: ScopedThreadRef,
  { agreedTo, asksAlways, title }: VmDeleteQuestion,
): Promise<{ readonly losses: Losses } | false> {
  const look = lookForLosses(target);
  try {
    if (!asksAlways) {
      await look.done;
      const losses = look.current();
      const isKnown = losses !== null && (!hasLosses(losses) || Equal.equals(losses, agreedTo));
      if (isKnown) return { losses };
    }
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
      {
        variant: "destructive",
        details: createElement(ThreadLosses, { threadRef: target }),
        confirmsAfter: look.done,
      },
    );
    return confirmed ? { losses: look.current() } : false;
  } finally {
    look.release();
  }
}

/** Those that can delete the VM, with the one first that started it, because its key can. */
function vmHosts(environmentId: EnvironmentId) {
  const sender = appAtomRegistry.get(threadSends.hostAtom(environmentId));
  const able = readKeepers("boatThreadDelete").flatMap(({ deletes, hostId }) =>
    deletes === "yes" ? [hostId] : [],
  );
  return able.sort((a, b) => Number(b === sender) - Number(a === sender));
}

/** The user's other machines, whose Boat accounts can have the VM too. */
async function blockedHosts(hosts: ReadonlyArray<EnvironmentId>) {
  const m = await getMessages();
  return readMachines().flatMap(({ hostId, isConnected }) => {
    if (hosts.includes(hostId)) return [];
    const deletes = isConnected ? deletesOf(hostId, "boatThreadDelete") : "yes";
    return [{ hostId, error: deletes === "yes" ? null : new Error(m(REFUSED[deletes])) }];
  });
}

/** Whether the machine's Boat account has the VM, or it makes the VM right now. */
async function findVm(hostId: EnvironmentId, vmId: EnvironmentId, startsOn: EnvironmentId | null) {
  if (hostId === startsOn) return { _tag: "Success", value: true } as const;
  const listed = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.readThreadVms,
    { environmentId: hostId, input: {} },
    QUIET,
  );
  return listed._tag === "Success"
    ? ({
        _tag: "Success",
        value: listed.value.some(({ environmentId }) => environmentId === vmId),
      } as const)
    : ({ _tag: "Failure", error: squashAtomCommandFailure(listed) } as const);
}

interface DeleteFailure {
  readonly text: string;
  readonly isBlocked: boolean;
}

const withoutBoat = (text: string): DeleteFailure => ({ text, isBlocked: false });

/** Resolves with what went wrong, or null. */
async function deleteThroughBoat(
  target: ScopedThreadRef,
  title: string | null,
  hosts: ReadonlyArray<EnvironmentId>,
  startsOn: EnvironmentId | null,
): Promise<DeleteFailure | null> {
  const { environmentId, threadId } = target;
  const m = await getMessages();
  if (hosts.length === 0) return withoutBoat(m(REFUSED["not-connected"]));
  const deletion = await deleteThroughHosts({
    hosts,
    blocked: await blockedHosts(hosts),
    findOn: (hostId) => findVm(hostId, environmentId, startsOn),
    deleteOn: async (hostId) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        boatEnvironment.deleteThread,
        { environmentId: hostId, input: { environmentId, threadId } },
        QUIET,
      );
      return result._tag === "Success"
        ? { _tag: "Success", value: result.value }
        : { _tag: "Failure", error: squashAtomCommandFailure(result) };
    },
  });
  if (deletion._tag === "Failed") {
    const machines = readMachines();
    const nameOf = (hostId: EnvironmentId) =>
      machines.length === 1 ? null : (machines.find((one) => one.hostId === hostId)?.name ?? null);
    return {
      text: vmDeleteProblemsText(deletion.problems, nameOf, m),
      isBlocked: deletion.isBlocked,
    };
  }
  const copies = copiesOf(target, true);
  const keepers = copies.keepers.filter(({ hostId }) => !deletion.doneOn.includes(hostId));
  copies.hideThread();
  if (keepers.length > 0 && !(await deleteLeftCopies({ ...copies, keepers }))) {
    await warnOfLeftCopy();
  }
  if (deletion.result.vm === "kept") await showKeptVm({ title }, keptVmText(deletion.result, m));
  return null;
}

/** Resolves with what went wrong, or null. */
async function deleteInT3(
  target: ScopedThreadRef,
  forgetsVm: boolean,
): Promise<DeleteFailure | null> {
  const result = await deleteCopies(copiesOf(target, forgetsVm));
  if (result._tag === "Deleted") return null;
  const m = await getMessages();
  return withoutBoat(
    result._tag === "Failed"
      ? threadDeleteErrorText(squashAtomCommandFailure(result.failure), m)
      : m(REFUSED[result.why]),
  );
}

interface VmDelete {
  readonly title: string | null;
  /** What the user agreed to lose. */
  readonly losses: Losses;
  /** Runs once the thread is gone for good. */
  readonly onDeleted: () => void;
  readonly keepsVm?: boolean;
}

/**
 * Deletes a cloud thread with its VM. The thread leaves every list at once, and comes back with the
 * reason when no machine could do it.
 */
export async function deleteWithVm(target: ScopedThreadRef, input: VmDelete) {
  const { environmentId } = target;
  const isGone = isMachineGone(environmentId);
  const { keepsVm = isGone, onDeleted, title } = input;
  // Those of a VM that is gone can still be read here, so each of them goes on its own.
  const takesVm = !isGone || isOnlyThread(target);
  // A hidden thread has no host any more.
  const hosts = vmHosts(environmentId);
  const startsOn = readUnsentSend(environmentId)?.hostId ?? null;
  await whileDeleting({ ...target, takesVm }, async () => {
    const failure = await (keepsVm
      ? deleteInT3(target, takesVm)
      : deleteThroughBoat(target, title, hosts, startsOn));
    if (failure !== null) return showDeleteFailure(target, input, failure);
    if (takesVm) await removeVmConnection(environmentId);
    onDeleted();
  });
}

async function showDeleteFailure(
  target: ScopedThreadRef,
  input: VmDelete,
  { isBlocked, text }: DeleteFailure,
) {
  const { losses, title } = input;
  const m = await getMessages();
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title:
        title === null
          ? m(msg("Failed to delete thread"))
          : m(msg`Failed to delete "${{ title }}"`),
      description: isBlocked
        ? `${text} ${m(msg("Without Boat, its cloud machine stays in your account."))}`
        : text,
      timeout: 0,
      actionProps: {
        children: isBlocked ? m(msg("Delete without Boat")) : m(msg("Try again")),
        onClick: async () => {
          toastManager.close(toastId);
          // The VM can have run since the user agreed.
          const confirmed = await confirmVmDelete(target, {
            asksAlways: false,
            title,
            agreedTo: losses,
          });
          if (!confirmed) return;
          await deleteWithVm(target, {
            ...input,
            ...confirmed,
            ...(isBlocked ? { keepsVm: true } : {}),
          });
        },
      },
    }),
  );
}

const isOnlyThread = ({ environmentId, threadId }: ScopedThreadRef) =>
  listedThreads(environmentId).every(({ id }) => id === threadId);

/** Forgets a VM that never comes back, unless this client still shows another thread of it. */
export async function forgetThreadVm(target: ScopedThreadRef) {
  if (isOnlyThread(target)) await removeVmConnection(target.environmentId);
}
