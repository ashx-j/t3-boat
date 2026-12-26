// Development only: cloud threads without Boat and without a model. Serves the fake Boat with a
// template in it, and a dev server that has its key and a GitHub project. Every VM is a second T3
// server from this checkout. Usage: vp run dev:boat <new folder>. Ctrl-C stops all of it. The same
// folder goes on where it stopped; delete it when done.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import serverPackage from "../apps/server/package.json" with { type: "json" };
import { BOAT_LABEL } from "../apps/server/src/boat/boatLabels.ts";
import {
  THREAD_VM_MARKER_VARIABLE,
  THREAD_VM_REQUEST_VARIABLE,
} from "../apps/server/src/boat/ThreadVmRequest.ts";
import { serveFakeBoat } from "./dev-fake-boat.ts";
import { findFirstAvailableOffset } from "./dev-runner.ts";
import { run } from "./scenarios/shell.ts";
import { BASE_WEB_PORT, REAL_PROVIDERS, REPLAY } from "./scenarios/start-app.ts";

const KEY = "boat_fake_key";

/** Nothing reaches a paid model. start-app.ts says why Codex is a command that only fails. */
const REPLAY_ONLY_SETTINGS = {
  defaultModelSelection: REPLAY,
  providerInstances: Object.fromEntries(
    REAL_PROVIDERS.map((driver) => [
      driver,
      {
        driver,
        enabled: false,
        ...(driver === "codex" ? { config: { binaryPath: "/bin/false" } } : {}),
      },
    ]),
  ),
};

