import {
  CommandId,
  EnvironmentId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import {
  BOAT_CONVERSATION_BYTES,
  boatMessageBytes,
  type BoatConversation,
  type BoatMoveTarget,
  type BoatOriginal,
  type BoatSendConversationInput,
} from "@t3tools/contracts/boat/threadMove";
import type { BoatThreadSend } from "@t3tools/contracts/boat/threadSend";
import type { BoatThreadProject } from "@t3tools/contracts/boat/threadVm";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpImportedMessage } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { scopedThreadKey } from "../environment/scoped.ts";
import { request } from "../rpc/client.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";
import {
  executeConnectedEnvironmentHttpRequest,
  withOrchestrationProtocolHeader,
} from "../state/environmentHttpAuth.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { sameData } from "../state/sameData.ts";
import { type CloudHost, cloudSetupStep, selectCloudHost } from "./cloudDraft.ts";
import { isThreadMachine } from "./threadMachines.ts";

const MAX_MESSAGES = 2_000;
/** A page can take long to arrive over a slow relay. */
const PAGE_TIMEOUT_MS = 60_000;

/** Pass the visible conversation in chronological order. The most recent exchange takes priority. */
export function cloudConversationMessages(history: readonly OrchestratorMcpImportedMessage[]) {
  const messages: OrchestratorMcpImportedMessage[] = [];
  let bytes = 0;
  for (let i = history.length - 1; i >= 0 && messages.length < MAX_MESSAGES; i--) {
    const { role, text, createdAt } = history[i]!;
    if (!text.trim()) continue;
    const message = { role, text: text.slice(0, 200_000), createdAt };
    bytes += boatMessageBytes(message);
    if (bytes > BOAT_CONVERSATION_BYTES) break;
    messages.push(message);
  }
  return messages.reverse();
}

const visibleMessages = (rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) =>
  rows.flatMap(({ item }): ReadonlyArray<OrchestratorMcpImportedMessage> => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    if (!item.text.trim() || (item.type === "assistant_message" && item.streaming)) return [];
    return [
      {
        role: item.type === "user_message" ? "user" : "assistant",
        text: item.text,
        createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
      },
    ];
  });

type Turn = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

/**
 * Where a conversation is: the number of its last turn that nobody rewound. A finished turn can still
 * get items, so their count would change by itself.
 */
export const lastTurnPosition = (turns: ReadonlyArray<Turn>) =>
  turns.reduce(
    (last, { ordinal, status }) => (status === "rolled_back" ? last : Math.max(last, ordinal)),
    0,
  );

const readTurns = (threadId: ThreadId) =>
  request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, { threadId, fields: ["runs"] }).pipe(
    Effect.map(({ runs }) => runs),
  );

/** The conversation as a move takes it along. Null while the thread works. */
export const readConversation = Effect.fn("Boat.readConversation")(function* (threadId: ThreadId) {
  // First, so that a message that comes in meanwhile counts as one after the snapshot.
  const turns = yield* readTurns(threadId);
  const isBusy = turns.some(({ status }) =>
    ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((blocking) => blocking === status),
  );
  if (isBusy) return null;
  const page = { group: "orchestration", method: "GET", timeoutMs: PAGE_TIMEOUT_MS } as const;
  const newest = { params: { threadId }, query: {} };
  const snapshot = yield* executeConnectedEnvironmentHttpRequest({
    ...page,
    url: (urls) => urls.threadBoundedSnapshot(newest),
    request: ({ client, headers }) =>
      client.threadBoundedSnapshot({
        ...newest,
        headers: withOrchestrationProtocolHeader(headers),
      }),
  });
  let history = visibleMessages(snapshot.projection.visibleTurnItems);
  let messages = cloudConversationMessages(history);
  let cursor = snapshot.hasMoreHistory ? snapshot.historyCursor : null;
  while (cursor !== null && messages.length === history.length && messages.length < MAX_MESSAGES) {
    const older = { params: { threadId }, query: { cursor, view: "conversation" as const } };
    const next = yield* executeConnectedEnvironmentHttpRequest({
      ...page,
      url: (urls) => urls.threadHistoryPage(older),
      request: ({ client, headers }) =>
        client.threadHistoryPage({ ...older, headers: withOrchestrationProtocolHeader(headers) }),
    });
    history = visibleMessages(next.items).concat(history);
    messages = cloudConversationMessages(history);
    cursor = next.hasMoreHistory ? next.nextCursor : null;
  }
  return { lastPosition: lastTurnPosition(turns), messages };
});
export type CloudConversation = NonNullable<Effect.Success<ReturnType<typeof readConversation>>>;

