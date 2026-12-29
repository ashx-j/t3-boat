import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { makePluginsConfig, PluginConfigError } from "./pluginsConfig.ts";

const testConfig = ServerConfig.layerTest(".", { prefix: "t3code-plugins-config-" });
const id = PluginId.make("example");

it.layer(NodeServices.layer)("plugins.json", (it) => {
  it.effect("preserves external edits and concurrent changes across a crash and restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const config = yield* makePluginsConfig;
      yield* config.reread(true);
      assert.isFalse(yield* config.agentTools);

      const record = {
        source: { type: "git" as const, url: "https://example.com/plugin.git", ref: "main" },
        installed: "abc",
        availableUpdate: "def",
        futureField: { keep: true },
      };
      const saved = {
        plugins: { example: record, other: { enabled: true } },
        devPaths: [path.join(stateDir, "workbench")],
        updates: { checkedAt: 123 },
        futureOption: true,
      };
      yield* fs.writeFileString(path.join(stateDir, "plugins.json"), JSON.stringify(saved));
      yield* Effect.all([config.writeEnabled(id, true), config.setAgentTools(true)], {
        concurrency: 2,
      });
      assert.isTrue((yield* config.current).plugins?.[id]?.enabled);
      config.recordCrash(id, "failed in a timer");

      const restarted = yield* makePluginsConfig;
      assert.deepStrictEqual(yield* restarted.reread(true), {
        ...saved,
        agentTools: true,
        plugins: {
          ...saved.plugins,
          example: { ...record, enabled: false, crashed: "failed in a timer" },
        },
      });
      yield* restarted.clearCrash(id);
      assert.deepStrictEqual((yield* restarted.reread(false)).plugins?.[id], {
        ...record,
        enabled: false,
      });
      restarted.recordCrash(id, "stopped again");
      yield* restarted.writeEnabled(id, true);
      assert.deepStrictEqual((yield* restarted.reread(false)).plugins?.[id], {
        ...record,
        enabled: true,
      });
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("tolerates unreadable state at startup but refuses to overwrite it on a toggle", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const file = path.join(stateDir, "plugins.json");
      const config = yield* makePluginsConfig;
      const invalid = '{"agentTools":"false"}';
      yield* fs.writeFileString(file, invalid);
      assert.deepStrictEqual(yield* config.reread(true), {});
      assert.instanceOf(yield* Effect.flip(config.reread(false)), PluginConfigError);
      assert.instanceOf(yield* Effect.flip(config.writeEnabled(id, true)), PluginConfigError);
      assert.strictEqual(yield* fs.readFileString(file), invalid);
      config.recordCrash(id, "failed");
      const backup = (yield* fs.readDirectory(stateDir)).find((name) =>
        name.startsWith("plugins.json.invalid-"),
      );
      assert.isDefined(backup);
      assert.strictEqual(yield* fs.readFileString(path.join(stateDir, backup)), invalid);
      assert.strictEqual((yield* config.reread(false)).plugins?.[id]?.crashed, "failed");
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("crash recovery respects a removed config and writes through a replacement link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const file = path.join(stateDir, "plugins.json");
      const config = yield* makePluginsConfig;
      yield* config.setAgentTools(true);
      yield* fs.remove(file);
      config.recordCrash(id, "failed");
      assert.deepStrictEqual(yield* config.reread(false), {
        plugins: { example: { enabled: false, crashed: "failed" } },
      });

      if (!(yield* HostProcess.isWindows)) {
        const target = path.join(stateDir, "linked.json");
        yield* fs.rename(file, target);
        yield* fs.symlink(target, file);
        config.recordCrash(id, "failed again");
        assert.strictEqual(yield* fs.readLink(file), target);
        assert.strictEqual((yield* config.reread(false)).plugins?.[id]?.crashed, "failed again");
      }
    }).pipe(Effect.provide(testConfig)),
  );
});
