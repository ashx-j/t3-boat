import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as PluginHooks from "./PluginHooks.ts";
import { discoverPlugins, PLUGIN_MANIFEST_FILE } from "./pluginDiscovery.ts";
import { makePluginSkillFolders } from "./pluginSkillFolders.ts";

const testConfig = ServerConfig.layerTest(".", { prefix: "t3code-plugin-skills-" });
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const pluginsDir = path.join(stateDir, "plugins");
  const source = path.join(pluginsDir, "Release helper");
  const skills = path.join(source, "skills");
  yield* fs.makeDirectory(skills, { recursive: true });
  yield* fs.writeFileString(
    path.join(source, PLUGIN_MANIFEST_FILE),
    JSON.stringify({
      id: "release",
      name: "Release helper",
      version: "1.0.0",
      engines: { t3: ">=0.1.0" },
    }),
  );
  const [plugin] = yield* discoverPlugins({ pluginsDir, devPaths: [] });
  assert.isDefined(plugin);
  if ("failure" in plugin) assert.fail(plugin.failure.message);
  const target = path.join(stateDir, "plugin-agents", plugin.id);
  const writeSkill = Effect.fn(function* (name: string, contents: string) {
    const dir = path.join(skills, name);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, "SKILL.md"), contents);
  });
  return { fs, path, source, skills, plugin, target, writeSkill };
});

it.layer(NodeServices.layer)("plugin skill folders", (it) => {
  it.effect("copies only skills and reads each listing once per activation", () =>
    Effect.gen(function* () {
      const { fs, path, source, plugin, target, writeSkill } = yield* fixture;
      yield* fs.makeDirectory(path.join(source, "commands"));
      yield* fs.writeFileString(path.join(source, "commands", "release.md"), "Command");
      yield* writeSkill("release.notes", "---\nname: notes\ndescription: Draft: notes\n---\n");
      yield* writeSkill("plain", "No frontmatter");
      yield* writeSkill("hidden", "---\nuser-invocable: no\n---\n");
      yield* writeSkill("broken", "---\nname: one\nname: two\n---\n");

      const reads: Array<string> = [];
      const folders = yield* makePluginSkillFolders.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) => {
            if (file.endsWith("SKILL.md")) reads.push(file);
            return fs.readFileString(file, encoding);
          },
        }),
      );
      const prepared = yield* folders.prepare(plugin);
      assert.isDefined(prepared);
      const hooks = yield* PluginHooks.PluginHooks;
      yield* hooks.setSkillFolders([prepared.folder], prepared.skills);
      const skills = path.join(target, "skills");
      assert.deepStrictEqual((yield* hooks.agentContext)?.skillFolders, [
        { plugin: target, skills },
      ]);
      assert.deepStrictEqual((yield* fs.readDirectory(target)).sort(), [
        ".claude-plugin",
        "skills",
      ]);
      assert.deepStrictEqual(
        JSON.parse(yield* fs.readFileString(path.join(target, ".claude-plugin", "plugin.json"))),
        { name: "release", description: "Skills from the T3 Code plugin Release helper." },
      );
      const skillPath = (name: string) => path.join(skills, name, "SKILL.md");
      assert.isTrue(yield* fs.exists(skillPath("hidden")));
      const common = { pluginId: plugin.id, pluginName: "Release helper" };
      assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).skills, [
        { ...common, folder: "plain", path: skillPath("plain") },
        {
          ...common,
          folder: "release.notes",
          path: skillPath("release.notes"),
          name: "notes",
          description: "Draft: notes",
        },
      ]);
      assert.deepStrictEqual(reads, ["broken", "hidden", "plain", "release.notes"].map(skillPath));

      yield* writeSkill("plain", "---\nname: changed\n---\n");
      assert.strictEqual(yield* fs.readFileString(skillPath("plain")), "No frontmatter");
      assert.strictEqual((yield* folders.prepare(plugin))?.skills[0]?.name, "changed");
      yield* folders.remove(plugin.id);
      assert.isFalse(yield* fs.exists(target));
      assert.isTrue(yield* fs.exists(source));
    }).pipe(Effect.provide(Layer.merge(PluginHooks.layer, testConfig))),
  );

  it.effect("copies a linked skills directory only when it resolves inside the plugin", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const { fs, path, source, plugin, skills, writeSkill } = yield* fixture;
      const folders = yield* makePluginSkillFolders;
      yield* writeSkill("notes", "Draft release notes");
      const original = path.join(source, "shared");
      yield* fs.rename(skills, original);
      yield* fs.symlink(original, skills);
      const prepared = yield* folders.prepare(plugin);
      assert.isDefined(prepared);
      assert.strictEqual(prepared.skills[0]?.folder, "notes");
      assert.strictEqual((yield* fs.lstat(prepared.folder.skills)).type, "Directory");

      const outside = source + "-other";
      yield* fs.rename(original, outside);
      yield* fs.remove(skills);
      yield* fs.symlink(outside, skills);
      assert.isUndefined(yield* folders.prepare(plugin));
      assert.isFalse(yield* fs.exists(prepared.folder.plugin));
      assert.isTrue(yield* fs.exists(outside));
    }).pipe(Effect.provide(testConfig)),
  );

  it.effect("clears abandoned folders and removes partial or obsolete copies", () =>
    Effect.gen(function* () {
      const { fs, path, plugin, target, skills, writeSkill } = yield* fixture;
      const folders = yield* makePluginSkillFolders;
      yield* writeSkill("hidden", "---\nuser-invocable: false\n---\n");
      assert.deepStrictEqual((yield* folders.prepare(plugin))?.skills, []);
      const abandoned = path.join(path.dirname(target), "uninstalled");
      yield* fs.makeDirectory(abandoned);
      yield* folders.clear;
      assert.isFalse(yield* fs.exists(abandoned));
      assert.isFalse(yield* fs.exists(target));

      const failing = yield* makePluginSkillFolders.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          copy: (from, to) => fs.copy(path.join(from, "missing"), to),
        }),
      );
      assert.isUndefined(yield* failing.prepare(plugin));
      assert.isFalse(yield* fs.exists(target));

      assert.isDefined(yield* folders.prepare(plugin));
      yield* fs.remove(skills, { recursive: true });
      assert.isUndefined(yield* folders.prepare(plugin));
      assert.isFalse(yield* fs.exists(target));
    }).pipe(Effect.provide(testConfig)),
  );
});
