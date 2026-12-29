// oxlint-disable effecttsgo/node-builtin-import -- Vite builds real plugin entries in temporary folders.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { build } from "vite-plus";
import { describe, expect, it } from "vite-plus/test";

import { t3PluginWeb } from "./vite.ts";

const fixtureRoot = NodePath.join(import.meta.dirname, "../fixtures/hello-web");

const buildOutputs = async (root: string) => {
  const output = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [t3PluginWeb()],
    build: { write: false, minify: false },
  });
  return (Array.isArray(output) ? output : [output]).flatMap((result) =>
    "output" in result ? result.output : [],
  );
};

const tempPlugin = async (files: Readonly<Record<string, string>>) => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-plugin-web-"));
  for (const [name, contents] of Object.entries(files)) {
    await NodeFSP.writeFile(NodePath.join(root, name), contents);
  }
  return { root, [Symbol.asyncDispose]: () => NodeFSP.rm(root, { recursive: true }) };
};

describe("t3PluginWeb", () => {
  it("bundles a web plugin without React and reads shared modules from the host", async () => {
    const chunks = (await buildOutputs(fixtureRoot)).filter((item) => item.type === "chunk");

    expect(chunks.map((chunk) => chunk.fileName)).toEqual(["web.js"]);
    const [chunk] = chunks;
    expect(chunk?.moduleIds.filter((id) => id.includes("node_modules"))).toEqual([]);
    expect(chunk?.code).not.toMatch(/^import /m);
    for (const key of ["react", "jsxRuntime", "ui"]) {
      expect(chunk?.code).toContain(`globalThis.__t3PluginHost.${key}`);
    }
  });

  it("keeps a lazily imported module inside web.js, since T3 loads no other file", async () => {
    await using plugin = await tempPlugin({
      "later.ts": 'export const later = "later";\n',
      "web.tsx": 'export default { activate: () => import("./later.ts") };\n',
    });
    expect((await buildOutputs(plugin.root)).map((item) => item.fileName)).toEqual(["web.js"]);
  });

  it("refuses a stylesheet T3 would never load", async () => {
    await using plugin = await tempPlugin({
      "web.css": "p { color: red; }",
      "web.tsx": 'import "./web.css";\nexport default {};\n',
    });
    await expect(buildOutputs(plugin.root)).rejects.toThrow("which T3 never loads");
  });
});
