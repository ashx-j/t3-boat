import type { PluginApi } from "@t3tools/plugin-sdk/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

import { whenStarted } from "../PluginApi.ts";
import * as PluginMcpTools from "../PluginMcpTools.ts";
import { isJsonObject } from "../pluginJson.ts";
import type { FacadeContext } from "./facade.ts";

const isAccess = Schema.is(Schema.Literals(["read", "write"]));
const isToolSchema = Schema.is(McpSchema.ToolJson);
// Model APIs can reject the entire list over a top-level combinator.
const TOP_LEVEL_COMBINATORS = ["anyOf", "oneOf", "allOf"];

export const makeMcpApi = (
  facade: FacadeContext,
  { mcpTools }: { readonly mcpTools: PluginMcpTools.PluginMcpTools["Service"] },
): PluginApi["mcp"] => {
  const { activation, pluginId } = facade;
  const runSync = Effect.runSyncWith(facade.context);
  let unregistersOnAbort = false;
  return {
    registerTool: (tool, handler) => {
      facade.assertActive();
      const { name, description, access } = tool;
      if (
        typeof name !== "string" ||
        !/^[a-zA-Z0-9_-]+$/.test(name) ||
        PluginMcpTools.pluginToolName(pluginId, name).length > 64
      ) {
        throw new TypeError(
          `"${name}" is not a valid tool name. Use letters, digits, "_" and "-", and keep plg_${pluginId}_<name> within 64 characters.`,
        );
      }
      if (!isAccess(access)) {
        throw new TypeError(`Tool "${name}" needs access "read" or "write".`);
      }
      if (typeof handler !== "function") throw new TypeError(`Tool "${name}" needs a handler.`);
      const inputSchema = structuredClone(tool.inputSchema);
      if (
        typeof description !== "string" ||
        !description.trim() ||
        !isJsonObject(inputSchema) ||
        !isToolSchema(inputSchema)
      ) {
        throw new TypeError(
          `Tool "${name}" needs a description and an object JSON Schema for its input.`,
        );
      }
      const combinator = TOP_LEVEL_COMBINATORS.find((keyword) => keyword in inputSchema);
      if (combinator !== undefined) {
        throw new TypeError(
          `Tool "${name}" has ${combinator} at the top of its input schema. Put the alternatives in a property instead.`,
        );
      }
      whenStarted(activation, () => {
        runSync(
          mcpTools.register({
            pluginId,
            activation,
            tool: { name, description, access, inputSchema },
            handler,
          }),
        );
        if (!unregistersOnAbort) {
          unregistersOnAbort = true;
          facade.onStop(() => runSync(mcpTools.unregisterPlugin(activation)));
        }
      });
    },
  };
};
