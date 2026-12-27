import {
  type CopyKeeper,
  deleteCopies,
  deleteLeftCopies,
} from "@t3tools/client-runtime/boat/thread-copies";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { hideDeletedThread, threadSends } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };

const REFUSED = {
  "not-connected": msg("Connect to one of your machines first."),
  "not-permitted": msg("This connection cannot change threads."),
  older: msg("Update T3 Code on your machine first."),
};

const deletesOf = (hostId: EnvironmentId): CopyKeeper["deletes"] => {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(hostId));
  if (config?.environment.capabilities.boatThreadCopies !== true) return "older";
  return appAtomRegistry.get(boatEnvironment.deleteThreadCopy.permissionAtom(hostId))
    ? "yes"
    : "not-permitted";
};

const readKeepers = () =>
  [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].flatMap(
    ([hostId, entry]) => {
      const connection = appAtomRegistry.get(environmentCatalog.stateAtom(hostId));
      return entry.enabled &&
        !isThreadMachine(entry) &&
        AsyncResult.isSuccess(connection) &&
        connection.value.phase === "connected"
        ? [{ hostId, deletes: deletesOf(hostId) }]
        : [];
    },
  );

const copiesOf = ({ environmentId, threadId }: ScopedThreadRef) => ({
  keepers: readKeepers(),
  deleteCopy: async (hostId: EnvironmentId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.deleteThreadCopy,
      { environmentId: hostId, input: { environmentId, threadId } },
      QUIET,
    );
    return result._tag === "Failure" ? result : null;
  },
  hideThread: () => hideDeletedThread(threadId),
});

/**
 * Deletes what the user's machines keep of a cloud thread, and lets none of them collect it again.
 * A machine that is not connected keeps its copy, which this client no longer shows.
 */
export async function deleteThreadCopies(target: ScopedThreadRef) {
  const result = await deleteCopies(copiesOf(target));
  if (result._tag === "Failed") return result.failure;
  if (result._tag === "Deleted") return AsyncResult.success(undefined);
  const m = await getMessages();
  return AsyncResult.failure(Cause.fail(new Error(m(REFUSED[result.why]))));
}

/** Deletes the copies of a thread that its VM has deleted. */
export async function deleteCopiesAfterVm(target: ScopedThreadRef) {
  if (await deleteLeftCopies(copiesOf(target))) return;
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("One of your machines may still have a copy of the thread")),
      description: m(msg("Other devices can show it again.")),
    }),
  );
}

/**
 * Deletes what the user's machines keep of a thread that somebody deleted on its VM while they were away.
 * A copy with work that GitHub lacks stays, because nobody was asked about losing that.
 */
export function startForgettingDeletedThreads(): () => void {
  const handled = new Set<string>();
  return appAtomRegistry.subscribe(
    sentThreads.deletedOnVmAtom,
    (deleted) => {
      for (const ref of deleted) {
        const copy = appAtomRegistry.get(threadSends.copyAtom(ref.environmentId))?.copy;
        const hasWork = copy?.threadId === ref.threadId && copy.work?.savedAt != null;
        if (hasWork || handled.has(ref.threadId)) continue;
        handled.add(ref.threadId);
        void deleteLeftCopies(copiesOf(ref));
      }
    },
    { immediate: true },
  );
}

/** Forgets a VM that never comes back, unless this client still shows another thread of it. */
export async function forgetThreadVm({ environmentId, threadId }: ScopedThreadRef) {
  if (!appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId)) return;
  const snapshot = appAtomRegistry.get(sentThreads.snapshotAtom(environmentId));
  const hasOthers = snapshot?.threads.some(
    ({ id, lineage }) => id !== threadId && isListedThreadLineage(lineage),
  );
  if (hasOthers) return;
  await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, QUIET);
}
