import { PluginId } from "@t3tools/contracts/plugins";
import type { PluginMcpTool, PluginMcpToolHandler } from "@t3tools/plugin-sdk/server";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as McpSchema from "effect/ai/McpSchema";

import type { PluginActivation } from "./PluginApi.ts";
import { runPluginCode } from "./api/facade.ts";
import { isJson } from "./pluginJson.ts";

const TOOL_CALL_DEADLINE = Duration.minutes(5);

class PluginMcpToolError extends Schema.TaggedError<PluginMcpToolError>()("PluginMcpToolError", {
  pluginId: PluginId,
  tool: Schema.String,
  reason: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Plugin ${this.pluginId} failed in ${this.tool}: ${this.reason}`;
  }
}

class PluginMcpToolDisabledError extends Schema.TaggedError<PluginMcpToolDisabledError>()(
  "PluginMcpToolDisabledError",
  { pluginId: PluginId },
) {
  override get message(): string {
    return `Plugin ${this.pluginId} is disabled.`;
  }
}

export const pluginToolName = (pluginId: PluginId, name: string) => `plg_${pluginId}_${name}`;

interface ToolDefinition extends Omit<PluginMcpTool, "inputSchema"> {
  readonly inputSchema: McpSchema.ToolJson;
}

interface Entry extends ToolDefinition {
  readonly call: (
    input: Schema.JsonObject,
    threadId: string | null,
  ) => Effect.Effect<Schema.Json, PluginMcpToolError | PluginMcpToolDisabledError>;
}

type Publish = (entry: Entry) => Effect.Effect<void>;

export class PluginMcpTools extends Context.Service<
  PluginMcpTools,
  {
    readonly register: (input: {
      readonly pluginId: PluginId;
      readonly activation: PluginActivation;
      readonly tool: ToolDefinition;
      readonly handler: PluginMcpToolHandler;
    }) => Effect.Effect<void>;
    readonly unregisterPlugin: (activation: PluginActivation) => Effect.Effect<void>;
    readonly isOffered: (name: string) => boolean;
    readonly attach: (publish: Publish) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/plugins/PluginMcpTools") {}

const make = () => {
  const tools = new Map<
    string,
    { activation: PluginActivation; pluginId: PluginId; entry: Entry }
  >();
  const publishers = new Set<Publish>();
  const publish = (entry: Entry) =>
    Effect.forEach(publishers, (publisher) => publisher(entry), { discard: true });

  return PluginMcpTools.of({
    register: Effect.fn("PluginMcpTools.register")(function* ({
      pluginId,
      activation,
      tool,
      handler,
    }) {
      const name = pluginToolName(pluginId, tool.name);
      const entry: Entry = {
        ...tool,
        name,
        call: (input, threadId) =>
          runPluginCode(
            { pluginId, activation },
            async (signal) => {
              const output = structuredClone(await handler(input, { signal, threadId }));
              if (output === undefined) return null;
              if (!isJson(output))
                throw new TypeError("The tool returned a value that is not JSON.");
              return output;
            },
            { deadline: TOOL_CALL_DEADLINE },
          ).pipe(
            Effect.mapError((error) =>
              error._tag === "PluginStoppedError"
                ? new PluginMcpToolDisabledError({ pluginId })
                : new PluginMcpToolError({
                    pluginId,
                    tool: tool.name,
                    reason: error.message,
                    cause: error,
                  }),
            ),
          ),
      };
      tools.set(name, { pluginId, activation, entry });
      yield* publish(entry);
    }),
    unregisterPlugin: Effect.fn("PluginMcpTools.unregisterPlugin")(function* (activation) {
      for (const [name, registered] of tools) {
        // A reload may already have published the same name for a new activation.
        if (registered.activation !== activation) continue;
        tools.delete(name);
        const { pluginId, entry } = registered;
        // MCP retains registrations, so release the handler and refuse calls from old lists.
        yield* publish({
          ...entry,
          call: () => Effect.fail(new PluginMcpToolDisabledError({ pluginId })),
        });
      }
    }),
    isOffered: (name) => tools.has(name),
    attach: Effect.fn("PluginMcpTools.attach")((publisher) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          publishers.add(publisher);
          for (const { entry } of tools.values()) yield* publisher(entry);
        }),
        () => Effect.sync(() => publishers.delete(publisher)),
      ),
    ),
  });
};

export const layer = Layer.sync(PluginMcpTools, make);
