import type { PluginApi, PluginSlashCommandResult } from "@t3tools/plugin-sdk/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { whenStarted } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import { type FacadeContext, runPluginCode } from "./facade.ts";

const SLASH_COMMAND_DEADLINE = Duration.seconds(10);
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_BLOCK_CHARS = 500;
const MAX_REPLY_CHARS = 20_000;

const outcomeOf = (result: PluginSlashCommandResult, pluginName: string) => {
  if (typeof result !== "object" || result === null) return undefined;
  if ("block" in result && typeof result.block === "string") {
    return {
      block: result.block.trim().slice(0, MAX_BLOCK_CHARS) || "Blocked this message.",
      pluginName,
    };
  }
  if ("reply" in result && typeof result.reply === "string" && result.reply.trim().length > 0) {
    return { reply: result.reply.slice(0, MAX_REPLY_CHARS) };
  }
  if ("text" in result && typeof result.text === "string" && result.text.trim().length > 0) {
    return { text: result.text };
  }
  return undefined;
};

export const makeSlashCommandsApi = (
  facade: FacadeContext,
  services: { readonly hooks: typeof PluginHooks.PluginHooks.Service },
  pluginName: string,
): PluginApi["slashCommands"] => {
  const { activation, pluginId } = facade;
  const names = new Set<string>();
  const block = (reason: string) => Effect.succeed({ block: reason, pluginName });
  return {
    register: (command, handler) => {
      facade.assertActive();
      const { name, description, inputHint } = command;
      if (
        typeof name !== "string" ||
        !NAME.test(name) ||
        PluginHooks.isReservedSlashCommand(name)
      ) {
        throw new TypeError(
          `"/${name}" is not available. Use lowercase letters, digits and "-", and avoid T3 Code's own commands.`,
        );
      }
      if (names.has(name)) {
        throw new PluginHooks.PluginSlashCommandTakenError({ command: name, pluginName });
      }
      names.add(name);
      whenStarted(activation, () => {
        const added = Effect.runSyncExitWith(facade.context)(
          services.hooks.addSlashCommand(
            {
              pluginId,
              pluginName,
              name,
              ...(typeof description === "string" ? { description } : {}),
              ...(typeof inputHint === "string" ? { inputHint } : {}),
            },
            (message) =>
              runPluginCode(
                facade,
                async (signal) => {
                  const result = await handler(
                    {
                      threadId: message.threadId,
                      projectId: message.projectId,
                      messageId: message.messageId,
                      name,
                      args: message.args,
                      createdBy: message.createdBy,
                      creationSource: message.creationSource,
                      attachments: message.attachments,
                    },
                    { signal },
                  );
                  return outcomeOf(result, pluginName);
                },
                { deadline: SLASH_COMMAND_DEADLINE },
              ).pipe(
                // A failed command must never forward the original message to the agent.
                Effect.catchTags({
                  PluginCodeError: (error) => block(`/${name} failed: ${error.message}`),
                  PluginCodeTimeoutError: () => block(`/${name} took too long.`),
                  PluginStoppedError: () =>
                    block(`/${name} stopped because the plugin was turned off.`),
                }),
              ),
          ),
        );
        if (Exit.isFailure(added)) return facade.reportFailure(Cause.squash(added.cause));
        facade.onStop(() => facade.fork(added.value));
      });
    },
  };
};
