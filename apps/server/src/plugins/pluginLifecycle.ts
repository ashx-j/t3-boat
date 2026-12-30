// oxlint-disable-next-line effecttsgo/node-builtin-import -- Check the paths synchronously with Node's CommonJS resolution and load.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import type { PluginId } from "@t3tools/contracts/plugins";
import type { PluginDefinition } from "@t3tools/plugin-sdk/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";

import type { PluginActivation } from "./PluginApi.ts";
import { PluginCodeError, pluginCodeScope, runPluginCode } from "./api/facade.ts";
import type { DiscoveredPlugin } from "./pluginDiscovery.ts";

const CLEANUP_DEADLINE = Duration.seconds(5);

const isPluginDefinition = (value: unknown): value is PluginDefinition =>
  typeof value === "object" &&
  value !== null &&
  "activate" in value &&
  typeof value.activate === "function";

// Module errors may contain private plugin data. Keep them out of failed span records.
export const loadDefinition = Effect.fnUntraced(function* (
  plugin: DiscoveredPlugin,
  entry: string,
) {
  const path = yield* Path.Path;
  const executable = yield* HostProcess.ExecutablePath;
  return yield* Effect.try({
    try: () => {
      // The packaged single executable needs a require rooted on disk.
      const requireFromDisk = NodeModule.createRequire(executable);
      const prefix = `${plugin.rootDir}${path.sep}`;
      const entryPath = NodeFS.realpathSync(path.join(plugin.rootDir, entry));
      // Node would resolve a directory to its package entry or index file.
      if (!NodeFS.statSync(entryPath).isFile()) {
        throw new Error(`The server entry ${entry} is not a file.`);
      }
      const modulePath = NodeFS.realpathSync(requireFromDisk.resolve(entryPath));
      if (!entryPath.startsWith(prefix) || !modulePath.startsWith(prefix)) {
        throw new Error(`The server entry ${entry} leads outside the plugin folder.`);
      }
      // Reload includes edits to the plugin's local dependencies.
      for (const cached of Object.keys(requireFromDisk.cache)) {
        if (cached.startsWith(prefix)) Reflect.deleteProperty(requireFromDisk.cache, cached);
      }
      return pluginCodeScope.run({ pluginId: plugin.id }, () => {
        const exported: unknown = requireFromDisk(modulePath);
        const definition =
          typeof exported === "object" && exported !== null && "default" in exported
            ? exported.default
            : exported;
        if (!isPluginDefinition(definition)) {
          throw new Error("The server entry does not export a plugin with an activate function.");
        }
        return definition;
      });
    },
    catch: (cause) => new PluginCodeError({ cause }),
  });
});

export const teardown = Effect.fn("PluginLifecycle.teardown")(function* (
  pluginId: PluginId,
  activation: PluginActivation,
) {
  activation.controller.abort();
  // The shared deadline must interrupt cleanups even when teardown runs in a finalizer.
  const result = yield* Effect.forEach(
    activation.cleanups.toReversed(),
    (cleanup) =>
      runPluginCode({ pluginId, activation }, () => cleanup(), { afterStop: true }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("plugin cleanup failed", { pluginId, reason: error._tag }),
        ),
      ),
    { discard: true },
  ).pipe(Effect.interruptible, Effect.timeoutOption(CLEANUP_DEADLINE));
  if (Option.isNone(result)) yield* Effect.logWarning("plugin cleanup timed out", { pluginId });
  activation.ended.abort();
  yield* PubSub.shutdown(activation.publications);
});
