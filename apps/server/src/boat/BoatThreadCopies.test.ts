// oxlint-disable-next-line effecttsgo/node-builtin-import -- What a VM writes in its manifest.
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import { encodeThreadCopyManifest, THREAD_COPY_FOLDER_ON_VM } from "./ThreadCopyFormat.ts";
import { freshnessOf } from "./ThreadCopyRecord.ts";

const WRITTEN_AT = "2026-12-01T10:00:00.000Z";
const STOPPED_AT = "2026-12-01T10:00:30.000Z";
const THREAD = ThreadId.make("thread-1");
const ENVIRONMENT = EnvironmentId.make("vm-1");
const INPUT = { environmentId: ENVIRONMENT, threadId: THREAD };
const isCurrent = ({ freshness }: BoatThreadCopy) => freshness === "current";

const stoppedVm = (environmentId: string, stoppedAt = STOPPED_AT): BoatApi.BoatSandbox => ({
  id: `box-${environmentId}`,
  name: null,
  state: "archived",
  labels: {},
  url: null,
  archiveAfter: null,
  stoppedAt,
  dataExpiredAt: null,
  error: null,
  stop: { id: `stop-${stoppedAt}`, status: "completed" },
  access: "owner",
  environment: "base",
  variables: null,
});

const wakesOrChanges = Effect.die("Nothing here may wake or change a VM.");

/** Boat with stopped VMs, and a server that can restart over its files. */
const makeWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-copies-" });
  const onBoat = yield* SubscriptionRef.make<BoatThreadVms.ThreadVmsOnBoat | null>(null);
  const files = new Map<string, Uint8Array>();
  const reads = new Array<string>();
  const world = {
    /** The calls for a snapshot, by what they asked for. */
    reads,
    /** Changes the answer to a file's read. */
    answer: (bytes: Uint8Array): Stream.Stream<Uint8Array, BoatApi.BoatApiError> =>
      Stream.make(bytes),
    isRefused: false,
  };
  /** The VM of an environment wrote a copy and stopped. */
  const stop = Effect.fnUntraced(function* (
    environmentId: string,
    text: string,
    at: { readonly writtenAt: string; readonly stoppedAt: string } = {
      writtenAt: WRITTEN_AT,
      stoppedAt: STOPPED_AT,
    },
  ) {
    const conversation = new TextEncoder().encode(`${text}\n`);
    const manifest = yield* encodeThreadCopyManifest({
      format: 1,
      copyId: NodeCrypto.randomUUID(),
      writtenAt: at.writtenAt,
      isLast: true,
      failure: null,
      t3Version: "1.0.0",
      environmentId: EnvironmentId.make(environmentId),
      project: { id: ProjectId.make("project-1"), title: "App" },
      repository: "someone/app",
      thread: {
        id: THREAD,
        title: "Fix it",
        outcome: "completed",
        needsAnswer: false,
        endedAt: at.writtenAt,
        sequence: 1,
      },
      files: [
        {
          kind: "conversation",
          name: "conversation.ndjson",
          bytes: conversation.length,
          sha256: NodeCrypto.hash("sha256", conversation, "hex"),
        },
      ],
      missing: [],
    });
    const folder = `snapshot-of-box-${environmentId}-${at.stoppedAt}/${THREAD_COPY_FOLDER_ON_VM}`;
    files.set(`${folder}/manifest.json`, new TextEncoder().encode(manifest));
    files.set(`${folder}/conversation.ndjson`, conversation);
    yield* SubscriptionRef.update(onBoat, (known) => {
      const sandboxes = new Map(known?.sandboxes);
      sandboxes.set(environmentId, stoppedVm(environmentId, at.stoppedAt));
      return { at: 0, environmentIds: new Set(sandboxes.keys()), sandboxes };
    });
  });

  const boat = BoatApi.BoatApi.of({
    limits: () => wakesOrChanges,
    createSandbox: () => wakesOrChanges,
    stopSandbox: () => wakesOrChanges,
    deleteSandbox: () => wakesOrChanges,
    listSandboxes: () => wakesOrChanges,
    getSandbox: () => wakesOrChanges,
    forkSandbox: () => wakesOrChanges,
    updateSandbox: () => wakesOrChanges,
    resumeSandbox: () => wakesOrChanges,
    runCommand: () => wakesOrChanges,
    latestSnapshot: (sandboxId) =>
      Effect.suspend(() => {
        world.reads.push(`latest ${sandboxId}`);
        if (world.isRefused) {
          return Effect.fail(
            new BoatApi.BoatKeyNotAllowedError({
              operation: "latestSnapshot",
              code: "api_key_action_forbidden",
              actions: ["snapshot.read"],
            }),
          );
        }
        return Effect.map(SubscriptionRef.get(onBoat), (known) => {
          const vm = [...known!.sandboxes.values()].find(({ id }) => id === sandboxId)!;
          return { id: `snapshot-of-${sandboxId}-${vm.stoppedAt}`, createdAt: WRITTEN_AT };
        });
      }),
    readSnapshotFile: ({ snapshotId, path }) =>
      Stream.suspend(() => {
        const name = path.split("/").at(-1)!;
        world.reads.push(name);
        const bytes = files.get(`${snapshotId}/${path}`)!;
        return name === "manifest.json" ? Stream.make(bytes) : world.answer(bytes);
      }),
  });
  const vms = BoatThreadVms.BoatThreadVms.of({
    changes: Stream.never,
    onBoat: SubscriptionRef.changes(onBoat),
    read: Effect.succeed([]),
    wake: () => wakesOrChanges,
    start: () => wakesOrChanges,
    pair: () => wakesOrChanges,
    ready: () => wakesOrChanges,
    signIn: () => wakesOrChanges,
  });
  const layerServer = BoatThreadCopies.layer.pipe(
    Layer.provide(Layer.succeed(BoatApi.BoatApi, boat)),
    Layer.provide(Layer.succeed(BoatThreadVms.BoatThreadVms, vms)),
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer)),
  );
  return { world, stop, layerServer };
});

