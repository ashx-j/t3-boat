import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BoatThreadVmError,
  type BoatThreadSend,
  type BoatThreadSendError,
} from "@t3tools/contracts/boat";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";

const ENVIRONMENT = EnvironmentId.make("cloud-1");
const THREAD = ThreadId.make("thread-1");
const NOTES: ChatAttachment = {
  type: "file",
  id: ChatAttachmentId.make("thread-1-00000000-0000-4000-8000-000000000001-txt"),
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
};
const input = (text = "Read the notes") => ({
  environmentId: ENVIRONMENT,
  projectId: ProjectId.make("project-1"),
  ref: null,
  launch: {
    commandId: CommandId.make("command-1"),
    threadId: THREAD,
    title: "Notes",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-1" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: { type: "worktree" as const },
    initialMessage: { messageId: MessageId.make("message-1"), text, attachments: [NOTES] },
  },
});

type Outcome = Effect.Effect<never, BoatThreadVmError>;
const templateMissing = Effect.fail(
  new BoatThreadVmError({ failure: { reason: "template-missing" } }),
);

/** VMs that never take a message. A new `server` on the same disk is a restarted one. */
const fakeVms = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<"start" | "sign in">();
  const server = (outcome: Outcome) =>
    BoatThreadSends.layer.pipe(
      Layer.provide(
        Layer.succeed(BoatThreadVms.BoatThreadVms, {
          changes: Stream.make([]).pipe(Stream.concat(Stream.never)),
          start: () => Effect.void,
          pair: () => Effect.never,
          ready: () => Effect.andThen(Queue.offer(calls, "start"), outcome),
          signIn: () => Effect.andThen(Queue.offer(calls, "sign in"), outcome),
        }),
      ),
    );
  return { calls, server };
});

const awaitSend = (phase: BoatThreadSend["state"]["phase"]) =>
  BoatThreadSends.BoatThreadSends.use(({ changes }) =>
    changes.pipe(
      Stream.map(({ sends }) => sends[0]),
      Stream.filter((send) => send?.state.phase === phase),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  );

const reasonOf = <A, R>(effect: Effect.Effect<A, BoatThreadSendError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ failure }) => failure.reason),
  );

const saveNotes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  const file = resolveAttachmentPath({ attachmentsDir, attachment: NOTES })!;
  yield* fs.writeFileString(file, "notes");
  return file;
});

const folder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join((yield* ServerConfig.ServerConfig).stateDir, "boat-sends");
  const [name] = yield* fs.readDirectory(root);
  return path.join(root, name!);
});

const layerServerDisk = Layer.fresh(
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-boat-thread-sends-" }),
    ProviderRegistry.layerEmpty,
    FetchHttpClient.layer,
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer)),
);

it.effect("keeps an accepted message and its files through a restart, a failure and a repeat", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const notes = yield* saveNotes;
    const { calls, server } = yield* fakeVms;

    yield* BoatThreadSends.BoatThreadSends.use(({ send }) => send(input())).pipe(
      Effect.andThen(Queue.take(calls)),
      Effect.provide(server(Effect.never)),
    );
    yield* fs.remove(notes);

    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      const first = yield* sends.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      assert.deepStrictEqual(
        first.sends.map(({ threadId }) => threadId),
        [THREAD],
      );
      assert.strictEqual(yield* Queue.take(calls), "start");
      yield* sends.send(input());
      assert.strictEqual(yield* reasonOf(sends.send(input("Something else"))), "other-send");

      yield* awaitSend("failed");
      yield* sends.retry({ environmentId: ENVIRONMENT });
      assert.strictEqual(yield* Queue.take(calls), "start");
      yield* awaitSend("failed");
      assert.strictEqual(
        yield* fs.readFileString(path.join(yield* folder, "attachments/0")),
        "notes",
      );
      const { message } = yield* sends.discard({ environmentId: ENVIRONMENT });
      assert.deepStrictEqual(message, input().launch.initialMessage);
    }).pipe(Effect.provide(server(templateMissing)));
  }).pipe(Effect.provide(layerServerDisk)),
);

it.effect("starts no other VM for a message that a VM may already have", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* saveNotes;
    const { calls, server } = yield* fakeVms;
    yield* BoatThreadSends.BoatThreadSends.use(({ send }) => send(input())).pipe(
      Effect.andThen(Queue.take(calls)),
      Effect.provide(server(Effect.never)),
    );
    const file = path.join(yield* folder, "send.json");
    const record = yield* fs.readFileString(file);
    yield* fs.writeFileString(file, record.replace('"launched":false', '"launched":true'));

    yield* Effect.gen(function* () {
      const sends = yield* BoatThreadSends.BoatThreadSends;
      yield* awaitSend("failed");
      const newEnvironmentId = EnvironmentId.make("cloud-2");
      assert.strictEqual(
        yield* reasonOf(sends.retry({ environmentId: ENVIRONMENT, newEnvironmentId })),
        "may-be-sent",
      );
      assert.deepStrictEqual(yield* Queue.clear(calls), ["sign in"]);
    }).pipe(Effect.provide(server(templateMissing)));
  }).pipe(Effect.provide(layerServerDisk)),
);
