import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatTemplate } from "@t3tools/contracts/boat";
import { ServerSettings as ServerSettingsSchema } from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ConfigProvider from "effect/ConfigProvider";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { rawAsset } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";

const VERSION = "0.1.18-boat.2";
const SERVER = "server-1";

type Labels = Readonly<Record<string, string>>;

const template = (labels: Labels): Labels => ({
  t3boat: "dev",
  "t3.role": "template",
  "t3.version": VERSION,
  ...labels,
});
const NEW_TEMPLATE = template({});
const OUTDATED = template({ "t3.version": "0.1.18-boat.1" });
const BUILT_ELSEWHERE = template({ "t3.building": "server-2" });
const OF_ANOTHER_OWNER = template({ team: "other" });

const installed: BoatApi.BoatCommandResult = {
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
};

/** Boat in memory, holding stopped sandboxes with these labels, oldest first. */
const withBoat = (
  existing: Readonly<Record<string, Labels>>,
  runCommand: Effect.Effect<BoatApi.BoatCommandResult> = Effect.succeed(installed),
) => {
  const sandboxes = new Map(
    Object.entries(existing).map(([id, labels]) => [id, { labels, state: "archived" }]),
  );
  let created = 0;
  const view = (id: string) => ({ id, ...sandboxes.get(id)! });
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const [, id = "", action] = request.url.split("/api/v1/sandboxes")[1]!.split("/");
      const { labels, state } = sandboxes.get(id) ?? {};
      const sent = request.body.toJSON() as { readonly body?: string };
      const body = JSON.parse(sent.body ?? "{}") as { readonly labels?: Labels };
      const wanted = UrlParams.getAll(request.urlParams, "label");
      let answer: unknown = { ok: true };
      if (request.method === "DELETE") {
        sandboxes.delete(id);
      } else if (request.method === "PATCH") {
        sandboxes.set(id, { labels: body.labels!, state: state! });
      } else if (action === "stop") {
        sandboxes.set(id, { labels: labels!, state: "archived" });
      } else if (action === "commands") {
        answer = yield* runCommand;
      } else if (request.method === "POST") {
        const newId = `new-${++created}`;
        sandboxes.set(newId, { labels: body.labels!, state: "ready" });
        answer = { sandbox: view(newId) };
      } else if (id !== "") {
        answer = { sandbox: view(id) };
      } else {
        const has = (sandbox: { readonly labels: Labels }) =>
          wanted.every((label) =>
            Object.entries(sandbox.labels).some((entry) => entry.join("=") === label),
          );
        answer = { sandboxes: [...sandboxes.keys()].map(view).filter(has).toReversed() };
      }
      return HttpClientResponse.fromWeb(request, Response.json(answer));
    }),
  );
  const layer = BoatTemplateVm.layer.pipe(
    Layer.provide(BoatApi.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(
      Layer.succeed(
        SecretResolver.SecretResolver,
        SecretResolver.SecretResolver.of({
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
          label: Effect.succeed,
        }),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest({ boat: { apiKey: "boat_key" } })),
    Layer.provide(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make(SERVER)),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3_BOAT_LABELS: "t3boat=dev",
          T3_BOAT_SERVER_VERSION: VERSION,
        }),
      ),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  return { sandboxes, layer };
};

/** The first state with this status that a new subscriber sees. */
const firstState = Effect.fnUntraced(function* (status: BoatTemplate["status"]) {
  const { changes } = yield* BoatTemplateVm.BoatTemplateVm;
  return Option.getOrThrow(
    yield* changes.pipe(
      Stream.filter((state) => state.status === status),
      Stream.runHead,
    ),
  );
});

it.effect("two clicks build one template, which replaces only this server's older ones", () =>
  Effect.gen(function* () {
    const running = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<BoatApi.BoatCommandResult>();
    const boat = withBoat(
      { outdated: OUTDATED, elsewhere: BUILT_ELSEWHERE, other: OF_ANOTHER_OWNER },
      Deferred.succeed(running, undefined).pipe(Effect.andThen(Deferred.await(finish))),
    );
    yield* Effect.gen(function* () {
      const { setUp, find } = yield* BoatTemplateVm.BoatTemplateVm;
      yield* setUp;
      yield* Deferred.await(running);
      yield* setUp;
      assert.deepEqual((yield* Effect.flip(find)).failure, { reason: "template-outdated" });
      assert.deepEqual(boat.sandboxes.get("new-1")?.labels, {
        ...NEW_TEMPLATE,
        "t3.building": SERVER,
      });
      yield* Deferred.succeed(finish, installed);
      assert.deepEqual(yield* firstState("ready"), {
        status: "ready",
        version: VERSION,
        outdated: false,
      });
      assert.deepEqual(yield* find, { sandboxId: "new-1" });
      assert.deepEqual(Object.fromEntries(boat.sandboxes), {
        elsewhere: { labels: BUILT_ELSEWHERE, state: "archived" },
        other: { labels: OF_ANOTHER_OWNER, state: "archived" },
        "new-1": { labels: NEW_TEMPLATE, state: "archived" },
      });
    }).pipe(Effect.provide(boat.layer));
  }),
);