class DevBoatError extends Schema.TaggedError<DevBoatError>()("DevBoatError", {
  message: Schema.String,
}) {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const Sandbox = Schema.Struct({ id: Schema.String, state: Schema.String });
const decodeSandbox = Schema.decodeUnknownEffect(Schema.Struct({ sandbox: Sandbox }));
const decodeSandboxes = Schema.decodeUnknownEffect(
  Schema.Struct({ sandboxes: Schema.Array(Sandbox) }),
);

/** Stands in for the T3 service. Like the real one, it starts T3 only on a fork for a thread. */
const bootScript = (input: {
  readonly webUrl: string;
  readonly apiUrl: string;
  readonly idleSeconds: number;
  readonly waitingSeconds: number;
}) => `#!/bin/sh
[ -n "$${THREAD_VM_REQUEST_VARIABLE}" ] || exit 0
export T3CODE_ENVIRONMENT_MACHINE_KIND=cloud ${THREAD_VM_MARKER_VARIABLE}=1
export T3CODE_ENVIRONMENT_LABEL=Cloud T3CODE_TELEMETRY_ENABLED=false
export T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=0
# The server stops its own VM. Without this it would ask the real Boat.
export T3CODE_BOAT_API_URL=${input.apiUrl}
export T3_BOAT_IDLE_STOP_SECONDS=${input.idleSeconds} T3_BOAT_WAITING_STOP_SECONDS=${input.waitingSeconds}
# A new boot, which the server knows by the kernel's boot id. Here that id is this machine's.
rm -f "$HOME/.t3/userdata/boat-thread-vm-clocks.json"
trap 'kill "$server"; wait "$server"; exit 0' TERM INT
while :; do
  "$HOME/.local/bin/t3" serve --base-dir "$HOME/.t3" --host 127.0.0.1 --port "$PORT" --dev-url ${input.webUrl} &
  server=$!
  echo "$server" >"$HOME/.boat-fake/server.pid"
  wait "$server"
  rm -f "$HOME/.boat-fake/server.pid"
  sleep 1
done
`;

/** The t3 command of this checkout. The fake has no systemd, so a restart ends the server. */
const t3Script = (node: string, entry: string) => `#!/bin/sh
if [ "$1 $2" = "service restart" ]; then
  [ ! -f "$HOME/.boat-fake/server.pid" ] || kill "$(cat "$HOME/.boat-fake/server.pid")"
  exit
fi
exec "${node}" "${entry}" "$@"
`;

/** Stands in for `systemctl --user start`. The boot script already keeps the server running. */
const SYSTEMCTL_SCRIPT = "#!/bin/sh\nexit 0\n";
const HOST_SCRIPT = '#!/bin/sh\necho "http://127.0.0.1:$PORT"\n';

/** Gives the fake one stopped sandbox with the labels and the files of a finished template. */
const prepareTemplate = Effect.fn("devBoat.prepareTemplate")(function* (input: {
  readonly apiUrl: string;
  readonly homes: string;
  readonly webUrl: string;
  readonly version: string;
  readonly idleSeconds: number;
  readonly waitingSeconds: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const node = yield* HostProcess.ExecutablePath;
  const call = (method: "GET" | "POST" | "PATCH", route: string, body?: unknown) =>
    HttpClientRequest.make(method)(`${input.apiUrl}${route}`).pipe(
      HttpClientRequest.bearerToken(KEY),
      body === undefined ? (request) => request : HttpClientRequest.bodyJsonUnsafe(body),
      http.execute,
      Effect.flatMap((response) => response.json),
    );
  const labels = {
    [BOAT_LABEL.role]: "template",
    [BOAT_LABEL.version]: input.version,
    t3boat: "dev",
  };
  // The fake starts to listen in another fiber.
  const existing = yield* call("GET", `/sandboxes?label=${BOAT_LABEL.role}%3Dtemplate`).pipe(
    Effect.flatMap(decodeSandboxes),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 }),
  );
  const template =
    existing.sandboxes[0] ??
    (yield* call("POST", "/sandboxes", { name: "T3 Code template", labels, type: "small" }).pipe(
      Effect.flatMap(decodeSandbox),
    )).sandbox;
  const home = path.join(input.homes, template.id);
  const write = Effect.fnUntraced(function* (file: string, contents: string, mode: number) {
    yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
    yield* fs.writeFileString(path.join(home, file), contents, { mode });
  });
  const entry = path.resolve(import.meta.dirname, "../apps/server/src/bin.ts");
  yield* write(".boat-fake/boot", bootScript(input), 0o755);
  yield* write(".local/bin/t3", t3Script(node, entry), 0o755);
  yield* write(".local/bin/systemctl", SYSTEMCTL_SCRIPT, 0o755);
  yield* write(".ascii/host", HOST_SCRIPT, 0o755);
  yield* write(".t3/userdata/settings.json", yield* encodeJson(REPLAY_ONLY_SETTINGS), 0o600);
  yield* call("PATCH", `/sandboxes/${template.id}`, { labels });
  yield* call("POST", `/sandboxes/${template.id}/stop`, { exact: true });
});

