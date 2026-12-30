// Run with the extracted nightly binary. The official server and Git only listen on loopback.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes NodeHttp.createServer.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import {
  runTransferTerminal,
  type TransferAction,
} from "../packages/client-runtime/src/boat/transferTerminal.ts";
import {
  changingFile,
  checkTransferTree,
  plainFiles,
  plainRepoFiles,
  prepareTransferFixture,
  transferFixture as fixture,
  writeTransferFiles as write,
} from "../packages/client-runtime/testkit/boatTransfer.ts";
import { run, ScenarioError } from "./scenarios/shell.ts";

const host = "127.0.0.1";
const CHUNK_BYTES = 8 * 1024 * 1024;
const check = (ok: boolean, message: string) =>
  ok ? Effect.void : Effect.fail(new ScenarioError({ message }));

const serveGit = Effect.fn("checkBoat.serveGit")(function* (root: string, token: string) {
  const net = yield* Net.NetService;
  const port = yield* net.reserveLoopbackPort();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  let waiting = true;
  let pushes = 0;
  let sent = 0;
  const backend = Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(req.url, "http://localhost");
    const route = /^\/repo(\/limit)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
      url.pathname,
    );
    if (!route || req.headers.authorization !== `Bearer ${token}`)
      return HttpServerResponse.empty({ status: 404 });
    if (waiting && route[1]) {
      waiting = false;
      return HttpServerResponse.empty({ status: 404 });
    }
    if (route[2] === "git-receive-pack") pushes++;
    const input = new Uint8Array(yield* req.arrayBuffer);
    const child = yield* spawner.spawn(
      ChildProcess.make("git", ["http-backend"], {
        cwd: root,
        stdin: Stream.make(input),
        stderr: "inherit",
        env: {
          GIT_PROJECT_ROOT: root.replaceAll("\\", "/"),
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: `/${route[1] ? "limit" : "repo"}.git/${route[2]}`,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          CONTENT_LENGTH: String(input.length),
          REMOTE_USER: "check",
          REMOTE_ADDR: host,
        },
      }),
    );
    const data = Buffer.concat(yield* Stream.runCollect(child.stdout));
    const at = data.indexOf("\r\n\r\n");
    const contentType = /Content-Type: (.+)/i.exec(data.toString("ascii", 0, at))?.[1];
    if (at < 0 || !contentType) return HttpServerResponse.empty({ status: 500 });
    // Like a network, so that the script can end a download on its way.
    sent = 0;
    const chunks: Buffer[] = [];
    for (let from = at + 4; from < data.length; from += CHUNK_BYTES)
      chunks.push(data.subarray(from, from + CHUNK_BYTES));
    const body = Stream.fromIterable(chunks).pipe(
      Stream.tap((chunk) =>
        Effect.sync(() => {
          sent += chunk.length;
        }).pipe(Effect.andThen(Effect.sleep(chunk.length < CHUNK_BYTES ? 0 : "500 millis"))),
      ),
    );
    return HttpServerResponse.stream(body, { contentType });
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
  );
  yield* Layer.build(
    HttpRouter.serve(HttpRouter.add("*", "/*", backend), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(Layer.provide(NodeHttpServer.layer(NodeHttp.createServer, { host, port }))),
  );
  return { url: `http://${host}:${port}/repo`, pushes: () => pushes, sent: () => sent };
});

const start = Effect.fn("checkBoat.start")(function* (exe: string, root: string) {
  const path = yield* Path.Path;
  const net = yield* Net.NetService;
  const port = yield* net.reserveLoopbackPort();
  const env = Object.fromEntries(
    Object.entries(yield* HostProcess.Environment).filter(([key]) =>
      /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|lang|shell)$/i.test(key),
    ),
  );
  Object.assign(env, {
    HOME: root,
    USERPROFILE: root,
    GIT_CONFIG_NOSYSTEM: "1",
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
  });
  const base = ["--base-dir", path.join(root, "base")];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* spawner.spawn(
    ChildProcess.make(exe, ["serve", "--host", host, "--port", String(port), ...base], {
      env,
      extendEnv: false,
      cwd: root,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      forceKillAfter: "5 seconds",
    }),
  );
  const origin = `http://${host}:${port}`;
  const descriptor = yield* HttpClient.get(`${origin}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
    Effect.retry(Schedule.spaced("250 millis")),
    Effect.timeout("60 seconds"),
  );
  const issued = yield* run(exe, ["auth", "session", "issue", "--token-only", ...base], {
    cwd: root,
    env,
  });
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(issued.stdout.trim()),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `ws://${host}:${port}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  return { client, descriptor };
});

