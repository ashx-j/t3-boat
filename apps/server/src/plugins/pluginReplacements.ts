import { PluginId } from "@t3tools/contracts/plugins";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { PluginInstallError } from "./pluginSources.ts";
import { type makePluginsConfig, PluginConfigRecord } from "./pluginsConfig.ts";

const ReplacedRecord = Schema.fromJsonString(
  Schema.Struct({ pluginId: PluginId, record: Schema.optionalKey(PluginConfigRecord) }),
);
const decodeReplaced = Schema.decodeUnknownEffect(ReplacedRecord);
const encodeReplaced = Schema.encodeEffect(ReplacedRecord);

export const makePluginReplacements = Effect.fn("PluginReplacements.make")(function* (
  config: Pick<Effect.Success<typeof makePluginsConfig>, "restorePlugin" | "finishRollback">,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const pluginsDir = path.resolve(stateDir, "plugins");
  const stagingRoot = path.join(stateDir, "plugin-staging");
  const starting = path.join(stateDir, "plugin-starting");
  const unfinished = new Map<string, string>();
  // An unidentified journal could undo a later installation on the next restart.
  let inspectionError: PluginInstallError | undefined;
  const cannotInspect = (cause: unknown) =>
    new PluginInstallError({
      reason: "Could not read the plugin install journal. Restore access and restart T3 Code.",
      cause,
    });
  // Take the snapshot before requests can create staging folders of their own.
  const leftovers = yield* fs.readDirectory(stagingRoot).pipe(
    Effect.catch((cause) => {
      if (cause.reason._tag !== "NotFound") inspectionError = cannotInspect(cause);
      return Effect.succeed([]);
    }),
  );

  const isPluginFolder = (target: string) =>
    target === path.resolve(target) && path.dirname(target) === pluginsDir;
  // A relative symlink can be dangling while it is in staging.
  const entryExists = (file: string) =>
    fs.lstat(file).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    );
  const move = (from: string, to: string, reason: string) =>
    fs.rename(from, to).pipe(Effect.mapError((cause) => new PluginInstallError({ reason, cause })));
  const remove = (folder: string) => fs.remove(folder, { recursive: true, force: true });
  const readJournalFile = (dir: string, name: string) =>
    fs.readFileString(path.join(dir, name)).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    );
  const readReplaced = (dir: string) =>
    readJournalFile(dir, "replaced.json").pipe(
      Effect.flatMap((raw) => Effect.transposeOption(Option.map(raw, decodeReplaced))),
    );
  const removeJournal = (dir: string) =>
    remove(dir).pipe(Effect.andThen(config.finishRollback(path.basename(dir)).pipe(Effect.ignore)));

  const rollBack = Effect.fn("PluginReplacements.rollBack")(
    function* (dir: string, target: string, restored?: Set<PluginId>) {
      const previous = path.join(dir, "previous");
      if (yield* entryExists(previous)) {
        const failed = path.join(dir, "failed");
        if (yield* entryExists(target)) {
          yield* remove(failed);
          yield* fs.rename(target, failed);
        }
        yield* fs.makeDirectory(pluginsDir, { recursive: true });
        yield* fs.rename(previous, target);
      }
      // A retry after the rename still needs to restore the record.
      const replaced = yield* readReplaced(dir);
      if (Option.isSome(replaced)) {
        const { pluginId, record } = replaced.value;
        // The folder is back even if saving its settings has to wait for the next recovery.
        restored?.add(pluginId);
        const directory = yield* fs
          .lstat(starting)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
        const file = path.join(starting, pluginId);
        const marker =
          directory?.type === "Directory"
            ? yield* fs
                .readFileString(file)
                .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)))
            : null;
        // A leftover journal may outlive the restored plugin's next start.
        if (yield* config.restorePlugin(path.basename(dir), pluginId, record, marker)) {
          if (marker !== null) yield* fs.remove(file, { force: true });
        } else {
          restored?.delete(pluginId);
        }
      }
      yield* removeJournal(dir);
      return Option.getOrUndefined(replaced)?.pluginId;
    },
    (effect, dir, target, _restored?: Set<PluginId>) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (exit._tag === "Success") unfinished.delete(target);
            else unfinished.set(target, dir);
          }),
        ),
      ),
    Effect.mapError(
      (cause) =>
        new PluginInstallError({
          reason: "Could not put the previous version back. Restart T3 Code to finish.",
          cause,
        }),
    ),
  );

  const unfinishedRollbackOf = Effect.fn("PluginReplacements.unfinishedRollbackOf")(function* (
    pluginId: PluginId,
    folder: string,
  ) {
    if (inspectionError) return yield* inspectionError;
    for (const [target, dir] of unfinished) {
      // Moving the failed version aside can leave a hand-named folder undiscoverable.
      if (target !== folder) {
        const replaced = yield* readReplaced(dir).pipe(Effect.mapError(cannotInspect));
        if (Option.getOrUndefined(replaced)?.pluginId !== pluginId) continue;
      }
      return Option.some({
        target,
        rollBack: rollBack(dir, target),
        discard: removeJournal(dir).pipe(
          Effect.mapError(
            (cause) =>
              new PluginInstallError({ reason: "Could not delete an unfinished install.", cause }),
          ),
          Effect.tap(() => Effect.sync(() => unfinished.delete(target))),
        ),
      });
    }
    return Option.none();
  });

  const recoverEntry = (entry: string, restored: Set<PluginId>) => {
    const dir = path.join(stagingRoot, entry);
    return Effect.gen(function* () {
      if ((yield* fs.lstat(dir)).type !== "Directory") return;
      const target = yield* readJournalFile(dir, "target");
      if (Option.isNone(target)) {
        yield* remove(dir).pipe(Effect.ignore);
        return;
      }
      if (!isPluginFolder(target.value)) {
        yield* Effect.logWarning("ignoring a plugin staging folder with a foreign destination", {
          path: dir,
        });
        return;
      }
      yield* rollBack(dir, target.value, restored);
    }).pipe(
      Effect.catch((cause) => {
        if (cause._tag === "PlatformError") inspectionError = cannotInspect(cause);
        return Effect.logWarning("could not recover an interrupted plugin install", {
          path: dir,
        }).pipe(Effect.as(undefined));
      }),
    );
  };

  const recoverStaging = Effect.gen(function* () {
    const restored = new Set<PluginId>();
    for (const entry of leftovers) yield* recoverEntry(entry, restored);
    return restored;
  });

  const stage = Effect.fn("PluginReplacements.stage")(function* () {
    const dir = path.join(stagingRoot, yield* random.uuidV4().pipe(Effect.orDie));
    const staged = path.join(dir, "plugin");
    const marker = path.join(dir, "target");
    // Once journaled, this folder may hold the only copy of the previous version.
    let journaled = false;
    yield* Effect.addFinalizer(() => (journaled ? Effect.void : remove(dir).pipe(Effect.ignore)));
    yield* fs
      .makeDirectory(dir, { recursive: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PluginInstallError({ reason: "Could not create the staging folder.", cause }),
        ),
      );

    const replace = Effect.fn("PluginReplacements.replace")(function* (
      pluginId: PluginId,
      target: string,
      record: PluginConfigRecord | undefined,
    ) {
      if (!isPluginFolder(target)) {
        return yield* new PluginInstallError({ reason: "Expected an installed plugin folder." });
      }
      if (Option.isSome(yield* unfinishedRollbackOf(pluginId, target))) {
        return yield* new PluginInstallError({
          reason: "Finish the previous rollback before replacing this plugin.",
        });
      }
      yield* encodeReplaced({ pluginId, ...(record === undefined ? {} : { record }) }).pipe(
        Effect.flatMap((contents) => fs.writeFileString(path.join(dir, "replaced.json"), contents)),
        Effect.andThen(fs.writeFileString(marker, target)),
        Effect.mapError(
          (cause) => new PluginInstallError({ reason: "Could not prepare the swap.", cause }),
        ),
      );
      journaled = true;
      unfinished.set(target, dir);
      const rollback = rollBack(dir, target);
      yield* move(
        target,
        path.join(dir, "previous"),
        "Could not move the installed version aside.",
      ).pipe(
        Effect.andThen(move(staged, target, "Could not move the new version into place.")),
        Effect.tapError(() => rollback),
      );

      // Removing the marker first prevents a crash during cleanup from undoing the commit.
      const commit = fs.remove(marker).pipe(
        Effect.mapError(
          (cause) =>
            new PluginInstallError({ reason: "Could not commit the plugin replacement.", cause }),
        ),
        Effect.andThen(
          Effect.sync(() => {
            unfinished.delete(target);
            journaled = false;
          }),
        ),
      );
      return { commit, rollBack: rollback };
    });

    return { staged, replace };
  });

  return { stage, unfinishedRollbackOf, recoverStaging };
});