const startDevBoat = Effect.fn("devBoat.start")(function* (input: {
  readonly directory: string;
  readonly repositoryUrl: string;
  readonly port: number;
  readonly startSeconds: number;
  readonly templateVersion: string;
  readonly idleSeconds: number;
  readonly waitingSeconds: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const node = yield* HostProcess.ExecutablePath;
  const checkout = path.dirname(import.meta.dirname);
  const directory = path.resolve(input.directory);
  const t3Home = path.join(directory, "t3");
  const boatDirectory = path.join(directory, "boat");
  const project = path.join(directory, path.basename(input.repositoryUrl, ".git"));
  const apiUrl = `http://127.0.0.1:${input.port}/api/v1`;

  const {
    T3CODE_HOME: _home,
    T3CODE_THREAD_ID: _thread,
    T3_BOOT_SERVICE_UNIT: _unit,
    T3_SERVICE_LAUNCHER_CONTEXT: _launcher,
    ...inherited
  } = yield* HostProcess.Environment;
  const offset = yield* findFirstAvailableOffset({
    startOffset: 200,
    requireServerPort: true,
    requireWebPort: true,
  });
  const webUrl = `http://127.0.0.1:${BASE_WEB_PORT + offset}`;

  const net = yield* NetService.NetService;
  if (!(yield* net.isPortAvailableOnLoopback(input.port))) {
    return yield* new DevBoatError({
      message: `Port ${input.port} is taken, probably by another fake Boat. Stop that one or pass --port.`,
    });
  }
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* serveFakeBoat({
    stateDirectory: boatDirectory,
    port: input.port,
    startSeconds: input.startSeconds,
    stopSeconds: 1,
  }).pipe(Effect.forkScoped);
  yield* prepareTemplate({
    apiUrl,
    homes: path.join(boatDirectory, "sandboxes"),
    webUrl,
    version: input.templateVersion,
    idleSeconds: input.idleSeconds,
    waitingSeconds: input.waitingSeconds,
  });

  if (!(yield* fs.exists(path.join(project, ".git")))) {
    yield* run("git", ["clone", "--quiet", input.repositoryUrl, project]);
  }
  const settings = path.join(t3Home, "userdata", "settings.json");
  if (!(yield* fs.exists(settings))) {
    yield* fs.makeDirectory(path.dirname(settings), { recursive: true });
    // The server moves the key into its secret store when it starts.
    const contents = yield* encodeJson({
      ...REPLAY_ONLY_SETTINGS,
      boat: { apiKey: KEY },
    });
    yield* fs.writeFileString(settings, contents, { mode: 0o600 });
    const entry = path.join(checkout, "apps/server/src/bin.ts");
    yield* run(node, [entry, "project", "add", project, "--base-dir", t3Home], { env: inherited });
  }

  const dev = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        "scripts/dev-runner.ts",
        "dev",
        "--home-dir",
        t3Home,
        "--no-seed",
        "--auto-bootstrap-project-from-cwd=false",
      ],
      {
        cwd: checkout,
        env: {
          ...inherited,
          T3CODE_PORT_OFFSET: String(offset),
          T3CODE_BOAT_API_URL: apiUrl,
          T3_BOAT_LABELS: "t3boat=dev",
        },
        extendEnv: false,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        forceKillAfter: "10 seconds",
      },
    ),
  );
  yield* Console.log(
    [
      `Web client: ${webUrl}. Open the pairing URL below, on this machine.`,
      `Sandboxes: ${path.join(boatDirectory, "sandboxes")}. The server's log is .boat-fake/boot.log in each.`,
    ].join("\n"),
  );
  yield* Console.log(`The dev server exited with code ${yield* dev.exitCode}.`);
}, Effect.scoped);

const command = Command.make(
  "dev-boat",
  {
    directory: Argument.String("directory").pipe(
      Argument.withDescription("A new folder, or one that this command made earlier."),
    ),
    repositoryUrl: Flag.String("repository").pipe(
      Flag.withDescription("The public GitHub repository to add as a project."),
      Flag.withDefault("https://github.com/octocat/Hello-World"),
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription("The port of the fake Boat API."),
      Flag.withDefault(4199),
    ),
    startSeconds: Flag.Int("start-seconds").pipe(
      Flag.withDescription("How long a sandbox is provisioning. A real fork takes 12."),
      Flag.withDefault(2),
    ),
    idleSeconds: Flag.Int("idle-seconds").pipe(
      Flag.withDescription("After how long a VM with nothing to do stops itself."),
      Flag.withDefault(600),
    ),
    waitingSeconds: Flag.Int("waiting-seconds").pipe(
      Flag.withDescription("The same for a VM that waits for a timer or an answer."),
      Flag.withDefault(3600),
    ),
    templateVersion: Flag.String("template-version").pipe(
      Flag.withDescription("The version on the template. Another one shows it as outdated."),
      Flag.withDefault(serverPackage.version),
    ),
  },
  startDevBoat,
).pipe(Command.withDescription("Run cloud threads against a fake Boat until Ctrl-C."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
