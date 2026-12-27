import {
  type EnvironmentId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopies, BoatThreadCopy } from "@t3tools/contracts/boat";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import type { MachineSleep } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";
import { sameData } from "../state/sameData.ts";
import { NO_MODEL, standInShell } from "./standInShell.ts";
import { isThreadMachine } from "./threadMachines.ts";

export interface CloudThreadCopy {
  /** The user's machine that keeps the copy. */
  readonly hostId: EnvironmentId;
  readonly copy: BoatThreadCopy;
  /** When that machine last heard from Boat what the VMs do. */
  readonly askedAt: string | null;
}

export type CloudThreadCopies = ReadonlyMap<EnvironmentId, CloudThreadCopy>;

const NO_COPIES: CloudThreadCopies = new Map();
/** The host asks Boat every 5 minutes. After this it has missed an answer or 2. */
const ASKED_LONG_AGO_MS = 15 * 60_000;

/** Several machines can keep one thread, each with what it last heard. */
const isBetter = (next: CloudThreadCopy, current: CloudThreadCopy | undefined) => {
  if (current === undefined) return true;
  const age = Date.parse(next.copy.savedAt) - Date.parse(current.copy.savedAt);
  return age !== 0
    ? age > 0
    : Date.parse(next.askedAt ?? "") > Date.parse(current.askedAt ?? "1970-01-01");
};

/** The finished threads that the user's machines keep, by the id of their VMs. */
export function createThreadCopiesAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly copiesAtom: (hostId: EnvironmentId) => Atom.Atom<BoatThreadCopies | null>;
}) {
  return Atom.make((get): CloudThreadCopies => {
    const previous = Option.getOrNull(get.self<CloudThreadCopies>()) ?? NO_COPIES;
    const catalog = get(input.catalogValueAtom);
    const next = new Map<EnvironmentId, CloudThreadCopy>();
    for (const hostId of enabledEnvironmentIds(catalog)) {
      if (isThreadMachine(catalog.entries.get(hostId))) continue;
      const kept = get(input.copiesAtom(hostId));
      for (const copy of kept?.copies ?? []) {
        const entry = { hostId, copy, askedAt: kept?.askedAt ?? null };
        if (isBetter(entry, next.get(copy.environmentId))) next.set(copy.environmentId, entry);
      }
    }
    for (const [environmentId, entry] of next) {
      const before = previous.get(environmentId);
      if (before && sameData(before, entry)) next.set(environmentId, before);
    }
    return next.size === previous.size &&
      [...next].every(([id, entry]) => previous.get(id) === entry)
      ? previous
      : next;
  }).pipe(Atom.withLabel("boat-thread-copies"));
}

/** What the copy tells about a VM that nobody asked about since. */
export function sleepOfCopy({ disk, unknownBecause }: BoatThreadCopy): MachineSleep["power"] {
  if (disk !== "kept") return "gone";
  if (unknownBecause === "vm-on") return "awake";
  return unknownBecause === "vm-failed" ? "failed" : "asleep";
}

const RUN_STATUS = {
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  cancelled: "cancelled",
} as const;

const millis = (at: DateTime.Utc | null | undefined) => (at ? DateTime.toEpochMillis(at) : null);

const utc = (at: string | null | undefined) =>
  at === undefined ? undefined : at === null ? null : DateTime.makeUnsafe(at);

