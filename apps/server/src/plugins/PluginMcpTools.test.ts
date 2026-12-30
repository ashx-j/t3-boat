import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PluginApi, PluginMcpTool } from "@t3tools/plugin-sdk/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as TestClock from "effect/testing/TestClock";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { makePluginActivation, markStarted, type PluginPublication } from "./PluginApi.ts";
import * as PluginMcpTools from "./PluginMcpTools.ts";
import { makeFacadeContext } from "./api/facade.ts";
import { makeMcpApi } from "./api/mcp.ts";
import { discoverPlugins } from "./pluginDiscovery.ts";
import { loadDefinition } from "./pluginLifecycle.ts";

const pluginId = PluginId.make("mcp-plugin");
const layerTest = McpHttpServer.layerPluginTools.pipe(
  Layer.provideMerge(PluginMcpTools.layer),
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(liveThreadsLayer),
);

const initializePayload = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "mcp-test", version: "1" },
} as const;
const mcpClient = McpSchema.McpServerClient.of({
  protocolVersion: initializePayload.protocolVersion,
  clientInfo: initializePayload.clientInfo,
  clientId: 1,
  clientCapabilities: initializePayload.capabilities,
  initializePayload,
  getClient: Effect.die("unused"),
});

const threadCaller = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "provider:thread",
  thread: {
    threadId: ThreadId.make("thread:caller"),
    providerSessionId: "provider:thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
} satisfies McpInvocationContext.McpInvocationScope;

const client = (
  access: McpInvocationContext.McpClientCaller["access"],
  limits?: Pick<McpInvocationContext.McpClientCaller, "linked" | "narrowedTo">,
): McpInvocationContext.McpInvocationScope => ({
  ...threadCaller,
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Outside agent", access, ...limits },
  capabilities: access === "read-only" ? new Set() : threadCaller.capabilities,
});

const call = (
  name: string,
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) =>
      server.callTool({ name: `plg_mcp-plugin_${name}`, arguments: args }),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const setup = Effect.gen(function* () {
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const facade = makeFacadeContext({
    pluginId,
    activation,
    context: yield* Effect.context<never>(),
  });
  const mcpTools = yield* PluginMcpTools.PluginMcpTools;
  return { activation, mcpTools, mcp: makeMcpApi(facade, { mcpTools }) };
});

const readTool = {
  name: "caller",
  description: "Names its caller.",
  inputSchema: { type: "object" },
  access: "read",
} as const;

