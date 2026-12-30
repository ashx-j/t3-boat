import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { makeFacadeContext } from "./api/facade.ts";
import { makeHttpApi } from "./api/http.ts";
import { makePluginActivation, markStarted, type PluginPublication } from "./PluginApi.ts";
import * as PluginHttpRoutes from "./PluginHttpRoutes.ts";

const pluginId = PluginId.make("http-plugin");
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "plugin-http-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const setup = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const read = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
  const operate = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const facade = makeFacadeContext({
    pluginId,
    activation,
    context: yield* Effect.context<never>(),
  });
  const httpRoutes = Context.get(
    yield* Layer.build(PluginHttpRoutes.layer),
    PluginHttpRoutes.PluginHttpRoutes,
  );
  const http = makeHttpApi(facade, { httpRoutes });
  const route = yield* HttpRouter.toHttpEffect(PluginHttpRoutes.layerRoute);
  const send = Effect.fn("send")(function* (
    path: string,
    options: {
      readonly method?: string;
      readonly plugin?: string;
      readonly token?: string | null;
      readonly headers?: Record<string, string>;
      readonly body?: string;
    } = {},
  ) {
    const { method = "GET", plugin = pluginId, token = read.token, headers, body } = options;
    const request = new Request(`https://test.local/api/plugins/${plugin}${path}`, {
      method,
      headers: { ...headers, ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      ...(body === undefined ? {} : { body }),
    });
    const response = yield* route.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(request),
      ),
      Effect.provideService(PluginHttpRoutes.PluginHttpRoutes, httpRoutes),
    );
    return {
      status: response.status,
      contentType: response.headers["content-type"],
      body: yield* Effect.promise(() => HttpServerResponse.toWeb(response).text()),
    };
  });
  return { activation, http, httpRoutes, send, operate: operate.token };
});

