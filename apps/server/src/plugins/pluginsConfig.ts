// oxlint-disable-next-line effecttsgo/node-builtin-import -- Node exits immediately after a crash, so the write must be synchronous.
import * as NodeFS from "node:fs";

import { type PluginId, PluginInstallSource } from "@t3tools/contracts/plugins";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

export class PluginConfigError extends Schema.TaggedError<PluginConfigError>()(
  "PluginConfigError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not update ${this.path}. If it was edited by hand, fix or delete it.`;
  }
}

// Older builds must preserve fields written by newer ones, including inside known objects.
const futureFields = [Schema.Record(Schema.String, Schema.Json)] as const;
const storedSource = PluginInstallSource.mapMembers((members) =>
  members.map((source) => Schema.StructWithRest(source, futureFields)),
);

export const PluginConfigRecord = Schema.StructWithRest(
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    source: Schema.optionalKey(storedSource),
    installed: Schema.optionalKey(Schema.String),
    availableUpdate: Schema.optionalKey(Schema.String),
    crashed: Schema.optionalKey(Schema.String),
  }),
  futureFields,
);
export type PluginConfigRecord = typeof PluginConfigRecord.Type;

const PluginsConfigFile = Schema.StructWithRest(
  Schema.Struct({
    plugins: Schema.optionalKey(Schema.Record(Schema.String, PluginConfigRecord)),
    restoredRollbacks: Schema.optionalKey(
      Schema.Array(Schema.Struct({ journal: Schema.String, marker: Schema.NullOr(Schema.String) })),
    ),
    agentTools: Schema.optionalKey(Schema.Boolean),
    devPaths: Schema.optionalKey(Schema.Array(Schema.String)),
    updates: Schema.optionalKey(
      Schema.StructWithRest(Schema.Struct({ checkedAt: Schema.Number }), futureFields),
    ),
  }),
  futureFields,
);
type PluginsConfigFile = typeof PluginsConfigFile.Type;
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginsConfigFile));
const decodeConfigSync = Schema.decodeUnknownSync(Schema.fromJsonString(PluginsConfigFile));
const encodeConfig = Schema.encodeEffect(fromJsonStringPretty(PluginsConfigFile));
const encodeConfigSync = Schema.encodeSync(fromJsonStringPretty(PluginsConfigFile));

const withPlugin = (
  config: PluginsConfigFile,
  pluginId: PluginId,
  record: PluginConfigRecord | undefined,
): PluginsConfigFile => {
  const { [pluginId]: _replaced, ...others } = config.plugins ?? {};
  return { ...config, plugins: record === undefined ? others : { ...others, [pluginId]: record } };
};

const withoutCrash = ({ crashed: _cleared, ...record }: PluginConfigRecord) => record;

const withCrashes = (config: PluginsConfigFile, ids: ReadonlyArray<PluginId>, message: string) => {
  const plugins = { ...config.plugins };
  for (const id of ids) plugins[id] = { ...plugins[id], enabled: false, crashed: message };
  return { ...config, plugins };
};

