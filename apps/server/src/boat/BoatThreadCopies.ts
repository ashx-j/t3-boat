// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes a download while it is written.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOAT_LISTED_COPIES,
  BoatThreadCopyError,
  type BoatCloudState,
  type BoatDeleteThreadCopyInput,
  type BoatThreadCopy,
} from "@t3tools/contracts/boat";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import {
  decodeThreadCopyManifest,
  MAX_CONVERSATION_BYTES,
  MAX_MANIFEST_BYTES,
  THREAD_COPY_FOLDER_ON_VM,
  THREAD_COPY_MANIFEST,
  type ThreadCopyManifest,
} from "./ThreadCopyFormat.ts";
import {
  COPIES_FOLDER,
  decodeThreadCopyRecord,
  diskKeptUntilOf,
  encodeThreadCopyRecord,
  FILES_PREFIX,
  freshnessOf,
  seenOnBoat,
  UNFINISHED_PREFIX,
  type ThreadCopyRecord,
} from "./ThreadCopyRecord.ts";

const RECORD_FILE = "record.json";
const CONCURRENT_DOWNLOADS = 3;
/** Disks that Boat may delete within this go first. */
const URGENT_MS = Duration.toMillis("4 days");
/** The key may get the action without a change here. */
const REFUSAL_AGE_MS = Duration.toMillis("1 hour");
/** After a failure. It doubles with each one until the VM stops again. */
const FIRST_PAUSE_MS = Duration.toMillis("5 minutes");
const MAX_PAUSE_MS = Duration.toMillis("6 hours");

/** Boat's documented reasons to give no single file of a snapshot. They do not pass. */
const NOT_READABLE_CODES: ReadonlySet<string | null> = new Set([
  "base_image_file",
  "inventory_too_large",
  "is_symlink",
  "legacy_snapshot",
  "snapshot_not_indexed",
]);

/** What came is not what the VM wrote, as after a download that was cut. */
class ThreadCopyDamagedError extends Schema.TaggedError<ThreadCopyDamagedError>()(
  "ThreadCopyDamagedError",
  { file: Schema.Literals(["manifest", "conversation"]) },
) {
  override get message(): string {
    return `The ${this.file} of the cloud thread's copy did not arrive whole.`;
  }
}

/** Why this server cannot show the thread. */
export class ThreadCopyMissingError extends Schema.TaggedError<ThreadCopyMissingError>()(
  "ThreadCopyMissingError",
  {
    reason: Schema.Literals([
      "deleted",
      /** The environment is the VM's, and the copy is of another thread there. */
      "other-thread",
      "vm-gone",
      "vm-awake",
      "key-not-allowed",
      /** Boat did not answer or gave no whole file. This can pass. */
      "unavailable",
      "no-copy",
      "no-thread",
      "vm-failed",
      "not-readable",
    ]),
  },
) {
  override get message(): string {
    return `This server has no copy of the cloud thread (${this.reason}).`;
  }
}
type MissingReason = ThreadCopyMissingError["reason"];

interface ThreadInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface ThreadCopyFile {
  readonly copyId: string;
  /** See `ThreadCopyFormat.ts`. */
  readonly conversationPath: string;
}

/**
 * This server's copies of cloud threads. It takes them from the disks of stopped VMs, so it never
 * wakes one. They stay when the VM is gone, until the user deletes the thread here.
 */
export class BoatThreadCopies extends Context.Service<
  BoatThreadCopies,
  {
    readonly changes: Stream.Stream<Pick<BoatCloudState, "copies" | "copyCount" | "copiesProblem">>;
    /** All of them, newest first. */
    readonly read: Effect.Effect<ReadonlyArray<BoatThreadCopy>>;
    /** Also keeps the thread from being collected again. Does nothing for a thread it does not have. */
    readonly remove: (input: BoatDeleteThreadCopyInput) => Effect.Effect<void, BoatThreadCopyError>;
    /**
     * The copy, and each newer one. Looks for a newer one on Boat at once, and waits for that only
     * when there is none.
     */
    readonly follow: (input: ThreadInput) => Stream.Stream<ThreadCopyFile, ThreadCopyMissingError>;
    /** The copy as it is, without a look at Boat. */
    readonly get: (input: ThreadInput) => Effect.Effect<ThreadCopyFile, ThreadCopyMissingError>;
    /** Whether the environment is a VM, as far as this server knows. `asksBoat` for one it does not. */
    readonly isVm: (environmentId: EnvironmentId, asksBoat: boolean) => Effect.Effect<boolean>;
  }
