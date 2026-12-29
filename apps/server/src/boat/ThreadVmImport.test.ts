import { assert, it } from "@effect/vitest";
import { AuthSessionId, CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Digest from "effect/crypto/Digest";

import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
} from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as ThreadVmImport from "./ThreadVmImport.ts";
import { startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = makeScriptedProviderAdapter({
  ...modelSelection,
  driver: ProviderDriverKind.make("codex"),
  cwd: "/project",
  capabilities: CodexProviderCapabilities,
  turns: [],
});
const base = makeMcpTestBaseLayer({
  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
  settings: { providerInstances: { [instanceId]: { driver: adapter.driver, enabled: true } } },
});
const session = AuthSessionId.make("delivery");
const request = {
  projectId: PROJECT,
  branch: "main",
  baseRef: null,
  conversation: {
    title: "Notes",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    source: {
      environmentId: EnvironmentId.make("source"),
      threadId: ThreadId.make("original"),
      handoffId: "move",
    },
    lastPosition: 12,
    messages: [
      { role: "user" as const, text: "Remember the code word.", createdAt: "2026-01-01T00:00:00Z" },
    ],
  },
};

const layer = ThreadVmImport.layer.pipe(
  Layer.provide(
    Layer.succeed(ThreadVm.ThreadVm, {
      version: 1,
      environmentId: EnvironmentId.make("cloud"),
      project: {
        id: PROJECT,
        title: "Notes",
        scripts: [],
        repositoryUrl: "https://github.com/owner/repo",
        subdirectory: null,
      },
    }),
  ),
  Layer.provide(
    Layer.fresh(ThreadImportService.layer).pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            let first = true;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => {
                if (!first) return threads.dispatch(command);
                first = false;
                return Effect.interrupt;
              },
            });
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(base),
);

it.effect(
  "retries after the thread write, confirms only its continuation and preserves a recorded refusal",
  () =>
    Effect.gen(function* () {
      const { mine, git, commit } = yield* makeCheckouts;
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const moves = yield* ThreadVmImport.ThreadVmImport;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const crypto = yield* Digest.Digest;
      const id = yield* ThreadImportService.importedThreadId(crypto, request.conversation.source);
      yield* fs.writeFileString(`${stateDir}/boat-move-session`, session);
      const refused = yield* Effect.flip(moves.importThread(request, AuthSessionId.make("other")));
      assert.include(refused.message, "delivery session");
      yield* git(mine, "update-ref", startRef(id), "HEAD");
      yield* commit(mine, { edited: "changed", added: "new" });
      yield* git(mine, "update-ref", uncommittedRef(id), "HEAD");
      yield* git(mine, "reset", "--hard", "HEAD^");

      const attempt = yield* moves.importThread(request, session).pipe(Effect.forkChild);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(attempt)));
      const before = yield* threads.getThreadRecords(id, ["messages"]);
      assert.equal(before.messages.length, 1);
      assert.isNull(before.thread.branch);
      const folder = before.thread.worktreePath!;
      assert.equal(yield* git(folder, "status", "--short"), " M edited\n?? added");
      assert.equal(yield* git(mine, "status", "--short"), "");
      for (let i = 0; i < 2; i++) {
        assert.equal(yield* moves.importThread(request, session), threadMoveMessageId(id));
      }
      const after = yield* threads.getThreadRecords(id, ["messages", "turnItems"]);
      assert.equal(after.thread.worktreePath, folder);
      assert.equal(after.messages.length, 2);
      assert.include(
        after.messages.find((message) => message.id === threadMoveMessageId(id))!.text,
        "cloud VM",
      );
      assert.equal(after.turnItems.filter((item) => item.type === "system_notice").length, 1);

      const other = { ...request.conversation.source, handoffId: "another" };
      const threadId = yield* ThreadImportService.importedThreadId(crypto, other);
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.upsert({
        threadId,
        commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 0,
        status: "rejected",
        error: "The model was refused.",
      });
      const existing = yield* git(mine, "rev-parse", uncommittedRef(id));
      yield* git(mine, "branch", "feature", existing);
      const retry = {
        ...request,
        branch: "feature",
        baseRef: "main",
        conversation: { ...request.conversation, source: other },
      };
      for (let i = 0; i < 2; i++) {
        assert.equal(
          (yield* Effect.flip(moves.importThread(retry, session))).message,
          "The model was refused.",
        );
      }
      const rejected = yield* threads.getThreadRecords(threadId, ["messages"]);
      assert.equal(rejected.messages.length, 1);
      assert.match(rejected.thread.branch!, /^cloud-/);
      assert.equal(yield* git(mine, "rev-parse", "feature"), existing);
    }).pipe(Effect.provide(layer)),
);
