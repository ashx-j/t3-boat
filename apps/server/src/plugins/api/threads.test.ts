import { assert, expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  threadCreatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeProjectsApi, makeThreadsApi } from "./threads.ts";
import { makeWorktreesApi } from "./worktrees.ts";

const decodeProjectId = Schema.decodeUnknownEffect(ProjectId);

const setup = Effect.gen(function* () {
  const facade = makeFacadeContext({
    pluginId: PluginId.make("workbench"),
    activation: makePluginActivation(yield* PubSub.sliding<PluginPublication>(1)),
    context: yield* Effect.context<never>(),
  });
  const services = {
    crypto: yield* SecureRandom.SecureRandom,
    eventSink: yield* EventSink.EventSinkV2,
    ids: yield* IdAllocator.IdAllocatorV2,
    threadCommands: yield* ThreadCommandExecutor.ThreadCommandExecutor,
    threads: yield* ThreadManagementService.ThreadManagementService,
    launches: yield* ThreadLaunchService.ThreadLaunchService,
    projects: yield* ProjectStore.ProjectStoreV2,
    projectService: yield* ProjectService.ProjectService,
    providers: yield* ProviderRegistry.ProviderRegistry,
    serverSettings: yield* ServerSettings.ServerSettingsService,
    git: yield* GitVcsDriver.GitVcsDriver,
  };
  return {
    facade,
    services,
    threads: makeThreadsApi(facade, services, "Workbench"),
    projects: makeProjectsApi(facade, services),
    worktrees: makeWorktreesApi(facade, services),
  };
});

const layer = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "plugin-threads",
  adapterRegistry: ProviderAdapterRegistry.layerSingle(
    McpToolkitSupport.makeScriptedProviderAdapter({
      ...TEST_MODEL_SELECTION,
      driver: TEST_PROVIDER_DRIVER,
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    }),
  ),
}).pipe(Layer.merge(ThreadCommandExecutor.layer));

