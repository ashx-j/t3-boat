// oxlint-disable-next-line effecttsgo/node-builtin-import -- Directory junctions work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as PluginHttpRoutes from "./PluginHttpRoutes.ts";
import type { DiscoveredPlugin } from "./pluginDiscovery.ts";
import { preparePluginWebFiles } from "./pluginWebFiles.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const routes = yield* PluginHttpRoutes.PluginHttpRoutes;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-web-" });
  const folder = path.join(root, "example");
  yield* fs.makeDirectory(folder);
  const id = PluginId.make("example");
  const plugin = {
    id,
    folder,
    rootDir: yield* fs.realPath(folder),
    source: "dev",
    hasSkills: false,
    manifest: { id, name: "Example", version: "1.0.0", engines: { t3: ">=0.1.0" } },
  } satisfies DiscoveredPlugin;
  const prepare = (web?: string) =>
    preparePluginWebFiles({
      ...plugin,
      manifest: { ...plugin.manifest, ...(web === undefined ? {} : { web }) },
    });
  const get = (path: string) =>
    routes.handle({
      pluginId: id,
      request: { method: "GET", path, query: {}, headers: {}, body: "" },
    });
  return { fs, path, routes, folder, id, prepare, get };
});

it.layer(NodeServices.layer)("plugin web files", (it) => {
  it.effect("skips an omitted web entry and fails loading missing or non-file entries", () =>
    Effect.gen(function* () {
      const { fs, path, folder, routes, id, prepare } = yield* fixture;
      yield* fs.makeDirectory(path.join(folder, "assets"));
      const omitted = yield* prepare();
      if (omitted.failure) assert.fail(omitted.failure.message);
      yield* omitted.serve;
      assert.isFalse(routes.hasRoute(id, "GET", "/assets/icon.svg"));

      const missing = yield* prepare("./web.js");
      assert.strictEqual(missing.failure?.stage, "load");
      yield* fs.makeDirectory(path.join(folder, "web.js"));
      assert.deepStrictEqual((yield* prepare("./web.js")).failure, missing.failure);
      assert.isFalse(routes.hasRoute(id, "GET", "/web.js"));
    }).pipe(Effect.provide(PluginHttpRoutes.layer)),
  );

  it.effect("defers serving the entry and confines decoded asset paths to regular files", () =>
    Effect.gen(function* () {
      const { fs, path, folder, routes, id, prepare, get } = yield* fixture;
      const assets = path.join(folder, "static");
      yield* fs.makeDirectory(assets);
      const link = path.join(folder, "assets");
      yield* Effect.promise(() => NodeFSP.symlink(assets, link, "junction"));
      const sibling = path.join(folder, "static-other");
      yield* fs.makeDirectory(sibling);
      yield* fs.writeFileString(path.join(sibling, "private.txt"), "private");
      const nested = path.join(assets, "nested");
      yield* Effect.promise(() => NodeFSP.symlink(sibling, nested, "junction"));
      yield* fs.writeFileString(path.join(folder, "bundle.js"), "export default {};");
      yield* fs.writeFileString(path.join(assets, "hello world.txt"), "hello");
      yield* fs.writeFileString(path.join(assets, "icon.svg"), "<svg/>");
      yield* fs.writeFile(path.join(assets, "data.unknown"), new Uint8Array([0, 255]));
      const files = yield* prepare("./bundle.js");
      if (files.failure) assert.fail(files.failure.message);
      assert.isFalse(routes.hasRoute(id, "GET", "/web.js"));
      yield* files.serve;

      const entry = yield* get("/web.js");
      assert.strictEqual(entry.headers["content-type"], "text/javascript; charset=utf-8");
      assert.strictEqual(entry.headers["cache-control"], "no-store");
      assert.strictEqual(
        yield* Effect.promise(() => HttpServerResponse.toWeb(entry).text()),
        "export default {};",
      );
      const text = yield* get("/assets/hello%20world.txt");
      assert.strictEqual(text.headers["content-type"], "text/plain; charset=utf-8");
      const icon = yield* get("/assets/icon.svg");
      assert.strictEqual(icon.headers["content-type"], "image/svg+xml");
      assert.include(icon.headers["content-security-policy"], "sandbox");
      assert.strictEqual(icon.headers["cache-control"], "no-store");
      const data = yield* get("/assets/data.unknown");
      assert.strictEqual(data.headers["content-type"], "application/octet-stream");
      assert.deepStrictEqual(
        yield* Effect.promise(() => HttpServerResponse.toWeb(data).bytes()),
        new Uint8Array([0, 255]),
      );

      for (const name of ["..%2Fbundle.js", "%E0%A4%A", "", "missing", "nested/private.txt"]) {
        assert.strictEqual((yield* get(`/assets/${name}`)).status, 404);
      }
    }).pipe(Effect.provide(PluginHttpRoutes.layer)),
  );

  it.effect("refuses linked folders outside the plugin and rechecks links on every read", () =>
    Effect.gen(function* () {
      const { fs, path, folder, prepare, get, routes, id } = yield* fixture;
      const outside = `${folder}-other`;
      const dist = path.join(folder, "dist");
      const assets = path.join(folder, "assets");
      yield* fs.makeDirectory(outside);
      yield* fs.writeFileString(path.join(outside, "bundle.js"), "outside");
      yield* Effect.promise(() => NodeFSP.symlink(outside, assets, "junction"));
      assert.strictEqual((yield* prepare("./assets/bundle.js")).failure?.stage, "load");

      yield* fs.makeDirectory(dist);
      yield* fs.writeFileString(path.join(dist, "bundle.js"), "inside");
      const files = yield* prepare("./dist/bundle.js");
      if (files.failure) assert.fail(files.failure.message);
      yield* files.serve;
      assert.strictEqual((yield* get("/web.js")).status, 200);
      assert.isFalse(routes.hasRoute(id, "GET", "/assets/bundle.js"));

      yield* fs.remove(dist, { recursive: true });
      yield* Effect.promise(() => NodeFSP.symlink(outside, dist, "junction"));
      assert.strictEqual((yield* get("/web.js")).status, 404);
    }).pipe(Effect.provide(PluginHttpRoutes.layer)),
  );
});