it.layer(layerAuth)("plugin HTTP routes", (it) => {
  it.effect("checks the method's scope and withholds credentials from the handler", () =>
    Effect.gen(function* () {
      const { activation, http, send, operate } = yield* setup;
      http.route("GET", "/hello", ({ query, headers }) => ({
        headers: { "content-type": "text/plain" },
        body: `hello ${query.name} ${Object.keys(headers).toSorted().join(",")}`,
      }));
      http.route("POST", "/echo", ({ body, headers }) => ({
        status: 201,
        headers: { "content-type": headers["content-type"] ?? "text/plain" },
        body,
      }));
      markStarted(activation);

      assert.strictEqual((yield* send("/hello", { token: null })).status, 401);
      assert.strictEqual((yield* send("/hello", { token: operate })).status, 403);
      assert.strictEqual((yield* send("/echo", { method: "POST" })).status, 403);
      assert.deepStrictEqual(
        yield* send("/hello?name=first&name=ash", {
          headers: { cookie: "session=1", dpop: "proof", "x-test": "present" },
        }),
        { status: 200, contentType: "text/plain", body: "hello ash x-test" },
      );
      assert.deepStrictEqual(
        yield* send("/echo", {
          method: "POST",
          token: operate,
          body: '{"ping":1}',
          headers: { "content-type": "application/json" },
        }),
        { status: 201, contentType: "application/json", body: '{"ping":1}' },
      );
    }),
  );

  it.effect("prefers exact routes, then the longest matching path in the plugin", () =>
    Effect.gen(function* () {
      const { activation, http, send } = yield* setup;
      assert.throws(() => http.route("GET", "/bad?query", () => ({})), TypeError);
      http.route("GET", "/files/*", ({ path }) => ({ body: path }));
      http.route("GET", "/files/deep/*", () => ({ body: "deep" }));
      http.route("GET", "/files/deep/file", () => ({ body: new TextEncoder().encode("exact") }));
      markStarted(activation);
      assert.strictEqual((yield* send("/files/a/b")).body, "/files/a/b");
      assert.strictEqual((yield* send("/files/deep/a")).body, "deep");
      assert.strictEqual((yield* send("/files/deep/file")).body, "exact");
      assert.strictEqual((yield* send("/files-other/a")).status, 404);
      assert.strictEqual((yield* send("/files/a", { plugin: "other-plugin" })).status, 404);
    }),
  );

  it.effect("rejects unknown routes before reading the body and caps reads without a length", () =>
    Effect.gen(function* () {
      const { activation, http, send, operate } = yield* setup;
      http.route("PUT", "/upload", () => ({}));
      markStarted(activation);
      const upload = { method: "PUT", token: operate, body: "x".repeat(1024 * 1024 + 1) };
      assert.strictEqual((yield* send("/missing", upload)).status, 404);
      assert.strictEqual((yield* send("/upload", upload)).status, 413);
      assert.strictEqual((yield* send("/upload", { ...upload, body: "ok" })).status, 200);
    }),
  );

  it.effect("leaves response framing to the server", () =>
    Effect.gen(function* () {
      const { activation, http, httpRoutes } = yield* setup;
      http.route("GET", "/data", () => ({
        headers: { "Transfer-Encoding": "chunked", "Content-Length": "1", Trailer: "Digest" },
        body: "hello",
      }));
      markStarted(activation);
      const response = yield* httpRoutes.handle({
        pluginId,
        request: { method: "GET", path: "/data", headers: {}, query: {}, body: "" },
      });
      assert.isUndefined(response.headers["transfer-encoding"]);
      assert.isUndefined(response.headers.trailer);
      assert.strictEqual(response.headers["content-length"], "5");
    }),
  );

  it.effect("returns a generic failure for thrown errors and invalid responses", () =>
    Effect.gen(function* () {
      const { activation, http, send } = yield* setup;
      http.route("GET", "/fail", () => {
        throw new Error("private details");
      });
      http.route("GET", "/invalid", () => ({ status: 600, body: "private details" }));
      http.route("GET", "/headers", () => ({ headers: { "bad header": "private details" } }));
      markStarted(activation);
      for (const path of ["/fail", "/invalid", "/headers"]) {
        assert.deepStrictEqual(yield* send(path), {
          status: 500,
          contentType: "text/plain",
          body: "Plugin http-plugin failed to handle the request.",
        });
      }
    }),
  );

  it.effect("gates handlers on startup and unregisters them when the plugin stops", () =>
    Effect.gen(function* () {
      const { activation, http, httpRoutes, send } = yield* setup;
      http.route("GET", "/", () => ({ body: "ready" }));
      assert.strictEqual((yield* send("")).status, 404);
      markStarted(activation);
      assert.strictEqual((yield* send("")).body, "ready");

      activation.controller.abort();
      assert.isFalse(httpRoutes.hasRoute(pluginId, "GET", "/"));
      assert.throws(() => http.route("GET", "/late", () => ({})));
    }),
  );

  it.effect.each(["stop", "disconnect", "deadline"] as const)(
    "cancels the handler on %s",
    (reason) =>
      Effect.gen(function* () {
        const { activation, http, send } = yield* setup;
        const started = Promise.withResolvers<AbortSignal>();
        http.route("GET", "/hang", (_, { signal }) => {
          started.resolve(signal);
          return new Promise<never>(() => {});
        });
        markStarted(activation);
        const hanging = yield* send("/hang").pipe(Effect.forkChild);
        const signal = yield* Effect.promise(() => started.promise);
        if (reason === "disconnect") yield* Fiber.interrupt(hanging);
        else if (reason === "stop") {
          activation.controller.abort();
          assert.strictEqual((yield* Fiber.join(hanging)).status, 404);
        } else {
          yield* TestClock.adjust("30 seconds");
          assert.strictEqual((yield* Fiber.join(hanging)).status, 500);
        }
        assert.isTrue(signal.aborted);
      }),
  );
});
