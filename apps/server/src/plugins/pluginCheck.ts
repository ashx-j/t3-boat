import { PluginManifest } from "@t3tools/contracts/plugins";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import { THEME_CSS_HOOKS } from "@t3tools/shared/themeCss";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { PLUGIN_MANIFEST_FILE as MANIFEST_FILE, readPluginManifestAt } from "./pluginDiscovery.ts";
import { settingsSchemaProblem } from "./PluginSettingsStore.ts";

// Bounds what one check reads, so a folder full of build output cannot stall the server.
const MAX_SCANNED_BYTES = 10 * 1024 * 1024;
const MAX_CSS_FILES = 20;
const MAX_EXAMPLE_CHARS = 60;
const MAX_REASON_CHARS = 500;
const VITE_PRESET_FIX =
  "Build the web entry with t3PluginWeb from @t3tools/plugin-sdk/vite. It uses T3's React and UI kit and bundles the rest into one file.";

export type PluginCheckFinding = {
  readonly code: string;
  readonly severity: "error" | "warning";
  /** Relative to the plugin folder. */
  readonly file: string | null;
  readonly problem: string;
  readonly fix: string;
};

export type PluginCheckReport = {
  readonly folder: string;
  /** Null when the manifest does not decode. */
  readonly pluginId: string | null;
  readonly findings: ReadonlyArray<PluginCheckFinding>;
};

// T3 keeps these slot names for themes, so selecting them is safe.
const STABLE_SLOTS = THEME_CSS_HOOKS.flatMap(
  ({ selector }) => /^\[data-slot="([\w-]+)"\]$/.exec(selector)?.[1] ?? [],
);

