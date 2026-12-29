import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import { makePluginReplacements } from "./pluginReplacements.ts";
import { makePluginsConfig } from "./pluginsConfig.ts";
import { makePluginStartup } from "./pluginStartup.ts";

const testConfig = ServerConfig.layerTest(".", { prefix: "t3code-plugin-startup-" });
const id = PluginId.make("example");
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const file = path.join(stateDir, "plugins.json");
  const directory = path.join(stateDir, "plugin-starting");
  const config = yield* makePluginsConfig;
  const startup = yield* makePluginStartup(config);
  const leaveMarks = (...names: Array<string>) =>
    fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.andThen(
          Effect.forEach(names, (name) => fs.writeFileString(path.join(directory, name), "")),
        ),
      );
  return { fs, path, stateDir, file, directory, config, startup, leaveMarks };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom))("plugin startup", (it) => {
  it.effect("marks only running starts and releases the marker on failure or interruption", () =>
    Effect.gen(function* () {
      const { fs, directory, file, startup } = yield* fixture;
      const start = startup.withStarting(id, fs.readDirectory(directory));
      assert.deepStrictEqual(yield* start, [id]);
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
      assert.strictEqual(
        yield* Effect.flip(startup.withStarting(id, Effect.fail("failed"))),
        "failed",
      );
      yield* Effect.exit(startup.withStarting(id, Effect.interrupt));
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
      assert.isFalse(yield* fs.exists(file));

      yield* fs.remove(directory);
      yield* fs.writeFileString(directory, "blocked");
      assert.strictEqual(yield* startup.withStarting(id, Effect.succeed("started")), "started");
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("disables interrupted starts once without losing other settings or future fields", () =>
    Effect.gen(function* () {
      const { fs, file, directory, config, startup, leaveMarks } = yield* fixture;
      const example = {
        enabled: true,
        source: { type: "git" as const, url: "https://example.com/plugin.git", future: "keep" },
        installed: "abc",
        futureField: { keep: true },
      };
      const saved = {
        plugins: { example, other: { enabled: true } },
        agentTools: true,
        updates: { checkedAt: 123, future: true },
        futureOption: ["keep"],
      };
      yield* fs.writeFileString(file, JSON.stringify(saved));
      yield* leaveMarks(id, "second", ".DS_Store");
      yield* startup.recoverStarting(new Set());
      const crashed = (yield* config.current).plugins?.[id]?.crashed;
      assert.match(crashed ?? "", /^T3 Code stopped while this plugin was starting/);
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(file)), {
        ...saved,
        plugins: {
          ...saved.plugins,
          example: { ...example, enabled: false, crashed },
          second: { enabled: false, crashed },
        },
      });
      assert.deepStrictEqual(yield* fs.readDirectory(directory), [".DS_Store"]);
      yield* leaveMarks(id);
      yield* config.writeEnabled(id, true);
      yield* startup.withStarting(id, Effect.void);
      yield* startup.recoverStarting(new Set());
      assert.deepStrictEqual((yield* config.reread(false)).plugins?.[id], example);
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("retries a failed recovery without disabling the version restored by staging", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, file, directory, config, startup, leaveMarks } = yield* fixture;
      const target = path.join(stateDir, "plugins", id);
      const journal = path.join(stateDir, "plugin-staging", "interrupted");
      const record = { enabled: true, installed: "old" };
      yield* fs.makeDirectory(path.join(journal, "previous"), { recursive: true });
      yield* fs.writeFileString(path.join(journal, "target"), target);
      yield* fs.writeFileString(
        path.join(journal, "replaced.json"),
        JSON.stringify({ pluginId: id, record }),
      );
      yield* leaveMarks(id, "exited");
      yield* config.writeEnabled(id, true);
      const valid = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, "{");
      const interrupted = yield* makePluginReplacements(config);
      yield* Effect.flip(interrupted.recoverStaging);
      yield* fs.writeFileString(file, valid);
      assert.sameMembers(yield* fs.readDirectory(directory), [id, "exited"]);
      const replacements = yield* makePluginReplacements(config);
      const restored = yield* replacements.recoverStaging;
      const repaired = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, "{");
      yield* Effect.flip(startup.recoverStarting(restored));
      assert.strictEqual(yield* fs.readFileString(file), "{");
      assert.deepStrictEqual(yield* fs.readDirectory(directory), ["exited"]);

      yield* fs.writeFileString(file, repaired);
      const restarted = yield* makePluginsConfig;
      const next = yield* makePluginStartup(restarted);
      const nextReplacements = yield* makePluginReplacements(restarted);
      yield* next.recoverStarting(yield* nextReplacements.recoverStaging);
      const plugins = (yield* restarted.reread(false)).plugins;
      assert.deepStrictEqual(plugins?.[id], record);
      assert.isFalse(plugins?.exited?.enabled);
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("keeps the journal when a restored plugin's startup marker cannot be removed", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, directory, config, leaveMarks } = yield* fixture;
      const journal = path.join(stateDir, "plugin-staging", "interrupted");
      const record = { enabled: true, installed: "old" };
      yield* fs.makeDirectory(path.join(journal, "previous"), { recursive: true });
      yield* fs.writeFileString(path.join(journal, "target"), path.join(stateDir, "plugins", id));
      yield* fs.writeFileString(
        path.join(journal, "replaced.json"),
        JSON.stringify({ pluginId: id, record }),
      );
      yield* leaveMarks(id);
      const recover = Effect.gen(function* () {
        const startup = yield* makePluginStartup(config);
        const replacements = yield* makePluginReplacements(config);
        yield* startup.recoverStarting(yield* replacements.recoverStaging);
      });
      yield* recover.pipe(
        Effect.flip,
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (file, options) =>
            file === path.join(directory, id)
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
      assert.deepStrictEqual((yield* config.reread(false)).plugins?.[id], record);
      assert.isTrue(yield* fs.exists(journal));
      yield* config.writeEnabled(id, false);
      yield* recover;
      assert.deepStrictEqual((yield* config.reread(false)).plugins?.[id], {
        ...record,
        enabled: false,
      });
      assert.isFalse(yield* fs.exists(journal));
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("does not mistake a new crash for an old rollback after journal removal failed", () =>
    Effect.gen(function* () {
      const { fs, path, stateDir, config, startup, leaveMarks, directory } = yield* fixture;
      const journal = path.join(stateDir, "plugin-staging", "retry");
      yield* fs.makeDirectory(journal, { recursive: true });
      yield* fs.writeFileString(path.join(journal, "target"), path.join(stateDir, "plugins", id));
      yield* fs.writeFileString(
        path.join(journal, "replaced.json"),
        JSON.stringify({ pluginId: id, record: { enabled: true } }),
      );
      yield* leaveMarks(id);
      const replacements = yield* makePluginReplacements(config).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: (file, options) =>
            file === journal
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
      yield* Effect.flip(replacements.recoverStaging);
      assert.isTrue(yield* fs.exists(journal));
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
      yield* fs.writeFileString(path.join(directory, id), "next-start");
      const next = yield* makePluginReplacements(config);
      const file = path.join(stateDir, "plugins.json");
      const valid = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, "{");
      yield* Effect.flip(next.recoverStaging);
      yield* fs.writeFileString(file, valid);
      yield* startup.recoverStarting(yield* next.recoverStaging);
      assert.isFalse((yield* config.reread(false)).plugins?.[id]?.enabled);
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("clears a bystander's marker when its earlier cleanup failed", () =>
    Effect.gen(function* () {
      const { fs, directory, config } = yield* fixture;
      const startup = yield* makePluginStartup(config).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          remove: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "remove",
              }),
            ),
        }),
      );
      yield* startup.withStarting(id, Effect.void);
      yield* Effect.flip(startup.recoverStarting(new Set()));
      assert.isFalse((yield* config.reread(false)).plugins?.[id]?.enabled);
      assert.deepStrictEqual(yield* fs.readDirectory(directory), [id]);
      startup.recordCrash(PluginId.make("other"), "failed");
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("clears concurrent starts after saving a crash but keeps older unsaved markers", () =>
    Effect.gen(function* () {
      const { fs, file, directory, config, startup, leaveMarks } = yield* fixture;
      const bystander = PluginId.make("bystander");
      yield* config.writeEnabled(bystander, true);
      const valid = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, "{");
      yield* leaveMarks("earlier");
      yield* Effect.flip(startup.recoverStarting(new Set()));
      yield* fs.writeFileString(file, valid);

      yield* startup.withStarting(
        id,
        startup.withStarting(
          bystander,
          Effect.gen(function* () {
            const blocked = `${file}.crash-${process.pid}.tmp`;
            yield* fs.writeFileString(blocked, "");
            assert.throws(() => startup.recordCrash(id, "thrown in a timer"));
            assert.sameMembers(yield* fs.readDirectory(directory), [id, "bystander", "earlier"]);
            yield* fs.remove(blocked);
            yield* fs.remove(`${directory}/${id}`);
            yield* fs.makeDirectory(`${directory}/${id}`);
            startup.recordCrash(id, "thrown in a timer");
            assert.sameMembers(yield* fs.readDirectory(directory), ["earlier", id]);
            yield* fs.remove(`${directory}/${id}`, { recursive: true });
          }),
        ),
      );
      yield* startup.recoverStarting(new Set());
      const plugins = (yield* config.reread(false)).plugins;
      assert.deepStrictEqual(plugins?.[id], { enabled: false, crashed: "thrown in a timer" });
      assert.isTrue(plugins?.bystander?.enabled);
      assert.isFalse(plugins?.earlier?.enabled);
    }).pipe(Effect.provide(testConfig)),
  );
});