>()("t3/boat/BoatThreadCopies") {}

const listed = (record: ThreadCopyRecord): ReadonlyArray<BoatThreadCopy> => {
  if (record.copy === null) return [];
  const { copyId: _copyId, conversationFile: _file, bytes: _bytes, ...copy } = record.copy;
  return [{ environmentId: record.environmentId, ...copy, ...record.seen }];
};
const listAll = (records: ReadonlyMap<EnvironmentId, ThreadCopyRecord>) =>
  [...records.values()].flatMap(listed).toSorted((a, b) => b.savedAt.localeCompare(a.savedAt));

/** No other VM can be asked either. */
const stopsRound = ({ _tag }: { readonly _tag: string }) =>
  _tag === "BoatKeyMissingError" ||
  _tag === "BoatKeyUnreadableError" ||
  _tag === "BoatKeyRefusedError" ||
  _tag === "BoatPaymentRequiredError" ||
  _tag === "BoatLimitReachedError";

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const scope = yield* Effect.scope;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const root = path.join(stateDir, COPIES_FOLDER);

  const locks = yield* KeyedLock.make<EnvironmentId>();
  const loaded = yield* Deferred.make<void>();
  const records = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ThreadCopyRecord>>(
    new Map(),
  );
  /** Folders whose record this version cannot read. A newer one wrote them, so they stay. */
  const foreignFolders = new Set<string>();
  /** The key that Boat refused a snapshot, and when. */
  const refused = yield* SubscriptionRef.make<{ readonly key: string; readonly at: number } | null>(
    null,
  );
  const pauses = new Map<
    EnvironmentId,
    { readonly stoppedAt: string | null; readonly count: number; readonly until: number }
  >();

  const folderOf = (environmentId: EnvironmentId) =>
    path.join(root, NodeCrypto.hash("sha256", environmentId, "hex"));
  const recordOf = (environmentId: EnvironmentId) =>
    Effect.map(SubscriptionRef.get(records), (all) => all.get(environmentId));
  const onBoat = Effect.map(Stream.runHead(vms.onBoat), Option.getOrNull);

  const save = Effect.fn("BoatThreadCopies.save")(
    function* (record: ThreadCopyRecord) {
      yield* writeFileStringAtomically({
        filePath: path.join(folderOf(record.environmentId), RECORD_FILE),
        contents: yield* encodeThreadCopyRecord(record),
      });
      yield* SubscriptionRef.update(records, (all) =>
        new Map(all).set(record.environmentId, record),
      );
    },
    Effect.provideContext(context),
    Effect.uninterruptible,
  );

  const removeFiles = Effect.fn("BoatThreadCopies.removeFiles")(function* (
    folder: string,
    except?: string,
  ) {
    for (const name of yield* fs.readDirectory(folder)) {
      if (name === except) continue;
      if (!name.startsWith(FILES_PREFIX) && !name.startsWith(UNFINISHED_PREFIX)) continue;
      yield* fs.remove(path.join(folder, name), { recursive: true, force: true });
    }
  });

  /** Null when the snapshot has no such file. */
  const readManifest = Effect.fn("BoatThreadCopies.readManifest")(function* (snapshotId: string) {
    const damaged = () => new ThreadCopyDamagedError({ file: "manifest" });
    let bytes = 0;
    return yield* boat
      .readSnapshotFile({
        snapshotId,
        path: `${THREAD_COPY_FOLDER_ON_VM}/${THREAD_COPY_MANIFEST}`,
      })
      .pipe(
        Stream.tap((chunk) => {
          bytes += chunk.length;
          return bytes > MAX_MANIFEST_BYTES ? Effect.fail(damaged()) : Effect.void;
        }),
        Stream.decodeText,
        Stream.mkString,
        Effect.flatMap((text) =>
          decodeThreadCopyManifest(text).pipe(
            Effect.map((manifest) => ({ text, manifest })),
            Effect.mapError(damaged),
          ),
        ),
        Effect.catchIf(
          (error) => error._tag === "BoatNotFoundError" && error.code !== "snapshot_not_found",
          () => Effect.succeed(null),
        ),
      );
  });

  /** A folder with the name of a copy holds all of it. */
  const download = Effect.fn("BoatThreadCopies.download")(function* (
    snapshotId: string,
    file: ThreadCopyManifest["files"][number],
    target: string,
    manifestText: string,
  ) {
    const folder = path.join(path.dirname(target), `${UNFINISHED_PREFIX}${yield* random.uuidV4()}`);
    const damaged = () => new ThreadCopyDamagedError({ file: "conversation" });
    if (file.bytes > MAX_CONVERSATION_BYTES) return yield* damaged();
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
      const destination = path.join(folder, file.name);
      const hash = NodeCrypto.createHash("sha256");
      let bytes = 0;
      yield* boat
        .readSnapshotFile({ snapshotId, path: `${THREAD_COPY_FOLDER_ON_VM}/${file.name}` })
        .pipe(
          Stream.tap((chunk) => {
            bytes += chunk.length;
            hash.update(chunk);
            return bytes > file.bytes ? Effect.fail(damaged()) : Effect.void;
          }),
          Stream.run(fs.sink(destination, { flag: "w", mode: 0o600 })),
        );
      if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) return yield* damaged();
      yield* fs.open(destination, { flag: "r+" }).pipe(
        Effect.flatMap((open) => open.sync),
        Effect.scoped,
      );
      yield* writeFileStringAtomically({
        filePath: path.join(folder, THREAD_COPY_MANIFEST),
        contents: manifestText,
      });
      yield* fs.remove(target, { recursive: true, force: true });
      yield* fs.rename(folder, target);
    }).pipe(
      Effect.onError(() =>
        fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore({ log: true })),
      ),
    );
  }, Effect.provideContext(context));

  /** Whether the disk of this VM has something that this server has not looked at. */
  const isDue = (record: ThreadCopyRecord | undefined, sandbox: BoatApi.BoatSandbox) =>
    BoatThreadVms.powerOf(sandbox) === "asleep" &&
    // Another VM can claim the environment of one that is gone.
    (record === undefined || record.sandboxId === sandbox.id || record.copy === null) &&
    !(
      record?.sandboxId === sandbox.id &&
      record.look !== null &&
      record.look.stoppedAt === sandbox.stoppedAt
    );

  /** Brings what the VM's disk has. Only with the lock of the environment. */
  const collect = Effect.fn("BoatThreadCopies.collect")(function* (
    environmentId: EnvironmentId,
    asked: boolean,
  ) {
    const sandbox = (yield* onBoat)?.sandboxes.get(environmentId);
    const folder = folderOf(environmentId);
    if (sandbox === undefined || foreignFolders.has(folder)) return;
    const known = yield* recordOf(environmentId);
    // The newest snapshot can be a later one than at the last look.
    const looksAgain =
      asked &&
      known?.sandboxId === sandbox.id &&
      known.look?.freshness !== "current" &&
      BoatThreadVms.powerOf(sandbox) === "asleep";
    if (!isDue(known, sandbox) && !looksAgain) return;
    const lastLook = known?.sandboxId === sandbox.id ? known.look : null;
    const { stoppedAt, stop } = sandbox;

    const settle = Effect.fnUntraced(function* (
      look: Pick<NonNullable<ThreadCopyRecord["look"]>, "snapshotId" | "result" | "freshness">,
      copy: ThreadCopyRecord["copy"] = known?.copy ?? null,
    ) {
      const record = {
        environmentId,
        sandboxId: sandbox.id,
        look: { stoppedAt, stopId: stop?.id ?? null, ...look },
      };
      // The VM can have been woken during the download.
      const now = yield* onBoat;
      if (now === null) return;
      yield* save({
        version: 1,
        ...record,
        deleted: known?.deleted ?? null,
        copy,
        seen: seenOnBoat(record, now),
      });
    });

    const snapshot = yield* boat.latestSnapshot(sandbox.id);
    if ((yield* SubscriptionRef.get(refused)) !== null) yield* SubscriptionRef.set(refused, null);
    if (snapshot === null) {
      return yield* settle({ snapshotId: null, result: "no-copy", freshness: "unknown" });
    }
    const snapshotId = snapshot.id;
    const isSameDisk = lastLook?.snapshotId === snapshotId && lastLook.stoppedAt === stoppedAt;
    if (isSameDisk && lastLook.result !== "not-readable") return;
    const found = yield* readManifest(snapshotId).pipe(
      Effect.map((read) => ({ isReadable: true, read })),
      Effect.catchIf(
        (error) => error._tag === "BoatConflictError" && NOT_READABLE_CODES.has(error.code),
        (error) =>
          Effect.logWarning("Boat gives no single files of a cloud VM's disk", {
            environmentId,
            cause: error,
          }).pipe(Effect.as({ isReadable: false, read: null })),
      ),
    );
    if (found.read === null) {
      const result = found.isReadable ? "no-copy" : "not-readable";
      return yield* settle({ snapshotId, result, freshness: "unknown" });
    }
    const { manifest, text } = found.read;
    if (manifest.failure !== null) {
      yield* Effect.logWarning("A cloud VM could not write a copy of its thread", {
        environmentId,
        failure: manifest.failure,
      });
    }
    const { thread } = manifest;
    if (thread === null || thread.id === known?.deleted?.threadId) {
      const result = thread === null && manifest.failure !== null ? "vm-failed" : "no-thread";
      return yield* settle({ snapshotId, result, freshness: "unknown" });
    }
    const conversation = manifest.files.find(({ kind }) => kind === "conversation");
    if (conversation === undefined || manifest.environmentId !== environmentId) {
      return yield* new ThreadCopyDamagedError({ file: "manifest" });
    }
    const held = known?.copy;
    // A repaired VM goes back to an older disk, and the first thread can be deleted there. What this
    // server has stays.
    if (held && (held.threadId !== thread.id || held.savedAt > manifest.writtenAt)) {
      return yield* settle({ snapshotId, result: "copied", freshness: "unknown" });
    }
    const freshness = freshnessOf({ manifest, snapshot, sandbox, lastLook });
    const look = { snapshotId, result: "copied", freshness } as const;
    if (held?.copyId === manifest.copyId) return yield* settle(look);

    const name = `${FILES_PREFIX}${manifest.copyId}`;
    yield* download(snapshotId, conversation, path.join(folder, name), text).pipe(
      Effect.retry({
        times: 1,
        while: ({ _tag }) => _tag === "ThreadCopyDamagedError" || _tag === "BoatUnavailableError",
      }),
    );
    yield* settle(look, {
      threadId: thread.id,
      title: thread.title,
      projectId: manifest.project.id,
      projectTitle: manifest.project.title,
      repository: manifest.repository,
      outcome: thread.outcome,
      needsAnswer: thread.needsAnswer,
      endedAt: thread.endedAt,
      savedAt: manifest.writtenAt,
      copyId: manifest.copyId,
      conversationFile: conversation.name,
      bytes: conversation.bytes,
    });
    yield* removeFiles(folder, name).pipe(Effect.ignore({ log: true }));
    yield* Effect.logInfo("Saved a copy of a cloud thread", {
      environmentId,
      freshness,
      bytes: conversation.bytes,
    });
  });

  const savedKey = settings.getSettings.pipe(
    Effect.map(({ boat }) => JSON.stringify(boat.apiKey)),
    Effect.orElseSucceed(() => ""),
  );
  /** Off for an hour after Boat refused this key a snapshot. */
  const mayCollect = Effect.gen(function* () {
    const last = yield* SubscriptionRef.get(refused);
    if (last === null) return true;
    if (last.key !== (yield* savedKey)) {
      yield* SubscriptionRef.set(refused, null);
      return true;
    }
    return (yield* Clock.currentTimeMillis) - last.at >= REFUSAL_AGE_MS;
  });

  /** Why it failed, or null. `stopsAll` when it would fail for the other VMs too. */
  const tryCollect = Effect.fn("BoatThreadCopies.tryCollect")(function* (
    environmentId: EnvironmentId,
    asked: boolean,
  ) {
    const key = yield* savedKey;
    const result = yield* Effect.result(
      locks.withLock(environmentId, collect(environmentId, asked)),
    );
    if (Result.isSuccess(result)) {
      pauses.delete(environmentId);
      return null;
    }
    const error = result.failure;
    const now = yield* Clock.currentTimeMillis;
    if (error._tag === "BoatKeyNotAllowedError" && error.actions.length > 0) {
      yield* Effect.logWarning(
        "The Boat API key lacks snapshot.read, so finished threads stay there",
      );
      yield* SubscriptionRef.set(refused, { key, at: now });
      return { reason: "key-not-allowed" as const, stopsAll: true };
    }
    const stoppedAt = (yield* onBoat)?.sandboxes.get(environmentId)?.stoppedAt ?? null;
    const last = pauses.get(environmentId);
    const count = last?.stoppedAt === stoppedAt ? last.count + 1 : 0;
    const until = now + Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** count);
    pauses.set(environmentId, { stoppedAt, count, until });
    yield* Effect.logWarning("Could not bring the copy of a cloud thread", {
      environmentId,
      cause: error,
    });
    return { reason: "unavailable" as const, stopsAll: stopsRound(error) };
  });

  /** Takes over what Boat's list says about the VMs of the copies. */
  const noteSeen = Effect.fn("BoatThreadCopies.noteSeen")(function* (
    now: BoatThreadVms.ThreadVmsOnBoat,
  ) {
    for (const { environmentId, copy, deleted } of (yield* SubscriptionRef.get(records)).values()) {
      const isLeftover =
        copy === null && deleted === null && !now.environmentIds.has(environmentId);
      yield* locks
        .withLock(
          environmentId,
          Effect.gen(function* () {
            const record = yield* recordOf(environmentId);
            if (record === undefined) return;
            if (isLeftover && record.copy === null) {
              yield* fs.remove(folderOf(environmentId), { recursive: true, force: true });
              yield* SubscriptionRef.update(records, (all) => {
                const rest = new Map(all);
                rest.delete(environmentId);
                return rest;
              });
              return;
            }
            const seen = seenOnBoat(record, now);
            const isSame =
              seen.freshness === record.seen.freshness &&
              seen.disk === record.seen.disk &&
              seen.diskKeptUntil === record.seen.diskKeptUntil;
            if (!isSame) yield* save({ ...record, seen });
          }),
        )
        .pipe(Effect.ignore({ log: true }));
    }
  });

  const round = Effect.fn("BoatThreadCopies.round")(function* (
    listed: BoatThreadVms.ThreadVmsOnBoat,
  ) {
    yield* noteSeen(listed);
    if (!(yield* mayCollect)) return;
    const now = yield* Clock.currentTimeMillis;
    const known = yield* SubscriptionRef.get(records);
    const due = [...listed.sandboxes].flatMap(([id, sandbox]) => {
      const environmentId = id as EnvironmentId;
      if (!isDue(known.get(environmentId), sandbox)) return [];
      const pause = pauses.get(environmentId);
      if (pause?.stoppedAt === sandbox.stoppedAt && now < pause.until) return [];
      const lostAt = Date.parse(diskKeptUntilOf(sandbox) ?? "") || Infinity;
      const isUrgent = lostAt - now < URGENT_MS;
      const stoppedAt = Date.parse(sandbox.stoppedAt ?? "") || 0;
      return [{ environmentId, rank: isUrgent ? lostAt - now - URGENT_MS : now - stoppedAt }];
    });
    const [first, ...others] = due.toSorted((a, b) => a.rank - b.rank);
    if (first === undefined) return;
    // Alone, so a key that lacks the action is refused once and not once for each VM.
    let isStopped = (yield* tryCollect(first.environmentId, false))?.stopsAll === true;
    yield* Effect.forEach(
      others,
      ({ environmentId }) =>
        Effect.suspend(() =>
          isStopped ? Effect.succeed(null) : tryCollect(environmentId, false),
        ).pipe(
          Effect.tap((failure) =>
            Effect.sync(() => {
              if (failure?.stopsAll) isStopped = true;
            }),
          ),
        ),
      { concurrency: CONCURRENT_DOWNLOADS, discard: true },
    );
  });

  const loadFolder = Effect.fn("BoatThreadCopies.loadFolder")(
    function* (folder: string) {
      const file = path.join(folder, RECORD_FILE);
      if (!(yield* fs.exists(file))) {
        yield* fs.remove(folder, { recursive: true, force: true });
        return Option.none();
      }
      const record = yield* decodeThreadCopyRecord(yield* fs.readFileString(file));
      yield* removeFiles(folder, `${FILES_PREFIX}${record.copy?.copyId}`);
      return Option.some(record);
    },
    (effect, folder) =>
      effect.pipe(
        Effect.catch((error) => {
          foreignFolders.add(folder);
          return Effect.logError("Could not read the copy of a cloud thread", {
            folder: path.basename(folder),
            error: error._tag,
          }).pipe(Effect.as(Option.none<ThreadCopyRecord>()));
        }),
      ),
  );
  const load = Effect.gen(function* () {
    const names = (yield* fs.exists(root)) ? yield* fs.readDirectory(root) : [];
    const found = yield* Effect.forEach(names, (name) => loadFolder(path.join(root, name)), {
      concurrency: 8,
    });
    yield* SubscriptionRef.set(
      records,
      new Map(
        found.flatMap(Option.toArray).map((record) => [record.environmentId, record] as const),
      ),
    );
  }).pipe(Effect.withSpan("BoatThreadCopies.load"));

  // A server that takes over waits until the old one is gone, which writes the same files.
  yield* load.pipe(
    Effect.catch((cause) =>
      Effect.logError("Could not read the copies of cloud threads", { cause }),
    ),
    Effect.ensuring(Deferred.succeed(loaded, undefined)),
    Effect.andThen(
      vms.onBoat.pipe(
        Stream.filter((listed) => listed !== null),
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.runForEach((listed) =>
          round(listed).pipe(
            Effect.catchDefect((cause) =>
              Effect.logError("The look for copies of cloud threads broke", { cause }),
            ),
          ),
        ),
      ),
    ),
    forkParked,
  );

  /** Looks at the VM's disk now if it can have something newer. Goes on when the client leaves. */
  const refresh = Effect.fn("BoatThreadCopies.refresh")(function* (environmentId: EnvironmentId) {
    if (Result.isFailure(yield* Effect.result(vms.read))) return "unavailable" as const;
    if (!(yield* mayCollect)) return "key-not-allowed" as const;
    return (yield* tryCollect(environmentId, true))?.reason ?? null;
  }, Effect.forkIn(scope));

  const fileOf = (
    record: ThreadCopyRecord | undefined,
    { environmentId, threadId }: ThreadInput,
    otherwise: MissingReason,
  ): Effect.Effect<ThreadCopyFile, ThreadCopyMissingError> => {
    const copy = record?.copy;
    if (copy?.threadId === threadId) {
      return Effect.succeed({
        copyId: copy.copyId,
        conversationPath: path.join(
          folderOf(environmentId),
          `${FILES_PREFIX}${copy.copyId}`,
          copy.conversationFile,
        ),
      });
    }
    const reason =
      record?.deleted?.threadId === threadId ? "deleted" : copy ? "other-thread" : otherwise;
    return Effect.fail(new ThreadCopyMissingError({ reason }));
  };

  /** Why there is none after a look at Boat that did not fail. */
  const reasonFor = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const sandbox = (yield* onBoat)?.sandboxes.get(environmentId);
    if (sandbox === undefined) return "vm-gone";
    const power = BoatThreadVms.powerOf(sandbox);
    if (power === "lost") return "vm-gone";
    if (power !== "asleep") return "vm-awake";
    const result = (yield* recordOf(environmentId))?.look?.result;
    return result === undefined || result === "copied" ? "no-copy" : result;
  });

  const follow: BoatThreadCopies["Service"]["follow"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { environmentId } = input;
        yield* Deferred.await(loaded);
        const record = yield* recordOf(environmentId);
        let otherwise: MissingReason = "no-copy";
        if (record?.copy) {
          yield* refresh(environmentId);
        } else if (record?.deleted?.threadId !== input.threadId) {
          const failure = yield* Effect.flatMap(refresh(environmentId), Fiber.join);
          otherwise = failure ?? (yield* reasonFor(environmentId));
        }
        return SubscriptionRef.changes(records).pipe(
          Stream.map((all) => all.get(environmentId)),
          Stream.changesWith((a, b) => a?.copy?.copyId === b?.copy?.copyId),
          Stream.mapEffect((current) => fileOf(current, input, otherwise)),
        );
      }),
    );

  const remove = Effect.fn("BoatThreadCopies.remove")(function* ({
    environmentId,
    threadId,
  }: BoatDeleteThreadCopyInput) {
    yield* Deferred.await(loaded);
    yield* Effect.gen(function* () {
      const record = yield* recordOf(environmentId);
      const now = yield* onBoat;
      const sandboxId = record?.sandboxId ?? now?.sandboxes.get(environmentId)?.id;
      // Another thread on the VM, or an environment that is none.
      if (sandboxId === undefined || (record?.copy && record.copy.threadId !== threadId)) return;
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* save({
        version: 1,
        environmentId,
        sandboxId,
        look: record?.look ?? null,
        seen: record?.seen ?? { freshness: "unknown", disk: "kept", diskKeptUntil: null },
        deleted: { threadId, at },
        copy: null,
      });
      yield* removeFiles(folderOf(environmentId));
    }).pipe(
      (effect) => locks.withLock(environmentId, effect),
      Effect.uninterruptible,
      Effect.mapError((cause) => new BoatThreadCopyError({ environmentId, cause })),
    );
  });

  return BoatThreadCopies.of({
    changes: Stream.unwrap(
      Effect.as(
        Deferred.await(loaded),
        SubscriptionRef.changes(records).pipe(
          Stream.zipLatestWith(SubscriptionRef.changes(refused), (all, refusal) => {
            const copies = listAll(all);
            return {
              copies: copies.slice(0, BOAT_LISTED_COPIES),
              copyCount: copies.length,
              copiesProblem:
                refusal === null
                  ? null
                  : { reason: "key-not-allowed" as const, actions: ["snapshot.read" as const] },
            };
          }),
          Stream.changes,
        ),
      ),
    ),
    read: Deferred.await(loaded).pipe(
      Effect.andThen(SubscriptionRef.get(records)),
      Effect.map(listAll),
    ),
    remove,
    follow,
    get: Effect.fn("BoatThreadCopies.get")(function* (input) {
      yield* Deferred.await(loaded);
      return yield* fileOf(yield* recordOf(input.environmentId), input, "no-copy");
    }),
    isVm: Effect.fn("BoatThreadCopies.isVm")(function* (environmentId, asksBoat) {
      yield* Deferred.await(loaded);
      if ((yield* recordOf(environmentId)) !== undefined) return true;
      if (asksBoat) yield* Effect.ignore(vms.read);
      return (yield* onBoat)?.environmentIds.has(environmentId) === true;
    }),
  });
});

export const layer = Layer.effect(BoatThreadCopies, make);
