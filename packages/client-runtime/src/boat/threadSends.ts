import { EnvironmentId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type BoatThreadSend,
  type BoatThreadSendFailure,
  BoatThreadVmError,
} from "@t3tools/contracts/boat";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

import { BearerConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type MachineSleep,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { thrownErrorMessage } from "../errors/index.ts";
import { boatProblemText } from "../state/boat.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";
import { sameData } from "../state/sameData.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { isThreadMachine } from "./threadMachines.ts";

export interface CloudThreadSend {
  /** The user's machine that keeps the message. */
  readonly hostId: EnvironmentId;
  readonly send: BoatThreadSend;
}

interface MessageStart extends Pick<BoatThreadSend, "threadId" | "attachments" | "createdAt"> {
  readonly text: string;
}

const isThreadVmError = Schema.is(BoatThreadVmError);
const NO_SENDS: ReadonlyMap<EnvironmentId, CloudThreadSend> = new Map();
const LABEL = "Cloud";
const NO_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("unknown"),
  model: "unknown",
};
const EMPTY_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  projects: [],
  threads: [],
  archivedThreads: [],
};
/** A VM stops 10 minutes after its last run, so one with a newer message cannot sleep yet. */
const AWAKE_AFTER_SEND_MS = 10 * 60_000;

const placeholders = new Map<EnvironmentId, ConnectionCatalogEntry>();

/** A VM that this client has not paired with, as the catalog lists one that it has. */
function unpairedEntry(environmentId: EnvironmentId): ConnectionCatalogEntry {
  let entry = placeholders.get(environmentId);
  if (entry === undefined) {
    const base = { environmentId, label: LABEL, connectionId: `unpaired:${environmentId}` };
    entry = {
      target: new BearerConnectionTarget(base),
      profile: Option.some(
        new BearerConnectionProfile({
          ...base,
          httpBaseUrl: "",
          wsBaseUrl: "",
          threadMachine: true,
        }),
      ),
      enabled: true,
    };
    placeholders.set(environmentId, entry);
  }
  return entry;
}

/** The thread before its VM lists it, as the VM will. */
function threadShellOf(
  { group, projectId, state, threadId, title, ...send }: BoatThreadSend,
  isBusy: boolean,
  modelSelection: ModelSelection,
): OrchestrationV2ThreadShell {
  const createdAt = DateTime.makeUnsafe(send.createdAt);
  const failed = state.phase === "failed";
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: send.runtimeMode ?? DEFAULT_RUNTIME_MODE,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(group === null ? {} : { group }),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    activeProviderThreadId: null,
    // Only a run can show as failed. Without a time it stays so after the user has seen it.
    latestRunId: failed ? RunId.make(`boat-send:${threadId}`) : null,
    latestRunCompletedAt: null,
    activeRunId: null,
    ...(isBusy ? { activityRunStatus: "preparing" as const, activityRunStartedAt: createdAt } : {}),
    status: failed ? "failed" : isBusy ? "preparing" : "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: createdAt,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  };
}

/**
 * The first messages that the user's machines keep for VMs, and the given catalog, connections and
 * snapshots with those VMs added. A VM that this client has not paired with is then in every list
 * like one that is not connected.
 */
