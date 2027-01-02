import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BoatThreadBranchError } from "@t3tools/contracts/boat/threadBranch";
import type {
  OrchestrationV2RemoteCheckout,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as BoatThreadBranches from "./BoatThreadBranches.ts";
import type * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadResults from "./BoatThreadResults.ts";
import type * as BoatThreadSends from "./BoatThreadSends.ts";
import { layerCopiesWith, makeCheckouts, PROJECT } from "./checkouts.testkit.ts";
import * as CloudTaskThreads from "./CloudTaskThreads.ts";
import * as CloudTaskWork from "./CloudTaskWork.ts";
import { checkoutOf, describeWork } from "./ThreadCopyRecord.ts";
import { startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";

const PARENT = ThreadId.make("parent");
const CHILD = ThreadId.make("child");
const TASK = NodeId.make("task");
const VM = EnvironmentId.make(`cloud-${"a".repeat(64)}`);
const instanceId = ProviderInstanceId.make("codex");
const SAVED_AT = "2026-12-01T10:00:00.000Z";

type Source = Partial<
  NonNullable<Effect.Success<ReturnType<BoatThreadSends.BoatThreadSends["Service"]["sourceOf"]>>>
>;

const layerTest = ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()));

/** A parent with a finished task, whose child works in `cwd` on a VM that can sleep. */
const makeWorld = Effect.fn("makeWorld")(function* (options: {
  readonly cwd: string;
  readonly mine: string;
  readonly source?: Source;
  readonly repository?: string;
  readonly pack?: Partial<Parameters<Effect.Success<typeof ThreadWorkPack.make>>[0]>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { cwd, repository = "", source = {} } = options;
  const threads = yield* ThreadManagement.ThreadManagementService;
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-parent"),
    threadId: PARENT,
    projectId: PROJECT,
    title: "Parent",
    modelSelection: { instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const pack = yield* ThreadWorkPack.make;
  const disk = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-vm-disk-" });
  const packed = (input: { readonly folder: string | null; readonly result?: string }) =>
    pack({ cwd, threadId: CHILD, previous: null, ...options.pack, ...input });

  const vm = {
    wakes: 0,
    drops: 0,
    held: null as ThreadWorkPack.PackedWork | null,
    fails: null as BoatThreadBranchError | null,
    beforeTake: Effect.void as Effect.Effect<void>,
  };
  /** The VM stops, and this server collects its copy. */
  const sleep = Effect.gen(function* () {
    vm.held = yield* packed({ folder: disk });
  });
  const finish = Effect.fnUntraced(function* (checkout: OrchestrationV2RemoteCheckout | undefined) {
    const now = yield* DateTime.now;
    const task: OrchestrationV2Subagent = {
      id: TASK,
      threadId: PARENT,
      runId: null,
      parentNodeId: NodeId.make("root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("remote"),
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: null,
      remoteChild: {
        environmentId: VM,
        threadId: CHILD,
        label: "Cloud",
        cloud: {
          messageId: MessageId.make("message"),
          size: "default",
          isolation: "shared",
          fingerprint: "asked",
        },
      },
      ...(checkout && { remoteCheckout: checkout }),
      nativeTaskRef: null,
      prompt: "Fix it.",
      title: "Fix it",
      model: null,
      status: "completed",
      result: "Fixed.",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`task-finished:${checkout?.version}`),
          type: "subagent.updated",
          threadId: PARENT,
          occurredAt: now,
          payload: task,
        },
      ],
    });
  });
  const settle = packed({ folder: null }).pipe(
    Effect.flatMap(({ work }) => finish(checkoutOf(work))),
  );

  const takeWork = yield* BoatThreadResults.makeTakeWork;
  const root = (yield* fs.realPath(disk)) + "/served";
  const takeCopy: BoatThreadCopies.BoatThreadCopies["Service"]["takeWork"] = () =>
    Effect.gen(function* () {
      const { file, work } = vm.held ?? {};
      if (!file || !work) {
        return yield* new BoatThreadBranchError({ failure: { reason: "only-on-vm" } });
      }
      const folder = yield* fs.makeTempDirectoryScoped();
      const bundlePath = path.join(folder, "work.bundle");
      yield* fs.copyFile(path.join(disk, file.name), bundlePath);
      const { bytes: _bytes, ...stored } = file;
      const held = { sha256: stored.sha256, savedAt: SAVED_AT };
      return {
        folder,
        bundlePath,
        title: "Fix it",
        repository,
        savedAt: SAVED_AT,
        ...(work.fingerprint && { fingerprint: work.fingerprint }),
        work: describeWork({ summary: work, wanted: file, held }),
      };
    }).pipe(Effect.catchTags({ PlatformError: Effect.die }));
  const { get } = yield* CloudTaskWork.make({
    sends: {
      sourceOf: () => Effect.succeed({ environmentId: VM, projectId: PROJECT, ...source }),
    },
    copies: { takeWork: takeCopy },
    taskResults: {
      find: () => Effect.succeed({ state: "none", reason: "not-read", copy: null }),
    },
    taskThreads: {
      wait: () => Effect.fail(new CloudTaskThreads.CloudVmAway({ state: "unreachable" })),
    },
    results: {
      get: () =>
        Effect.gen(function* () {
          vm.wakes++;
          if (vm.fails) return yield* vm.fails;
          yield* fs.remove(root, { recursive: true, force: true });
          const { bytes, work } = yield* packed({ folder: disk, result: root });
          return {
            savedAt: SAVED_AT,
            endedAt: null,
            work: describeWork({ summary: work, wanted: null, held: null }),
            ticket:
              bytes === undefined
                ? null
                : {
                    tryId: "result-live",
                    token: "token",
                    bytes,
                    url: "",
                    name: "t3code/cloud/fix",
                  },
          };
        }).pipe(Effect.catchTags({ CheckoutWorkError: Effect.die, PlatformError: Effect.die })),
      drop: () => Effect.sync(() => void vm.drops++),
      take: (_input, _mayWrite, asked) =>
        vm.beforeTake.pipe(
          Effect.andThen(
            takeWork(
              options.mine,
              {
                tryId: "result-live",
                token: "token",
                bytes: 10_000_000,
                url: `file://${root}`,
                name: source.folder ? asked!.folderName! : "t3code/cloud/fix",
                ...(source.baseCommit && { baseCommit: source.baseCommit }),
              },
              source.folder ? "folder" : "branch",
              { isLocal: true, isNew: asked?.isNew === true },
            ),
          ),
        ),
    },
  }).pipe(Effect.provide(BoatThreadBranches.layer.pipe(Layer.provide(layerCopiesWith(takeCopy)))));
  const scope = {
    environmentId: EnvironmentId.make("starter"),
    requestNamespace: "test",
    thread: { threadId: PARENT, providerSessionId: "session", providerInstanceId: instanceId },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  } satisfies McpInvocationScope;
  const ask = (input: Partial<Parameters<typeof get>[1]> = {}) =>
    get(scope, { taskId: TASK, as: source.folder ? "folder" : "branch", ...input });
  return { ask, finish, get, scope, settle, sleep, vm };
});

