import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { connectPairing } from "../connection/onboarding";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";
import { cloudStateAtom } from "./useCloudMachine";

interface ThreadVmHost {
  readonly environmentId: EnvironmentId;
  /** The machine that started the VM. */
  readonly hostId: EnvironmentId;
}

/** Pairs this client with a VM through the machine that started it. The code never leaves this call. */
export async function pairWithThreadVm({ environmentId, hostId }: ThreadVmHost) {
  const options = { reportFailure: false, reportDefect: false };
  const paired = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.pairThreadVm,
    { environmentId: hostId, input: { environmentId } },
    options,
  );
  return paired._tag === "Failure"
    ? paired
    : runAtomCommand(
        appAtomRegistry,
        connectPairing,
        { pairingUrl: paired.value.pairingUrl, expectedEnvironmentId: environmentId },
        options,
      );
}

const unknownVmsAtom = Atom.make((get): ReadonlyArray<ThreadVmHost> => {
  const { entries, isReady } = get(environmentCatalog.catalogValueAtom);
  if (!isReady) return [];
  return [...get(environmentPresentations.presentationsAtom).keys()].flatMap((hostId) =>
    (get(cloudStateAtom(hostId))?.threadVms ?? []).flatMap(({ environmentId, state }) =>
      state.phase === "ready" && !entries.has(environmentId) ? [{ environmentId, hostId }] : [],
    ),
  );
});

/** Connects to the VMs that an agent or another client started, so their threads show up here. */
export function startThreadVmConnections(): () => void {
  const pairing = new Set<EnvironmentId>();
  return appAtomRegistry.subscribe(
    unknownVmsAtom,
    (vms) => {
      const drafts = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey);
      for (const vm of vms) {
        // The draft's own page pairs with its VM and shows a failure.
        if (drafts.some(({ cloud }) => cloud?.environmentId === vm.environmentId)) continue;
        if (pairing.has(vm.environmentId)) continue;
        pairing.add(vm.environmentId);
        void pairWithThreadVm(vm).finally(() => pairing.delete(vm.environmentId));
      }
    },
    { immediate: true },
  );
}