/** What the copy knows of how the user sorted the thread. An absent field is unknown, so `row` keeps its own. */
function sortedAs(row: OrchestrationV2ThreadShell, copy: BoatThreadCopy) {
  const { group } = copy;
  const settledAt = utc(copy.settledAt);
  const snoozedUntil = utc(copy.snoozedUntil);
  const snoozedAt = utc(copy.snoozedAt);
  const pinnedAt = utc(copy.pinnedAt);
  return {
    ...(settledAt === undefined
      ? {}
      : {
          settledAt,
          settledOverride:
            settledAt !== null
              ? ("settled" as const)
              : row.settledOverride === "settled"
                ? null
                : row.settledOverride,
        }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
    ...(snoozedAt === undefined ? {} : { snoozedAt }),
    ...(pinnedAt === undefined ? {} : { pinnedAt }),
    ...(group === undefined ? {} : { group }),
  };
}

/** Whether this client saw the thread on its VM after the copy was made. */
export const isNewerThanCopy = (row: OrchestrationV2ThreadShell, copy: BoatThreadCopy) =>
  DateTime.toEpochMillis(row.updatedAt) >= Date.parse(copy.savedAt);

/**
 * The thread's row with what the copy knows. `row` is what this client knew before, null if it never
 * saw the thread. It stays as it is when it is newer than the copy.
 */
export function withThreadCopy(
  row: OrchestrationV2ThreadShell | null,
  copy: BoatThreadCopy,
  fallbackModel = NO_MODEL,
): OrchestrationV2ThreadShell {
  if (row !== null && isNewerThanCopy(row, copy)) return row;
  const savedAt = DateTime.makeUnsafe(copy.savedAt);
  const endedAt = copy.endedAt === null ? null : DateTime.makeUnsafe(copy.endedAt);
  const modelSelection = copy.modelSelection ?? row?.modelSelection ?? fallbackModel;
  const { activityRunStartedAt: _startedAt, ...base } =
    row ??
    standInShell({
      threadId: copy.threadId,
      projectId: copy.projectId,
      title: copy.title,
      createdAt: endedAt ?? savedAt,
      modelSelection,
    });
  const known = {
    ...base,
    ...sortedAs(base, copy),
    title: copy.title,
    modelSelection,
    providerInstanceId: modelSelection.instanceId,
  };
  const isSameRun =
    row !== null &&
    millis(row.latestRunCompletedAt) === millis(endedAt) &&
    (row.activityRunStatus ?? null) === null &&
    (row.pendingRuntimeRequest !== null) === copy.needsAnswer;
  if (isSameRun) return known;
  const status =
    copy.outcome === "none" || copy.outcome === "unfinished" ? null : RUN_STATUS[copy.outcome];
  return {
    ...known,
    latestRunId:
      status === null ? null : (base.latestRunId ?? RunId.make(`boat-copy:${copy.threadId}`)),
    latestRunCompletedAt: endedAt,
    activeRunId: null,
    activityRunStatus: null,
    status: status ?? "idle",
    pendingRuntimeRequest: copy.needsAnswer
      ? (base.pendingRuntimeRequest ?? {
          id: RuntimeRequestId.make(`boat-copy:${copy.threadId}`),
          kind: "user_input",
          createdAt: savedAt,
        })
      : null,
    updatedAt: endedAt ?? savedAt,
  };
}

/** The thread's project, for a client whose machines no longer have it. */
export const projectOfCopy = ({
  projectId,
  projectTitle,
  repository,
  savedAt,
}: BoatThreadCopy): OrchestrationProjectShell => ({
  id: projectId,
  title: projectTitle.trim() || repository,
  workspaceRoot: repository,
  repositoryIdentity: {
    canonicalKey: `github.com/${repository.toLowerCase()}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://github.com/${repository}.git`,
    },
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: savedAt,
  updatedAt: savedAt,
});

export interface OpenThreadCopy {
  readonly threadId: ThreadId;
  /** Whether the page shows the copy, and not something at least as new that this client has saved. */
  readonly isShown: boolean;
  /** Whether this client has saved something newer, about which the copy says nothing. */
  readonly isOutdated: boolean;
  /** The copy that was read. Null when it could not be read, or came from the VM. */
  readonly copyId: string | null;
  readonly error: unknown;
}

/** What the page of a sleeping thread has to say about it. Null when everything is in order. */
export type ThreadCopyNotice =
  | "unreadable"
  | "went-on"
  | "may-have-gone-on"
  | "not-asked"
  | "lacks-earlier-turns"
  | "lacks-other-threads";

export function threadCopyNotice(
  { copy, askedAt }: CloudThreadCopy,
  open: OpenThreadCopy,
  now: number,
): ThreadCopyNotice | null {
  if (open.error !== null && !open.isShown) return "unreadable";
  // The list and the page change a moment apart. The next one brings them together.
  if (open.copyId !== copy.copyId) return null;
  if (copy.freshness === "older") return "went-on";
  const canWake = copy.disk === "kept";
  // Nobody can ask about a VM that was deleted, so that alone gives no reason for doubt.
  if (copy.freshness === "unknown" && copy.unknownBecause !== "not-found") {
    return "may-have-gone-on";
  }
  if (canWake && askedAt === null) return "may-have-gone-on";
  if (canWake && askedAt !== null && now >= askedLongAgoAt(askedAt)) return "not-asked";
  if (!open.isShown) return null;
  if (copy.missing.includes("earlier-turns")) return "lacks-earlier-turns";
  return canWake && copy.missing.includes("other-threads") ? "lacks-other-threads" : null;
}

/** From when on the machine's last answer from Boat is too old to rely on. */
export const askedLongAgoAt = (askedAt: string) => Date.parse(askedAt) + ASKED_LONG_AGO_MS;
