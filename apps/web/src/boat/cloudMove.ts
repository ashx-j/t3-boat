import { describeCloudProject } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  cloudMoveRequest,
  createThreadMoveAtoms,
  isDelivered,
  selectMoveHost,
  type ThreadMove,
} from "@t3tools/client-runtime/boat/thread-move";
import type { CloudThreadSend } from "@t3tools/client-runtime/boat/thread-sends";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage, translatableError } from "@t3tools/client-runtime/errors";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadSendError } from "@t3tools/contracts/boat/threadSend";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { readProject } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { environmentSession, sessionHasScope } from "../state/session";
import { openThreadHandoffDialog, readCanMoveThreads } from "../state/threadHandoff";
import { environmentThreadShells } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { endVm, isUnlisted } from "./draftVms";
import { sendProjectFiles } from "./localWork";
import { cloudHostsAtom } from "./pickCloud";
import { cloudOfHostAtom, isOnThreadVm, threadSends } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };
const UNCERTAIN_KEY = "t3code:cloud-moves-uncertain:v1";
const UNCERTAIN_LIMIT = 100;
const LIST_TIMEOUT_MS = 10_000;
const ThreadKeys = Schema.Array(Schema.String);
const isSendError = Schema.is(BoatThreadSendError);

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, QUIET);

export const threadMoves = createThreadMoveAtoms({
  catalogValueAtom: threadSends.catalogValueAtom,
  cloudAtom: cloudOfHostAtom,
  deletedAtom: threadSends.deletedAtom,
  settleableAtom: Atom.family((ref: ScopedThreadRef) =>
    Atom.make((get) =>
      get(environmentPresentations.connectionPhaseAtom(ref.environmentId)) === "connected" &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(ref.environmentId)),
        AuthOrchestrationOperateScope,
      )
        ? get(environmentThreadShells.threadShellAtom(ref))
        : null,
    ),
  ),
});

const readMove = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(threadMoves.moveAtom(scopedThreadKey(thread)));

export const isMovingToCloud = (thread: ScopedThreadRef) => {
  const move = readMove(thread);
  return move !== null && !isDelivered(move);
};

/** Whether Cloud is a place that this thread can move to, also before it is set up. */
export function offersCloud(thread: EnvironmentThreadShell): boolean {
  const { environmentId, projectId, lineage } = thread;
  const project = readProject({ environmentId, projectId });
  return (
    project !== null &&
    project.isScratch !== true &&
    !isOnThreadVm(environmentId) &&
    thread.archivedAt === null &&
    lineage.sideChat !== true &&
    lineage.relationshipToParent !== "subagent"
  );
}

/** Whether the thread can move to a linked machine or to Cloud. */
export const canContinueElsewhere = (thread: EnvironmentThreadShell) =>
  threadCanStartHandoff(thread.handoff) &&
  !isMovingToCloud(scopeThreadRef(thread.environmentId, thread.id)) &&
  (readCanMoveThreads(thread.environmentId) || offersCloud(thread));

function readUncertain(): ReadonlyArray<string> {
  try {
    return getLocalStorageItem(UNCERTAIN_KEY, ThreadKeys) ?? [];
  } catch {
    return [];
  }
}

/** Whether a move that the user cancelled here may still have started its thread in Cloud. */
export const mayHaveMoved = (thread: ScopedThreadRef) =>
  readUncertain().includes(scopedThreadKey(thread));

function setUncertain(thread: ScopedThreadRef, isUncertain: boolean) {
  const key = scopedThreadKey(thread);
  const others = readUncertain().filter((other) => other !== key);
  try {
    setLocalStorageItem(
      UNCERTAIN_KEY,
      isUncertain ? [...others.slice(1 - UNCERTAIN_LIMIT), key] : others,
      ThreadKeys,
    );
  } catch {
    // The toast has said it.
  }
}

const startingAtom = Atom.make<ReadonlyArray<string>>([]).pipe(Atom.keepAlive);
/** Whether this window reads the thread for a move that no other window can see yet. */
export const isStartingMoveAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(startingAtom).includes(threadKey)),
);

/** The error, or null once the starter has the conversation and knows where the files come from. */
export async function startCloudMove(input: Parameters<typeof moveToCloud>[0]) {
  const { environmentId, id } = input.thread;
  const key = scopedThreadKey(scopeThreadRef(environmentId, id));
  if (appAtomRegistry.get(startingAtom).includes(key)) return null;
  appAtomRegistry.set(startingAtom, [...appAtomRegistry.get(startingAtom), key]);
  try {
    return await moveToCloud(input);
  } finally {
    appAtomRegistry.set(
      startingAtom,
      appAtomRegistry.get(startingAtom).filter((other) => other !== key),
    );
  }
}

