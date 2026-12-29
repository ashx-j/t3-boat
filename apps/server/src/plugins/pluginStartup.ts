// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node exits as soon as the crash monitor returns.
import * as NodeFS from "node:fs";

import { PluginId } from "@t3tools/contracts/plugins";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { type makePluginsConfig, PluginConfigError } from "./pluginsConfig.ts";

const isPluginId = Schema.is(PluginId);
const STOPPED_WHILE_STARTING =
  "T3 Code stopped while this plugin was starting, such as from process.exit, running out of memory or a loop that never ended.";

export const makePluginStartup = Effect.fn("PluginStartup.make")(function* (
  config: Pick<Effect.Success<typeof makePluginsConfig>, "writeCrashes" | "recordCrash">,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const directory = path.join(stateDir, "plugin-starting");
  const marker = (id: PluginId) => path.join(directory, id);

  const starting = new Set<PluginId>();
  const mark = (pluginId: PluginId) =>
    fs.makeDirectory(directory, { recursive: true }).pipe(
      // The synchronous crash monitor must see every marker as soon as the file exists.
      Effect.andThen(random.uuidV4().pipe(Effect.orDie)),
      Effect.flatMap((token) =>
        Effect.try({
          try: () => {
            const temporary = path.join(directory, `.${token}`);
            NodeFS.writeFileSync(temporary, token, { flag: "wx" });
            try {
              NodeFS.renameSync(temporary, marker(pluginId));
            } catch (cause) {
              NodeFS.rmSync(temporary, { force: true });
              throw cause;
            }
            starting.add(pluginId);
            return true;
          },
          catch: (cause) => new PluginConfigError({ path: marker(pluginId), cause }),
        }),
      ),
      Effect.catch(() =>
        Effect.logWarning("could not mark a plugin as starting", { pluginId }).pipe(
          Effect.as(false),
        ),
      ),
    );
  const unmark = (id: PluginId) =>
    fs.remove(marker(id), { force: true }).pipe(
      Effect.tap(() => Effect.sync(() => starting.delete(id))),
      Effect.ignore,
    );

  const withStarting = <A, E, R>(id: PluginId, start: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      mark(id),
      () => start,
      (marked) => (marked ? unmark(id) : Effect.void),
    );

  const recoverStarting = Effect.fn("PluginStartup.recoverStarting")(
    function* (rolledBack: ReadonlySet<PluginId>) {
      if ((yield* fs.lstat(directory)).type !== "Directory") return;
      const crashed: Array<PluginId> = [];
      for (const id of yield* fs.readDirectory(directory)) {
        if (!isPluginId(id) || (yield* fs.lstat(marker(id))).type !== "File") continue;
        if (!rolledBack.has(id)) crashed.push(id);
      }
      if (crashed.length === 0) return;
      yield* config.writeCrashes(crashed, STOPPED_WHILE_STARTING);
      yield* Effect.forEach(crashed, unmark, { discard: true });
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
    Effect.catchTags({
      PluginConfigError: (error) =>
        Effect.logWarning("could not update plugins.json", { path: error.path }),
      PlatformError: (error) =>
        Effect.logWarning("could not read plugin startup markers", { reason: error.reason._tag }),
    }),
  );

  const recordCrash = (pluginId: PluginId, message: string) => {
    config.recordCrash(pluginId, message);
    // An earlier startup may still have unsaved crash markers in the same directory.
    for (const id of starting) {
      try {
        NodeFS.rmSync(marker(id), { force: true });
      } catch {
        // The process is exiting. Keep clearing the other starts.
      }
    }
  };

  return { withStarting, recoverStarting, recordCrash };
});