it.effect("refuses missing and deleted threads and invalid launches before dispatch", () =>
  Effect.gen(function* () {
    const { facade, services, projects, worktrees } = yield* setup;
    const deleted = ThreadId.make("thread:deleted");
    const threads = makeThreadsApi(
      facade,
      {
        ...services,
        threads: {
          ...services.threads,
          getThreadShell: (id) =>
            Effect.succeed(
              id === deleted ? { ...liveThreadShell(id), deletedAt: DateTime.makeUnsafe(0) } : null,
            ),
        },
      },
      "Workbench",
    );
    const projectId = "project:missing";
    yield* Effect.promise(async () => {
      for (const id of ["thread:missing", deleted]) {
        const error = { code: "PluginThreadNotFoundError", pluginId: "workbench" };
        await expect(threads.read(id)).rejects.toMatchObject(error);
        await expect(threads.archive(id)).rejects.toMatchObject(error);
      }
      await expect(threads.create({ projectId, title: "  " })).rejects.toMatchObject({
        code: "SchemaError",
      });
      await expect(
        threads.create({ projectId, title: "Test", workspace: { type: "worktree", baseRef: " " } }),
      ).rejects.toMatchObject({ code: "SchemaError" });
      await expect(threads.create({ projectId, title: "Test" })).rejects.toMatchObject({
        code: "PluginProjectNotFoundError",
      });
      await expect(worktrees.list(projectId)).rejects.toMatchObject({
        code: "PluginProjectNotFoundError",
      });
      expect(await projects.read(projectId)).toBeUndefined();
      expect(await threads.list()).toEqual([]);
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("uses project defaults for launches and returns archived shells separately", () =>
  Effect.gen(function* () {
    const { facade, threads, projects, services } = yield* setup;
    const workspaceRoot = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const project = yield* Effect.promise(() =>
      projects.create({ title: "Workbench", workspaceRoot }),
    );
    const projectId = yield* decodeProjectId(project.id);
    yield* Effect.promise(async () => {
      await expect(threads.create({ projectId, title: "No model" })).rejects.toMatchObject({
        code: "PluginThreadModelMissingError",
      });
      await projects.update(projectId, {
        pinned: true,
        defaultModelSelection: TEST_MODEL_SELECTION,
      });
      expect(await projects.read(projectId)).toMatchObject({ pinnedAt: expect.any(String) });
      expect(await projects.list()).toMatchObject([{ id: projectId }]);
      const { threadId } = await threads.create({ projectId, title: "Follow-up" });
      await threads.rename(threadId, "Renamed");
      await expect(threads.rename(threadId, "  ")).rejects.toMatchObject({ code: "SchemaError" });
      await threads.snooze(
        threadId,
        DateTime.toDateUtc(DateTime.makeUnsafe("2035-01-01T00:00:00.000Z")),
      );
      expect(await threads.read(threadId)).toMatchObject({
        title: "Renamed",
        modelSelection: TEST_MODEL_SELECTION,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "server",
        snoozedUntil: "2035-01-01T00:00:00.000Z",
      });
      await threads.unsnooze(threadId);
      await threads.archive(threadId);
      expect(await threads.list({ projectId })).toEqual([]);
      expect(await threads.list({ projectId, archived: true })).toMatchObject([{ id: threadId }]);
      await threads.unarchive(threadId);
      await threads.settle(threadId);
      await threads.unsettle(threadId);
      // A deletion already queued ahead of the notification wins the thread lock.
      const queued = makeThreadsApi(
        facade,
        {
          ...services,
          threadCommands: {
            ...services.threadCommands,
            withLock: (id, effect) =>
              Effect.promise(() => threads.delete(id)).pipe(
                Effect.andThen(services.threadCommands.withLock(id, effect)),
              ),
          },
        },
        "Workbench",
      );
      await expect(queued.notify({ threadId, summary: "Too late" })).rejects.toMatchObject({
        code: "PluginThreadNotFoundError",
      });
      await expect(threads.read(threadId)).rejects.toMatchObject({
        code: "PluginThreadNotFoundError",
      });
    });
    const { threadId } = yield* Effect.promise(() =>
      threads.create({ projectId, title: "Deploy", message: "Check the deploy." }),
    );
    yield* Effect.promise(async () => {
      await threads.settle(threadId);
      expect(await threads.read(threadId)).toMatchObject({ settledAt: null });
      await threads.sendMessage({ threadId, text: "Check again.", mode: "queue" });
    });
    const records = yield* services.threads.getThreadRecords(ThreadId.make(threadId), ["messages"]);
    expect(records.messages).toMatchObject([
      { text: "Check the deploy.", createdBy: "agent" },
      { text: "Check again.", createdBy: "agent", creationSource: "server" },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "puts a bounded note on the last finished run without sending a message or starting a run",
  () =>
    Effect.gen(function* () {
      const { threads, services } = yield* setup;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:notes");
      const finished = makeRun(threadId, RunId.make("run:finished"), now);
      const active = makeRun(threadId, RunId.make("run:active"), now, {
        ordinal: 2,
        status: "running",
      });
      yield* services.eventSink.write({
        events: [
          threadCreatedEvent("event:thread", makeThread(threadId, now)),
          runEvent("event:finished", "run.created", finished),
          runEvent("event:active", "run.created", active),
        ],
      });
      yield* Effect.promise(() =>
        threads.notify({
          threadId,
          summary: "x".repeat(220),
          detail: "y".repeat(20_001),
        }),
      );
      const records = yield* services.threads.getThreadRecords(threadId, [
        "runs",
        "turnItems",
        "messages",
      ]);
      expect(records.turnItems).toMatchObject([
        {
          type: "notification",
          source: { kind: "system" },
          outcome: "updated",
          runId: finished.id,
          summary: `Workbench: ${"x".repeat(200)}`,
          detail: "y".repeat(20_000),
        },
      ]);
      assert.lengthOf(records.runs, 2);
      assert.isEmpty(records.messages);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "lists the main checkout first, retains detached checkouts and omits missing folders",
  () =>
    Effect.gen(function* () {
      const { projects, worktrees, services } = yield* setup;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* checkpointWorkspace("plugin-worktrees"));
      const project = yield* Effect.promise(() =>
        projects.create({ title: "Workbench", workspaceRoot: cwd }),
      );
      const projectId = yield* decodeProjectId(project.id);
      const detached = path.join(cwd, "detached");
      const missing = path.join(cwd, "missing");
      for (const folder of [detached, missing]) {
        yield* services.git.execute({
          operation: "test",
          cwd,
          args: ["worktree", "add", "--detach", folder],
        });
      }
      yield* fs.remove(missing, { recursive: true });
      expect(yield* Effect.promise(() => worktrees.list(projectId))).toEqual([
        { path: cwd, branch: expect.any(String) },
        { path: detached, branch: null },
      ]);
    }).pipe(Effect.provide(layer)),
);
