import * as NodeDiagnosticsChannel from "node:diagnostics_channel";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Directory junctions work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";

import { makePluginActivation, type PluginPublication } from "./PluginApi.ts";
import { makeFacadeContext, pluginCodeScope } from "./api/facade.ts";
import { discoverPlugins } from "./pluginDiscovery.ts";
import { loadDefinition, teardown } from "./pluginLifecycle.ts";

const pluginId = PluginId.make("example");
const entry = "./server.cjs";

const linkedPlugin = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-load-" });
  const folder = path.join(root, "example");
  const link = path.join(root, "linked");
  yield* fs.makeDirectory(folder);
  yield* fs.writeFileString(
    path.join(folder, "t3-plugin.json"),
    JSON.stringify({
      id: pluginId,
      name: "Example",
      version: "1.0.0",
      engines: { t3: ">=0.1.0" },
      server: entry,
    }),
  );
  yield* Effect.promise(() => NodeFSP.symlink(folder, link, "junction"));
  const [plugin] = yield* discoverPlugins({
    pluginsDir: path.join(root, "plugins"),
    devPaths: [link],
  });
  assert.isDefined(plugin);
  assert.isTrue("manifest" in plugin);
  return { fs, path, plugin, folder, file: path.join(folder, entry) };
});

it.layer(NodeServices.layer)("loadDefinition", (it) => {
  it.effect("reloads the linked entry and its dependencies under the plugin's identity", () =>
    Effect.gen(function* () {
      const { fs, path, plugin, folder, file } = yield* linkedPlugin;
      const dependency = path.join(folder, "version.cjs");
      const loads: Array<unknown> = [];
      const channel = NodeDiagnosticsChannel.channel("t3.test.plugin.load");
      const observe = (version: unknown) => loads.push([version, pluginCodeScope.getStore()]);
      channel.subscribe(observe);
      yield* Effect.addFinalizer(() => Effect.sync(() => channel.unsubscribe(observe)));

      const report =
        'require("node:diagnostics_channel").channel("t3.test.plugin.load").publish(require("./version.cjs"));';
      yield* fs.writeFileString(dependency, "module.exports = 1;");
      yield* fs.writeFileString(
        file,
        `${report} module.exports = { activate: function first() {} };`,
      );
      assert.strictEqual((yield* loadDefinition(plugin, entry)).activate.name, "first");
      yield* fs.writeFileString(dependency, "module.exports = 2;");
      yield* fs.writeFileString(
        file,
        `${report} exports.default = { activate: function second() {} };`,
      );
      assert.strictEqual((yield* loadDefinition(plugin, entry)).activate.name, "second");
      assert.deepStrictEqual(loads, [
        [1, { pluginId }],
        [2, { pluginId }],
      ]);
      assert.isUndefined(pluginCodeScope.getStore());
    }),
  );

  it.effect("rejects a directory and an escaping link before executing either entry", () =>
    Effect.gen(function* () {
      const { fs, path, plugin, folder, file } = yield* linkedPlugin;
      const outside = `${folder}-other`;
      const code = 'throw new Error("unexpected entry execution");';
      yield* fs.makeDirectory(file);
      yield* fs.writeFileString(path.join(file, "index.js"), code);
      const directory = yield* loadDefinition(plugin, entry).pipe(Effect.flip);
      assert.include(directory.message, "not a file");

      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(path.join(outside, entry), code);
      yield* Effect.promise(() => NodeFSP.symlink(outside, path.join(folder, "lib"), "junction"));
      const escaped = yield* loadDefinition(plugin, "./lib/server.cjs").pipe(Effect.flip);
      assert.include(escaped.message, "outside the plugin folder");
    }),
  );

  it.effect("returns plugin code failures for invalid exports and throws during load", () =>
    Effect.gen(function* () {
      const { fs, plugin, file } = yield* linkedPlugin;
      yield* fs.writeFileString(file, "module.exports = { activate: true };");
      const invalid = yield* loadDefinition(plugin, entry).pipe(Effect.flip);
      assert.include(invalid.message, "activate function");
      yield* fs.writeFileString(file, 'throw new Error("failed on load");');
      const thrown = yield* loadDefinition(plugin, entry).pipe(Effect.flip);
      assert.strictEqual(thrown._tag, "PluginCodeError");
      assert.strictEqual(thrown.message, "failed on load");
    }),
  );
});

it.effect(
  "stops handlers before cleanup and keeps API calls available through the last cleanup",
  () =>
    Effect.gen(function* () {
      const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
      const facade = makeFacadeContext({
        pluginId,
        activation,
        context: yield* Effect.context<never>(),
      });
      const events: Array<string> = [];
      let cleanupOwner: ReturnType<typeof pluginCodeScope.getStore>;
      facade.onStop(() => events.push("stopped"));
      activation.cleanups.push(
        async () => {
          events.push(await facade.call(Effect.succeed("saved")));
          cleanupOwner = pluginCodeScope.getStore();
        },
        () => {
          events.push("failed");
          throw new Error("cleanup failed");
        },
      );
      yield* teardown(pluginId, activation);
      assert.deepStrictEqual(events, ["stopped", "failed", "saved"]);
      assert.strictEqual(cleanupOwner?.activation, activation);
      assert.isTrue(activation.ended.signal.aborted);
      assert.isTrue(yield* PubSub.isShutdown(activation.publications));
    }),
);

it.effect("shares one 5 second deadline across cleanups even in an uninterruptible finalizer", () =>
  Effect.gen(function* () {
    const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hanging = Promise.withResolvers<void>();
    activation.cleanups.push(
      () => {
        hanging.resolve();
        return new Promise<never>(() => {});
      },
      () => {
        started.resolve();
        return release.promise;
      },
    );
    const closing = yield* teardown(pluginId, activation).pipe(
      Effect.uninterruptible,
      Effect.forkChild,
    );
    yield* Effect.promise(() => started.promise);
    yield* TestClock.adjust("3 seconds");
    release.resolve();
    yield* Effect.promise(() => hanging.promise);
    assert.isFalse(activation.ended.signal.aborted);
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(closing);
    assert.isTrue(activation.ended.signal.aborted);
    assert.isTrue(yield* PubSub.isShutdown(activation.publications));
  }),
);
