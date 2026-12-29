import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { makePluginSources, PluginInstallError, shownSource } from "./pluginSources.ts";

const manifest = { id: "example", name: "Example", version: "1.0.0", engines: { t3: ">=0.1.0" } };
const testLayer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

it.layer(testLayer)("plugin sources", (it) => {
  it.effect("validates the folder manifest before copying anything into staging", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { fetchSource, readSourceManifest } = yield* makePluginSources;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-source-" });
      const folder = path.join(root, "source");
      const source = { type: "path", path: folder } as const;
      const into = path.join(root, "staged");
      yield* fs.makeDirectory(folder);
      const file = path.join(folder, "t3-plugin.json");
      yield* fs.writeFileString(path.join(folder, "notes.txt"), "original");
      const missing = yield* fetchSource(source, into).pipe(Effect.flip);
      assert.strictEqual(missing.message, "The source has no t3-plugin.json.");
      assert.isFalse(yield* fs.exists(into));

      yield* fs.writeFileString(file, JSON.stringify({ id: "example" }));
      const invalid = yield* fetchSource(source, into).pipe(Effect.flip);
      assert.include(invalid.message, "not a valid manifest");
      assert.isFalse(yield* fs.exists(into));

      yield* fs.writeFileString(file, JSON.stringify(manifest).padEnd(65537));
      const oversized = yield* fetchSource(source, into).pipe(Effect.flip);
      assert.include(oversized.message, "larger than 65536 bytes");
      assert.isFalse(yield* fs.exists(into));

      yield* fs.writeFileString(file, JSON.stringify(manifest));
      assert.isUndefined(yield* fetchSource(source, into));
      yield* fs.writeFileString(path.join(folder, "notes.txt"), "changed");
      assert.strictEqual(yield* fs.readFileString(path.join(into, "notes.txt")), "original");
      assert.deepStrictEqual(yield* readSourceManifest(into), manifest);

      if (!(yield* HostProcess.isWindows)) {
        const alias = path.join(root, "alias");
        const copy = path.join(root, "copy");
        yield* fs.symlink("source", alias);
        yield* fetchSource({ type: "path", path: alias }, copy);
        yield* fs.remove(folder, { recursive: true });
        assert.deepStrictEqual(yield* readSourceManifest(copy), manifest);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("compares resolved folders and exact repository URLs independently of the ref", () =>
    Effect.gen(function* () {
      const { sameSource } = yield* makePluginSources;
      const folder = { type: "path", path: "checkout" } as const;
      const repo = { type: "git", url: "https://example.invalid/plugin.git" } as const;
      assert.isTrue(sameSource(folder, { ...folder, path: "./checkout/" }));
      assert.isFalse(sameSource(folder, { ...folder, path: "other" }));
      assert.isFalse(sameSource(folder, repo));
      assert.isTrue(sameSource(repo, { ...repo, ref: "v1" }));
      assert.isFalse(sameSource(repo, { ...repo, url: "https://example.invalid/other.git" }));
      assert.isFalse(sameSource(repo, undefined));
      assert.isTrue(sameSource(undefined, undefined));
      const mac = yield* makePluginSources.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      assert.isTrue(mac.sameSource(folder, { ...folder, path: "Checkout" }));
    }),
  );

  it.effect("keeps Git noninteractive and credentials out of display and failure messages", () =>
    Effect.gen(function* () {
      const source = {
        type: "git",
        url: "https://user:secret-token@example.invalid/plugin.git?token=secret-query#secret-fragment",
        ref: "v1",
      } as const;
      const plain = { ...source, url: "https://example.invalid/plugin.git" };
      assert.deepStrictEqual(shownSource(source), plain);
      const { fetchSource, remoteCommit } = yield* makePluginSources.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: ({ env, args }) => {
            assert.include(env, {
              GCM_INTERACTIVE: "never",
              GIT_TERMINAL_PROMPT: "0",
              GIT_ASKPASS: "",
              SSH_ASKPASS: "",
              SSH_ASKPASS_REQUIRE: "never",
              GIT_ALLOW_PROTOCOL: "https:http:ssh:git:file",
            });
            const url = args[args.indexOf("--") + 1];
            const stderr =
              url === plain.url
                ? "x".repeat(500) + "failed"
                : `fatal: ${url} user:secret-token@example.invalid token=secret-query secret-fragment`;
            return Effect.succeed({
              code: ChildProcessSpawner.ExitCode(128),
              stdout: "",
              stderr,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            });
          },
        }),
      );
      const clone = yield* fetchSource(source, "staged").pipe(Effect.flip);
      const lookup = yield* remoteCommit(source).pipe(Effect.flip);
      assert.instanceOf(clone, PluginInstallError);
      assert.strictEqual(clone.message, "git clone failed: exit 128");
      assert.strictEqual(lookup.message, "git ls-remote failed: exit 128");
      const bounded = yield* remoteCommit(plain).pipe(Effect.flip);
      assert.strictEqual(bounded.message, `git ls-remote failed: ${"x".repeat(294)}failed`);
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        GIT_ASKPASS: "prompt",
        GIT_ALLOW_PROTOCOL: "ext",
        T3CODE_GIT_PRESERVE_ASKPASS: "1",
      }),
    ),
  );
});

it.live("stages the annotated tag's commit and checks it against the local remote", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const { fetchSource, readSourceManifest, remoteCommit } = yield* makePluginSources;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-git-" });
    const repo = path.join(root, "repo");
    const into = path.join(root, "staged");
    yield* fs.makeDirectory(repo);
    const git = Effect.fn(function* (...args: ReadonlyArray<string>) {
      const result = yield* runner.run({
        command: "git",
        cwd: repo,
        args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
        env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "empty-config") },
      });
      assert.strictEqual(result.code, 0, result.stderr);
      return result.stdout.trim();
    });
    yield* git("init", "--initial-branch=main");
    yield* fs.writeFileString(path.join(repo, "t3-plugin.json"), JSON.stringify(manifest));
    yield* git("add", "t3-plugin.json");
    yield* git("commit", "-m", "first");
    yield* git("tag", "--annotate", "v1", "--message", "release");
    const tagged = yield* git("rev-parse", "HEAD");
    yield* git("commit", "--allow-empty", "-m", "second");
    const latest = yield* git("rev-parse", "HEAD");
    const source = { type: "git", url: (yield* path.toFileUrl(repo)).href } as const;
    const release = { ...source, ref: "v1" };
    assert.strictEqual(yield* remoteCommit(source), latest);
    assert.strictEqual(yield* remoteCommit({ ...source, ref: "main" }), latest);
    assert.isUndefined(yield* remoteCommit({ ...source, ref: "missing" }));
    assert.strictEqual(yield* remoteCommit(release), tagged);
    assert.strictEqual(yield* fetchSource(release, into), tagged);
    assert.deepStrictEqual(yield* readSourceManifest(into), manifest);
    assert.isFalse(yield* fs.exists(path.join(into, ".git")));
  }).pipe(Effect.provide(testLayer), Effect.scoped),
);