it.effect(
  "publishes the SDK fixture after activation and checks each MCP caller before a write",
  () =>
    Effect.gen(function* () {
      const fixtures = new URL("../../../../packages/plugin-sdk/fixtures/", import.meta.url);
      const plugins = yield* discoverPlugins({
        pluginsDir: NodeURL.fileURLToPath(fixtures),
        devPaths: [],
      });
      const plugin = plugins.find((candidate) => candidate.id === pluginId);
      assert.isDefined(plugin);
      assert("manifest" in plugin);
      assert.isDefined(plugin.manifest.server);
      const definition = yield* loadDefinition(plugin, plugin.manifest.server);
      const { activation, mcp, mcpTools } = yield* setup;
      yield* Effect.promise(() => Promise.resolve(definition.activate({ mcp } as PluginApi)));
      assert.isFalse(mcpTools.isOffered("plg_mcp-plugin_touch"));
      markStarted(activation);
      const server = yield* McpServer.McpServer;
      assert.deepStrictEqual(
        server.tools.map(({ tool }) => [tool.name, tool.annotations?.readOnlyHint]),
        [
          ["plg_mcp-plugin_echo", true],
          ["plg_mcp-plugin_touch", false],
        ],
      );
      const echo = yield* call("echo", client("read-only"), { text: "hi" });
      assert.deepStrictEqual(echo.structuredContent, { echoed: "hi" });
      assert.deepStrictEqual(echo.content, [{ type: "text", text: '{"echoed":"hi"}' }]);

      const full = client("full-access");
      for (const caller of [
        client("read-only"),
        client("auto", { linked: true }),
        client("full-access", {
          narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
        }),
        McpInvocationContext.withRuntimeModeCeiling(full, "auto"),
        McpInvocationContext.withRuntimeModeCeiling(threadCaller, "auto"),
        { ...threadCaller, capabilities: new Set<never>() },
        {
          ...threadCaller,
          thread: { ...threadCaller.thread, providerInstanceId: ProviderInstanceId.make("claude") },
        },
      ]) {
        assert.isTrue((yield* call("touch", caller)).isError);
      }
      assert.deepStrictEqual((yield* call("touch", full)).structuredContent, { touches: 1 });
      assert.deepStrictEqual((yield* call("touch", threadCaller)).structuredContent, {
        touches: 2,
      });
      assert.deepStrictEqual(
        (yield* call("touch", client("full-access", { linked: true }))).structuredContent,
        { touches: 3 },
      );

      mcp.registerTool(readTool, (_input, { threadId }) => ({ threadId }));
      assert.deepStrictEqual((yield* call("caller", threadCaller)).structuredContent, {
        threadId: "thread:caller",
      });
      assert.deepStrictEqual((yield* call("caller", full)).structuredContent, { threadId: null });
      activation.controller.abort();
      assert.isFalse(mcpTools.isOffered("plg_mcp-plugin_touch"));
      assert.include((yield* call("touch", full).pipe(Effect.flip)).message, "not found");

      const next = yield* setup;
      next.mcp.registerTool({ ...readTool, name: "touch" }, () => "reloaded");
      markStarted(next.activation);
      assert.deepStrictEqual((yield* call("touch", client("read-only"))).content, [
        { type: "text", text: '"reloaded"' },
      ]);
      assert.isFalse(mcpTools.isOffered("plg_mcp-plugin_echo"));
    }).pipe(Effect.provide(Layer.merge(layerTest, NodeServices.layer))),
);

it.effect("rejects malformed JavaScript tool definitions before publication", () =>
  Effect.gen(function* () {
    const { mcp, activation } = yield* setup;
    for (const invalid of [
      { name: "no spaces" },
      { name: "x".repeat(50) },
      { access: "typo" },
      { description: null },
      { inputSchema: { type: "array" } },
      { inputSchema: { type: "object", required: "text" } },
      { inputSchema: { type: "object", oneOf: [{ required: ["a"] }, { required: ["b"] }] } },
    ]) {
      assert.throws(
        () => mcp.registerTool({ ...readTool, ...invalid } as PluginMcpTool, () => null),
        TypeError,
      );
    }
    assert.isEmpty(activation.pending);
  }).pipe(Effect.provide(PluginMcpTools.layer)),
);

it.effect(
  "bounds a hung handler and interrupts it on disable even when it ignores cancellation",
  () =>
    Effect.gen(function* () {
      const { mcp, activation } = yield* setup;
      markStarted(activation);
      mcp.registerTool({ ...readTool, name: "fail" }, () => {
        throw new Error("boom");
      });
      assert.deepStrictEqual((yield* call("fail", threadCaller)).content, [
        { type: "text", text: "Plugin mcp-plugin failed in fail: boom" },
      ]);
      for (const reason of ["timeout", "disabled"]) {
        const reached = Promise.withResolvers<AbortSignal>();
        mcp.registerTool({ ...readTool, name: "hang" }, (_input, { signal }) => {
          reached.resolve(signal);
          return new Promise<never>(() => {});
        });
        const fiber = yield* call("hang", threadCaller).pipe(Effect.forkChild);
        const signal = yield* Effect.promise(() => reached.promise);
        if (reason === "timeout") yield* TestClock.adjust("5 minutes");
        else activation.controller.abort();
        const result = yield* Fiber.join(fiber);
        assert.isTrue(result.isError);
        assert.isTrue(signal.aborted);
        assert.include(
          JSON.stringify(result.content),
          reason === "timeout" ? "300 seconds" : "disabled",
        );
      }
    }).pipe(Effect.provide(layerTest)),
);