export function createThreadSendAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly sendsAtom: (hostId: EnvironmentId) => Atom.Atom<ReadonlyArray<BoatThreadSend>>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  /** What is known about a VM that this client has not paired with. */
  readonly sleepAtom: (environmentId: EnvironmentId) => Atom.Atom<MachineSleep>;
}) {
  const sendsAtom = Atom.make((get) => {
    const previous =
      Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, CloudThreadSend>>()) ?? NO_SENDS;
    const catalog = get(input.catalogValueAtom);
    const next = new Map<EnvironmentId, CloudThreadSend>();
    for (const hostId of enabledEnvironmentIds(catalog)) {
      if (isThreadMachine(catalog.entries.get(hostId))) continue;
      for (const send of get(input.sendsAtom(hostId))) {
        const before = previous.get(send.environmentId);
        next.set(
          send.environmentId,
          before?.hostId === hostId && sameData(before.send, send) ? before : { hostId, send },
        );
      }
    }
    return next.size === previous.size && [...next].every(([id, send]) => previous.get(id) === send)
      ? previous
      : next;
  }).pipe(Atom.withLabel("boat-sends"));

  const sendAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(sendsAtom).get(environmentId) ?? null),
  );

  /** The VM that has the thread or will get it. Another one than before after a retry on a new VM. */
  const vmOfThreadAtom = Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      for (const [environmentId, { send }] of get(sendsAtom)) {
        if (send.threadId === threadId) return environmentId;
      }
      return null;
    }),
  );

  const catalogValueAtom = Atom.make((get): EnvironmentCatalogState => {
    const catalog = get(input.catalogValueAtom);
    const unpaired = [...get(sendsAtom).keys()].filter((id) => !catalog.entries.has(id));
    if (unpaired.length === 0) return catalog;
    const entries = new Map(catalog.entries);
    for (const environmentId of unpaired) entries.set(environmentId, unpairedEntry(environmentId));
    return { ...catalog, entries };
  }).pipe(Atom.withLabel("boat-sends-catalog"));

  const isPairedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.catalogValueAtom).entries.has(environmentId)),
  );
  const connectionStateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<SupervisorConnectionState, E> => {
      const phase = get(sendAtom(environmentId))?.send.state.phase;
      if (phase === undefined || get(isPairedAtom(environmentId))) {
        return get(input.connectionStateAtom(environmentId));
      }
      return AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connecting",
        // Until the VM has the thread, there is nothing to wake it for.
        ...(phase === "sent" ? { sleep: get(input.sleepAtom(environmentId)) } : {}),
      });
    }).pipe(Atom.withLabel(`boat-sends-connection:${environmentId}`)),
  );

  /** The project on the machine that keeps the message. It has the same id on the VM. */
  const projectAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const entry = get(sendAtom(environmentId));
      return entry === null
        ? null
        : (get(input.snapshotAtom(entry.hostId))?.projects.find(
            ({ id }) => id === entry.send.projectId,
          ) ?? null);
    }),
  );

  /** The snapshot with the project of the VM, before the VM lists it. */
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(input.snapshotAtom(environmentId));
      const project = get(projectAtom(environmentId));
      return project === null || snapshot?.projects.some(({ id }) => id === project.id)
        ? snapshot
        : { ...EMPTY_SNAPSHOT, ...snapshot, projects: [...(snapshot?.projects ?? []), project] };
    }).pipe(Atom.withLabel(`boat-sends-projects:${environmentId}`)),
  );

  return {
    sendsAtom,
    sendAtom,
    vmOfThreadAtom,
    catalogValueAtom,
    connectionStateAtom,
    projectAtom,
    snapshotAtom,
  };
}

/** Shows each first message as its thread, until the VM's own list has that thread. */
export function createSentThreadAtoms<E>(input: {
  readonly sends: ReturnType<typeof createThreadSendAtoms<E>>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly shellStatusAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["status"]>;
  readonly threadFamilyAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>;
  /** The threads that this client once saw on their VMs. Saved, so a reload still knows them. */
  readonly arrivedAtom: Atom.Atom<ReadonlyArray<ThreadId>>;
}) {
  const { sends } = input;

  /** The send while it stands in for its thread, `arrived` once the VM's list decides, else null. */
  const standInAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): CloudThreadSend | "arrived" | null => {
      const entry = get(sends.sendAtom(environmentId));
      if (entry === null) return null;
      const { state, threadId } = entry.send;
      const snapshot = get(input.snapshotAtom(environmentId));
      if (snapshot?.threads.some((thread) => thread.id === threadId)) return "arrived";
      const hasArrived = get(input.arrivedAtom).includes(threadId);
      if (state.phase !== "sent") return hasArrived ? "arrived" : entry;
      if (snapshot === null) return entry;
      if (hasArrived) return "arrived";
      // A saved list can be from before the thread, and even a live one can be a moment behind.
      if (get(input.shellStatusAtom(environmentId)) !== "live") return entry;
      const family = get(input.threadFamilyAtom(environmentId, threadId));
      if (family.waiting || !AsyncResult.isSuccess(family)) return entry;
      const thread = family.value.threads.find(({ id }) => id === threadId);
      return thread !== undefined &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.settledAt === null
        ? entry
        : "arrived";
    }).pipe(Atom.withLabel(`boat-sent-thread:${environmentId}`)),
  );
  const standsInAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const standIn = get(standInAtom(environmentId));
      return standIn === "arrived" ? null : standIn;
    }),
  );

  /** Whether the VM has the thread and this client was never connected to it. */
  const isFirstConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(sends.sendAtom(environmentId))?.send.state.phase === "sent" &&
        get(input.snapshotAtom(environmentId)) === null,
    ),
  );

  /**
   * What is known of the message while its thread has none. A send that arrived no longer has it,
   * so it stays from before for a page that shows it.
   */
  const messageStartAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): MessageStart | null => {
      const send = get(sends.sendAtom(environmentId))?.send;
      if (send === undefined) return null;
      const { attachments, createdAt, textStart, threadId } = send;
      const previous = Option.getOrNull(get.self<MessageStart | null>());
      if (textStart === null) return previous?.threadId === threadId ? previous : null;
      const next = { threadId, text: textStart, attachments, createdAt };
      return sameData(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`boat-send-message:${environmentId}`)),
  );

  /** The threads that their VMs list or have listed. */
  const arrivedIdsAtom = Atom.make((get) =>
    [...get(sends.sendsAtom).values()].flatMap(({ send }) =>
      get(standInAtom(send.environmentId)) === "arrived" ? [send.threadId] : [],
    ),
  );

  const threadShellAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const send = get(standsInAtom(environmentId))?.send;
      if (send === undefined) return null;
      const model =
        send.modelSelection ??
        get(sends.projectAtom(environmentId))?.defaultModelSelection ??
        NO_MODEL;
      if (send.state.phase !== "sent") {
        return threadShellOf(send, send.state.phase !== "failed", model);
      }
      const connection = Option.getOrNull(
        AsyncResult.value(get(sends.connectionStateAtom(environmentId))),
      );
      const power = connection?.sleep?.power ?? "unknown";
      const isRecent =
        DateTime.toEpochMillis(DateTime.nowUnsafe()) - Date.parse(send.state.sentAt) <
        AWAKE_AFTER_SEND_MS;
      // A wake is no run. A thread that only wakes for a rename would jump to the busy ones.
      const isBusy =
        power === "awake" ||
        (isRecent && (power === "unknown" || power === "waking" || power === "starting"));
      return threadShellOf(send, isBusy, model);
    }),
  );

  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): OrchestrationV2ShellSnapshot | null => {
      const snapshot = get(input.snapshotAtom(environmentId));
      const thread = get(threadShellAtom(environmentId));
      if (thread === null) return snapshot;
      return {
        ...EMPTY_SNAPSHOT,
        ...snapshot,
        threads: [...(snapshot?.threads ?? []), thread],
      };
    }).pipe(Atom.withLabel(`boat-sent-threads:${environmentId}`)),
  );

  /** A thread that still starts says so, and not how the connection to its new VM is. */
  const withoutStartingVms = (
    connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>,
  ) =>
    Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) =>
        get(standsInAtom(environmentId)) === null
          ? get(connectionPhaseAtom(environmentId))
          : undefined,
      ),
    );

  return {
    standsInAtom,
    isFirstConnectionAtom,
    messageStartAtom,
    arrivedIdsAtom,
    snapshotAtom,
    withoutStartingVms,
  };
}

