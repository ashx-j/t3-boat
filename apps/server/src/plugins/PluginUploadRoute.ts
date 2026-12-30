import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  PLUGIN_UPLOAD_MAX_BYTES,
  PLUGIN_UPLOAD_MAX_FILES,
  PLUGIN_UPLOAD_PATH,
  PluginInstallFilesInput,
  type PluginState,
  type PluginUploadResult,
} from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Multipart from "effect/http/Multipart";

import { authenticateRawRouteWithScope } from "../http.ts";
import type { PluginInstallError } from "./pluginSources.ts";

const MAX_PATHS_FIELD_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = PLUGIN_UPLOAD_MAX_BYTES + MAX_PATHS_FIELD_BYTES;
const uploadLimits = Multipart.limitsServices({
  maxParts: PLUGIN_UPLOAD_MAX_FILES + 1,
  maxFieldSize: MAX_PATHS_FIELD_BYTES,
  maxFileSize: PLUGIN_UPLOAD_MAX_BYTES,
  maxTotalSize: MAX_BODY_BYTES,
  // Otherwise the parser treats t3-plugin.json as a field when sent as application/json.
  fieldMimeTypes: [],
});

const decodePaths = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeFiles = Schema.decodeUnknownEffect(Schema.toType(PluginInstallFilesInput));
const respond = (result: PluginUploadResult, status: number) =>
  HttpServerResponse.jsonUnsafe(result, { status });
const refuse = (error: string, status = 400) => respond({ error }, status);
const tooLarge = refuse(
  `A plugin folder can have up to ${PLUGIN_UPLOAD_MAX_FILES} files and ${PLUGIN_UPLOAD_MAX_BYTES / 1024 / 1024} MB.`,
  413,
);

// Finish reading the body within the request span so a cancelled upload never reaches the installer.
const readFolder = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  let pathsField: string | undefined;
  const contents: Array<Uint8Array> = [];
  yield* request.multipartStream.pipe(
    Stream.runForEach((part) => {
      if (Multipart.isField(part) && part.key === "paths" && pathsField === undefined) {
        pathsField = part.value;
        return Effect.void;
      }
      if (Multipart.isFile(part) && part.key === "file") {
        return Effect.map(part.contentEffect, (bytes) => {
          contents.push(bytes);
        });
      }
      return Effect.fail(Multipart.MultipartError.fromReason("Parse"));
    }),
    Effect.provideContext(uploadLimits),
  );
  return { paths: Option.getOrUndefined(decodePaths(pathsField)), contents };
});

export const layerRoute = (
  installFiles: (
    files: PluginInstallFilesInput["files"],
  ) => Effect.Effect<PluginState, PluginInstallError>,
) =>
  HttpRouter.add(
    "POST",
    PLUGIN_UPLOAD_PATH,
    Effect.gen(function* () {
      yield* authenticateRawRouteWithScope(AuthSettingsWriteScope, AuthOrchestrationOperateScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES) {
        return tooLarge;
      }
      const folder = yield* readFolder(request).pipe(Effect.result);
      if (folder._tag === "Failure") {
        const { reason } = folder.failure;
        return reason._tag === "Parse" || reason._tag === "InternalError"
          ? refuse("The upload is not a valid multipart form.")
          : tooLarge;
      }
      const { paths, contents } = folder.success;
      if (paths === undefined || paths.length !== contents.length) {
        return refuse("Send a paths field with one path for each file.");
      }
      const input = yield* decodeFiles({
        files: paths.map((path, index) => ({ path, contents: contents[index]! })),
      }).pipe(Effect.result);
      if (input._tag === "Failure") return refuse(input.failure.message);
      const installed = yield* installFiles(input.success.files).pipe(Effect.result);
      return installed._tag === "Success"
        ? respond({ plugin: installed.success }, 200)
        : refuse(installed.failure.message, 422);
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
        EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      }),
    ),
  );
