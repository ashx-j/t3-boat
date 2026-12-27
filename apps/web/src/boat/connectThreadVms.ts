import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { connectPairing } from "../connection/onboarding";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { isPageInView, subscribePageInView } from "../lib/documentActivity";
import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";
import { cloudStateAtom } from "./useCloudMachine";

const REPEAT_MS = 60_000;
const QUIET = { reportFailure: false, reportDefect: false };

interface ThreadVmHost {
  readonly environmentId: EnvironmentId;
  /** The machine that started the VM. */
  readonly hostId: EnvironmentId;
}

/** Pairs this client with a VM through the machine that started it. The code never leaves this call. */
export async function pairWithThreadVm({ environmentId, hostId }: ThreadVmHost) {
  const paired = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.pairThreadVm,
    { environmentId: hostId, input: { environmentId } },
    QUIET,
  );
  return paired._tag === "Failure"
    ? paired
    : runAtomCommand(
        appAtomRegistry,
        connectPairing,
        { pairingUrl: paired.value.pairingUrl, expectedEnvironmentId: environmentId },
        QUIET,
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

/** The VMs that run. Pairing wakes a sleeping one, and here no user asked for that. */
async function onlyAwake(vms: ReadonlyArray<ThreadVmHost>) {
  const readings = new Map(
    await Promise.all(
      [...new Set(vms.map(({ hostId }) => hostId))].map(async (environmentId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          boatEnvironment.readThreadVms,
          { environmentId, input: {} },
          QUIET,
        );
        return [environmentId, result._tag === "Success" ? result.value : []] as const;
      }),
    ),
  );
  return vms.filter(({ environmentId, hostId }) =>
    readings.get(hostId)?.some((vm) => vm.environmentId === environmentId && vm.power === "awake"),
  );
}

/** Connects to the VMs that an agent or another client started, so their threads show up here. */
export function startThreadVmConnections(): () => void {
  let timer: number | undefined;
  let running = false;
  let changed = false;
  const pairUnknown = async () => {
    changed = running;
    if (running) return;
    window.clearTimeout(timer);
    const drafts = Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey);
    const unknown = appAtomRegistry.get(unknownVmsAtom).filter(
      // The draft's own page pairs with its VM and shows a failure.
      ({ environmentId }) => !drafts.some(({ cloud }) => cloud?.environmentId === environmentId),
    );
    if (unknown.length === 0) return;
    running = true;
    try {
      await Promise.all((await onlyAwake(unknown)).map(pairWithThreadVm));
    } finally {
      running = false;
      // The rest sleeps or could not be asked about. Nothing else tells when one runs again.
      timer = window.setTimeout(changed ? pairUnknown : repeat, changed ? 0 : REPEAT_MS);
    }
  };
  const repeat = () => {
    if (isPageInView(window)) void pairUnknown();
  };
  const stopWatchingPage = subscribePageInView(repeat, window);
  const unsubscribe = appAtomRegistry.subscribe(unknownVmsAtom, () => void pairUnknown(), {
    immediate: true,
  });
  return () => {
    window.clearTimeout(timer);
    stopWatchingPage();
    unsubscribe();
  };
}
