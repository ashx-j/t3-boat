import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOAT_SEND_TEXT_START_MAX_CHARS,
  BoatThreadSendError,
  type BoatCloudState,
  type BoatDiscardSendInput,
  type BoatDiscardSendResult,
  type BoatRetrySendInput,
  type BoatStartThreadVmInput,
  type BoatThreadSend,
  type BoatThreadSendFailure,
  type BoatThreadVm,
} from "@t3tools/contracts/boat";
import {
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts/chatAttachment";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { truncate } from "@t3tools/shared/String";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import * as ThreadDelivery from "./ThreadDelivery.ts";
import {
  decodeThreadSendRecord,
  encodeStoredLaunch,
  encodeThreadSendRecord,
  uploadOf,
  type StoredLaunch,
  type ThreadSendRecord,
} from "./ThreadSendRecord.ts";

const FOLDER = "boat-sends";
const NEW_PREFIX = "new-";
const RECORD_FILE = "send.json";
const ATTACHMENTS = "attachments";

/** How long clients still see a sent one, so one that has to pair with the VM first shows no gap. */
const LISTED_FOR_MS = Duration.toMillis(Duration.hours(1));
/** How long a repeated call is recognised. The VM recognises it too, unless somebody deleted it. */
const REMEMBERED_FOR_MS = Duration.toMillis(Duration.days(30));
/** For a VM that stops answering, or a Boat that is away. */
const KEEP_TRYING_FOR_MS = Duration.toMillis(Duration.minutes(10));
const MAX_PAUSE_SECONDS = 30;
/** The sign-in on the VM has to last for the uploads. This assumes 2 Mbit/s. */
const SIGN_IN_MINUTES = 5;
const UPLOAD_BYTES_PER_MINUTE = 15_000_000;

type SendInput = BoatStartThreadVmInput & { readonly launch: StoredLaunch };
type Payload = NonNullable<ThreadSendRecord["payload"]>;

interface Send {
  readonly record: ThreadSendRecord;
  /** The VM is ready, or this server only waits for it to wake. */
  readonly delivering: boolean;
  readonly listed: boolean;
}

/** Keeps the first message of a cloud thread on this server's disk until the thread's VM has it. */
export class BoatThreadSends extends Context.Service<
  BoatThreadSends,
  {
    /** The VMs and the sends together, so that one change on a VM reaches clients once. */
    readonly changes: Stream.Stream<Pick<BoatCloudState, "threadVms" | "sends">>;
    /**
     * Returns once everything is on disk. The rest goes on without the caller, also after a
     * restart. `changes` has the progress.
     */
    readonly send: (input: SendInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly retry: (input: BoatRetrySendInput) => Effect.Effect<void, BoatThreadSendError>;
    readonly discard: (
      input: BoatDiscardSendInput,
    ) => Effect.Effect<BoatDiscardSendResult, BoatThreadSendError>;
    /** Sends, or tries a failed send again, and waits for its end. Null means that the VM has it. */
    readonly deliver: (
      input: SendInput,
    ) => Effect.Effect<BoatThreadSendFailure | null, BoatThreadSendError>;
  }
>()("t3/boat/BoatThreadSends") {}

type PlainReason = Exclude<BoatThreadSendError["failure"], { readonly name: string }>["reason"];
const failed = (reason: PlainReason) => new BoatThreadSendError({ failure: { reason } });

/** Whether the same call can work a little later, without the user doing something. */
const isPassing = (failure: BoatThreadSendFailure) =>
  failure.reason === "no-answer" ||
  (failure.reason === "boat" &&
    ["unreachable", "unexpected-answer", "limit-reached"].includes(failure.problem.reason));

function listed(
  { record, delivering }: Send,
  threadVms: ReadonlyArray<BoatThreadVm>,
): BoatThreadSend {
  const {
    version: _version,
    fingerprint: _fingerprint,
    payload: _payload,
    state,
    ...send
  } = record;
  if (state.phase === "failed") return { ...send, state };
  if (state.phase === "sent") return { ...send, state: { phase: "sent" } };
  if (delivering) return { ...send, state: { phase: "delivering" } };
  const phase = threadVms.find((vm) => vm.environmentId === send.environmentId)?.state.phase;
  const vm = phase === "booting" || phase === "cloning" ? phase : "starting";
  return { ...send, state: { phase: "waiting", vm } };
}

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<
    HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
  >();
  const scope = yield* Scope.Scope;
  const locks = yield* KeyedLock.make<ThreadId>();
  /** One at a time, so two threads cannot take one VM. */
  const accepting = yield* Semaphore.make(1);
  const deliveries = yield* FiberMap.make<ThreadId, void, never>();
  const loaded = yield* Deferred.make<void>();
  const sends = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, Send>>(new Map());

  const root = path.join(stateDir, FOLDER);
  const hash = (text: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(text))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  const folderOf = (threadId: ThreadId) =>
    hash(threadId).pipe(Effect.map((name) => path.join(root, name)));

  const put = (threadId: ThreadId, change: (send: Send) => Send) =>
    SubscriptionRef.update(sends, (current) => {
      const send = current.get(threadId);
      return send === undefined ? current : new Map(current).set(threadId, change(send));
    });
  const drop = (threadId: ThreadId) =>
    SubscriptionRef.update(sends, (current) => {
      const next = new Map(current);
      next.delete(threadId);
      return next;
    });

  const write = Effect.fn("BoatThreadSends.write")(function* (
    folder: string,
    record: ThreadSendRecord,
  ) {
    yield* writeFileStringAtomically({
      filePath: path.join(folder, RECORD_FILE),
      contents: yield* encodeThreadSendRecord(record),
    });
  }, Effect.provide(context));

  const save = Effect.fn("BoatThreadSends.save")(function* (record: ThreadSendRecord) {
    yield* write(yield* folderOf(record.threadId), record);
    yield* put(record.threadId, (send) => ({ ...send, record }));
  }, Effect.uninterruptible);

  const remove = Effect.fn("BoatThreadSends.remove")(function* (threadId: ThreadId) {
    const folder = yield* folderOf(threadId);
    // The record goes first. A folder without one is a leftover, which the next start removes.
    yield* fs.remove(path.join(folder, RECORD_FILE), { force: true });
    yield* fs.remove(folder, { recursive: true, force: true });
    yield* drop(threadId);
  }, Effect.uninterruptible);

  const unlistLater = (threadId: ThreadId, afterMs: number) =>
    Effect.sleep(afterMs).pipe(
      Effect.andThen(put(threadId, (send) => ({ ...send, listed: false }))),
      Effect.forkIn(scope),
    );

  const markSent = Effect.fn("BoatThreadSends.markSent")(function* (record: ThreadSendRecord) {
    const { threadId } = record;
    const at = yield* Clock.currentTimeMillis;
    yield* save({ ...record, state: { phase: "sent", at }, payload: null });
    yield* unlistLater(threadId, LISTED_FOR_MS);
    yield* fs
      .remove(path.join(yield* folderOf(threadId), ATTACHMENTS), { recursive: true, force: true })
      .pipe(Effect.ignore({ log: true }));
  }, Effect.uninterruptible);

  const signIn = ({ environmentId }: ThreadSendRecord, { ref, launch }: Payload) => {
    const bytes = launch.initialMessage.attachments.reduce((sum, file) => sum + file.sizeBytes, 0);
    return vms.signIn({
      environmentId,
      ttlMinutes: SIGN_IN_MINUTES + Math.ceil(bytes / UPLOAD_BYTES_PER_MINUTE),
      branch: launch.workspaceStrategy.baseRef?.replace(/^origin\//, "") ?? ref,
    });
  };

  const current = (threadId: ThreadId) =>
    SubscriptionRef.get(sends).pipe(Effect.map((all) => all.get(threadId)?.record));

  const attempt = Effect.fn("BoatThreadSends.attempt")(function* (
    record: ThreadSendRecord,
    payload: Payload,
  ) {
    const { environmentId, projectId, threadId } = record;
    const { driver, launch, launched, ref } = payload;
    // A VM that may have the message is only woken. A start could fork a second one.
    if (!launched) yield* vms.ready({ environmentId, projectId, ref });
    yield* put(threadId, (send) => ({ ...send, delivering: true }));
    const session = yield* signIn(record, payload);
    const folder = yield* folderOf(threadId);
    yield* ThreadDelivery.deliver({
      session,
      projectId,
      launch,
      driver,
      files: launch.initialMessage.attachments.map((attachment, index) => ({
        attachment,
        read: fs.readFile(path.join(folder, ATTACHMENTS, String(index))),
      })),
      beforeLaunch: save({ ...record, payload: { ...payload, launched: true } }).pipe(
        Effect.tapError((cause) => Effect.logError("Could not save a send", { cause })),
        Effect.mapError(
          () => new ThreadDelivery.ThreadDeliveryError({ failure: { reason: "no-answer" } }),
        ),
      ),
    });
    // Before the sign-in ends, which takes another command on the VM.
    yield* markSent(record).pipe(Effect.orDie);
  }, Effect.scoped);

  const fail = Effect.fn("BoatThreadSends.fail")(function* (
    threadId: ThreadId,
    failure: BoatThreadSendFailure,
  ) {
    yield* Effect.logWarning("A cloud thread's first message was not delivered", {
      threadId,
      reason: failure.reason,
    });
    const record = yield* current(threadId);
    if (record?.payload == null) return;
    // The VM does not have the thread, so another command cannot send the message twice. The first
    // one's refusal stays on the VM, which would repeat it.
    const payload =
      failure.reason === "refused" || failure.reason === "model-unavailable"
        ? {
            ...record.payload,
            launched: false,
            launch: {
              ...record.payload.launch,
              commandId: CommandId.make(`boat-send:${yield* random.uuidV4()}`),
            },
          }
        : record.payload;
    const next = { ...record, payload, state: { phase: "failed" as const, failure } };
    yield* save(next).pipe(
      Effect.catch((cause) =>
        Effect.logError("Could not save a failed send", { cause }).pipe(
          Effect.andThen(put(threadId, (send) => ({ ...send, record: next }))),
        ),
      ),
    );
  });

  const run = Effect.fn("BoatThreadSends.run")(
    function* (threadId: ThreadId) {
      const since = yield* Clock.currentTimeMillis;
      for (let tries = 0; ; tries++) {
        const record = yield* current(threadId);
        if (record?.payload == null) return;
        const result = yield* Effect.result(attempt(record, record.payload));
        if (Result.isSuccess(result)) return;
        const { failure } = result.failure;
        const elapsed = (yield* Clock.currentTimeMillis) - since;
        if (!isPassing(failure) || elapsed > KEEP_TRYING_FOR_MS)
          return yield* fail(threadId, failure);
        yield* Effect.sleep(Duration.seconds(Math.min(2 ** tries, MAX_PAUSE_SECONDS)));
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchDefect((cause) =>
          Effect.logError("The delivery of a cloud thread's first message broke", { cause }).pipe(
            Effect.andThen(fail(threadId, { reason: "no-answer" })),
          ),
        ),
        Effect.provide(context),
      ),
  );
  const deliverInBackground = (threadId: ThreadId) =>
    FiberMap.run(deliveries, threadId, run(threadId)).pipe(Effect.asVoid);

  /** The file on this server, once a VM can take it. */
  const checkAttachment = Effect.fnUntraced(function* (attachment: ChatAttachment) {
    const { name } = attachment;
    const file = resolveAttachmentPath({ attachmentsDir, attachment });
    const size = file === null ? Option.none() : yield* fs.stat(file).pipe(Effect.option);
    if (
      file === null ||
      Option.isNone(uploadOf(attachment)) ||
      !Option.exists(size, (info) => Number(info.size) === attachment.sizeBytes)
    ) {
      return yield* new BoatThreadSendError({
        failure: { reason: "attachment-unavailable", name },
      });
    }
    // Boat's address is not a direct one, and T3 Code takes larger files only on those.
    if (attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      return yield* new BoatThreadSendError({ failure: { reason: "attachment-too-large", name } });
    }
    return file;
  });

  /** Fills a folder under another name and renames it, so a folder with a record is complete. */
  const store = Effect.fn("BoatThreadSends.store")(function* (
    record: ThreadSendRecord,
    files: ReadonlyArray<string>,
  ) {
    const folder = path.join(root, `${NEW_PREFIX}${yield* random.uuidV4()}`);
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(folder, ATTACHMENTS), { recursive: true, mode: 0o700 });
      yield* Effect.forEach(files, (file, index) =>
        Effect.gen(function* () {
          const copy = path.join(folder, ATTACHMENTS, String(index));
          yield* fs.copyFile(file, copy);
          yield* (yield* fs.open(copy, { flag: "r+" })).sync;
        }).pipe(Effect.scoped),
      );
      yield* write(folder, record);
      yield* fs.rename(folder, yield* folderOf(record.threadId));
    }).pipe(
      Effect.onError(() =>
        fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore({ log: true })),
      ),
    );
  });

  const forgetOld = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { record } of (yield* SubscriptionRef.get(sends)).values()) {
      if (record.state.phase === "sent" && now - record.state.at > REMEMBERED_FOR_MS) {
        yield* remove(record.threadId);
      }
    }
  });

  const accept = Effect.fn("BoatThreadSends.accept")(function* (input: SendInput) {
    const { environmentId, launch, projectId, ref } = input;
    const { threadId } = launch;
    const fingerprint = yield* encodeStoredLaunch(launch).pipe(
      Effect.flatMap((text) => hash([environmentId, projectId, ref ?? "", text].join("\n"))),
      Effect.mapError(() => failed("not-saved")),
    );
    yield* forgetOld.pipe(Effect.ignore({ log: true }));
    const all = yield* SubscriptionRef.get(sends);
    const known = all.get(threadId);
    if (known?.record.fingerprint === fingerprint) return;
    if (
      known !== undefined ||
      [...all.values()].some(({ record }) => record.environmentId === environmentId)
    ) {
      return yield* failed("other-send");
    }
    const { attachments, text } = launch.initialMessage;
    const files = yield* Effect.forEach(attachments, checkAttachment);
    const instanceId = launch.modelSelection?.instanceId;
    const driver =
      (yield* providers.getProviders).find((provider) => provider.instanceId === instanceId)
        ?.driver ?? null;
    const record: ThreadSendRecord = {
      version: 1,
      fingerprint,
      environmentId,
      projectId,
      threadId,
      title: launch.title,
      // `truncate` adds three dots.
      textStart: truncate(text, BOAT_SEND_TEXT_START_MAX_CHARS - 3),
      createdAt: DateTime.formatIso(yield* DateTime.now),
      modelSelection: launch.modelSelection,
      state: { phase: "pending" },
      payload: { ref, launch, driver, launched: false },
    };
    yield* store(record, files).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Could not save a cloud thread's message", { cause }),
      ),
      Effect.mapError(() => failed("not-saved")),
    );
    yield* SubscriptionRef.update(sends, (current) =>
      new Map(current).set(threadId, { record, delivering: false, listed: true }),
    );
    yield* deliverInBackground(threadId);
  });

  const send = Effect.fn("BoatThreadSends.send")(function* (input: SendInput) {
    yield* Deferred.await(loaded);
    // A client that leaves cancels its call, and must not leave half a send behind.
    yield* accepting
      .withPermit(accept(input))
      .pipe((effect) => locks.withLock(input.launch.threadId, effect), Effect.uninterruptible);
  });

  /** Runs `use` on the send of a VM, with no other change to it. */
  const withSend = Effect.fnUntraced(function* <A>(
    environmentId: EnvironmentId,
    use: (record: ThreadSendRecord, payload: Payload) => Effect.Effect<A, BoatThreadSendError>,
  ) {
    yield* Deferred.await(loaded);
    const find = SubscriptionRef.get(sends).pipe(
      Effect.map((all) =>
        [...all.values()].find(({ record }) => record.environmentId === environmentId),
      ),
      Effect.flatMap((found) =>
        found === undefined ? Effect.fail(failed("not-found")) : Effect.succeed(found.record),
      ),
    );
    const { threadId } = yield* find;
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        const record = yield* find;
        if (record.payload === null) return yield* failed("sent");
        return yield* use(record, record.payload);
      }),
    );
  });

  const retry = Effect.fn("BoatThreadSends.retry")(function* (input: BoatRetrySendInput) {
    yield* withSend(input.environmentId, (record, payload) =>
      Effect.gen(function* () {
        if (record.state.phase !== "failed") return;
        const environmentId = input.newEnvironmentId ?? record.environmentId;
        if (environmentId !== record.environmentId) {
          if (payload.launched) return yield* failed("may-be-sent");
          const all = [...(yield* SubscriptionRef.get(sends)).values()];
          if (all.some((other) => other.record.environmentId === environmentId)) {
            return yield* failed("other-send");
          }
        }
        yield* put(record.threadId, (send) => ({ ...send, delivering: payload.launched }));
        yield* save({ ...record, environmentId, state: { phase: "pending" } }).pipe(
          Effect.mapError(() => failed("not-saved")),
        );
        yield* deliverInBackground(record.threadId);
      }).pipe(Effect.uninterruptible),
    );
  });

  const discard = Effect.fn("BoatThreadSends.discard")(function* (input: BoatDiscardSendInput) {
    return yield* withSend(input.environmentId, ({ threadId }) =>
      Effect.gen(function* () {
        yield* FiberMap.remove(deliveries, threadId);
        const record = yield* current(threadId);
        const payload = record?.payload;
        if (record === undefined || payload == null) return yield* failed("sent");
        // A VM that cannot be asked does not keep the user from discarding.
        const arrived =
          payload.launched &&
          (yield* signIn(record, payload).pipe(
            Effect.flatMap((session) => ThreadDelivery.hasThread(session, threadId)),
            Effect.scoped,
            Effect.orElseSucceed(() => false),
          ));
        if (arrived) {
          yield* markSent(record).pipe(Effect.orDie);
          return yield* failed("sent");
        }
        yield* remove(threadId).pipe(Effect.mapError(() => failed("not-saved")));
        return { message: payload.launch.initialMessage };
        // It has stopped the delivery, so it has to come to an end without its caller too.
      }).pipe(Effect.uninterruptible),
    );
  });

  const deliver = Effect.fn("BoatThreadSends.deliver")(function* (input: SendInput) {
    const { environmentId, launch } = input;
    yield* send(input);
    // Does nothing for a send that runs, and one that is sent needs none.
    yield* retry({ environmentId }).pipe(Effect.ignore);
    const ended = yield* SubscriptionRef.changes(sends).pipe(
      Stream.map((all) => all.get(launch.threadId)?.record.state),
      Stream.filter((state) => state?.phase !== "pending"),
      Stream.runHead,
    );
    const state = Option.getOrUndefined(ended);
    if (state === undefined) return yield* failed("not-found");
    return state.phase === "failed" ? state.failure : null;
  });

  const load = Effect.fn("BoatThreadSends.load")(function* () {
    if (!(yield* fs.exists(root))) return;
    const now = yield* Clock.currentTimeMillis;
    const found: Array<ThreadSendRecord> = [];
    for (const name of yield* fs.readDirectory(root)) {
      const folder = path.join(root, name);
      const recordFile = path.join(folder, RECORD_FILE);
      if (name.startsWith(NEW_PREFIX) || !(yield* fs.exists(recordFile))) {
        yield* fs
          .remove(folder, { recursive: true, force: true })
          .pipe(Effect.ignore({ log: true }));
        continue;
      }
      const record = yield* fs.readFileString(recordFile).pipe(
        Effect.flatMap(decodeThreadSendRecord),
        Effect.tapError(() =>
          Effect.logError("Could not read a saved message of a cloud thread", { folder }),
        ),
        Effect.option,
      );
      if (Option.isSome(record)) found.push(record.value);
    }
    found.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const isListed = ({ state }: ThreadSendRecord) =>
      state.phase !== "sent" || now - state.at < LISTED_FOR_MS;
    yield* SubscriptionRef.set(
      sends,
      new Map(
        found.map((record) => [
          record.threadId,
          { record, delivering: record.payload?.launched ?? false, listed: isListed(record) },
        ]),
      ),
    );
    yield* forgetOld;
    for (const { state, threadId } of found) {
      if (state.phase === "pending") yield* deliverInBackground(threadId);
      if (state.phase === "sent" && now - state.at < LISTED_FOR_MS) {
        yield* unlistLater(threadId, LISTED_FOR_MS - (now - state.at));
      }
    }
  });
  // A server that takes over waits until the old one is gone, which may still deliver.
  yield* load().pipe(
    Effect.catch((cause) => Effect.logError("Could not read the saved messages", { cause })),
    Effect.ensuring(Deferred.succeed(loaded, undefined)),
    forkParked,
  );

  return BoatThreadSends.of({
    // Before the load the list lacks sends, and a client takes a missing one for a discarded one.
    changes: Stream.unwrap(
      Deferred.await(loaded).pipe(
        Effect.as(
          Stream.zipLatestWith(vms.changes, SubscriptionRef.changes(sends), (threadVms, all) => ({
            threadVms,
            sends: [...all.values()]
              .filter((send) => send.listed)
              .map((send) => listed(send, threadVms)),
          })),
        ),
      ),
    ),
    send,
    retry,
    discard,
    deliver,
  });
});

export const layer = Layer.effect(BoatThreadSends, make);