it.effect("brings back a commit and an open edit of a file that the parent changed meanwhile", () =>
  Effect.gen(function* () {
    const { commit, git, gitHub, home, look, mine, vm: cwd, write } = yield* makeCheckouts;
    yield* git(home, "clone", "--quiet", gitHub, cwd);
    const base = yield* git(cwd, "rev-parse", "HEAD");
    yield* git(cwd, "update-ref", startRef(CHILD), base);
    // The parent's open edits came along.
    const sent = { edited: "sent\n", kept: "sent\n" };
    yield* commit(cwd, sent);
    yield* git(cwd, "update-ref", uncommittedRef(CHILD), "HEAD");
    yield* git(cwd, "reset", "--quiet", "--mixed", base);
    yield* write(cwd, { new: "unpushed\n" });
    yield* git(cwd, "add", "new");
    yield* git(cwd, "commit", "--quiet", "--message", "new");
    yield* write(cwd, { edited: "by the child\n" });
    yield* write(mine, { edited: "by the parent\n" });
    const { ask, get, scope, settle, vm } = yield* makeWorld({
      cwd,
      mine,
      source: { baseCommit: base },
      pack: { fileProject: true },
    });
    yield* settle;
    yield* git(mine, "config", "hook.spy.event", "reference-transaction");
    yield* git(mine, "config", "hook.spy.command", `touch ${home}/hook-ran #`);
    const [before, there] = [yield* look(mine), yield* look(cwd)];

    // The caller goes away during the import, which goes on.
    const [taking, mayGoOn] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
    vm.beforeTake = Deferred.succeed(taking, undefined).pipe(
      Effect.andThen(Deferred.await(mayGoOn)),
    );
    const lost = yield* Effect.forkChild(ask({ clientRequestId: "one" }));
    yield* Deferred.await(taking);
    yield* Fiber.interrupt(lost);
    yield* Deferred.succeed(mayGoOn, undefined);

    const found = yield* ask({ clientRequestId: "one" });
    assert.deepInclude(found, {
      status: "ready",
      base,
      partial: false,
      inherited: {
        count: 2,
        paths: ["edited", "kept"],
        edited: { count: 1, paths: ["edited"] },
      },
    });
    assert.deepStrictEqual(yield* ask({ clientRequestId: "one" }), found);
    assert.equal(vm.wakes, 1);
    const { branch } = found;
    assert.isString(branch);
    assert.equal(yield* git(mine, "show", `${branch}:new`), "unpushed");
    assert.equal(yield* git(mine, "show", `${branch}:edited`), "by the child");
    const { files: _files, refs, ...after } = yield* look(mine);
    assert.deepStrictEqual(after, { index: before.index, stash: "", status: before.status });
    assert.deepStrictEqual(
      refs.split("\n").filter((ref) => !before.refs.includes(ref)),
      refs.split("\n").filter((ref) => ref.endsWith(`refs/heads/${branch}`)),
    );
    assert.deepStrictEqual(yield* look(cwd), there);

    const failure = (input: Parameters<typeof ask>[0], from = scope) =>
      get(from, { taskId: TASK, as: "branch", ...input }).pipe(
        Effect.flip,
        Effect.map(({ code }) => code),
      );
    assert.equal(yield* failure({ as: "folder" }), "invalid_request");
    const thread = { ...scope.thread, threadId: CHILD };
    assert.equal(yield* failure({}, { ...scope, thread }), "thread_not_found");

    assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(`${home}/hook-ran`));
    yield* git(mine, "config", "hook.spy.enabled", "false");

    // The parent goes on in the branch, which another request must not get.
    const made = yield* git(mine, "rev-parse", branch!);
    yield* git(mine, "worktree", "add", "--quiet", `${home}/on`, branch!);
    yield* commit(`${home}/on`, { new: "by the parent\n" });
    assert.deepStrictEqual(yield* ask({ clientRequestId: "one" }), found);
    const second = yield* ask({ clientRequestId: "two" });
    assert.notEqual(second.branch, branch);
    assert.equal(yield* git(mine, "rev-parse", second.branch!), made);
    yield* git(mine, "branch", "--force", second.branch!, base);
    const again = yield* ask({ clientRequestId: "two" });
    assert.equal(again.status, "ready");
    assert.equal(yield* git(mine, "rev-parse", again.branch!), made);

    yield* write(cwd, { edited: "a later turn\n" });
    const later = yield* ask({ clientRequestId: "three" });
    assert.equal(later.status, "changed");
    assert.isUndefined(later.branch);
    assert.equal(vm.drops, 1);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("lets a sleeping VM sleep when the copy has the work of a private repository", () =>
  Effect.gen(function* () {
    const { commit, git, home, mine, vm: cwd, write } = yield* makeCheckouts;
    yield* commit(mine, { local: "GitHub has it not\n" });
    yield* git(home, "clone", "--quiet", mine, cwd);
    yield* git(cwd, "remote", "remove", "origin");
    yield* git(cwd, "update-ref", startRef(CHILD), "HEAD");
    yield* commit(cwd, { new: "unpushed\n" });
    yield* write(cwd, { edited: "open\n" });
    const { ask, settle, sleep, vm } = yield* makeWorld({
      cwd,
      mine,
      repository: "me/app",
      pack: { allowFileFallback: true },
    });
    yield* settle;
    yield* sleep;
    // The name of the branch cannot be used here, and the VM could not change that.
    yield* git(mine, "branch", "t3code/cloud/fix-it/mine");
    assert.include((yield* ask()).next, "t3code/cloud/fix-it");
    yield* git(mine, "branch", "--delete", "t3code/cloud/fix-it/mine");
    const { branch, status } = yield* ask();
    assert.equal(status, "ready");
    assert.equal(yield* git(mine, "show", `${branch}:edited`), "open");
    assert.equal(vm.wakes, 0);

    yield* write(cwd, { edited: "a later turn\n" });
    yield* sleep;
    assert.equal((yield* ask({ clientRequestId: "two" })).status, "changed");
    vm.fails = new BoatThreadBranchError({ failure: { reason: "network" } });
    assert.equal((yield* ask({ clientRequestId: "two" })).status, "unavailable");

    // That VM is gone for good, and a large file was only there.
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFile(`${cwd}/large`, new Uint8Array());
    yield* fs.truncate(`${cwd}/large`, ThreadWorkPack.MAX_WORK_BYTES / 2 + 1);
    yield* settle;
    yield* sleep;
    const rest = yield* ask({ clientRequestId: "three" });
    assert.deepInclude(rest, { status: "ready", partial: true });
    assert.deepStrictEqual(rest.omitted, [{ reason: "too-large", count: 1, paths: ["large"] }]);
    assert.equal(yield* git(mine, "show", `${rest.branch}:edited`), "a later turn");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "puts the files of a folder without history into a new folder, once for each request",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, mine, vm: cwd, write } = yield* makeCheckouts;
      yield* fs.remove(`${mine}/.git`, { recursive: true });
      yield* write(cwd, { "in/first": "1\n", ".env": "secret\n" });
      const { ask, finish, settle, sleep, vm } = yield* makeWorld({
        cwd,
        mine,
        source: { folder: "sibling" },
        pack: { plain: true },
      });
      yield* settle;
      yield* sleep;
      const made = yield* ask();
      assert.deepInclude(made, { status: "ready", base: null, partial: false });
      assert.equal(yield* fs.readFileString(`${made.folder}/in/first`), "1\n");
      assert.isFalse(yield* fs.exists(`${made.folder}/.env`));
      assert.isFalse(yield* fs.exists(`${mine}/in/first`));
      yield* write(made.folder!, { "in/first": "the parent's\n" });
      assert.deepStrictEqual(yield* ask(), made);
      assert.equal(yield* fs.readFileString(`${made.folder}/in/first`), "the parent's\n");
      const second = yield* ask({ clientRequestId: "two" });
      assert.notEqual(second.folder, made.folder);
      const folders = (yield* fs.readDirectory(home)).filter((name) => name.startsWith("t3code-"));
      assert.lengthOf(folders, 2);
      assert.equal(vm.wakes, 0);

      yield* fs.rename(made.folder!, `${home}/moved`);
      yield* write(made.folder!, { "in/first": "unrelated\n" });
      const again = yield* ask();
      assert.notEqual(again.folder, made.folder);
      assert.equal(yield* fs.readFileString(`${again.folder}/in/first`), "1\n");

      const omitted = [{ reason: "nested-repository" as const, count: 1, paths: ["lib/"] }];
      yield* finish({ version: null, base: null, omitted });
      assert.deepInclude(yield* ask({ clientRequestId: "three" }), { status: "nothing", omitted });

      // An older VM does not say what the task left.
      yield* finish(undefined);
      assert.equal((yield* ask({ clientRequestId: "three" })).status, "unavailable");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
