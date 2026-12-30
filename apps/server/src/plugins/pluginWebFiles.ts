import type { PluginFailure, PluginManifest } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Mime from "effect/http/Mime";

import { assetResponseHeaders } from "../http.ts";
import * as PluginHttpRoutes from "./PluginHttpRoutes.ts";
import type { DiscoveredPlugin } from "./pluginDiscovery.ts";

const decodePath = Option.liftThrowable(decodeURIComponent);
const notFound = { status: 404, body: "Not found." };

// Validate before loading server code, but only run serve after activation succeeds.
export const preparePluginWebFiles = Effect.fn("PluginWebFiles.prepare")(function* (
  plugin: Extract<DiscoveredPlugin, { manifest: PluginManifest }>,
) {
  const {
    rootDir,
    id: pluginId,
    manifest: { web },
  } = plugin;
  if (web === undefined) return { serve: Effect.void };

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const routes = yield* PluginHttpRoutes.PluginHttpRoutes;

  // Resolve links again on each request since a linked plugin can change while active.
  const resolveFile = Effect.fnUntraced(function* (within: string, relative: string) {
    const real = yield* fs.realPath(path.join(within, relative)).pipe(Effect.option);
    if (Option.isNone(real) || !real.value.startsWith(`${within}${path.sep}`)) return undefined;
    const info = yield* fs.stat(real.value).pipe(Effect.option);
    return Option.isSome(info) && info.value.type === "File" ? real.value : undefined;
  });
  if ((yield* resolveFile(rootDir, web)) === undefined) {
    return {
      failure: {
        stage: "load",
        message: `The web entry ${web} is missing, is not a file, or leads outside the plugin folder.`,
      } satisfies PluginFailure,
    };
  }

  // The HTTP request already spans the read. Missing files are ordinary 404 responses.
  const read = Effect.fnUntraced(function* (within: string, relative: string) {
    const file = yield* resolveFile(within, relative);
    if (file === undefined) return notFound;
    const body = yield* fs.readFile(file).pipe(Effect.option);
    if (Option.isNone(body)) return notFound;
    const mimeType = Option.getOrElse(Mime.getType(file), () => "application/octet-stream");
    return {
      status: 200,
      headers: {
        ...assetResponseHeaders(file, { mimeType }),
        "Content-Type": mimeType.startsWith("text/") ? `${mimeType}; charset=utf-8` : mimeType,
        "Cache-Control": "no-store",
      },
      body: body.value,
    };
  });

  const serve = Effect.gen(function* () {
    yield* routes.register({
      pluginId,
      method: "GET",
      path: "/web.js",
      handler: () => read(rootDir, web),
    });
    const assets = yield* fs.realPath(path.join(rootDir, "assets")).pipe(Effect.option);
    if (Option.isNone(assets) || !assets.value.startsWith(`${rootDir}${path.sep}`)) return;
    yield* routes.register({
      pluginId,
      method: "GET",
      path: "/assets/*",
      handler: (request) => {
        const relative = decodePath(request.path.slice("/assets/".length));
        return Option.isNone(relative)
          ? Effect.succeed(notFound)
          : read(assets.value, relative.value);
      },
    });
  }).pipe(Effect.orDie);
  return { serve };
});
