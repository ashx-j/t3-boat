import { type PluginInstallSource, PluginManifest } from "@t3tools/contracts/plugins";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { STATUS_UPSTREAM_REFRESH_ENV } from "../vcs/GitVcsDriverCore.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { readPluginManifestFile } from "./pluginDiscovery.ts";
import { commitFromLsRemote, lsRemotePatterns } from "./pluginUpdates.ts";

type GitSource = Extract<PluginInstallSource, { readonly type: "git" }>;

export class PluginInstallError extends Schema.TaggedError<PluginInstallError>()(
  "PluginInstallError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest));

const shownUrl = (raw: string) => {
  if (!URL.canParse(raw)) {
    // Preserve local paths and scp-style remotes, but never echo a malformed credentialed URL.
    return raw.includes("://") ? "[redacted]" : raw.replace(/[?#].*$/s, "");
  }
  const url = new URL(raw);
  if (!url.username && !url.password && !url.search && !url.hash) return raw;
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const shownSource = (source: PluginInstallSource): PluginInstallSource =>
  source.type === "git" ? { ...source, url: shownUrl(source.url) } : source;

const gitFailure = (
  operation: "clone" | "ls-remote",
  source: GitSource,
  result: ProcessRunner.ProcessRunOutput,
) => {
  // Git can print just part of a credential, including decoded user info without the scheme.
  const detail = shownUrl(source.url) === source.url ? result.stderr.trim().slice(-300) : "";
  return new PluginInstallError({
    reason: `git ${operation} failed: ${detail || `exit ${result.code}`}`,
  });
};

export const makePluginSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const runner = yield* ProcessRunner.ProcessRunner;

  const readSourceManifest = Effect.fn("PluginSources.readSourceManifest")(function* (
    folder: string,
  ) {
    const read = yield* readPluginManifestFile(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    switch (read._tag) {
      case "Missing":
        return yield* new PluginInstallError({ reason: "The source has no t3-plugin.json." });
      case "TooLarge":
        return yield* new PluginInstallError({
          reason: `The source's t3-plugin.json is larger than ${read.limit} bytes.`,
        });
      case "Read":
        return yield* decodeManifest(read.raw).pipe(
          Effect.mapError(
            (cause) =>
              new PluginInstallError({
                reason: "The source's t3-plugin.json is not a valid manifest.",
                cause,
              }),
          ),
        );
    }
  });

  const runGit = Effect.fn("PluginSources.runGit")(function* (args: ReadonlyArray<string>) {
    const env = yield* HostProcess.Environment;
    return yield* runner
      .run({
        command: "git",
        args,
        timeout: "2 minutes",
        env: {
          ...env,
          ...unsetInheritedRepositoryEnv(env, platform),
          ...STATUS_UPSTREAM_REFRESH_ENV,
          GIT_ALLOW_PROTOCOL: "https:http:ssh:git:file",
        },
      })
      .pipe(
        Effect.mapError((cause) => new PluginInstallError({ reason: "Could not run git.", cause })),
      );
  });

  const fetchSource = Effect.fn("PluginSources.fetchSource")(function* (
    source: PluginInstallSource,
    into: string,
  ) {
    if (source.type === "path") {
      const missing = (cause: unknown) =>
        new PluginInstallError({ reason: `${source.path} does not exist on the server.`, cause });
      // FileSystem.copy preserves symlinks, but a staged copy must outlive the source folder.
      const from = yield* fs.realPath(path.resolve(source.path)).pipe(Effect.mapError(missing));
      const info = yield* fs.stat(from).pipe(Effect.mapError(missing));
      if (info.type !== "Directory") {
        return yield* new PluginInstallError({ reason: `${source.path} is not a folder.` });
      }
      // A mistaken path can name an entire home folder. Validate before copying anything.
      yield* readSourceManifest(from);
      yield* fs
        .copy(from, into)
        .pipe(
          Effect.mapError(
            (cause) => new PluginInstallError({ reason: `Could not copy ${source.path}.`, cause }),
          ),
        );
      return undefined;
    }
    const result = yield* runGit([
      "clone",
      "--depth",
      "1",
      ...(source.ref === undefined ? [] : ["--branch", source.ref]),
      "--",
      source.url,
      into,
    ]);
    if (result.code !== 0) return yield* gitFailure("clone", source, result);
    const head = yield* runGit(["-C", into, "rev-parse", "HEAD"]).pipe(Effect.option);
    // The clone's config can contain the original URL with credentials.
    yield* fs
      .remove(path.join(into, ".git"), { recursive: true, force: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PluginInstallError({ reason: "Could not remove the clone's Git metadata.", cause }),
        ),
      );
    return head._tag === "Some" && head.value.code === 0 ? head.value.stdout.trim() : undefined;
  });

  const remoteCommit = Effect.fn("PluginSources.remoteCommit")(function* (source: GitSource) {
    const result = yield* runGit(["ls-remote", "--", source.url, ...lsRemotePatterns(source.ref)]);
    if (result.code !== 0) return yield* gitFailure("ls-remote", source, result);
    return commitFromLsRemote(result.stdout, source.ref);
  });

  const folderKey = (folder: string) =>
    platform === "win32" || platform === "darwin"
      ? path.resolve(folder).toLowerCase()
      : path.resolve(folder);

  const sameSource = (
    recorded: PluginInstallSource | undefined,
    next: PluginInstallSource | undefined,
  ) => {
    if (recorded === undefined || next === undefined) return recorded === next;
    switch (next.type) {
      case "path":
        return recorded.type === "path" && folderKey(recorded.path) === folderKey(next.path);
      case "git":
        return recorded.type === "git" && recorded.url === next.url;
    }
  };

  return { readSourceManifest, fetchSource, remoteCommit, sameSource };
});
