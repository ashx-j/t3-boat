import {
  createThreadSendAtoms,
  type createSentThreadAtoms,
} from "@t3tools/client-runtime/boat/thread-sends";
import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { AVAILABLE_CONNECTION_STATE, type MachineSleep } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadSend } from "@t3tools/contracts/boat";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { environmentSnapshotAtom } from "../state/shell";

const NO_SENDS: ReadonlyArray<BoatThreadSend> = [];
const ARRIVED_KEY = "t3code:cloud-threads-arrived:v1";
const ArrivedIds = Schema.Array(ThreadId);

export const UNKNOWN_SLEEP: MachineSleep = {
  power: "unknown",
  problem: null,
  wakeProblem: null,
  wakeRequest: null,
};

/** What `connectThreadVms` found out about a VM that this client has not paired with. */
export const unpairedSleepAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(UNKNOWN_SLEEP).pipe(Atom.keepAlive),
);

// Asks for the connection nowhere, so a thread stays in the list while its host reconnects.
const sendsOfHostAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (
      config?.environment.capabilities.boatSends !== true ||
      !get(boatEnvironment.startThreadVm.permissionAtom(environmentId)) ||
      !get(boatEnvironment.pairThreadVm.permissionAtom(environmentId))
    ) {
      return NO_SENDS;
    }
    const cloud = get(boatEnvironment.cloud({ environmentId, input: {} }));
    return AsyncResult.getOrElse(cloud, () => null)?.sends ?? NO_SENDS;
  }),
);

/** Whether this machine exists for one thread, so that its checkout belongs to nothing else. */
export const isOnThreadVm = (environmentId: EnvironmentId) =>
  isThreadMachine(
    appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId),
  );

/** Whether this machine's list is up to date, so that a message missing there is gone. */
export function listsSends(environmentId: EnvironmentId): boolean {
  const connection = AsyncResult.getOrElse(
    appAtomRegistry.get(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  return (
    connection.phase === "connected" &&
    AsyncResult.isSuccess(appAtomRegistry.get(boatEnvironment.cloud({ environmentId, input: {} })))
  );
}

/** Read the catalog, a connection or a snapshot here wherever a thread that still starts has to show. */
export const threadSends = createThreadSendAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  sendsAtom: sendsOfHostAtom,
  snapshotAtom: environmentSnapshotAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  sleepAtom: unpairedSleepAtom,
});

const NO_VM_ATOM = Atom.make<EnvironmentId | null>(null);
export const vmOfThread = (threadId: ThreadId | null) =>
  threadId === null ? NO_VM_ATOM : threadSends.vmOfThreadAtom(threadId);

/** Whether a machine that has not answered since the page opened may still list this VM. */
export const awaitsSendAtom = Atom.family((vmId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (!vmId?.startsWith("cloud-")) return false;
    const catalog = get(environmentCatalog.catalogValueAtom);
    return [...enabledEnvironmentIds(catalog)].some((environmentId) => {
      if (isThreadMachine(catalog.entries.get(environmentId))) return false;
      const { phase, attempt } = AsyncResult.getOrElse(
        get(environmentCatalog.stateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      if (phase !== "connected") {
        return (
          phase === "available" || phase === "connecting" || (phase === "backoff" && attempt < 3)
        );
      }
      const config = get(serverEnvironment.configValueAtom(environmentId));
      if (config === null) return true;
      if (config.environment.capabilities.boatSends !== true) return false;
      const cloud = get(boatEnvironment.cloud({ environmentId, input: {} }));
      return (
        AsyncResult.isInitial(cloud) ||
        (AsyncResult.isSuccess(cloud) &&
          cloud.value.sends.some((send) => send.environmentId === vmId))
      );
    });
  }),
);

/** The message of this VM's thread while it is not there yet. Null for any other thread. */
export function readUnsentSend(environmentId: EnvironmentId) {
  const entry = appAtomRegistry.get(threadSends.sendAtom(environmentId));
  return entry === null ||
    entry.send.state.phase === "sent" ||
    appAtomRegistry.get(arrivedThreadsAtom).includes(entry.send.threadId)
    ? null
    : entry;
}

/** The VMs whose page is about to give way to a draft, so it shows no error once they are gone. */
export const leavingVmsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);

export const arrivedThreadsAtom = Atom.make<ReadonlyArray<ThreadId>>([]).pipe(Atom.keepAlive);

/** Remembers which threads this client saw on their VMs, for as long as their messages are listed. */
export function startSavingArrivedThreads(
  arrivedIdsAtom: ReturnType<typeof createSentThreadAtoms>["arrivedIdsAtom"],
): () => void {
  try {
    appAtomRegistry.set(arrivedThreadsAtom, getLocalStorageItem(ARRIVED_KEY, ArrivedIds) ?? []);
  } catch {
    // Without the saved ids, the client asks each VM once more.
  }
  return appAtomRegistry.subscribe(
    arrivedIdsAtom,
    (ids) => {
      const saved = appAtomRegistry.get(arrivedThreadsAtom);
      const added = ids.filter((id) => !saved.includes(id));
      if (added.length === 0) return;
      const listed = new Set(
        [...appAtomRegistry.get(threadSends.sendsAtom).values()].map(({ send }) => send.threadId),
      );
      const next = [...saved.filter((id) => listed.has(id)), ...added];
      appAtomRegistry.set(arrivedThreadsAtom, next);
      try {
        setLocalStorageItem(ARRIVED_KEY, next, ArrivedIds);
      } catch {
        // The same as above, after the next reload.
      }
    },
    { immediate: true },
  );
}
