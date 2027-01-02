import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  cloudStartup,
  type CloudHandOver,
  type CloudStartup,
} from "@t3tools/client-runtime/boat/startup";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { sentThreads } from "../state/threads";
import { cloudStateAtom } from "./cloudState";
import { threadSends } from "./threadSends";

/** The time on a machine's own clock, which every window counts a startup from. */
export const machineTime = (environmentId: EnvironmentId) =>
  new Date(toServerClock(environmentId, Date.now())).toISOString();

/** What this window hands to the machine that starts the VM, by the VM's id. */
export const handOverAtom = Atom.family((_vmId: EnvironmentId | null) =>
  Atom.make<
    | (CloudHandOver & {
        /** Null while the composer's attachments still upload, and for a move. */
        readonly title: string | null;
      })
    | null
  >(null).pipe(Atom.keepAlive),
);

/** Outlives the change from the draft's page to the thread's, so that no step loses its time. */
export const startupAtom = Atom.family((vmId: EnvironmentId | null) =>
  Atom.make((get): CloudStartup | null => {
    if (vmId === null) return null;
    const entry = get(threadSends.sendAtom(vmId));
    const handOver = get(handOverAtom(vmId));
    const starterId = entry?.hostId ?? handOver?.starterId;
    const vms = starterId && get(cloudStateAtom(starterId))?.threadVms;
    return cloudStartup({
      entry,
      handOver,
      vm: (vms && vms.find((vm) => vm.environmentId === vmId)?.state.phase) || null,
      isConnected: get(sentThreads.standsInAtom(vmId)) === null,
      previous: Option.getOrNull(get.self<CloudStartup | null>()),
      now: machineTime,
    });
  }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`boat-startup:${vmId}`)),
);
