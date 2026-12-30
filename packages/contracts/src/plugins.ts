import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, TrimmedNonEmptyString } from "./baseSchemas.ts";

// Lowercase avoids directory collisions. Underscores delimit the id in `plg_<id>_` tool names.
export const PluginId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[a-z][a-z0-9-]*$/),
).pipe(Schema.brand("PluginId"));
export type PluginId = typeof PluginId.Type;

// https://semver.org/#is-there-a-suggested-regular-expression-regex-to-check-a-semver-string
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const PluginVersion = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(SEMVER_PATTERN, { expected: "a semver version such as 1.2.3" }),
);

// Reject ranges that satisfiesSemverRange in packages/shared/src/semver.ts cannot evaluate.
const ENGINE_COMPARATOR = String.raw`(?:\^|>=|>|<=|<|=)?v?\d+(?:\.\d+){0,2}`;
const ENGINE_GROUP = String.raw`${ENGINE_COMPARATOR}(?:\s+${ENGINE_COMPARATOR})*`;
const PluginEngineRange = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(new RegExp(String.raw`^${ENGINE_GROUP}(?:\s*\|\|\s*${ENGINE_GROUP})*$`), {
    expected: "a version range using ^, >=, >, <=, <, = and ||, such as >=0.1.6",
  }),
);

// Lexical check only. Code that reads or serves the file still resolves symlinks.
const isInsidePluginDirectory = Schema.makeFilter(
  (path: string) =>
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !/^[a-zA-Z]:/.test(path) &&
    path.split("/").every((segment) => segment !== ".."),
  { expected: "a relative path inside the plugin directory" },
);
const PluginEntryPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(256),
  isInsidePluginDirectory,
);

// The packaged server uses require, and .js may load as ESM in a module package.
const PluginServerEntryPath = PluginEntryPath.check(
  Schema.isPattern(/\.cjs$/, { expected: "a CommonJS file ending in .cjs" }),
);

// Reject unknown contribution kinds so unsupported features never disappear silently.
export const PluginContributions = Schema.StructWithRest(Schema.Struct({}), [
  Schema.Record(Schema.String, Schema.Never.annotate({ message: "Unknown contribution kind" })),
]);
export type PluginContributions = typeof PluginContributions.Type;

/** `t3-plugin.json` at the root of a plugin directory. */
export const PluginManifest = Schema.Struct({
  id: PluginId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  version: PluginVersion,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  engines: Schema.Struct({ t3: PluginEngineRange }),
  server: Schema.optionalKey(PluginServerEntryPath),
  web: Schema.optionalKey(PluginEntryPath),
  /** Only top-level string fields with format "t3-secret" belong in the secret store. */
  settingsSchema: Schema.optionalKey(Schema.JsonObject),
  /** Permissions inform the user. Plugins run as trusted code. */
  permissions: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
      Schema.isMaxLength(32),
    ),
  ),
  contributes: Schema.optionalKey(PluginContributions),
});
export type PluginManifest = typeof PluginManifest.Type;

/** A dev plugin runs directly from a configured or linked folder. */
export const PluginSource = Schema.Literals(["installed", "dev"]);
export type PluginSource = typeof PluginSource.Type;

export const PluginStatus = Schema.Literals(["active", "disabled", "failed", "loading"]);
export type PluginStatus = typeof PluginStatus.Type;

export const PluginFailureStage = Schema.Literals([
  "discovery",
  "manifest",
  "compatibility",
  "load",
  "activate",
  /** The plugin stopped the server, which turned it off. */
  "crash",
  /** The server started with `--no-plugins`. */
  "skipped",
]);
export type PluginFailureStage = typeof PluginFailureStage.Type;

export const PluginFailure = Schema.Struct({
  stage: PluginFailureStage,
  message: Schema.String,
});
export type PluginFailure = typeof PluginFailure.Type;

export const PluginInstallSource = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("path"),
    path: TrimmedNonEmptyString,
    /** Removing a linked plugin leaves its folder intact. */
    link: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("git"),
    url: TrimmedNonEmptyString,
    ref: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);
export type PluginInstallSource = typeof PluginInstallSource.Type;

export const PluginState = Schema.Struct({
  id: PluginId,
  name: TrimmedNonEmptyString,
  /** Absent when the manifest could not be decoded. */
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  permissions: Schema.Array(Schema.String),
  source: PluginSource,
  enabled: Schema.Boolean,
  status: PluginStatus,
  failure: Schema.optionalKey(PluginFailure),
  /** Changes each time the plugin starts, so clients can reload its web half after a restart. */
  revision: Schema.optionalKey(Schema.Number),
  linkedFolder: Schema.optionalKey(Schema.String),
  /** Updates reuse the original install source. */
  installSource: Schema.optionalKey(PluginInstallSource),
  /** A newer git commit at its install source, found by the last update check. */
  availableUpdate: Schema.optionalKey(Schema.Struct({ version: Schema.String })),
  hasServer: Schema.Boolean,
  hasWeb: Schema.Boolean,
  hasSkills: Schema.optionalKey(Schema.Boolean),
  /** Why its web half failed in a client since it last started, as that client reported it. */
  webFailure: Schema.optionalKey(Schema.String),
  /** Why its server code failed outside a call since it last started, such as in a timer. */
  serverFailure: Schema.optionalKey(Schema.String),
  settingsSchema: Schema.optionalKey(Schema.JsonObject),
  contributes: Schema.optionalKey(PluginContributions),
});
export type PluginState = typeof PluginState.Type;

export const PluginRpcName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/),
);
export type PluginRpcName = typeof PluginRpcName.Type;

