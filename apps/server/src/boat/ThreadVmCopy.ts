// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the file while it is written.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { backgroundWorkNeedsUserAction } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import { buildBoundedThreadStreamSnapshot } from "../orchestration-v2/ThreadStream.ts";
import {
  decodeThreadCopyManifest,
  encodePageLine,
  encodeSnapshotLine,
  encodeThreadCopyManifest,
  LEFT_ON_VM,
  MAX_CONVERSATION_BYTES,
  THREAD_COPY_FOLDER,
  THREAD_COPY_MANIFEST,
  type ThreadCopyManifest,
} from "./ThreadCopyFormat.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";

/** A client's command waits for this long at most before the VM stops. */
const WRITE_LIMIT = "20 seconds";
const MARK_LIMIT = "5 seconds";

/** What the stop of a VM does about the copy of its thread. Nothing here fails or holds up a stop. */
export interface ThreadVmCopy {
  /** Writes the thread as it is. */
  readonly write: Effect.Effect<void>;
  /** Marks the copy once the thread has gone on since `write`. */
  readonly check: Effect.Effect<void>;
  /** Marks the copy, because the VM goes on. */
  readonly wentOn: Effect.Effect<void>;
}

function outcomeOf({ status }: OrchestrationV2ThreadShell): BoatThreadCopy["outcome"] {
  switch (status) {
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
      return status;
    case "idle":
    case "rolled_back":
      return "none";
    default:
      return "unfinished";
  }
}

const needsAnswer = ({
  pendingRuntimeRequest,
  pendingBackgroundTasks,
}: OrchestrationV2ThreadShell) =>
  (pendingRuntimeRequest !== null && pendingRuntimeRequest.kind !== "auth_refresh") ||
  backgroundWorkNeedsUserAction(pendingBackgroundTasks ?? []);