export const makePluginsConfig = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configPath = path.join(stateDir, "plugins.json");
  const empty: PluginsConfigFile = {};
  const current = yield* Ref.make(empty);
  // Update checks and toggles share the same file, including the read before each write.
  const lock = yield* Semaphore.make(1);

  const read = fs.readFileString(configPath).pipe(
    Effect.flatMap(decodeConfig),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(empty)),
    Effect.mapError((cause) => new PluginConfigError({ path: configPath, cause })),
  );

  type Change = (config: PluginsConfigFile) => PluginsConfigFile;
  // A restored folder cannot start or accept a toggle until its rollback is durable.
  const pending = new Map<string, Change>();
  const save = Effect.fnUntraced(function* (update: Change) {
    const latest = yield* read;
    let next = latest;
    for (const restore of pending.values()) next = restore(next);
    next = update(next);
    if (next !== latest) {
      const contents = yield* encodeConfig(next).pipe(
        Effect.mapError((cause) => new PluginConfigError({ path: configPath, cause })),
      );
      yield* writeFileStringAtomically({ filePath: configPath, contents: `${contents}\n` }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new PluginConfigError({ path: configPath, cause })),
      );
    }
    pending.clear();
    yield* Ref.set(current, next);
    return next;
  });

  const write = Effect.fn("PluginsConfig.write")(
    (update: Change) => save(update).pipe(Effect.asVoid),
    lock.withPermits(1),
  );

  const reread = Effect.fn("PluginsConfig.reread")(function* (lenient: boolean) {
    const load = pending.size === 0 ? read : save((config) => config);
    const next = yield* lenient
      ? load.pipe(
          Effect.catchTags({
            PluginConfigError: (error) =>
              Effect.logWarning("ignoring unreadable plugins.json", { path: error.path }).pipe(
                Effect.as(empty),
              ),
          }),
        )
      : load;
    yield* Ref.set(current, next);
    return next;
  }, lock.withPermits(1));

  const writePlugin = (
    pluginId: PluginId,
    update: (record: PluginConfigRecord) => PluginConfigRecord | undefined,
  ) => write((config) => withPlugin(config, pluginId, update(config.plugins?.[pluginId] ?? {})));

  // Record the rollback in the same atomic write so cleanup retries preserve later user choices.
  const restorePlugin = Effect.fn("PluginsConfig.restorePlugin")(function* (
    journal: string,
    pluginId: PluginId,
    record: PluginConfigRecord | undefined,
    marker: string | null,
  ) {
    if (!pending.has(journal)) {
      pending.set(journal, (config) => {
        const restored = config.restoredRollbacks ?? [];
        if (restored.some((entry) => entry.journal === journal)) return config;
        return {
          ...withPlugin(config, pluginId, record),
          restoredRollbacks: [...restored, { journal, marker }],
        };
      });
    }
    const saved = yield* save((config) => config);
    return saved.restoredRollbacks?.find((entry) => entry.journal === journal)?.marker === marker;
  }, lock.withPermits(1));

  const finishRollback = Effect.fn("PluginsConfig.finishRollback")(function* (journal: string) {
    pending.delete(journal);
    yield* save((config) => {
      const { restoredRollbacks, ...rest } = config;
      if (!restoredRollbacks) return config;
      const remaining = restoredRollbacks.filter((entry) => entry.journal !== journal);
      if (remaining.length === restoredRollbacks.length) return config;
      return remaining.length === 0 ? rest : { ...rest, restoredRollbacks: remaining };
    });
  }, lock.withPermits(1));

  const recordCrash = (pluginId: PluginId, message: string) => {
    const file = NodeFS.lstatSync(configPath, { throwIfNoEntry: false });
    const target = file?.isSymbolicLink() ? NodeFS.realpathSync.native(configPath) : configPath;
    let last = empty;
    if (file) {
      const contents = NodeFS.readFileSync(target, "utf8");
      try {
        last = decodeConfigSync(contents);
      } catch {
        // Save the invalid edit before disabling the crashed plugin without restoring old opt-ins.
        NodeFS.copyFileSync(
          target,
          `${target}.invalid-${process.pid}`,
          NodeFS.constants.COPYFILE_EXCL,
        );
      }
    }
    const next = withCrashes(last, [pluginId], message);
    const temporary = `${target}.crash-${process.pid}.tmp`;
    NodeFS.writeFileSync(temporary, `${encodeConfigSync(next)}\n`, { mode: 0o600, flag: "wx" });
    NodeFS.renameSync(temporary, target);
  };

  return {
    current: Ref.get(current),
    reread,
    write,
    writePlugin,
    restorePlugin,
    finishRollback,
    writeEnabled: (pluginId: PluginId, enabled: boolean) =>
      writePlugin(pluginId, (record) => ({ ...withoutCrash(record), enabled })),
    clearCrash: (pluginId: PluginId) =>
      write((config) => {
        const record = config.plugins?.[pluginId];
        return record?.crashed === undefined
          ? config
          : withPlugin(config, pluginId, withoutCrash(record));
      }),
    writeCrashes: (ids: ReadonlyArray<PluginId>, message: string) =>
      write((config) => withCrashes(config, ids, message)),
    recordCrash,
    agentTools: Ref.get(current).pipe(Effect.map((config) => config.agentTools ?? false)),
    setAgentTools: (enabled: boolean) => write((config) => ({ ...config, agentTools: enabled })),
  };
});