const FRAGILE_PATTERNS: ReadonlyArray<{
  readonly code: string;
  readonly pattern: RegExp;
  readonly problem: string;
  readonly fix: string;
}> = [
  {
    code: "aria-label-selector",
    pattern: /\[aria-label/g,
    problem: "selects T3's elements by aria-label",
    fix: "Labels change with wording. Replace the part with ui.replace, or style elements the plugin renders.",
  },
  {
    code: "data-slot-selector",
    // A stable name passes quoted, unquoted, or with escaped quotes inside a bundled JS string.
    pattern: new RegExp(
      String.raw`\[data-slot(?!\s*=\s*\\?["']?(?:${STABLE_SLOTS.join("|")})\\?["']?\s*\])`,
      "g",
    ),
    problem: "selects T3's elements by a data-slot outside the stable list",
    fix: "Use a stable selector listed by t3_theme_read, replace the part with ui.replace, or style elements the plugin renders.",
  },
  {
    code: "has-selector",
    pattern: /:has\(/g,
    problem: "uses :has() to reach into T3's markup",
    fix: "Replace the part with ui.replace instead of matching T3's element structure.",
  },
  {
    code: "class-attribute-selector",
    pattern: /\[class\s*[~*^$|]?=/g,
    problem: "matches T3's elements by their class attribute",
    fix: "T3's utility classes change between releases. Replace the part with ui.replace, or style elements the plugin renders.",
  },
  {
    code: "icon-class-selector",
    pattern: /\.lucide-[a-z]/g,
    problem: "selects T3's icons by their lucide-* class",
    fix: "Icons change when T3 swaps them. Replace the part with ui.replace, or render the plugin's own icon.",
  },
  {
    code: "window-controls",
    pattern: /titlebar-area|window-controls/g,
    problem: "positions content against the title bar or window controls",
    fix: "Window controls differ by platform. Put controls inside a part T3 lays out, so they never sit under the window buttons.",
  },
  {
    code: "fixed-color",
    // Custom properties such as `--name: #fff` define theme tokens, so skip them.
    pattern:
      /(?<![\w-])[a-zA-Z][\w-]*\s*:\s*["'`]?[^;{}"'`\n]*?(?:#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\()/g,
    problem: "uses fixed colors",
    fix: "Use T3's theme variables, such as var(--foreground) and var(--border), so the plugin follows light, dark and custom themes.",
  },
];

const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])([^"'\n]+)\1/g;
// React's internals export, which only a bundled copy of React carries.
const BUNDLED_REACT = /__CLIENT_INTERNALS_DO_NOT_USE|__SECRET_INTERNALS_DO_NOT_USE/;

const parseJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
const decodeManifest = Schema.decodeUnknownExit(PluginManifest);

const reasonOf = (cause: unknown) =>
  (cause instanceof Error ? cause.message : String(cause)).slice(0, MAX_REASON_CHARS);

const exampleAt = (text: string, index: number) =>
  text
    .slice(index, index + MAX_EXAMPLE_CHARS)
    .split("\n", 1)[0]
    ?.trim();

const scanForFragilePatterns = (file: string, text: string): ReadonlyArray<PluginCheckFinding> =>
  FRAGILE_PATTERNS.flatMap(({ code, pattern, problem, fix }): ReadonlyArray<PluginCheckFinding> => {
    let first: number | undefined;
    let count = 0;
    for (const match of text.matchAll(pattern)) {
      first ??= match.index;
      count++;
    }
    if (first === undefined) return [];
    const places = count === 1 ? "1 place" : `${count} places`;
    return [
      {
        code,
        severity: "warning",
        file,
        problem: `${file} ${problem} (${places}), for example \`${exampleAt(text, first)}\`.`,
        fix,
      },
    ];
  });

const scanWebBundle = (file: string, text: string): ReadonlyArray<PluginCheckFinding> => {
  const findings: Array<PluginCheckFinding> = [];
  const specifiers = new Set<string>();
  for (const [, , specifier] of text.matchAll(IMPORT_SPECIFIER)) {
    if (!specifier || /^(?:https?|data|blob):/.test(specifier)) continue;
    specifiers.add(specifier.slice(0, MAX_EXAMPLE_CHARS));
    if (specifiers.size === 5) break;
  }
  if (specifiers.size > 0) {
    findings.push({
      code: "bundle-imports",
      severity: "warning",
      file,
      problem: `${file} imports ${Array.from(specifiers, (specifier) => `"${specifier}"`).join(
        ", ",
      )}. T3 loads the bundle alone from a blob: URL, where those imports fail.`,
      fix: VITE_PRESET_FIX,
    });
  }
  if (BUNDLED_REACT.test(text)) {
    findings.push({
      code: "bundled-react",
      severity: "warning",
      file,
      problem: `${file} carries its own copy of React, so hooks in its components fail under T3's React.`,
      fix: VITE_PRESET_FIX,
    });
  }
  if (text.includes("jsxDEV")) {
    findings.push({
      code: "dev-jsx",
      severity: "warning",
      file,
      problem: `${file} uses the development JSX runtime (jsxDEV), which T3 does not share.`,
      fix: VITE_PRESET_FIX,
    });
  }
  return findings;
};

// This check runs before a plugin is trusted. Never load its modules.
export const checkPluginFolder = Effect.fn("PluginCheck.check")(function* (
  folder: string,
  serverVersion: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const findings: Array<PluginCheckFinding> = [];
  const report = (pluginId: string | null = null): PluginCheckReport => ({
    folder,
    pluginId,
    findings,
  });

  const root = yield* fs.realPath(folder).pipe(Effect.orElseSucceed(() => undefined));
  const info = yield* fs.stat(folder).pipe(Effect.option);
  if (root === undefined || info._tag === "None" || info.value.type !== "Directory") {
    findings.push({
      code: "folder-missing",
      severity: "error",
      file: null,
      problem: `${folder} is not a folder on the server.`,
      fix: `Pass the folder that holds ${MANIFEST_FILE}.`,
    });
    return report();
  }
  // Resolve links before checking file sizes or quoting any matches. These reads share the check span.
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const inside = (target: string) => target === root || target.startsWith(prefix);
  const inPlugin = Effect.fnUntraced(function* (relative: string) {
    const target = path.resolve(root, relative);
    if (!inside(target)) return undefined;
    const resolved = yield* fs.realPath(target).pipe(Effect.option);
    return Option.isSome(resolved) && inside(resolved.value) ? resolved.value : undefined;
  });
  const locateFile = Effect.fnUntraced(function* (relative: string) {
    const file = yield* inPlugin(relative);
    if (file === undefined) return undefined;
    const stat = yield* fs.stat(file).pipe(Effect.option);
    return Option.isSome(stat) && stat.value.type === "File"
      ? { file, size: Number(stat.value.size) }
      : undefined;
  });

  const manifestPath = yield* fs.realPath(path.join(root, MANIFEST_FILE)).pipe(Effect.option);
  const outside = Option.isSome(manifestPath) && !inside(manifestPath.value);
  const read =
    outside || Option.isNone(manifestPath)
      ? undefined
      : yield* readPluginManifestAt(manifestPath.value);
  if (read?._tag !== "Read") {
    findings.push({
      code: "manifest-missing",
      severity: "error",
      file: MANIFEST_FILE,
      problem: outside
        ? `${MANIFEST_FILE} links to a file outside the plugin folder.`
        : read?._tag === "TooLarge"
          ? `${MANIFEST_FILE} is larger than ${read.limit} bytes.`
          : `The folder has no ${MANIFEST_FILE}.`,
      fix:
        read?._tag === "TooLarge"
          ? `Reduce ${MANIFEST_FILE} to at most ${read.limit} bytes.`
          : `Put ${MANIFEST_FILE} at the plugin's root as a regular file.`,
    });
    return report();
  }
  const parsed = parseJson(read.raw);
  if (parsed._tag === "Failure") {
    findings.push({
      code: "manifest-invalid",
      severity: "error",
      file: MANIFEST_FILE,
      problem: `${MANIFEST_FILE} is not valid JSON: ${reasonOf(Cause.squash(parsed.cause))}`,
      fix: "Fix the JSON syntax.",
    });
    return report();
  }
  const loose: Readonly<Record<string, unknown>> = Predicate.isObject(parsed.value)
    ? parsed.value
    : {};
  const decoded = decodeManifest(parsed.value);
  if (decoded._tag === "Failure") {
    findings.push({
      code: "manifest-invalid",
      severity: "error",
      file: MANIFEST_FILE,
      problem: `${MANIFEST_FILE} is not a valid manifest: ${reasonOf(Cause.squash(decoded.cause))}`,
      fix: "Check the reported fields against PluginManifest in @t3tools/contracts/plugins.",
    });
  } else {
    if (!satisfiesSemverRange(serverVersion, decoded.value.engines.t3)) {
      findings.push({
        code: "engine-range",
        severity: "error",
        file: MANIFEST_FILE,
        problem: `engines.t3 is "${decoded.value.engines.t3}", which leaves out this server's version, ${serverVersion}.`,
        fix: `Widen engines.t3 to include ${serverVersion}, for example ">=${serverVersion.split(/[-+]/)[0]}".`,
      });
    }
    const settingsProblem =
      decoded.value.settingsSchema === undefined
        ? undefined
        : settingsSchemaProblem(decoded.value.settingsSchema);
    if (settingsProblem?.kind === "unreadable" && settingsProblem.unsupportedSecrets.length > 0) {
      const fields = settingsProblem.unsupportedSecrets.map(
        (pointer) => `/settingsSchema${pointer}`,
      );
      findings.push({
        code: "secret-not-stored",
        severity: "warning",
        file: MANIFEST_FILE,
        problem: `T3 rejects settings reads and saves because of unsupported secret formats at ${fields.join(", ")}.`,
        fix: 'Declare each secret as a top-level property of settingsSchema with "type": "string" and "format": "t3-secret".',
      });
    } else if (settingsProblem?.kind === "unreadable") {
      findings.push({
        code: "settings-schema-unreadable",
        severity: "warning",
        file: MANIFEST_FILE,
        problem: `T3 cannot validate settingsSchema, so it rejects settings reads and saves. ${settingsProblem.reason}`,
        fix: "Check that every $ref resolves and each field describes a JSON value.",
      });
    } else if (settingsProblem?.kind === "default") {
      findings.push({
        code: "settings-default-invalid",
        severity: "warning",
        file: MANIFEST_FILE,
        problem: `The defaults in settingsSchema fail validation. ${settingsProblem.reason}`,
        fix: "Change the invalid default or the rule it breaks. T3 validates unsaved fields using their defaults.",
      });
    }
  }

  // Entry checks read the raw fields, so a manifest that fails to decode still gets them.
  const entry = (key: "server" | "web") => {
    const value = loose[key];
    return typeof value === "string" ? value.trim().replace(/^\.\//, "") : undefined;
  };
  const server = entry("server");
  if (server !== undefined && !server.endsWith(".cjs")) {
    findings.push({
      code: "server-not-cjs",
      severity: "error",
      file: MANIFEST_FILE,
      problem: `The server entry ${server} is not a .cjs file. T3's packaged server can only require() CommonJS.`,
      fix: "Bundle the server half as CommonJS and name it with .cjs, for example dist/server.cjs.",
    });
  }
  const web = entry("web");
  for (const [key, file] of [
    ["server", server],
    ["web", web],
  ] as const) {
    if (file === undefined) continue;
    const located = yield* locateFile(file);
    if (located === undefined) {
      findings.push({
        code: "entry-missing",
        severity: "error",
        file: MANIFEST_FILE,
        problem: `The ${key} entry ${file} is not a regular file inside the plugin folder.`,
        fix: `Build the plugin, or point ${key} at the built file.`,
      });
    } else if (key === "web" && located.size <= MAX_SCANNED_BYTES) {
      const bundle = yield* fs.readFileString(located.file).pipe(Effect.option);
      if (Option.isSome(bundle)) {
        findings.push(
          ...scanWebBundle(file, bundle.value),
          ...scanForFragilePatterns(file, bundle.value),
        );
      }
    }
  }

  const webFolder = web?.slice(0, Math.max(0, web.lastIndexOf("/"))) ?? "";
  const cssFiles: Array<{ name: string; file: string; size: number }> = [];
  const emittedCss: Array<string> = [];
  for (const within of new Set([webFolder, ""])) {
    if (cssFiles.length === MAX_CSS_FILES) break;
    const directory = yield* inPlugin(within);
    if (directory === undefined) continue;
    const entries = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const styles = entries.filter((name) => name.endsWith(".css")).toSorted();
    for (const name of styles.slice(0, MAX_CSS_FILES - cssFiles.length)) {
      const file = within === "" ? name : `${within}/${name}`;
      const located = yield* locateFile(file);
      if (located === undefined) continue;
      cssFiles.push({ name: file, ...located });
      // Vite emits CSS beside the bundle. Root stylesheets may be hand-written source files.
      if (within !== "") emittedCss.push(file);
    }
  }
  if (emittedCss.length > 0) {
    findings.push({
      code: "css-not-loaded",
      severity: "warning",
      file: emittedCss[0] ?? null,
      problem: `${emittedCss.join(", ")} ${emittedCss.length === 1 ? "sits" : "sit"} beside the web bundle, and T3 never loads CSS files.`,
      fix: 'Import the stylesheet with `import css from "./web.css?inline"` and pass it to `api.injectStyles(css)`.',
    });
  }
  for (const { name, file, size } of cssFiles) {
    if (size > MAX_SCANNED_BYTES) continue;
    const css = yield* fs.readFileString(file).pipe(Effect.option);
    if (Option.isSome(css)) findings.push(...scanForFragilePatterns(name, css.value));
  }

  return report(decoded._tag === "Success" ? decoded.value.id : null);
});
