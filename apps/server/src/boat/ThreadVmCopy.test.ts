import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";

import { threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { checkConversation } from "./ThreadCopyConversation.ts";
import {
  decodeThreadCopyManifest,
  THREAD_COPY_FOLDER,
  THREAD_COPY_MANIFEST,
} from "./ThreadCopyFormat.ts";
import * as ThreadVmCopy from "./ThreadVmCopy.ts";

const THREAD = ThreadId.make("thread-1");
const thread = idleThreadProjection({
  ...liveThreadShell(THREAD, { activeRunId: null }),
  title: "Fix it",
}).thread;
const REQUEST = {
  version: 1,
  requestId: "vm-1",
  environmentId: EnvironmentId.make("vm-1"),
  project: {
    id: ProjectId.make("project-1"),
    title: "App",
    repositoryUrl: "https://github.com/octocat/hello",
    ref: null,
    subdirectory: null,
    scripts: [],
  },
  author: {},
} as const;

const layerPlatform = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
const layerStores = Layer.mergeAll(
  layerDatabase,
  EventStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  OrchestrationEventStore.layer.pipe(Layer.provide(layerDatabase)),
);
const layerThreads = ThreadManagement.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-vm-copy" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    ),
  ),
  Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "thread-vm-copy-" })),
  Layer.provideMerge(layerPlatform),
);

const readDisk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join((yield* ServerConfig.ServerConfig).stateDir, THREAD_COPY_FOLDER);
  const manifestPath = path.join(folder, THREAD_COPY_MANIFEST);
  return {
    folder,
    names: yield* fs.readDirectory(folder),
    manifest: (yield* fs.exists(manifestPath))
      ? yield* decodeThreadCopyManifest(yield* fs.readFileString(manifestPath))
      : null,
  };
});

/** A disk that can be full, and that tells of each new manifest. */
const makeDisk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const manifests = yield* Queue.unbounded<void>();
  const space = { isFull: false };
  return {
    space,
    manifests,
    fileSystem: FileSystem.FileSystem.of({
      ...fs,
      open: (...input) =>
        Effect.map(fs.open(...input), (file) => {
          const writeAll: typeof file.writeAll = (data) =>
            space.isFull
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "WriteZero",
                    module: "FileSystem",
                    method: "write",
                  }),
                )
              : file.writeAll(data);
          // The file has getters, which a copy of it would lose.
          return Object.assign(Object.create(file) as typeof file, { writeAll });
        }),
      rename: (from, to) =>
        fs.rename(from, to).pipe(Effect.tap(() => Queue.offer(manifests, undefined))),
    }),
  };
});

it.layer(layerThreads)("the copy that a VM writes before it stops", (it) => {
  it.effect(
    "counts as the last one until the thread, the server or a full disk says otherwise",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const path = yield* Path.Path;
        const disk = yield* makeDisk;
        const start = ThreadVmCopy.make(REQUEST).pipe(
          Effect.provideService(FileSystem.FileSystem, disk.fileSystem),
        );
        const change = (id: string, title: string) =>
          sink.write({
            events: [
              {
                id: EventId.make(id),
                type: "thread.metadata-updated",
                threadId: THREAD,
                occurredAt: DateTime.makeUnsafe(0),
                payload: { ...thread, title },
              },
            ],
          });
        yield* sink.write({ events: [threadCreatedEvent("event:created", thread)] });

        const copy = yield* start;
        yield* Effect.gen(function* () {
          yield* copy.write;
          yield* Queue.take(disk.manifests);
          const { folder, manifest, names } = yield* readDisk;
          assert.isTrue(manifest?.isLast);
          assert.strictEqual(names.length, 2);
          yield* checkConversation({
            conversationPath: path.join(folder, manifest!.files[0]!.name),
            threadId: THREAD,
            endsEarly: false,
          });
          // Nothing asks for a check here: the event itself marks the copy.
          yield* change("event:during-the-stop", "Fix that");
          yield* Queue.take(disk.manifests);
          assert.isFalse((yield* readDisk).manifest?.isLast);
        }).pipe(Effect.scoped);

        yield* Effect.scoped(copy.write);
        const second = yield* readDisk;
        assert.isTrue(second.manifest?.isLast);
        assert.strictEqual(second.manifest?.thread?.title, "Fix that");
        // The server was cut during the stop, and starts again.
        const restarted = yield* start;
        assert.isFalse((yield* readDisk).manifest?.isLast);

        disk.space.isFull = true;
        yield* Effect.scoped(restarted.write);
        const failed = yield* readDisk;
        assert.deepStrictEqual(failed.names, []);

        disk.space.isFull = false;
        yield* Effect.scoped(restarted.write);
        disk.space.isFull = true;
        yield* restarted.wentOn;
        assert.isNull((yield* readDisk).manifest);
      }).pipe(Effect.scoped),
  );
});