/** The id of a new VM for one that broke. Boat answers a repeated id with the broken VM. */
export function nextVmId(environmentId: EnvironmentId): EnvironmentId {
  const attempt = /-try-(\d+)$/.exec(environmentId);
  const base = attempt ? environmentId.slice(0, attempt.index) : environmentId;
  return EnvironmentId.make(`${base}-try-${attempt ? Number(attempt[1]) + 1 : 2}`);
}

/** Whether another try needs a new VM, because this one started and is broken. */
export const needsNewVm = ({ reason }: BoatThreadSendFailure) =>
  reason === "vm-failed" || reason === "project-failed";

/** Whether the user can only solve it on the Cloud page. */
export const needsCloudSettings = ({ reason }: BoatThreadSendFailure) =>
  reason === "template-missing" || reason === "template-outdated";

/** Why a VM could not be started, woken or paired with. */
export function threadVmErrorText(error: unknown, resolve: M = mSource): string {
  return isThreadVmError(error)
    ? threadSendFailureText(error.failure, resolve)
    : (thrownErrorMessage(error, resolve) ?? resolve(msg("Boat did not answer. Try again.")));
}

export const threadSendFailureTitle = ({ reason }: BoatThreadSendFailure, resolve: M = mSource) =>
  reason === "no-answer"
    ? resolve(msg("Cloud stopped answering"))
    : resolve(msg("Message not sent"));

/** Short, because it shares one line with the title and the buttons. */
export function threadSendFailureText(
  failure: BoatThreadSendFailure,
  resolve: M = mSource,
): string {
  switch (failure.reason) {
    case "boat":
      switch (failure.problem.reason) {
        case "payment-required":
          return resolve(msg("Boat has no compute left."));
        case "too-many-running":
          return resolve(msg("Too many sandboxes are running in Boat."));
        default:
          return boatProblemText(failure.problem, resolve);
      }
    case "project-not-found":
      return resolve(msg("This project is no longer on the machine that starts it."));
    case "project-not-on-github":
      return resolve(msg("This project has no GitHub repository."));
    case "template-missing":
      return resolve(msg("Cloud is not set up."));
    case "template-outdated":
      return resolve(msg("Cloud needs an update."));
    case "vm-failed":
      return resolve(msg("The cloud machine did not start."));
    case "timed-out":
      return resolve(msg("The cloud machine did not answer in time."));
    case "model-unavailable":
      return resolve(msg`${{ model: failure.model }} is not available in Cloud`);
    case "no-answer":
      return resolve(msg("It may have the message. Another try does not send it twice."));
    case "unknown":
      return resolve(msg("Update T3 Code to see why."));
    case "project-failed":
    case "refused":
      return failure.message;
  }
}