export const checkTransfer = Effect.fn("checkBoat.transfer")(function* ({
  binary,
}: {
  binary: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "boat-check-" });
  const repo = path.join(root, "répo with spaces");
  const folder = path.join(root, "földer");
  const vm = path.join(root, "repo.git");
  const limit = path.join(root, "limit.git");
  const git = (cwd: string, ...args: string[]) =>
    run(
      "git",
      [
        "-c",
        "user.name=Check",
        "-c",
        "user.email=check@example.com",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      { cwd },
    ).pipe(Effect.map((r) => r.stdout.trim()));
  const { client, descriptor } = yield* start(path.resolve(binary), root);
  const random = yield* SecureRandom.SecureRandom;
  const token = yield* random.uuidV4();
  const receiver = yield* serveGit(root, token);
  const remote = { url: receiver.url, token };
  let terminal = "";
  yield* Effect.addFinalizer((exit) =>
    Exit.isFailure(exit) && terminal
      ? Console.error(terminal.replaceAll(token, "[redacted]").replaceAll(root, "<temp>"))
      : Effect.void,
  );
  yield* Console.log("Official nightly", descriptor.serverVersion);
  const perform = Effect.fn("checkBoat.perform")(function* (
    cwd: string,
    action: TransferAction,
    env?: Record<string, string>,
  ) {
    terminal = "";
    const result = yield* runTransferTerminal(
      {
        open: (input) => client["terminal.open"]({ ...input, env: { ...input.env, ...env } }),
        attach: (input) =>
          client["terminal.attach"](input).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "snapshot") terminal = event.snapshot.history;
                if (event.type === "output") terminal += event.data;
                if (event.type === "error") terminal += event.message;
              }),
            ),
          ),
        write: client["terminal.write"],
        close: client["terminal.close"],
      },
      {
        threadId: "check",
        tryId: yield* random.uuidV4(),
        cwd,
        os: descriptor.platform.os,
        serverVersion: descriptor.serverVersion,
        action,
      },
    ).pipe(Effect.timeout("3 minutes"));
    yield* Console.log(action.mode, result.status === "folder" ? result.status : result);
    return result;
  });
  yield* git(root, "init", "-q", "--bare", vm);
  yield* git(vm, "config", "http.receivepack", "true");
  yield* git(root, "init", "-q", "--bare", limit);
  yield* git(root, "init", "-q", "-b", "main", repo);
  yield* prepareTransferFixture(git, repo);
  const checkout = () =>
    Effect.all([
      git(repo, "hash-object", ".git/index"),
      git(repo, "count-objects", "-v"),
      git(repo, "show-ref"),
    ]);
  const before = yield* checkout();
  const send = { ...remote, mode: "send", base: "main", includeUncommitted: true } as const;
  yield* git(limit, "fetch", "-q", repo, "HEAD:refs/t3b-limit/1");
  yield* perform(repo, send);
  const answer = () => git(vm, "cat-file", "-p", "refs/t3b/answer");
  yield* check(
    /^refused=too-large\nbytes=\d+\nmaxBytes=1$/.test(yield* answer()) && receiver.pushes() === 1,
    "Size refusal must arrive before any files",
  );
  yield* git(limit, "update-ref", "refs/t3b-limit/1000000", "refs/t3b-limit/1");
  yield* git(limit, "update-ref", "-d", "refs/t3b-limit/1");
  yield* perform(repo, send);
  yield* check((yield* answer()) === "done", "Missing send acknowledgement");
  const after = yield* checkout();
  yield* check(
    before.every((value, i) => value === after[i]),
    "The checkout changed",
  );
  const report = (yield* git(vm, "cat-file", "-p", "refs/t3b/report")).split("\n");
  yield* check(
    [
      "secret=.env",
      "secret=sub/.env/f",
      "secret=sub/.EnV.local.d/kept",
      ...fixture.submodules.map((name) => "nested=" + name),
      "secret=sub/.env.local",
      "secret=.env.prod",
      "ignored=ignored.log",
      "ignored=settings",
      "lfs=data.large",
      "nested=child/",
      "branch=main",
    ].every((line) => report.includes(line)),
    "The report did not name the files left behind",
  );
  const names = () =>
    git(vm, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "refs/t3b/head");
  const errors = yield* checkTransferTree(git, vm, "refs/t3b/head");
  yield* check(errors.length === 0, errors.join(", "));
  yield* git(vm, "update-ref", "refs/t3b/result", "refs/t3b/head");
  const branch = "t3code/cloud/check";
  const pushes = receiver.pushes();
  const taken = { ...remote, mode: "branch", name: branch, bytes: 0 } as const;
  const branchResult = yield* perform(repo, taken);
  yield* check(
    branchResult.status === "branch" &&
      branchResult.created &&
      (yield* git(repo, "rev-parse", branch)) === (yield* git(vm, "rev-parse", "refs/t3b/head")) &&
      receiver.pushes() === pushes,
    "Branch did not arrive or sent data back",
  );
  const again = yield* perform(repo, { ...taken, name: branch + "-renamed" });
  yield* check(
    again.status === "branch" && again.branch === branch && !again.created,
    "The same work made a second branch",
  );
  const size = 16 * CHUNK_BYTES;
  const large = path.join(root, "large");
  yield* git(root, "init", "-q", large);
  yield* fs.writeFile(path.join(large, "file"), yield* random.randomBytes(size));
  yield* git(large, "add", "file");
  yield* git(large, "commit", "-qm", "large");
  yield* git(vm, "fetch", "-q", large, "+HEAD:refs/t3b/result");
  const tooMuch = yield* perform(repo, { ...taken, name: branch + "-large" });
  yield* check(
    tooMuch.status === "refused" && tooMuch.reason === "checkout-behind" && receiver.sent() < size,
    "A download went on above the size that the VM told",
  );
  const whole = yield* perform(repo, { ...taken, name: branch + "-large", bytes: size });
  yield* check(
    whole.status === "branch" &&
      (yield* git(repo, "cat-file", "-s", branch + "-large:file")) === String(size),
    "Large work did not arrive",
  );
  const linked = path.join(root, "other checkout");
  yield* git(repo, "worktree", "add", "-qb", fixture.linked.branch, linked, "HEAD");
  yield* write(linked, fixture.linked.changes);
  yield* git(repo, "branch", fixture.idle, "HEAD");
  for (const base of [fixture.linked.branch, fixture.idle]) {
    yield* perform(repo, { ...send, base });
    const files = base === fixture.idle ? fixture.committed : fixture.linked.changes;
    yield* check(
      (yield* git(vm, "cat-file", "-p", "refs/t3b/head:work.txt")) === files["work.txt"].trim(),
      `Wrong checkout for ${base}`,
    );
  }
  yield* git(repo, "update-ref", "refs/remotes/origin/" + fixture.idle, fixture.idle);
  yield* git(repo, "update-ref", "refs/remotes/origin/remote-only", fixture.idle);
  for (const base of [fixture.idle, "remote-only"]) {
    yield* perform(repo, { ...send, base, canUseGitHub: true });
    yield* check(
      (yield* answer()).startsWith(`nothing\nbranch=${base}\nstayed=`),
      `Sent ${base} although GitHub has it`,
    );
  }
  const unborn = path.join(root, "unborn");
  yield* git(root, "init", "-q", "-b", "main", unborn);
  yield* write(unborn, fixture.unborn);
  yield* git(unborn, "add", "staged");
  yield* perform(unborn, { ...send, base: null, includeUncommitted: false });
  yield* check((yield* answer()) === "refused=no-commit", "Sent files without permission");
  yield* perform(unborn, { ...send, base: null });
  yield* check(
    (yield* answer()) === "done" &&
      (yield* names()) === "staged" &&
      (yield* git(vm, "rev-list", "--count", "refs/t3b/head")) === "1",
    "Wrong snapshot of a repository without a commit",
  );
  yield* git(vm, "update-ref", "refs/t3b/result", "refs/t3b/head");
  const baseCommit = yield* git(vm, "rev-parse", "refs/t3b/head");
  const wrong = yield* perform(repo, { ...taken, baseCommit });
  yield* check(
    wrong.status === "refused" && wrong.reason === "other-repository",
    "Accepted a branch in an unrelated repository",
  );
  const first = yield* perform(unborn, { ...taken, baseCommit, unbornFolder: unborn });
  yield* check(
    first.status === "branch" && (yield* git(unborn, "rev-parse", branch)) === baseCommit,
    "The first commit did not return to its original repository",
  );
  yield* git(root, "init", "-q", folder);
  yield* git(folder, "commit", "--allow-empty", "-qm", "thread history");
  yield* write(folder, { ...plainFiles, ...plainRepoFiles });
  yield* git(folder, "init", "-q", "app's files");
  yield* write(path.join(folder, "app's files"), {
    ...plainRepoFiles,
    "nëw.txt": "new",
    ".env": "secret",
  });
  const count = yield* perform(root, { mode: "count", folder });
  yield* check(
    count.status === "count" && count.files === 4 && count.bytes === 33,
    "Wrong folder count",
  );
  yield* git(vm, "update-ref", "-d", "refs/t3b/answer");
  yield* perform(root, { ...send, base: null, folder });
  const folderReport = (yield* git(vm, "cat-file", "-p", "refs/t3b/report")).split("\n");
  yield* check(
    folderReport.includes("history=.") && folderReport.includes("history=app's files/"),
    "Missing thread or nested repository history warning",
  );
  yield* check(
    (yield* answer()) === "done" &&
      (yield* names()) === ".gitattributes\napp's files/nëw.txt\nmixed.txt\nsub/notes.txt",
    "Wrong folder snapshot",
  );
  // Construct names on the VM that the runner itself might not be able to create.
  yield* git(vm, "read-tree", "refs/t3b/head");
  const content = yield* git(vm, "rev-parse", "refs/t3b/head:sub/notes.txt");
  for (const name of ["AUX.txt", "Sub/other.txt"]) {
    yield* git(
      vm,
      "-c",
      "core.protectNTFS=false",
      "-c",
      "core.ignoreCase=false",
      "update-index",
      "--add",
      "--cacheinfo",
      "100644",
      content,
      name,
    );
  }
  const tree = yield* git(vm, "write-tree");
  yield* git(
    vm,
    "update-ref",
    "refs/t3b/result",
    yield* git(vm, "commit-tree", tree, "-m", "folder"),
  );
  const sent = receiver.pushes();
  const download = {
    ...remote,
    mode: "folder",
    name: "result",
    bytes: 0,
  } as const;
  const folderResult = yield* perform(folder, download);
  const atDestination = Effect.fnUntraced(function* (actual: string, name: string) {
    const expected = yield* fs.realPath(path.join(root, name));
    return path.isAbsolute(actual) && path.relative(expected, yield* fs.realPath(actual)) === "";
  });
  yield* check(
    folderResult.status === "folder" && (yield* atDestination(folderResult.folder, "result")),
    "The result is not next to the original",
  );
  yield* check(
    (yield* fs.readFileString(path.join(root, "result", "mixed.txt"))) === plainFiles["mixed.txt"],
    "The download changed line endings",
  );
  const windows = descriptor.platform.os === "windows";
  const foldsCase = yield* fs.exists(path.join(folder, "SUB"));
  const expectedSkipped = [
    ...(windows ? ["AUX.txt"] : []),
    ...(foldsCase ? ["sub/notes.txt"] : []),
  ];
  const result = path.join(root, "result");
  yield* check(
    folderResult.status === "folder" &&
      (folderResult.skipped?.paths ?? []).join("\n") === expectedSkipped.join("\n") &&
      (yield* fs.readDirectory(result)).includes("AUX.txt") === !windows &&
      (yield* fs.exists(path.join(result, "Sub", "other.txt"))) &&
      (yield* fs.exists(path.join(result, "sub", "notes.txt"))) === !foldsCase,
    "The download lost a valid file or combined incompatible names",
  );
  yield* check(sent === receiver.pushes(), "The download sent files back");
  const duplicate = yield* perform(folder, download);
  yield* check(
    duplicate.status === "refused" && duplicate.reason === "folder-exists",
    "Reused an existing folder",
  );
  const scratch = yield* perform(
    root,
    { ...download, name: "notes", inHome: true },
    { HOME: root },
  );
  yield* check(
    scratch.status === "folder" &&
      (yield* atDestination(scratch.folder, "notes")) &&
      !(yield* fs.exists(path.join(root, "notes", ".git"))),
    "No project result went to the wrong folder",
  );
  yield* perform(root, { ...send, base: null, folder }, changingFile(folder));
  yield* check((yield* answer()) === "refused=changing", "Sent a file that kept changing");
  yield* check(
    !(yield* fs.readDirectory(root)).some(
      (name) => name.startsWith("t3b-") || name.startsWith(".t3b-partial-"),
    ),
    "Temporary files remained",
  );
  yield* Console.log("Transfer passed");
}, Effect.scoped);

const command = Command.make(
  "check-boat-transfer",
  { binary: Argument.String("binary") },
  checkTransfer,
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer, Net.layer]),
    NodeRuntime.runMain,
  );
}
