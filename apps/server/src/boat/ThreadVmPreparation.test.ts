import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  decodeThreadVmRecord,
  encodeThreadVmRecord,
  THREAD_VM_RECORD_FILE,
} from "./ThreadVmRecord.ts";
import * as ThreadVmPreparation from "./ThreadVmPreparation.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";

const projectId = ProjectId.make("cloud-project");
const request: ThreadVmRequest = {
  version: 1,
  requestId: "request-1",
  environmentId: EnvironmentId.make("thread-vm"),
  project: {
    id: projectId,
    title: "Cloud project",
    repositoryUrl: "https://github.com/octocat/hello",
    ref: "feature/start",
    subdirectory: "apps/web",
    scripts: [],
  },
};

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** Real Git, except that a clone of the request's URL reads the repository in `<home>/origin`. */
const layerGit = Layer.effect(
  GitVcsDriver.GitVcsDriver,
  Effect.gen(function* () {
    const base = yield* GitVcsDriver.GitVcsDriver;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    return GitVcsDriver.GitVcsDriver.of({
      ...base,
      execute: (input) =>
        base.execute({
          ...input,
          env: {
            ...input.env,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `url.${baseDir}/origin.insteadOf`,
            GIT_CONFIG_VALUE_0: request.project.repositoryUrl,
          },
        }),
    });
  }),
).pipe(Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))));

const layerTest = Layer.mergeAll(
  RuntimeLayer.layerProjectService,
  SourceControlRepositoryService.layer.pipe(
    Layer.provide(
      Layer.effect(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.makeWithProviders([]),
      ),
    ),
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provide(TestSourceControlHost.layer()),
  ),
).pipe(
  Layer.provideMerge(layerGit),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(ProjectFaviconResolver.layer),
  Layer.provideMerge(T3ProjectFileLoader.layer),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "thread-vm-clone-" })),
  Layer.provideMerge(layerNode),
);

const setUp = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const origin = path.join(baseDir, "origin");
  const run = (...args: ReadonlyArray<string>) =>
    git.execute({ operation: "test", cwd: origin, args });
  yield* fileSystem.makeDirectory(path.join(origin, "apps/web"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(origin, "apps/web/index.txt"), "hello\n");
  yield* run("init", "--quiet", "--initial-branch", "main");
  yield* run("add", ".");
  yield* run("-c", "user.name=t", "-c", "user.email=t@t.test", "commit", "--quiet", "-m", "first");
  yield* run("branch", "feature/start");
  const recordPath = path.join(stateDir, THREAD_VM_RECORD_FILE);
  const projectsDir = path.join(baseDir, "projects");
  return {
    checkout: path.join(projectsDir, "hello"),
    projectsDir,
    readRecord: fileSystem.readFileString(recordPath).pipe(Effect.flatMap(decodeThreadVmRecord)),
    writePhase: (phase: "cloning" | "ready") =>
      encodeThreadVmRecord({
        version: 1,
        requestId: request.requestId,
        environmentId: request.environmentId,
        phase,
        reason: null,
        projectId,
        workspacePath: null,
        hosted: true,
        publicUrl: null,
        updatedAt: "2026-12-26T00:00:00.000Z",
      }).pipe(Effect.flatMap((record) => fileSystem.writeFileString(recordPath, record))),
    start: ThreadVmPreparation.prepare(request).pipe(
      Effect.scoped,
      // No such command, so hosting fails at every start here.
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        T3_BOAT_HOST_COMMAND: path.join(baseDir, "missing-host-command"),
      }),
    ),
  };
});

it.effect("a clone that a kill cut short is started again, also while hosting fails", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projects = yield* ProjectService.ProjectService;
    const vm = yield* setUp;
    yield* fileSystem.makeDirectory(path.join(vm.projectsDir, ".hello.clone-dead/hello/.git"), {
      recursive: true,
    });
    yield* vm.writePhase("cloning");

    yield* vm.start;

    const record = yield* vm.readRecord;
    assert.equal(record.phase, "ready");
    assert.isFalse(record.hosted);
    assert.equal(record.workspacePath, path.join(vm.checkout, "apps/web"));
    assert.deepEqual(yield* fileSystem.readDirectory(vm.projectsDir), ["hello"]);
    assert.equal(yield* git.readCurrentBranch(vm.checkout), "feature/start");
    const { projects: listed } = yield* projects.snapshot;
    assert.deepEqual(
      listed.map((project) => [project.id, project.repositoryIdentity?.canonicalKey]),
      [[projectId, "github.com/octocat/hello"]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a finished checkout is kept, whether or not the record already says ready", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const vm = yield* setUp;
    yield* vm.start;
    const work = path.join(vm.checkout, "work.txt");
    yield* fileSystem.writeFileString(work, "unpushed\n");

    // Killed between the end of the clone and the last write of the record.
    yield* vm.writePhase("cloning");
    yield* vm.start;
    assert.equal((yield* vm.readRecord).phase, "ready");
    yield* vm.start;

    assert.equal((yield* vm.readRecord).phase, "ready");
    assert.equal(yield* fileSystem.readFileString(work), "unpushed\n");
    assert.lengthOf((yield* projects.snapshot).projects, 1);
  }).pipe(Effect.provide(layerTest)),
);