/**
 * Settles the original of a delivered move, unless it went on since the snapshot. The server refuses
 * if a turn starts or a message is queued between this look and the command.
 */
export const settleOriginal = Effect.fn("Boat.settleOriginal")(function* ({
  threadId,
  handoffId,
  lastPosition,
}: BoatOriginal) {
  const turns = yield* readTurns(threadId);
  if (lastTurnPosition(turns) !== lastPosition) return "went-on" as const;
  const latest = turns.reduce<Turn | null>(
    (newest, turn) => (newest === null || turn.ordinal > newest.ordinal ? turn : newest),
    null,
  );
  return yield* request(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
    type: "thread.settle",
    // The same in every window and after a reload, so an original that the user reopened stays open.
    commandId: CommandId.make(`command:boat-move:${handoffId}:settle`),
    threadId,
    ...(latest && { expectedLatestRunId: latest.id }),
  }).pipe(
    Effect.as("settled" as const),
    Effect.catchTags({
      OrchestrationV2DispatchCommandError: () => Effect.succeed("went-on" as const),
    }),
  );
});

/** The same model of the thread's agent on the starter. Null when Cloud does not offer it. */
export function cloudMoveModel(
  agents: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>,
  selection: ModelSelection,
  driver: string | null,
): ModelSelection | null {
  const able = agents.filter(({ models }) => models.some(({ slug }) => slug === selection.model));
  const agent =
    able.find(({ instanceId }) => instanceId === selection.instanceId) ??
    able.find((candidate) => candidate.driver === driver);
  return agent ? { ...selection, instanceId: agent.instanceId } : null;
}

/** The machine that starts the VM of a thread on `sourceId`, and what is still missing there. */
export function selectMoveHost<
  Host extends CloudHost & { readonly supportsMoves: boolean; readonly supportsTransfers: boolean },
>(hosts: ReadonlyArray<Host>, sourceId: EnvironmentId) {
  const able = hosts.map((host) => ({
    ...host,
    supportsProjects: host.supportsProjects && host.supportsMoves,
  }));
  const host = selectCloudHost(able, sourceId) ?? able[0] ?? null;
  const lacksTransfers = host?.environmentId !== sourceId && host?.supportsTransfers === false;
  return { host, step: lacksTransfers ? "update-server" : cloudSetupStep(host) } as const;
}

export function cloudMoveRequest(input: {
  readonly thread: EnvironmentThreadShell;
  readonly project: BoatThreadProject;
  readonly starterId: EnvironmentId;
  /** Names this move. A later one of the same thread needs another. */
  readonly handoffId: string;
  readonly conversation: CloudConversation;
  readonly modelSelection: ModelSelection;
  readonly includeUncommitted: boolean;
  /** What the thread's folder has checked out. Null when that is no branch or not known. */
  readonly branch: string | null;
}): BoatSendConversationInput {
  const { thread, handoffId, conversation, modelSelection, branch, includeUncommitted } = input;
  const { environmentId, projectId, source } = thread;
  const isRemote = input.starterId !== environmentId;
  return {
    environmentId: EnvironmentId.make(`cloud-${handoffId}-${projectId}`),
    projectId,
    ...(isRemote && { project: input.project, ...(branch !== null && { baseRef: branch }) }),
    localWork: { includeUncommitted, ...(isRemote && { transferFrom: environmentId }) },
    conversation: {
      source: { environmentId, threadId: thread.id, handoffId },
      ...conversation,
      title: source.title.slice(0, 512),
      modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      ...(thread.group && { group: thread.group }),
      ...(source.pinnedAt && {
        pin: { pinnedAt: source.pinnedAt, orderKey: source.pinOrderKey ?? null },
      }),
    } satisfies BoatConversation,
  };
}