/** A copy that an earlier start of this server left counts as one after which the VM went on. */
export const make = Effect.fn("ThreadVmCopy.make")(function* (request: ThreadVmRequest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const folder = path.join(stateDir, THREAD_COPY_FOLDER);
  const manifestPath = path.join(folder, THREAD_COPY_MANIFEST);

  let written = yield* fs
    .readFileString(manifestPath)
    .pipe(Effect.flatMap(decodeThreadCopyManifest), Effect.option, Effect.map(Option.getOrNull));

  const writeManifest = Effect.fn("ThreadVmCopy.writeManifest")(function* (
    manifest: ThreadCopyManifest,
  ) {
    const contents = yield* encodeThreadCopyManifest(manifest);
    yield* writeFileStringAtomically({ filePath: manifestPath, contents });
    written = manifest;
  }, Effect.provideContext(context));

  /** The thread the VM was made for. A user can start others there, which come later. */
  const findThread = Effect.gen(function* () {
    const [active, archive] = yield* Effect.all([
      threads.getShellSnapshot({ location: "active" }),
      threads.getShellSnapshot({ location: "archive" }),
    ]);
    const [thread, ...others] = [...active.threads, ...archive.archivedThreads]
      .filter(({ deletedAt, lineage }) => deletedAt === null && isListedThreadLineage(lineage))
      .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds);
    return { thread, hasOthers: others.length > 0 };
  });

  /** The lines that a linked environment would read one by one. This read is no viewer. */
  const writeConversation = Effect.fn("ThreadVmCopy.writeConversation")(function* (
    threadId: ThreadId,
    name: string,
  ) {
    const file = yield* fs.open(path.join(folder, name), { flag: "w", mode: 0o600 });
    const hash = NodeCrypto.createHash("sha256");
    let bytes = 0;
    /** False for a line that has no room any more. */
    const add = Effect.fnUntraced(function* (line: string) {
      const data = new TextEncoder().encode(`${line}\n`);
      if (bytes > 0 && bytes + data.length > MAX_CONVERSATION_BYTES) return false;
      yield* file.writeAll(data);
      hash.update(data);
      bytes += data.length;
      return true;
    });
    const snapshot = buildBoundedThreadStreamSnapshot({
      ...(yield* threads.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })),
      compactTurnItems: true,
      dedupeBodies: true,
      compactIds: true,
    });
    yield* add(yield* encodeSnapshotLine(snapshot));
    let cursor = snapshot.historyCursor ?? null;
    while (cursor !== null) {
      const page = yield* threads.getThreadHistoryPage(threadId, cursor);
      const line = yield* encodePageLine({ cursor, page: { ...page, idTable: true } });
      if (!(yield* add(line))) break;
      cursor = page.nextCursor === cursor ? null : page.nextCursor;
    }
    yield* file.sync;
    return { bytes, sha256: hash.digest("hex"), isWhole: cursor === null };
  }, Effect.scoped);

  const base = {
    format: 1 as const,
    t3Version: packageJson.version,
    environmentId: request.environmentId,
    project: { id: request.project.id, title: request.project.title },
    repository: request.project.repositoryUrl.replace(/^https:\/\/github\.com\//, ""),
  };

  const writeCopy = Effect.fn("ThreadVmCopy.write")(function* () {
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const { thread, hasOthers } = yield* findThread;
    const copyId = yield* random.uuidV4();
    const manifest = { ...base, copyId, isLast: true, failure: null };
    const names = [THREAD_COPY_MANIFEST];
    if (thread === undefined) {
      const writtenAt = DateTime.formatIso(yield* DateTime.now);
      yield* writeManifest({ ...manifest, writtenAt, thread: null, files: [], missing: [] });
    } else {
      // Before the read, so an event that comes during the read counts as one after the copy.
      const sequence = yield* threads.getThreadEventSequence(thread.id);
      const writtenAt = DateTime.formatIso(yield* DateTime.now);
      const name = `conversation-${copyId}.ndjson`;
      names.push(name);
      const { isWhole, ...file } = yield* writeConversation(thread.id, name);
      yield* writeManifest({
        ...manifest,
        writtenAt,
        thread: {
          id: thread.id,
          title: thread.title,
          outcome: outcomeOf(thread),
          needsAnswer: needsAnswer(thread),
          endedAt: thread.latestRunCompletedAt
            ? DateTime.formatIso(thread.latestRunCompletedAt)
            : null,
          sequence,
        },
        files: [{ kind: "conversation", name, ...file }],
        missing: [
          ...LEFT_ON_VM,
          ...(isWhole ? [] : ["earlier-turns"]),
          ...(hasOthers ? ["other-threads"] : []),
        ],
      });
    }
    for (const name of yield* fs.readDirectory(folder)) {
      if (!names.includes(name)) yield* fs.remove(path.join(folder, name), { recursive: true });
    }
  });

  const mark = (change: Partial<Pick<ThreadCopyManifest, "failure">> = {}) =>
    Effect.suspend(() =>
      written === null ? Effect.void : writeManifest({ ...written, ...change, isLast: false }),
    ).pipe(
      Effect.timeout(MARK_LIMIT),
      Effect.catch((cause) =>
        Effect.logError("Could not mark the copy of the thread as an older one", { cause }),
      ),
    );

  const noteFailure = Effect.fn("ThreadVmCopy.noteFailure")(function* (failure: string) {
    if (written !== null) return yield* mark({ failure });
    const writtenAt = DateTime.formatIso(yield* DateTime.now);
    const copyId = yield* random.uuidV4();
    yield* writeManifest({
      ...base,
      copyId,
      writtenAt,
      isLast: false,
      failure,
      thread: null,
      files: [],
      missing: [],
    }).pipe(Effect.timeout(MARK_LIMIT), Effect.ignore({ log: true }));
  });

  const wentOn = Effect.suspend(() => (written?.isLast ? mark() : Effect.void));
  yield* wentOn;

  return {
    write: writeCopy().pipe(
      Effect.timeout(WRITE_LIMIT),
      Effect.exit,
      Effect.flatMap((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        if (Cause.hasInterruptsOnly(exit.cause)) return Effect.interrupt;
        const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
        const failure = error?._tag === "TimeoutError" ? "timed-out" : "failed";
        return Effect.logWarning("Could not write a copy of the cloud thread before the stop", {
          failure,
          cause: exit.cause,
        }).pipe(Effect.andThen(noteFailure(failure)));
      }),
    ),
    check: Effect.suspend(() => {
      const thread = written?.isLast ? written.thread : null;
      if (thread === null) return Effect.void;
      return threads.getThreadEventSequence(thread.id).pipe(
        Effect.flatMap((sequence) => (sequence > thread.sequence ? mark() : Effect.void)),
        Effect.ignore({ log: true }),
      );
    }),
    wentOn,
  } satisfies ThreadVmCopy;
});
