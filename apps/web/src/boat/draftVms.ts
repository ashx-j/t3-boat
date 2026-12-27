import { unusedVmId } from "@t3tools/client-runtime/boat/cloud-draft";
import { canPassLater } from "@t3tools/client-runtime/boat/thread-delete";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentSnapshotAtom } from "../state/shell";
import { removeVmConnection, showKeptVm } from "./keptVm";
import { threadSends } from "./threadSends";

const ENDING_KEY = "t3code:cloud-vms-ending:v1";
const ENDED_KEY = "t3code:cloud-vms-ended:v1";
const ENDED_LIMIT = 500;

/** A VM that no message is for. Saved, because its machine or Boat can be out of reach. */
const EndingVm = Schema.Struct({
  hostId: EnvironmentId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
type EndingVm = typeof EndingVm.Type;
const EndingVms = Schema.Array(EndingVm);
const VmIds = Schema.Array(EnvironmentId);

function readSaved<A, I>(key: string, schema: Schema.Codec<ReadonlyArray<A>, I>) {
  try {
    return getLocalStorageItem(key, schema) ?? [];
  } catch {
    return [];
  }
}

function save<A, I>(
  key: string,
  value: ReadonlyArray<A>,
  schema: Schema.Codec<ReadonlyArray<A>, I>,
) {
  try {
    setLocalStorageItem(key, value, schema);
  } catch {
    // A VM can stay in the Boat account then, where it stops by itself.
  }
}

const endingVmsAtom = Atom.make(readSaved(ENDING_KEY, EndingVms)).pipe(Atom.keepAlive);

/** Those whose draft the user can still get back. A reload ends that. */
const heldVmsAtom = Atom.make<ReadonlySet<EnvironmentId>>(new Set<EnvironmentId>()).pipe(
  Atom.keepAlive,
);

function setEnding(entries: ReadonlyArray<EndingVm>) {
  appAtomRegistry.set(endingVmsAtom, entries);
  save(ENDING_KEY, entries, EndingVms);
}

const forgetEnding = (vmId: EnvironmentId) =>
  setEnding(
    appAtomRegistry.get(endingVmsAtom).filter(({ environmentId }) => environmentId !== vmId),
  );

function setHeld(vmId: EnvironmentId, isHeld: boolean) {
  const held = new Set(appAtomRegistry.get(heldVmsAtom));
  if (isHeld) held.add(vmId);
  else held.delete(vmId);
  appAtomRegistry.set(heldVmsAtom, held);
}

/** The id for a draft that comes back to Cloud, because no VM starts again after its delete. */
export const startableVmId = (environmentId: EnvironmentId) =>
  unusedVmId(environmentId, readSaved(ENDED_KEY, VmIds));

const canDelete = (get: <A>(atom: Atom.Atom<A>) => A, hostId: EnvironmentId) =>
  get(serverEnvironment.configValueAtom(hostId))?.environment.capabilities.boatThreadDelete ===
    true && get(boatEnvironment.deleteThread.permissionAtom(hostId));

/** Deletes a VM that no message is for. False if its machine cannot do that. */
export function endVm(entry: EndingVm): boolean {
  if (!canDelete((atom) => appAtomRegistry.get(atom), entry.hostId)) return false;
  const { environmentId } = entry;
  const ended = readSaved(ENDED_KEY, VmIds).filter((id) => id !== environmentId);
  save(ENDED_KEY, [...ended.slice(1 - ENDED_LIMIT), environmentId], VmIds);
  forgetEnding(environmentId);
  setEnding([...appAtomRegistry.get(endingVmsAtom), entry]);
  return true;
}

/** The VM that a draft has started. Naming its branch is what the draft does at that moment. */
function vmOfDraft({ cloud, promotedTo, threadId }: DraftSessionState): EndingVm | null {
  return cloud?.ref === undefined || promotedTo
    ? null
    : { hostId: cloud.host.environmentId, environmentId: cloud.environmentId, threadId };
}

/** Deletes the VM of a discarded draft once the user can no longer undo that. */
export function holdDraftVm(session: DraftSessionState) {
  const vm = vmOfDraft(session);
  if (vm === null) return null;
  const { environmentId } = vm;
  setHeld(environmentId, true);
  if (!endVm(vm)) {
    setHeld(environmentId, false);
    return null;
  }
  return {
    end: () => setHeld(environmentId, false),
    keep: () => {
      forgetEnding(environmentId);
      save(
        ENDED_KEY,
        readSaved(ENDED_KEY, VmIds).filter((id) => id !== environmentId),
        VmIds,
      );
      setHeld(environmentId, false);
    },
  };
}

/** Whether a draft or a thread needs the VM after all, for example because another window sent it. */
const isInUse = ({ environmentId }: EndingVm) =>
  appAtomRegistry.get(threadSends.sendsAtom).has(environmentId) ||
  appAtomRegistry.get(threadSends.copiesAtom).has(environmentId) ||
  (appAtomRegistry.get(environmentSnapshotAtom(environmentId))?.threads.length ?? 0) > 0 ||
  Object.values(useComposerDraftStore.getState().draftThreadsByThreadKey).some(
    ({ cloud }) => cloud?.environmentId === environmentId,
  );

async function deleteVm(entry: EndingVm) {
  const { environmentId, hostId, threadId } = entry;
  if (isInUse(entry)) return forgetEnding(environmentId);
  const result = await runAtomCommand(
    appAtomRegistry,
    boatEnvironment.deleteThread,
    { environmentId: hostId, input: { environmentId, threadId } },
    { reportFailure: false, reportDefect: false },
  );
  // The next connection to the machine or the next start of the app tries again.
  if (result._tag === "Failure" && canPassLater(squashAtomCommandFailure(result))) return;
  forgetEnding(environmentId);
  if (result._tag === "Failure") return;
  await removeVmConnection(environmentId);
  if (result.value.vm === "kept") await showKeptVm(result.value);
}

const readyVmsAtom = Atom.make((get) => {
  const held = get(heldVmsAtom);
  return get(endingVmsAtom).filter(
    ({ environmentId, hostId }) =>
      !held.has(environmentId) &&
      get(environmentPresentations.connectionPhaseAtom(hostId)) === "connected" &&
      canDelete(get, hostId) &&
      // Without its list, a message that another window sent would not count.
      AsyncResult.isSuccess(get(boatEnvironment.cloud({ environmentId: hostId, input: {} }))),
  );
});

const running = new Set<EnvironmentId>();

/** Deletes the VMs of dropped drafts and of messages that were taken back. */
export function startDeletingDraftVms(): () => void {
  const stopDeleting = appAtomRegistry.subscribe(
    readyVmsAtom,
    (entries) => {
      for (const entry of entries) {
        if (running.has(entry.environmentId)) continue;
        running.add(entry.environmentId);
        void deleteVm(entry).finally(() => running.delete(entry.environmentId));
      }
    },
    { immediate: true },
  );
  // A draft leaves its VM when it goes to another machine or project, or starts from another branch.
  const stopFollowing = useComposerDraftStore.subscribe((state, previous) => {
    const drafts = state.draftThreadsByThreadKey;
    if (drafts === previous.draftThreadsByThreadKey) return;
    for (const [key, before] of Object.entries(previous.draftThreadsByThreadKey)) {
      const draft = drafts[key];
      if (draft === undefined || draft === before) continue;
      const vm = vmOfDraft(before);
      if (vm !== null && draft.cloud?.environmentId !== vm.environmentId) endVm(vm);
    }
  });
  return () => {
    stopDeleting();
    stopFollowing();
  };
}