const awaitCopy = (matches: (copy: BoatThreadCopy) => boolean) =>
  BoatThreadCopies.BoatThreadCopies.use(({ changes }) =>
    changes.pipe(
      Stream.filter(({ copies }) => copies.some(matches)),
      Stream.runHead,
    ),
  );
const readText = Effect.gen(function* () {
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readFileString((yield* copies.get(INPUT)).conversationPath)).trim();
});

it("calls a copy current only when nothing says that the VM ran on", () => {
  const vm = stoppedVm("vm-1");
  const proven = {
    manifest: { isLast: true, writtenAt: WRITTEN_AT },
    snapshot: { id: "snapshot-1", createdAt: STOPPED_AT },
    sandbox: vm,
    lastLook: null,
  };
  const earlierLook = {
    stoppedAt: "2026-12-01T09:00:00.000Z",
    stopId: "stop-0",
    snapshotId: "snapshot-1",
    result: "copied" as const,
    freshness: "current" as const,
  };
  assert.deepStrictEqual(
    {
      proven: freshnessOf(proven),
      vmWentOn: freshnessOf({ ...proven, manifest: { ...proven.manifest, isLast: false } }),
      stoppedHoursLater: freshnessOf({
        ...proven,
        sandbox: { ...vm, stoppedAt: "2026-12-01T12:00:00.000Z" },
      }),
      diskNotSaved: freshnessOf({
        ...proven,
        sandbox: { ...vm, stop: { id: "stop-1", status: "completed", forced: true } },
      }),
      stoppedAfterWake: freshnessOf({
        ...proven,
        sandbox: { ...vm, stop: { id: "stop-1", status: "superseded" } },
      }),
      diskOfTheStopBefore: freshnessOf({ ...proven, lastLook: earlierLook }),
    },
    {
      proven: "current",
      vmWentOn: "older",
      stoppedHoursLater: "older",
      diskNotSaved: "unknown",
      stoppedAfterWake: "unknown",
      diskOfTheStopBefore: "unknown",
    },
  );
});