it.effect("a failed build deletes its VM only, and stays in view until the key is removed", () => {
  const boat = withBoat(
    { outdated: OUTDATED },
    Effect.succeed({ ...installed, stderr: "noise\nNo space left.\n", exitCode: 1 }),
  );
  return Effect.gen(function* () {
    const template = yield* BoatTemplateVm.BoatTemplateVm;
    yield* template.setUp;
    const failed = yield* firstState("failed");
    assert.deepEqual(failed, {
      status: "failed",
      failure: { reason: "install-failed", message: "No space left." },
    });
    assert.deepEqual([...boat.sandboxes.keys()], ["outdated"]);
    assert.deepEqual(yield* template.read, failed);
    yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
      boat: { apiKey: "" },
    });
    assert.deepEqual(yield* template.read, { status: "no-key" });
  }).pipe(Effect.provide(boat.layer));
});

it.effect("a build that a restart of the server cut short starts again without its old VM", () => {
  const boat = withBoat({ leftover: template({ "t3.building": SERVER }) });
  return Effect.gen(function* () {
    yield* firstState("ready");
    assert.deepEqual(Object.fromEntries(boat.sandboxes), {
      "new-1": { labels: NEW_TEMPLATE, state: "archived" },
    });
  }).pipe(Effect.provide(boat.layer));
});

const STUBS = {
  sudo: "exit 0",
  claude: "exit 0",
  codex: "exit 0",
  // Answers the check of the release, and downloads an installer that installs the `t3` below.
  curl: `case "$*" in *http_code*) printf 200 ;; *) echo 'cp "$STUBS/installed-t3" "$HOME/.local/bin/t3"' >"\${@: -1}" ;; esac`,
  "installed-t3": `[ -s "$HOME/.config/systemd/user/t3code.service.d/boat.conf" ] && [ -s "$HOME/.t3/service.env" ]`,
  systemctl: `case "$*" in *is-enabled*) echo enabled ;; *Result*) echo "$SERVICE_RESULT" ;; esac`,
};

const isServerSettings = Schema.is(Schema.toEncoded(ServerSettingsSchema));

it.layer(NodeServices.layer)("setUpTemplate.raw.sh", (it) => {
  const setUp = Effect.fnUntraced(function* (serviceResult: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "boat-template-" });
    const home = path.join(root, "home");
    const stubs = path.join(root, "stubs");
    yield* fs.makeDirectory(path.join(home, ".local/bin"), { recursive: true });
    yield* fs.makeDirectory(path.join(root, "run"));
    yield* fs.makeDirectory(stubs);
    for (const [name, body] of Object.entries(STUBS)) {
      yield* fs.writeFileString(path.join(stubs, name), `#!/usr/bin/env bash\n${body}\n`, {
        mode: 0o755,
      });
    }
    const child = yield* spawner.spawn(
      ChildProcess.make("bash", ["-c", rawAsset("boat/setUpTemplate.raw.sh")], {
        env: {
          PATH: `${stubs}:/usr/bin:/bin`,
          HOME: home,
          XDG_RUNTIME_DIR: path.join(root, "run"),
          STUBS: stubs,
          SERVICE_RESULT: serviceResult,
          T3_VERSION: VERSION,
          T3_CHECKSUMS_URL: "https://example.invalid/checksums",
          T3_INSTALL_URL: "https://example.invalid/install.sh",
        },
        extendEnv: false,
      }),
    );
    const [stderr, exitCode] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { home, stderr, exitCode: Number(exitCode) };
  });

  it.effect("leaves a service that waits for a thread and settings that T3 can read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, stderr, exitCode } = yield* setUp("exec-condition");
      assert.deepEqual({ exitCode, stderr }, { exitCode: 0, stderr: "" });
      const settings = JSON.parse(yield* fs.readFileString(`${home}/.t3/userdata/settings.json`));
      assert.isTrue(isServerSettings(settings));
      assert.equal(
        settings.providerInstances.claudeAgent.config.binaryPath,
        `${home}/.t3/boat/claude`,
      );
    }),
  );

  it.effect("refuses a template on which T3 ran, because its forks would share one identity", () =>
    Effect.gen(function* () {
      const { stderr, exitCode } = yield* setUp("success");
      assert.deepEqual(
        { exitCode, stderr },
        { exitCode: 1, stderr: "The T3 Code service ran on the template.\n" },
      );
    }),
  );
});