/** A thread that goes to Cloud or went there. `environmentId` and `threadId` are those in Cloud. */
export interface ThreadMove extends BoatMoveTarget {
  /** The user's machine that takes care of it. */
  readonly hostId: EnvironmentId;
  readonly original: BoatOriginal;
  /** Null when the starter only keeps the link, which it does once the thread is there. */
  readonly send: BoatThreadSend | null;
}

/** Only the starter tells, because a VM lists the thread before it can go on. */
export const isDelivered = ({ send }: ThreadMove) => send === null || send.state.phase === "sent";

/** A move under way counts before one that arrived. Of two that arrived, the later one counts. */
const isNewer = (move: ThreadMove, other: ThreadMove) =>
  isDelivered(move) !== isDelivered(other)
    ? isDelivered(other)
    : (move.send?.createdAt ?? "") >= (other.send?.createdAt ?? "");

export function createThreadMoveAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** What a machine reports about its cloud threads. */
  readonly cloudAtom: (hostId: EnvironmentId) => Atom.Atom<BoatCloudState | null>;
  /** The cloud threads that the user deleted here. */
  readonly deletedAtom: Atom.Atom<ReadonlyArray<ThreadId>>;
  /** A thread as its machine lists it. Null while this client may not settle it. */
  readonly settleableAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<Pick<
    EnvironmentThreadShell,
    "settledOverride" | "archivedAt" | "latestRun"
  > | null>;
}) {
  /** By the key of the original. */
  const movesAtom = Atom.make((get): ReadonlyMap<string, ThreadMove> => {
    const catalog = get(input.catalogValueAtom);
    const deleted = get(input.deletedAtom);
    const moves = new Map<string, ThreadMove>();
    for (const hostId of enabledEnvironmentIds(catalog)) {
      if (isThreadMachine(catalog.entries.get(hostId))) continue;
      const cloud = get(input.cloudAtom(hostId));
      const sends = new Map(cloud?.sends.map((send) => [send.threadId, send]));
      const pending = (cloud?.sends ?? []).flatMap(({ original, environmentId, threadId, state }) =>
        original && state.phase !== "sent" ? [{ original, environmentId, threadId }] : [],
      );
      for (const { original, environmentId, threadId } of [...(cloud?.moves ?? []), ...pending]) {
        if (deleted.includes(threadId)) continue;
        const send = sends.get(threadId) ?? null;
        const move = { hostId, original, environmentId, threadId, send };
        const other = moves.get(scopedThreadKey(original));
        if (!other || isNewer(move, other)) moves.set(scopedThreadKey(original), move);
      }
    }
    return moves;
  }).pipe(Atom.withLabel("boat-moves"));

  /** The last move of this original. */
  const moveAtom = Atom.family((threadKey: string) =>
    Atom.make((get) => get(movesAtom).get(threadKey) ?? null).pipe(Atom.withEquality(sameData)),
  );

  /** The moves that went on after the snapshot, as far as this client looked. */
  const wentOnAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);

  const openOriginalsAtom = Atom.make((get) =>
    [...get(movesAtom).values()].flatMap((move) => {
      if (!isDelivered(move)) return [];
      const thread = get(input.settleableAtom(move.original));
      return thread === null || thread.archivedAt !== null || thread.settledOverride === "settled"
        ? []
        : [{ original: move.original, runId: thread.latestRun?.runId ?? null }];
    }),
  );

  /** Settles each original once its cloud thread has everything, also for moves of other clients. */
  const settleOriginals = (
    registry: AtomRegistry.AtomRegistry,
    settle: (
      original: BoatOriginal,
    ) => Promise<Effect.Success<ReturnType<typeof settleOriginal>> | null>,
  ) => {
    const looked = new Map<string, RunId | null>();
    return registry.subscribe(
      openOriginalsAtom,
      (originals) => {
        for (const { original, runId } of originals) {
          const { handoffId } = original;
          if (looked.has(handoffId) && looked.get(handoffId) === runId) continue;
          looked.set(handoffId, runId);
          void settle(original).then((outcome) => {
            // Without an answer the next change of the list asks again.
            if (outcome === null) looked.delete(handoffId);
            if (outcome === "went-on")
              registry.set(wentOnAtom, new Set([...registry.get(wentOnAtom), handoffId]));
          });
        }
      },
      { immediate: true },
    );
  };

  return { movesAtom, moveAtom, wentOnAtom, settleOriginals };
}
