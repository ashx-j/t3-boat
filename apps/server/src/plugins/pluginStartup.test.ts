import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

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
      yield* config.writeEnabled(id, true);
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
      const replacements = yield* makePluginReplacements(config.writePlugin);
      const restored = yield* replacements.recoverStaging;
      const repaired = yield* fs.readFileString(file);
      yield* fs.writeFileString(file, "{");
      yield* startup.recoverStarting(restored);
      assert.strictEqual(yield* fs.readFileString(file), "{");
      assert.deepStrictEqual(yield* fs.readDirectory(directory), ["exited"]);

      yield* fs.writeFileString(file, repaired);
      const restarted = yield* makePluginsConfig;
      const next = yield* makePluginStartup(restarted);
      const nextReplacements = yield* makePluginReplacements(restarted.writePlugin);
      yield* next.recoverStarting(yield* nextReplacements.recoverStaging);
      const plugins = (yield* restarted.reread(false)).plugins;
      assert.deepStrictEqual(plugins?.[id], record);
      assert.isFalse(plugins?.exited?.enabled);
      assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("clears concurrent starts synchronously only after saving an attributed crash", () =>
    Effect.gen(function* () {
      const { fs, file, directory, config, startup, leaveMarks } = yield* fixture;
      yield* leaveMarks(id, "bystander");
      yield* config.writeEnabled(PluginId.make("bystander"), true);
      const blocked = `${file}.crash-${process.pid}.tmp`;
      yield* fs.writeFileString(blocked, "");
      assert.throws(() => startup.recordCrash(id, "thrown in a timer"));
      assert.sameMembers(yield* fs.readDirectory(directory), [id, "bystander"]);
      yield* fs.remove(blocked);
      startup.recordCrash(id, "thrown in a timer");
      assert.isFalse(yield* fs.exists(directory));
      yield* startup.recoverStarting(new Set());
      assert.deepStrictEqual((yield* config.reread(false)).plugins, {
        example: { enabled: false, crashed: "thrown in a timer" },
        bystander: { enabled: true },
      });
    }).pipe(Effect.provide(testConfig)),
  );
});