export const PluginListInput = Schema.Struct({});
export type PluginListInput = typeof PluginListInput.Type;

export const PluginListResult = Schema.Struct({
  plugins: ForwardCompatibleArray(PluginState),
  /** Whether agents get the `t3_plugins_*` tools. Older servers leave it out. */
  agentTools: Schema.optionalKey(Schema.Boolean),
});
export type PluginListResult = typeof PluginListResult.Type;

export const PluginSetAgentToolsInput = Schema.Struct({ enabled: Schema.Boolean });
export type PluginSetAgentToolsInput = typeof PluginSetAgentToolsInput.Type;

export const PluginSetAgentToolsResult = Schema.Struct({ agentTools: Schema.Boolean });
export type PluginSetAgentToolsResult = typeof PluginSetAgentToolsResult.Type;

export const PluginSetEnabledInput = Schema.Struct({
  pluginId: PluginId,
  enabled: Schema.Boolean,
});
export type PluginSetEnabledInput = typeof PluginSetEnabledInput.Type;

export const PluginReloadInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginReloadInput = typeof PluginReloadInput.Type;

export const PluginInstallInput = Schema.Struct({ source: PluginInstallSource });
export type PluginInstallInput = typeof PluginInstallInput.Type;

export const PLUGIN_UPLOAD_PATH = "/api/plugin-uploads";
export const PLUGIN_UPLOAD_MAX_FILES = 1_000;
export const PLUGIN_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

export const PluginUploadFile = Schema.Struct({
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1024), isInsidePluginDirectory),
  contents: Schema.Uint8ArrayFromBase64,
});
export type PluginUploadFile = typeof PluginUploadFile.Type;

export const PluginInstallFilesInput = Schema.Struct({
  files: Schema.Array(PluginUploadFile).check(
    Schema.isMaxLength(PLUGIN_UPLOAD_MAX_FILES, {
      message: `A plugin folder can have up to ${PLUGIN_UPLOAD_MAX_FILES} files.`,
    }),
    Schema.makeFilter(
      (files) =>
        files.reduce((total, file) => total + file.contents.byteLength, 0) <=
        PLUGIN_UPLOAD_MAX_BYTES,
      { message: `A plugin folder can have up to ${PLUGIN_UPLOAD_MAX_BYTES / 1024 / 1024} MB.` },
    ),
  ),
});
export type PluginInstallFilesInput = typeof PluginInstallFilesInput.Type;

export const PluginUploadResult = Schema.Union([
  Schema.Struct({ plugin: PluginState }),
  Schema.Struct({ error: Schema.String }),
]);
export type PluginUploadResult = typeof PluginUploadResult.Type;

export const PluginRescanInput = Schema.Struct({});
export type PluginRescanInput = typeof PluginRescanInput.Type;

export const PluginUpdateInput = Schema.Struct({ pluginId: PluginId });
export type PluginUpdateInput = typeof PluginUpdateInput.Type;

export const PluginCheckUpdatesInput = Schema.Struct({});
export type PluginCheckUpdatesInput = typeof PluginCheckUpdatesInput.Type;

/** The revision identifies stale failure reports after a restart. */
export const PluginReportWebFailureInput = Schema.Struct({
  pluginId: PluginId,
  revision: Schema.Number,
  message: Schema.String,
});
export type PluginReportWebFailureInput = typeof PluginReportWebFailureInput.Type;

export const PluginUninstallInput = Schema.Struct({
  pluginId: PluginId,
  /** Also delete the plugin's settings, secrets and storage. */
  removeData: Schema.optionalKey(Schema.Boolean),
  /** Selects the exact folder to unlink when several copies share an id. */
  linkedFolder: Schema.optionalKey(Schema.String),
});
export type PluginUninstallInput = typeof PluginUninstallInput.Type;

export const PluginUninstallResult = Schema.Struct({ pluginId: PluginId });
export type PluginUninstallResult = typeof PluginUninstallResult.Type;

export const PluginMutationResult = Schema.Struct({
  plugin: PluginState,
});
export type PluginMutationResult = typeof PluginMutationResult.Type;

export const PluginSettingsGetInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginSettingsGetInput = typeof PluginSettingsGetInput.Type;

/** A top-level patch uses null to remove a key and the redaction marker to keep a secret. */
export const PluginSettingsUpdateInput = Schema.Struct({
  pluginId: PluginId,
  patch: Schema.JsonObject,
});
export type PluginSettingsUpdateInput = typeof PluginSettingsUpdateInput.Type;

/** Secret fields read back as the server's redaction marker, never their value. */
export const PluginSettingsResult = Schema.Struct({
  pluginId: PluginId,
  settings: Schema.JsonObject,
});
export type PluginSettingsResult = typeof PluginSettingsResult.Type;

export const PluginInvokeInput = Schema.Struct({
  pluginId: PluginId,
  method: PluginRpcName,
  input: Schema.optionalKey(Schema.Json),
});
export type PluginInvokeInput = typeof PluginInvokeInput.Type;

export const PluginInvokeResult = Schema.Struct({
  output: Schema.Json,
});
export type PluginInvokeResult = typeof PluginInvokeResult.Type;

export const PluginSubscribeInput = Schema.Struct({
  pluginId: PluginId,
  channel: PluginRpcName,
});
export type PluginSubscribeInput = typeof PluginSubscribeInput.Type;

export const PluginSubscriptionEvent = Schema.Struct({
  value: Schema.Json,
});
export type PluginSubscriptionEvent = typeof PluginSubscriptionEvent.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  message: Schema.String,
  pluginId: Schema.optionalKey(PluginId),
}) {}
