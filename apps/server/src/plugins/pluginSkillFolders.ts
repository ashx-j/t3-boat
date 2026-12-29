import type { PluginId, PluginManifest } from "@t3tools/contracts/plugins";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { parseClaudeSkillFrontmatter } from "../provider/Drivers/ClaudeSkills.ts";
import type { PluginSkill } from "./PluginHooks.ts";
import type { DiscoveredPlugin } from "./pluginDiscovery.ts";

const encodeClaudeManifest = Schema.encodeEffect(
  fromJsonStringPretty(Schema.Struct({ name: Schema.String, description: Schema.String })),
);

export const makePluginSkillFolders = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(stateDir, "plugin-agents");
  const folderOf = (id: PluginId) => path.join(root, id);
  const removeFolder = (target: string) => fs.remove(target, { recursive: true, force: true });
  const remove = (id: PluginId) => removeFolder(folderOf(id)).pipe(Effect.ignore);

  const prepare = Effect.fn("PluginSkillFolders.prepare")(
    function* (plugin: Extract<DiscoveredPlugin, { manifest: PluginManifest }>) {
      const target = folderOf(plugin.id);
      yield* removeFolder(target);
      const source = yield* fs
        .realPath(path.join(plugin.rootDir, "skills"))
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      if (!source?.startsWith(`${plugin.rootDir}${path.sep}`)) return undefined;
      if ((yield* fs.stat(source)).type !== "Directory") return undefined;

      // Claude loads commands, hooks and MCP servers too if it gets the plugin's own folder.
      const manifestDir = path.join(target, ".claude-plugin");
      yield* fs.makeDirectory(manifestDir, { recursive: true });
      const manifest = yield* encodeClaudeManifest({
        name: plugin.id,
        description: `Skills from the T3 Code plugin ${plugin.manifest.name}.`,
      });
      yield* fs.writeFileString(path.join(manifestDir, "plugin.json"), `${manifest}\n`);
      const skillsDir = path.join(target, "skills");
      yield* fs.copy(source, skillsDir);

      const skills: Array<PluginSkill> = [];
      const entries = yield* fs.readDirectoryEntries(skillsDir);
      for (const folder of directoryCandidateNames(entries).sort()) {
        const skillPath = path.join(skillsDir, folder, "SKILL.md");
        const contents = yield* fs
          .readFileString(skillPath)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (contents === undefined) continue;
        const metadata = yield* parseClaudeSkillFrontmatter(contents);
        if (metadata.kind === "malformed") continue;
        const fields = metadata.kind === "parsed" ? metadata : undefined;
        if (fields?.userInvocable === false) continue;
        skills.push({
          pluginId: plugin.id,
          pluginName: plugin.manifest.name,
          folder,
          path: skillPath,
          ...(fields?.name === undefined ? {} : { name: fields.name }),
          ...(fields?.description === undefined ? {} : { description: fields.description }),
        });
      }
      return { folder: { plugin: target, skills: skillsDir }, skills };
    },
    (effect, plugin) =>
      effect.pipe(
        Effect.onError(() => remove(plugin.id)),
        Effect.catchCause(() =>
          Effect.logWarning("could not prepare a plugin's skills for agents", {
            pluginId: plugin.id,
          }).pipe(Effect.as(undefined)),
        ),
      ),
  );

  return { prepare, remove, clear: removeFolder(root).pipe(Effect.ignore) };
});
