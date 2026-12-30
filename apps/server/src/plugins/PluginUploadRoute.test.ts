import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  PLUGIN_UPLOAD_MAX_FILES,
  PLUGIN_UPLOAD_PATH,
  PluginId,
  type PluginState,
  type PluginUploadFile,
} from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { PluginInstallError } from "./pluginSources.ts";
import * as PluginUploadRoute from "./PluginUploadRoute.ts";

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "plugin-upload-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const plugin: PluginState = {
  id: PluginId.make("uploaded"),
  name: "Uploaded",
  permissions: [],
  source: "installed",
  enabled: true,
  status: "active",
  hasServer: false,
  hasWeb: true,
};

const folder = (
  files: ReadonlyArray<{ readonly path: string; readonly text: string; readonly type?: string }>,
  paths: ReadonlyArray<string> = files.map((file) => file.path),
) => {
  const form = new FormData();
  form.append("paths", JSON.stringify(paths));
  for (const file of files) {
    form.append("file", new Blob([file.text], { type: file.type ?? "" }), "file");
  }
  return form;
};

const setup = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const both = yield* auth.issueSession({
    scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
  });
  const calls: Array<ReadonlyArray<PluginUploadFile>> = [];
  const route = yield* HttpRouter.toHttpEffect(
    PluginUploadRoute.layerRoute((files) => {
      calls.push(files);
      return files.some((file) => file.path === "fail.txt")
        ? Effect.fail(new PluginInstallError({ reason: "No manifest." }))
        : Effect.succeed(plugin);
    }),
  );
  const upload = Effect.fn("upload")(function* (body: FormData, token: string | null = both.token) {
    const request = new Request(`https://test.local${PLUGIN_UPLOAD_PATH}`, {
      method: "POST",
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      body,
    });
    const response = yield* route.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
    );
    return {
      status: response.status,
      body: yield* Effect.promise(() => HttpServerResponse.toWeb(response).json()),
    };
  });
  return { auth, calls, upload };
});

it.layer(layerAuth)("plugin folder uploads", (it) => {
  it.effect("installs the full folder by relative path, including JSON files", () =>
    Effect.gen(function* () {
      const { calls, upload } = yield* setup;
      const files = [
        { path: "t3-plugin.json", text: "{}", type: "application/json" },
        { path: "dist/web.js", text: "export default {}" },
      ];
      assert.deepStrictEqual(yield* upload(folder(files)), { status: 200, body: { plugin } });
      assert.deepStrictEqual(calls, [
        files.map(({ path, text }) => ({ path, contents: new TextEncoder().encode(text) })),
      ]);
    }),
  );

  it.effect("requires both settings write and orchestration operate", () =>
    Effect.gen(function* () {
      const { auth, calls, upload } = yield* setup;
      const settings = yield* auth.issueSession({ scopes: [AuthSettingsWriteScope] });
      const operate = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
      const body = folder([{ path: "t3-plugin.json", text: "{}" }]);
      assert.strictEqual((yield* upload(body, settings.token)).status, 403);
      assert.strictEqual((yield* upload(body, operate.token)).status, 403);
      assert.strictEqual((yield* upload(body, null)).status, 401);
      assert.strictEqual(calls.length, 0);
    }),
  );

  it.effect("rejects unsafe paths, mismatched paths and too many files before installing", () =>
    Effect.gen(function* () {
      const { calls, upload } = yield* setup;
      const manifest = { path: "t3-plugin.json", text: "{}" };
      for (const path of ["../x.js", "/x.js"]) {
        assert.strictEqual((yield* upload(folder([manifest, { path, text: "" }]))).status, 400);
      }
      assert.strictEqual((yield* upload(folder([manifest], [manifest.path, "b.js"]))).status, 400);
      const extra = folder([manifest]);
      extra.append("unexpected", new Blob(["extra"]), "b.js");
      assert.strictEqual((yield* upload(extra)).status, 400);
      const many = Array.from({ length: PLUGIN_UPLOAD_MAX_FILES + 1 }, (_, index) => ({
        path: `f${index}.txt`,
        text: "",
      }));
      assert.strictEqual((yield* upload(folder(many))).status, 413);
      assert.strictEqual(calls.length, 0);
    }),
  );

  it.effect("returns the installer's reason when it rejects the folder", () =>
    Effect.gen(function* () {
      const { upload } = yield* setup;
      assert.deepStrictEqual(yield* upload(folder([{ path: "fail.txt", text: "" }])), {
        status: 422,
        body: { error: "No manifest." },
      });
    }),
  );
});