async function moveToCloud(input: {
  readonly thread: EnvironmentThreadShell;
  readonly starterId: EnvironmentId;
  readonly modelSelection: ModelSelection;
  readonly includeUncommitted: boolean;
  readonly branch: string | null;
}): Promise<Error | null> {
  const { thread, starterId } = input;
  const { environmentId, id: threadId, projectId } = thread;
  const original = scopeThreadRef(environmentId, threadId);
  const project = readProject({ environmentId, projectId });
  if (project === null || isMovingToCloud(original)) {
    return translatableError(msg("This thread is already on its way to Cloud."));
  }
  const conversation = await run(boatEnvironment.readConversation, {
    environmentId,
    input: threadId,
  });
  if (conversation._tag === "Failure") {
    return translatableError(msg("The conversation could not be read. Check the connection."));
  }
  if (conversation.value === null) {
    return translatableError(msg("This thread is working. Stop it or wait until it is done."));
  }
  const handoffId = randomUUID();
  const result = await run(boatEnvironment.sendThread, {
    environmentId: starterId,
    input: cloudMoveRequest({
      ...input,
      handoffId,
      project: describeCloudProject(project),
      conversation: conversation.value,
    }),
  });
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    return error instanceof Error ? error : new Error(String(error));
  }
  setUncertain(original, false);
  if (starterId === environmentId) return null;
  const isThisMove = (move: ThreadMove | null) => move?.original.handoffId === handoffId;
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: threadMoves.moveAtom(scopedThreadKey(original)),
    predicate: isThisMove,
    timeoutMs: LIST_TIMEOUT_MS,
  });
  const move = readMove(original);
  // Otherwise `startRecoveringTransfers` sends them.
  if (move?.send && isThisMove(move)) {
    sendProjectFiles({ hostId: starterId, send: move.send });
  }
  return null;
}

const cancellingAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);
export const isCancellingAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => get(cancellingAtom).some((id) => id === environmentId)),
);

/** Leaves the original as it is. False if Cloud already has the thread, or without an answer. */
export async function cancelMove({ hostId, send }: CloudThreadSend): Promise<boolean> {
  const { environmentId, threadId, original } = send;
  if (!original || appAtomRegistry.get(cancellingAtom).includes(environmentId)) return false;
  const others = () => appAtomRegistry.get(cancellingAtom).filter((id) => id !== environmentId);
  appAtomRegistry.set(cancellingAtom, [...others(), environmentId]);
  const result = await run(boatEnvironment.discardMove, {
    environmentId: hostId,
    input: { environmentId, threadId },
  });
  appAtomRegistry.set(cancellingAtom, others());
  const m = await getMessages();
  if (result._tag === "Success") {
    if (!result.value.mayHaveArrived) {
      const vm = { hostId, environmentId, threadId };
      await isUnlisted(vm);
      endVm(vm);
      return true;
    }
    setUncertain(original, true);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("The thread may still start in Cloud")),
      }),
    );
    return true;
  }
  if (isAtomCommandInterrupted(result)) return false;
  const error = squashAtomCommandFailure(result);
  const hasArrived = isSendError(error) && error.failure.reason === "sent";
  toastManager.add(
    stackedThreadToast(
      hasArrived
        ? { type: "info", title: m(msg("Cloud already has this thread")) }
        : {
            type: "error",
            title: m(msg("The move could not be cancelled")),
            description: thrownErrorMessage(error, m) ?? undefined,
          },
    ),
  );
  return false;
}

/** Asks again what to take along, because the snapshot of this move is lost. */
export async function moveAgain(entry: CloudThreadSend) {
  const { original } = entry.send;
  if (original && (await cancelMove(entry))) openThreadHandoffDialog(original);
}

/** Settles the originals of delivered moves, unless they went on. */
export const startSettlingOriginals = () =>
  threadMoves.settleOriginals(appAtomRegistry, async (original) => {
    const { environmentId } = original;
    const result = await run(boatEnvironment.settleOriginal, { environmentId, input: original });
    return result._tag === "Success" ? result.value : null;
  });

let stopWaiting: (() => void) | null = null;

/** Cloud can take minutes to set up, and the dialog need not stay open for that. */
export function remindWhenReady(thread: EnvironmentThreadShell) {
  stopWaiting?.();
  const { environmentId, projectId } = thread;
  stopWaiting = appAtomRegistry.subscribe(cloudHostsAtom, (hostsFor) => {
    const { step } = selectMoveHost(hostsFor({ environmentId, projectId }), environmentId);
    if (step !== "ready" && step !== "agent") return;
    stopWaiting?.();
    stopWaiting = null;
    void getMessages().then((m) => {
      const toastId = toastManager.add(
        stackedThreadToast({
          type: "success",
          timeout: 0,
          title: m(msg("Cloud is ready")),
          description: thread.title,
          actionProps: {
            children: m(msg("Move thread")),
            onClick: () => {
              toastManager.close(toastId);
              openThreadHandoffDialog(scopeThreadRef(environmentId, thread.id));
            },
          },
        }),
      );
    });
  });
}