it.layer(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer))("BoatThreadCopies", (it) => {
  it.effect("keeps the copy it has when a newer one arrives cut", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "first");
        yield* awaitCopy(isCurrent);
        world.answer = (bytes) => Stream.make(bytes.slice(0, 3));
        yield* stop("vm-1", "second", {
          writtenAt: "2026-12-02T10:00:00.000Z",
          stoppedAt: "2026-12-02T10:00:30.000Z",
        });
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        yield* awaitCopy(({ freshness }) => freshness === "unknown");
        // Waits for the look that the list began, and begins one more.
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        assert.strictEqual(yield* readText, "first");

        world.answer = (bytes) => Stream.make(bytes);
        yield* copies.follow(INPUT).pipe(Stream.take(2), Stream.runDrain);
        assert.strictEqual(yield* readText, "second");
        assert.isTrue((yield* copies.read).every(isCurrent));
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("downloads a copy once for several clients, also when the first one leaves", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const started = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        world.answer = (bytes) =>
          Stream.fromEffect(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(goOn)),
              Effect.as(bytes),
            ),
          );
        yield* stop("vm-1", "text");
        const open = copies.follow(INPUT).pipe(Stream.runHead, Effect.forkScoped);
        const first = yield* open;
        const second = yield* open;
        yield* Deferred.await(started);
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(goOn, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(second)));
        assert.strictEqual(yield* readText, "text");
      }).pipe(Effect.provide(layerServer), Effect.scoped);
      assert.deepStrictEqual(world.reads, [
        "latest box-vm-1",
        "manifest.json",
        "conversation.ndjson",
      ]);
    }),
  );

  it.effect("downloads nothing twice after a restart, and never a deleted thread", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        yield* stop("vm-1", "deleted");
        yield* awaitCopy(isCurrent);
        yield* (yield* BoatThreadCopies.BoatThreadCopies).remove(INPUT);
        yield* stop("vm-2", "kept");
        yield* awaitCopy(isCurrent);
      }).pipe(Effect.provide(layerServer));
      world.reads.length = 0;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        yield* stop("vm-3", "new");
        yield* awaitCopy(({ environmentId }) => environmentId === "vm-3");
        assert.deepStrictEqual(world.reads, [
          "latest box-vm-3",
          "manifest.json",
          "conversation.ndjson",
        ]);
        // Its VM ran on. As the newest one it is looked at before the other.
        yield* stop("vm-1", "deleted", {
          writtenAt: "2026-12-02T10:00:00.000Z",
          stoppedAt: "2026-12-02T10:00:30.000Z",
        });
        yield* stop("vm-4", "new");
        yield* awaitCopy(({ environmentId }) => environmentId === "vm-4");
        const ids = (yield* copies.read).map(({ environmentId }) => environmentId);
        assert.deepStrictEqual(ids.toSorted(), ["vm-2", "vm-3", "vm-4"]);
        const deleted = yield* copies.follow(INPUT).pipe(Stream.runHead, Effect.flip);
        assert.strictEqual(deleted.reason, "deleted");
      }).pipe(Effect.provide(layerServer));
    }),
  );

  it.effect("asks once with a key that lacks the action, until the key changes", () =>
    Effect.gen(function* () {
      const { layerServer, stop, world } = yield* makeWorld;
      yield* Effect.gen(function* () {
        const copies = yield* BoatThreadCopies.BoatThreadCopies;
        const settings = yield* ServerSettings.ServerSettingsService;
        world.isRefused = true;
        for (const name of ["vm-1", "vm-2", "vm-3"]) yield* stop(name, name);
        const problem = yield* copies.changes.pipe(
          Stream.map(({ copiesProblem }) => copiesProblem),
          Stream.filter((found) => found !== null),
          Stream.runHead,
        );
        assert.deepStrictEqual(Option.getOrNull(problem), {
          reason: "key-not-allowed",
          actions: ["snapshot.read"],
        });
        const refused = yield* copies.follow(INPUT).pipe(Stream.runHead, Effect.flip);
        assert.strictEqual(refused.reason, "key-not-allowed");
        assert.strictEqual(world.reads.length, 1);

        world.isRefused = false;
        yield* settings.updateSettings({ boat: { apiKey: "another-key" } });
        yield* copies.follow(INPUT).pipe(Stream.runHead);
        const { copiesProblem } = Option.getOrThrow(yield* Stream.runHead(copies.changes));
        assert.isNull(copiesProblem);
      }).pipe(Effect.provide(layerServer));
    }),
  );
});
