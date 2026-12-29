// oxlint-disable effecttsgo/node-builtin-import -- abort a real upload as soon as Git opens its quarantine.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { makeCheckouts } from "./checkouts.testkit.ts";
import { takeBranch } from "./BoatThreadResults.ts";
import { startRef, uncommittedRef } from "./ThreadVmLocalWork.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Transfers from "./threadVmTransfers.ts";

const testServer = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-transfer-" }),
  ProcessRunner.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

const openRoute = Effect.gen(function* () {
  const services = yield* Layer.build(
    HttpRouter.serve(Transfers.layerRoute, { disableLogger: true, disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP");
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const folder = stateDir + "/boat-transfers";
  yield* fs.makeDirectory(folder, { recursive: true });
  const origin = `http://127.0.0.1:${address.port}/api/boat/transfers`;
  const url = origin + "/one";
  const token = "test-token";
  const hash = NodeCrypto.createHash("sha256").update(token).digest("hex");
  const authorization = "Bearer " + token;
  for (const [id, direction] of [
    ["one", "receive"],
    ["two", "serve"],
  ]) {
    yield* fs.writeFileString(
      folder + "/" + id + ".json",
      JSON.stringify({ hash, direction, maxBytes: 123456 }),
    );
  }
  assert.isTrue(yield* Transfers.isTransferring);
  const info = (remote: string, bearer: string, service = "git-receive-pack") =>
    Context.get(services, HttpClient.HttpClient)
      .get(new URL(remote).pathname + "/info/refs?service=" + service, {
        headers: { authorization: bearer },
      })
      .pipe(
        Effect.flatMap((response) => Effect.map(response.text, (text) => [response.status, text])),
      );
  const git = (...args: string[]) =>
    runner
      .run({
        command: "git",
        cwd: folder,
        args,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: "Authorization: " + authorization,
        },
      })
      .pipe(
        Effect.map(({ code, stdout, stderr }) => {
          assert.equal(code, 0, stderr);
          return stdout;
        }),
      );
  return { fs, stateDir, folder, origin, authorization, url, hash, info, git };
});

it.live("accepts only the registered direction, cleans an aborted push and closes on report", () =>
  Effect.gen(function* () {
    const { fs, folder, origin, authorization, url, info, git } = yield* openRoute;
    const missing = yield* info(origin + "/missing", authorization);
    assert.deepEqual(missing, [404, "Not Found"]);
    assert.deepEqual(yield* info(url, "Bearer wrong"), missing);
    assert.deepEqual(yield* info(url, authorization, "git-upload-pack"), missing);
    assert.deepEqual(yield* info(origin + "/two", authorization), missing);
    assert.isFalse(yield* fs.exists(folder + "/one.git"));
    assert.include(yield* git("ls-remote", url + "/limit"), "refs/t3b-limit/123456");
    assert.equal((yield* info(url, authorization))[0], 200);
    const objects = folder + "/one.git/objects";
    const leftover = objects + "/tmp_objdir-leftover";
    yield* fs.makeDirectory(leftover);
    yield* fs.copyFile(folder + "/one.json", folder + "/expired.json");
    yield* fs.makeDirectory(folder + "/expired.git");
    yield* fs.utimes(folder + "/expired.json", 0, 0);
    yield* Transfers.cleanOnStart;
    assert.isFalse(yield* fs.exists(leftover));
    assert.isFalse(yield* fs.exists(folder + "/expired.git"));
    assert.isFalse(yield* fs.exists(folder + "/expired.json"));
    yield* Effect.promise(async (signal) => {
      const changes = NodeFSP.watch(objects, { signal });
      const line = "0".repeat(40) + " " + "a".repeat(40) + " refs/t3b/head\0report-status\n";
      const upload = NodeHttp.request(url + "/git-receive-pack", {
        method: "POST",
        headers: { authorization, "content-type": "application/x-git-receive-pack-request" },
        signal,
      });
      upload.on("error", () => {});
      upload.write((line.length + 4).toString(16).padStart(4, "0") + line + "0000PACK");
      upload.write(Buffer.from([0, 0, 0, 2, 0, 0, 0, 150]));
      let opened = false;
      for await (const event of changes) {
        if (!event.filename?.startsWith("tmp_objdir-")) continue;
        if (opened) break;
        opened = true;
        upload.destroy();
      }
    });
    assert.isFalse(
      (yield* fs.readDirectory(objects)).some((name) => name.startsWith("tmp_objdir-")),
    );
    yield* git("init", "--bare", "--template=", "source.git");
    const oid = (yield* git("--git-dir=source.git", "hash-object", "-w", "one.json")).trim();
    yield* git("--git-dir=source.git", "push", url, oid + ":refs/t3b/report");
    assert.deepEqual(yield* info(url, authorization), missing);
    assert.deepEqual(yield* info(url + "/limit", authorization, "git-upload-pack"), missing);
    yield* fs.rename(folder + "/one.git", folder + "/two.git");
    yield* Transfers.cleanOnStart;
    yield* git("--git-dir=two.git", "update-ref", "refs/t3b/result", oid);
    const advertised = yield* git("ls-remote", origin + "/two");
    assert.notInclude(advertised, "refs/t3b/report");
    yield* git("init", "--bare", "--template=", "fetch.git");
    yield* git("--git-dir=fetch.git", "fetch", origin + "/two", "refs/t3b/result");
    assert.equal((yield* git("--git-dir=fetch.git", "rev-parse", "FETCH_HEAD")).trim(), oid);
  }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.live(
  "borrows older GitHub commits for full and shallow pushes without exposing clone refs",
  () =>
    Effect.gen(function* () {
      const { fs, stateDir, folder, origin, hash, git, info, authorization } = yield* openRoute;
      yield* git("init", "--template=", "-b", "main", "clone");
      const commit = (cwd: string) =>
        git(
          "-C",
          cwd,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=t@example.com",
          "commit",
          "-m",
          "change",
          "--quiet",
        );
      yield* fs.writeFile(folder + "/clone/history", NodeCrypto.randomBytes(1024 * 1024));
      yield* git("-C", "clone", "add", "history");
      yield* commit("clone");
      const base = (yield* git("-C", "clone", "rev-parse", "HEAD")).trim();
      yield* git("clone", "--no-local", "clone", "full");
      yield* git("clone", "--no-local", "--depth=1", "clone", "shallow");
      yield* fs.writeFileString(folder + "/clone/new", "newer on GitHub");
      yield* git("-C", "clone", "add", "new");
      yield* commit("clone");
      yield* fs.makeDirectory(folder + "/clone/subdirectory");
      yield* fs.writeFileString(
        stateDir + "/boat-thread-vm.json",
        JSON.stringify({
          version: 1,
          environmentId: "test",
          projectId: "project",
          phase: "ready",
          source: "github",
          workspacePath: folder + "/clone/subdirectory",
          reason: null,
          hosted: true,
          updatedAt: "",
        }),
      );
      for (const id of ["full", "shallow"]) {
        const remote = origin + "/" + id;
        yield* fs.writeFileString(
          folder + "/" + id + ".json",
          JSON.stringify({ hash, direction: "receive", maxBytes: 2000000 }),
        );
        const [, refs] = yield* info(remote, authorization);
        assert.include(String(refs), base);
        assert.notInclude(String(refs), "refs/heads/main");
        assert.deepEqual(yield* info(remote, authorization, "git-upload-pack"), [404, "Not Found"]);
        yield* fs.writeFileString(folder + "/" + id + "/local", "new at home " + id);
        yield* git("-C", id, "add", "local");
        yield* commit(id);
        yield* git("-C", id, "push", remote, "HEAD:refs/t3b/start");
        assert.isBelow(Number(yield* fs.readFileString(folder + "/" + id + ".bytes")), 4096);
        assert.isBelow(
          Number(
            yield* git(
              "--git-dir=" + id + ".git",
              "rev-list",
              "--disk-usage",
              "--objects",
              "refs/t3b/start",
              "--not",
              "--alternate-refs",
            ),
          ),
          4096,
        );
      }
      for (const id of ["full", "shallow"]) {
        const commitId = (yield* git("-C", id, "rev-parse", "HEAD")).trim();
        yield* git("-C", "clone", "fetch", "--no-tags", folder + "/" + id + ".git", commitId);
        assert.equal(yield* git("-C", "clone", "show", "FETCH_HEAD:local"), "new at home " + id);
      }
      yield* fs.remove(folder + "/clone/.git/objects", { recursive: true });
      yield* git("-C", "full", "push", origin + "/one", "HEAD:refs/t3b/start");
      assert.isAbove(Number(yield* fs.readFileString(folder + "/one.bytes")), 1024 * 1024);
      yield* fs.remove(folder + "/clone", { recursive: true });
      for (const id of ["full", "shallow"]) {
        yield* git("--git-dir=" + id + ".git", "fsck", "--connectivity-only", "refs/t3b/start");
        yield* git("--git-dir=" + id + ".git", "cat-file", "-e", "refs/t3b/start:history");
      }
    }).pipe(Effect.scoped, Effect.provide(testServer)),
);

it.live(
  "serves only the result for one fetch, counts cloud changes and never moves an existing branch",
  () =>
    Effect.gen(function* () {
      const { fs, origin, info, folder } = yield* openRoute;
      const { git, gitHub, home, mine, vm, commit, write } = yield* makeCheckouts;
      yield* git(home, "clone", "--quiet", gitHub, vm);
      const threadId = ThreadId.make("cloud");
      yield* commit(vm, { base: "unpushed" });
      yield* git(vm, "update-ref", startRef(threadId), "HEAD");
      yield* commit(vm, { edited: "mine" });
      yield* git(vm, "update-ref", uncommittedRef(threadId), "HEAD");
      yield* git(vm, "reset", "--mixed", "HEAD^");
      yield* write(vm, { cloud: "new" });
      yield* git(vm, "add", "cloud");
      yield* git(vm, "commit", "-qm", "cloud");
      yield* write(vm, { another: "file", ".env": "secret" });
      const pack = yield* ThreadWorkPack.make;
      const register = yield* Transfers.registerResult;
      const runner = yield* ProcessRunner.ProcessRunner;
      const fetch = Effect.gen(function* () {
        const { tryId, token } = yield* register((root, result) =>
          Effect.gen(function* () {
            const { work } = yield* pack({
              cwd: vm,
              threadId,
              folder: root,
              previous: null,
              result,
            });
            assert.deepInclude(work, { commits: 1, uncommittedFiles: 1, changedFiles: 2 });
          }),
        );
        const url = origin + "/" + tryId;
        const auth = "Bearer " + token;
        assert.deepEqual(yield* info(url, auth), [404, "Not Found"]);
        assert.include(String((yield* info(url, auth, "git-upload-pack"))[1]), "refs/t3b/result");
        const branch = yield* takeBranch(runner, mine, {
          url,
          tryId,
          token,
          name: "t3code/cloud/fix",
        });
        assert.deepEqual(yield* info(url, auth, "git-upload-pack"), [404, "Not Found"]);
        assert.isFalse(yield* fs.exists(folder + "/" + tryId + ".git"));
        return branch;
      });
      const first = yield* fetch;
      assert.deepInclude(first, { branch: "t3code/cloud/fix", created: true });
      assert.equal(yield* git(mine, "show", first.branch + ":edited"), "mine");
      assert.equal(yield* git(mine, "show", first.branch + ":another"), "file");
      const names = yield* git(mine, "ls-tree", "--name-only", first.branch);
      assert.notInclude(names.split("\n"), ".env");
      assert.deepInclude(yield* fetch, { branch: first.branch, created: false });
      yield* write(vm, { another: "changed" });
      assert.deepInclude(yield* fetch, { branch: first.branch + "-2", created: true });
      assert.equal(yield* git(mine, "show", first.branch + ":another"), "file");
      assert.equal(yield* git(mine, "status", "--short"), "");
      assert.equal(yield* git(mine, "branch", "--show-current"), "main");
    }).pipe(
      Effect.scoped,
      Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(makeMcpTestBaseLayer()))),
    ),
);
