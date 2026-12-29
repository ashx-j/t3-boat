import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { checkPluginFolder } from "./pluginCheck.ts";

const SERVER_VERSION = "0.1.7";

const writeFolder = Effect.fn(function* (files: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-plugin-check-" });
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(folder, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, contents);
  }
  return folder;
});

const manifest = (fields: object) =>
  JSON.stringify({
    id: "checked",
    name: "Checked",
    version: "0.1.0",
    engines: { t3: ">=0.1.0" },
    ...fields,
  });

const codesOf = (folder: string) =>
  checkPluginFolder(folder, SERVER_VERSION).pipe(
    Effect.map((report) => report.findings.map((finding) => [finding.code, finding.file])),
  );

it.layer(NodeServices.layer)("checkPluginFolder", (it) => {
  it.effect("reports a server entry that is not CommonJS and entries that were not built", () =>
    Effect.gen(function* () {
      const folder = yield* writeFolder({
        "t3-plugin.json": manifest({ server: "./server.js", web: "dist/web.js" }),
      });
      assert.deepStrictEqual(yield* codesOf(folder), [
        ["manifest-invalid", "t3-plugin.json"],
        ["server-not-cjs", "t3-plugin.json"],
        ["entry-missing", "t3-plugin.json"],
        ["entry-missing", "t3-plugin.json"],
      ]);
    }),
  );

  it.effect("warns about bare imports and markup or colors tied to T3's current look", () =>
    Effect.gen(function* () {
      const folder = yield* writeFolder({
        "t3-plugin.json": manifest({
          engines: { t3: ">=99.0.0" },
          web: "dist/web.js",
          settingsSchema: {
            type: "object",
            properties: {
              interval: { type: "integer", minimum: 1, default: 0 },
            },
          },
        }),
        "dist/web.js": [
          'import{jsx as e}from"react/jsx-runtime";',
          'import("./chunk.js");',
          "const internals = React.__CLIENT_INTERNALS_DO_NOT_USE;",
          "jsxDEV();",
          "const css = `",
          ":root { --accent: #ff00aa; }",
          '[aria-label="Send message"] { color: #ff0000; }',
          '[data-slot="sidebar-rail"] { padding: 0; }',
          ".composer:has(.lucide-send) { margin: 0; }",
          "`;",
        ].join("\n"),
        "dist/extra.css": 'div[class*="titlebar"] { padding-right: env(titlebar-area-width); }',
      });
      const report = yield* checkPluginFolder(folder, SERVER_VERSION);
      assert.deepStrictEqual(
        report.findings.map((finding) => [finding.code, finding.file]),
        [
          ["engine-range", "t3-plugin.json"],
          ["settings-default-invalid", "t3-plugin.json"],
          ["bundle-imports", "dist/web.js"],
          ["bundled-react", "dist/web.js"],
          ["dev-jsx", "dist/web.js"],
          ["aria-label-selector", "dist/web.js"],
          ["data-slot-selector", "dist/web.js"],
          ["has-selector", "dist/web.js"],
          ["icon-class-selector", "dist/web.js"],
          ["fixed-color", "dist/web.js"],
          // Vite writes an imported stylesheet beside the bundle, where T3 never loads it.
          ["css-not-loaded", "dist/extra.css"],
          ["class-attribute-selector", "dist/extra.css"],
          ["window-controls", "dist/extra.css"],
        ],
      );
      const imports = report.findings.find((finding) => finding.code === "bundle-imports");
      assert.include(imports?.problem, '"react/jsx-runtime"');
      assert.include(imports?.problem, '"./chunk.js"');
      assert.include(imports?.fix, "t3PluginWeb from @t3tools/plugin-sdk/vite");
      assert.include(
        report.findings.find((finding) => finding.code === "settings-default-invalid")?.problem,
        "interval",
      );
    }),
  );

  it.effect("identifies each rejected secret by its JSON pointer in the manifest", () =>
    Effect.gen(function* () {
      const folder = yield* writeFolder({
        "t3-plugin.json": manifest({
          settingsSchema: {
            type: "object",
            properties: {
              valid: { type: "string", format: "t3-secret" },
              legacy: { type: "string", format: "foreign-secret" },
              count: { type: "integer", format: "t3-secret" },
              auth: {
                type: "object",
                properties: { "api~/token": { type: "string", format: "t3-secret" } },
              },
            },
          },
        }),
      });
      const { findings } = yield* checkPluginFolder(folder, SERVER_VERSION);
      assert.lengthOf(findings, 1);
      const [finding] = findings;
      assert.strictEqual(finding?.code, "secret-not-stored");
      assert.include(finding?.problem, "T3 rejects settings reads and saves");
      assert.include(finding?.problem, "/settingsSchema/properties/legacy");
      assert.include(finding?.problem, "/settingsSchema/properties/count");
      assert.include(finding?.problem, "/settingsSchema/properties/auth/properties/api~0~1token");
      assert.notInclude(finding?.problem, "/properties/valid");
      assert.include(finding?.fix, '"format": "t3-secret"');
    }),
  );

  it.effect("finds nothing in a plugin built with the preset that uses theme variables", () =>
    Effect.gen(function* () {
      const folder = yield* writeFolder({
        "t3-plugin.json": manifest({
          server: "dist/server.cjs",
          web: "dist/web.js",
          // A required field with no default is the user's to fill, not a broken default.
          settingsSchema: {
            type: "object",
            required: ["token"],
            properties: {
              token: { type: "string", format: "t3-secret" },
              interval: { type: "integer", minimum: 1, default: 5 },
            },
          },
        }),
        "dist/server.cjs": 'throw new Error("The checker must never load this entry");',
        "dist/web.js": [
          "const host = globalThis.__t3PluginHost.react;",
          'const style = { color: "var(--foreground)" };',
          // Selectors from THEME_CSS_HOOKS, which T3 keeps stable.
          'const css = "[data-slot=\\"sidebar\\"] { opacity: 1; }";',
        ].join("\n"),
        "theme.css": [
          ":root { --accent: #ff00aa; }",
          "[data-slot='button'], [data-slot=dialog-popup] { border-radius: 0; }",
        ].join("\n"),
      });
      if (!(yield* HostProcess.isWindows)) {
        const fs = yield* FileSystem.FileSystem;
        const elsewhere = yield* writeFolder({ "private.css": ".lucide-key { color: #ff0000; }" });
        yield* fs.symlink(`${elsewhere}/private.css`, `${folder}/linked.css`);
      }
      const report = yield* checkPluginFolder(folder, SERVER_VERSION);
      assert.deepStrictEqual(report, { folder, pluginId: "checked", findings: [] });
    }),
  );

  it.effect("reads no bundle outside the plugin through a linked folder", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const outside = yield* writeFolder({
        "web.js": 'import{jsx as e}from"react/jsx-runtime";',
        "extra.css": ".lucide-key { color: #ff0000; }",
      });
      const folder = yield* writeFolder({ "t3-plugin.json": manifest({ web: "dist/web.js" }) });
      yield* fs.symlink(outside, `${folder}/dist`);
      assert.deepStrictEqual(yield* codesOf(folder), [["entry-missing", "t3-plugin.json"]]);
    }),
  );

  it.effect("says nothing about the size of a manifest a link leads outside the plugin", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const outside = yield* writeFolder({ "big.json": "x".repeat(70 * 1024) });
      const folder = yield* writeFolder({});
      yield* fs.symlink(`${outside}/big.json`, `${folder}/t3-plugin.json`);
      const report = yield* checkPluginFolder(folder, SERVER_VERSION);
      assert.deepStrictEqual(
        report.findings.map((finding) => finding.problem),
        ["t3-plugin.json links to a file outside the plugin folder."],
      );
    }),
  );

  it.effect("reports a settings schema T3 cannot validate", () =>
    Effect.gen(function* () {
      const folder = yield* writeFolder({
        "t3-plugin.json": manifest({
          settingsSchema: { type: "object", properties: { mode: { $ref: "#/$defs/missing" } } },
        }),
      });
      const [finding] = (yield* checkPluginFolder(folder, SERVER_VERSION)).findings;
      assert.strictEqual(finding?.code, "settings-schema-unreadable");
      assert.include(finding?.problem, "JSON Schema 2020-12");
    }),
  );
});
