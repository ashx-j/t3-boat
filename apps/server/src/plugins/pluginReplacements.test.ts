import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import { makePluginReplacements } from "./pluginReplacements.ts";
import { PluginInstallError } from "./pluginSources.ts";
import { makePluginsConfig } from "./pluginsConfig.ts";

const testConfig = ServerConfig.layerTest(".", { prefix: "t3code-plugin-replacements-" });
const id = PluginId.make("example");
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const config = yield* makePluginsConfig;
  const staging = path.join(stateDir, "plugin-staging");
  const target = path.join(stateDir, "plugins", "by-hand");
  const release = (dir: string, version: string) =>
    fs
      .makeDirectory(dir, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(dir, "version"), version)));
  const version = fs.readFileString(path.join(target, "version"));
  const start = makePluginReplacements(config);
  return { fs, path, stateDir, config, staging, target, release, version, start };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom))(
  "plugin replacements",
  (it) => {
    it.effect("keeps the original folder and absent record recoverable when commit fails", () =>
      Effect.gen(function* () {
        const { fs, path, config, staging, target, release, version, start } = yield* fixture;
        yield* release(target, "1");
        yield* Effect.gen(function* () {
          const journal = yield* start.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              remove: (file, options) =>
                path.basename(file) === "target"
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "remove",
                      }),
                    )
                  : fs.remove(file, options),
            }),
          );
          const { staged, replace } = yield* journal.stage();
          yield* release(staged, "2");
          const swap = yield* replace(id, target, undefined);
          yield* config.writeEnabled(id, true);
          assert.instanceOf(yield* Effect.flip(swap.commit), PluginInstallError);
          assert.isTrue(Option.isSome(yield* journal.unfinishedRollbackOf(id, target)));
          assert.strictEqual(yield* version, "2");
        }).pipe(Effect.scoped);

        yield* config.writeEnabled(PluginId.make("other"), true);
        assert.deepStrictEqual(yield* (yield* start).recoverStaging, new Set([id]));
        assert.strictEqual(yield* version, "1");
        assert.isFalse(yield* fs.exists(path.join(path.dirname(target), id)));
        assert.deepStrictEqual((yield* config.reread(false)).plugins, { other: { enabled: true } });
        assert.deepStrictEqual(yield* fs.readDirectory(staging), []);
      }).pipe(Effect.provide(testConfig)),
    );

    it.effect("blocks newer replacements when an older journal cannot be inspected", () =>
      Effect.gen(function* () {
        const { fs, path, staging, target, release, version, start } = yield* fixture;
        const dir = path.join(staging, "interrupted");
        yield* release(path.join(dir, "previous"), "1");
        yield* fs.writeFileString(path.join(dir, "target"), target);
        yield* release(target, "2");
        for (const method of ["readDirectory", "readFileString"] as const) {
          const journal = yield* start.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              [method]: () =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method,
                  }),
                ),
            }),
          );
          assert.instanceOf(yield* Effect.flip(journal.recoverStaging), PluginInstallError);
          const { staged, replace } = yield* journal.stage();
          yield* release(staged, "3");
          assert.instanceOf(yield* Effect.flip(replace(id, target, undefined)), PluginInstallError);
          assert.strictEqual(yield* version, "2");
        }
        yield* (yield* start).recoverStaging;
        assert.strictEqual(yield* version, "1");
      }).pipe(Effect.scoped, Effect.provide(testConfig)),
    );

    it.effect("puts a relative link back when moving the new version into place fails", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { fs, path, stateDir, staging, target, release, version, start } = yield* fixture;
        yield* release(path.join(stateDir, "source"), "1");
        yield* fs.makeDirectory(path.dirname(target));
        yield* fs.symlink("../source", target);
        const { replace } = yield* (yield* start).stage();
        const error = yield* Effect.flip(replace(id, target, undefined));
        assert.include(error.message, "Could not move the new version into place");
        assert.strictEqual(yield* fs.readLink(target), "../source");
        assert.strictEqual(yield* version, "1");
        assert.deepStrictEqual(yield* fs.readDirectory(staging), []);
      }).pipe(Effect.scoped, Effect.provide(testConfig)),
    );

    it.effect("keeps the journal until a restart can restore plugins.json too", () =>
      Effect.gen(function* () {
        const { fs, path, stateDir, config, staging, target, release, version, start } =
          yield* fixture;
        const file = path.join(stateDir, "plugins.json");
        const record = { enabled: true, availableUpdate: "2", futureField: { keep: true } };
        yield* release(target, "1");
        yield* config.writePlugin(id, () => record);
        yield* Effect.gen(function* () {
          const { staged, replace } = yield* (yield* start).stage();
          yield* release(staged, "2");
          const swap = yield* replace(id, target, (yield* config.current).plugins?.[id]);
          yield* fs.writeFileString(file, "{");
          assert.instanceOf(yield* Effect.flip(swap.rollBack), PluginInstallError);
        }).pipe(Effect.scoped);

        assert.strictEqual(yield* version, "1");
        yield* fs.writeFileString(file, JSON.stringify({ agentTools: true }));
        const restarted = yield* makePluginsConfig;
        const journal = yield* makePluginReplacements(restarted);
        assert.deepStrictEqual(yield* journal.recoverStaging, new Set([id]));
        assert.deepStrictEqual(yield* restarted.current, {
          agentTools: true,
          plugins: { [id]: record },
        });
        assert.deepStrictEqual(yield* fs.readDirectory(staging), []);
      }).pipe(Effect.provide(testConfig)),
    );

    it.effect("finds a failed restore by id or destination before the next replacement", () =>
      Effect.gen(function* () {
        const { fs, path, staging, target, release, version, start } = yield* fixture;
        let locked = true;
        const journal = yield* start.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            rename: (from, to) =>
              locked && path.basename(from) === "previous"
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                    }),
                  )
                : fs.rename(from, to),
          }),
        );
        yield* release(target, "1");
        yield* Effect.gen(function* () {
          const { staged, replace } = yield* journal.stage();
          yield* release(staged, "2");
          const swap = yield* replace(id, target, undefined);
          assert.include((yield* Effect.flip(swap.rollBack)).message, "Restart T3 Code");
        }).pipe(Effect.scoped);

        assert.isFalse(yield* fs.exists(target));
        const byFolder = yield* journal.unfinishedRollbackOf(PluginId.make("other"), target);
        assert.isTrue(Option.isSome(byFolder));
        const fallback = path.join(path.dirname(target), id);
        const pending = Option.getOrThrow(yield* journal.unfinishedRollbackOf(id, fallback));
        assert.strictEqual(pending.target, target);
        locked = false;
        yield* pending.rollBack;
        assert.strictEqual(yield* version, "1");
        assert.isTrue(Option.isNone(yield* journal.unfinishedRollbackOf(id, target)));

        const { staged, replace } = yield* journal.stage();
        yield* release(staged, "3");
        yield* (yield* replace(id, target, undefined)).commit;
        // A restart between commit and scope cleanup must leave the new version in place.
        assert.deepStrictEqual(yield* (yield* start).recoverStaging, new Set());
        assert.strictEqual(yield* version, "3");
        assert.deepStrictEqual(yield* fs.readDirectory(staging), []);
      }).pipe(Effect.scoped, Effect.provide(testConfig)),
    );

    it.effect("discards a failed rollback on removal so startup cannot reinstall it", () =>
      Effect.gen(function* () {
        const { fs, path, stateDir, staging, target, release, start } = yield* fixture;
        const journal = yield* start;
        yield* release(target, "1");
        const { staged, replace } = yield* journal.stage();
        yield* release(staged, "2");
        const swap = yield* replace(id, target, undefined);
        yield* fs.writeFileString(path.join(stateDir, "plugins.json"), "{");
        yield* Effect.flip(swap.rollBack);
        const pending = Option.getOrThrow(yield* journal.unfinishedRollbackOf(id, target));
        yield* pending.discard;
        yield* fs.remove(target, { recursive: true });
        assert.isTrue(Option.isNone(yield* journal.unfinishedRollbackOf(id, target)));
        yield* (yield* start).recoverStaging;
        assert.isFalse(yield* fs.exists(target));
        assert.deepStrictEqual(yield* fs.readDirectory(staging), []);
      }).pipe(Effect.scoped, Effect.provide(testConfig)),
    );

    it.effect("recovers only startup entries with destinations directly under plugins", () =>
      Effect.gen(function* () {
        const { fs, path, stateDir, staging, target, release, version, start } = yield* fixture;
        const outside = path.join(stateDir, "elsewhere");
        const stranded = path.join(staging, "stranded");
        const forged = path.join(staging, "forged");
        yield* release(path.join(stranded, "previous"), "1");
        yield* fs.writeFileString(path.join(stranded, "target"), target);
        yield* release(path.join(forged, "previous"), "2");
        yield* fs.writeFileString(path.join(forged, "target"), outside);

        const journal = yield* start;
        const { staged, replace } = yield* journal.stage();
        yield* release(staged, "3");
        yield* journal.recoverStaging;
        assert.strictEqual(yield* version, "1");
        assert.isFalse(yield* fs.exists(stranded));
        assert.isFalse(yield* fs.exists(outside));
        assert.isTrue(yield* fs.exists(path.join(forged, "previous")));
        assert.isTrue(yield* fs.exists(staged));
        assert.instanceOf(yield* Effect.flip(replace(id, outside, undefined)), PluginInstallError);
      }).pipe(Effect.scoped, Effect.provide(testConfig)),
    );
  },
);
