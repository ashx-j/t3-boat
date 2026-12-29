// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stack frames use native paths on each platform.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";

import { PluginApiCallError, pluginCodeScope } from "./api/facade.ts";
import { makePluginFailureGuard } from "./pluginFailureGuard.ts";

const leaky = PluginId.make("leaky");
const leakyRoot = `${NodePath.resolve("/plugins/leaky")}${NodePath.sep}`;
const leakyFile = (name: string) => `${leakyRoot}${name}`;

/** Takes the runner's crash listeners off, which would report the fake crashes below as real. */
const withoutRunnerListeners = () => {
  const exceptions = process.listeners("uncaughtException");
  const rejections = process.listeners("unhandledRejection");
  process.removeAllListeners("uncaughtException");
  process.removeAllListeners("unhandledRejection");
  return {
    [Symbol.dispose]: () => {
      process.removeAllListeners("uncaughtException");
      process.removeAllListeners("unhandledRejection");
      for (const listener of exceptions) process.on("uncaughtException", listener);
      for (const listener of rejections) process.on("unhandledRejection", listener);
    },
  };
};

const watchLeaky = () => {
  const rejected: Array<string> = [];
  const crashed: Array<string> = [];
  const guard = makePluginFailureGuard({
    onRejection: (pluginId) => rejected.push(pluginId),
    onCrash: (pluginId) => crashed.push(pluginId),
  });
  guard.watch(leakyRoot, leaky);
  return { rejected, crashed, uninstall: guard.uninstall, [Symbol.dispose]: guard.uninstall };
};

const pluginError = (message: string) => {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at ${leakyFile("server.cjs")}:1:1`;
  return error;
};

const reject = (reason: Error) => process.emit("unhandledRejection", reason, Promise.resolve());
const messageOf = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

it("records a plugin's uncaught exception and leaves the exit to Node", () => {
  using _runner = withoutRunnerListeners();
  const originalEmit = process.emit;
  using guard = watchLeaky();

  process.emit("uncaughtExceptionMonitor", pluginError("thrown in a timer"));
  process.emit("uncaughtExceptionMonitor", new Error("T3 crashed"));

  assert.deepStrictEqual(guard.crashed, ["leaky"]);
  assert.strictEqual(process.listenerCount("uncaughtException"), 0);
  guard.uninstall();
  assert.strictEqual(process.listenerCount("uncaughtExceptionMonitor"), 0);
  assert.strictEqual(process.emit, originalEmit);
});

it.each(["outer", "inner"])("attributes a nested crash when %s registers first", (first) => {
  using _runner = withoutRunnerListeners();
  const crashed: Array<string> = [];
  const guard = makePluginFailureGuard({
    onRejection: () => assert.fail("unexpected rejection"),
    onCrash: (pluginId) => crashed.push(pluginId),
  });
  using _cleanup = { [Symbol.dispose]: guard.uninstall };
  const roots = [
    [leakyRoot, leaky],
    [leakyFile(`inner${NodePath.sep}`), PluginId.make("inner")],
  ] as const;
  for (const [root, id] of first === "outer" ? roots : roots.toReversed()) guard.watch(root, id);

  const outer = leakyFile("server.cjs");
  const inner = leakyFile(NodePath.join("inner", "server.cjs"));
  for (const [file, caller] of [
    [inner, outer],
    [outer, inner],
  ]) {
    const error = new Error("crash");
    error.stack = `Error: crash\n    at ${file}:1:1\n    at ${caller}:2:2`;
    process.emit("uncaughtExceptionMonitor", error);
  }
  assert.deepStrictEqual(crashed, ["inner", "leaky"]);
});

it("hands T3's own rejections to a listener added after it, and only those", async () => {
  using _runner = withoutRunnerListeners();
  using guard = watchLeaky();
  const seen: Array<string> = [];
  const late = (reason: unknown) => seen.push(messageOf(reason));
  process.on("unhandledRejection", late);
  await Promise.resolve();

  reject(pluginError("rejected in a timer"));
  reject(new Error("T3 rejected"));

  assert.deepStrictEqual(guard.rejected, ["leaky"]);
  assert.deepStrictEqual(seen, ["T3 rejected"]);
  assert.strictEqual(process.listenerCount("unhandledRejection"), 1);
  guard.uninstall();
  assert.deepStrictEqual(process.listeners("unhandledRejection"), [late]);
});

it("reports an API rejection once across listeners and restores their order and lifetime", () => {
  using _runner = withoutRunnerListeners();
  const seen: Array<string> = [];
  process.once("unhandledRejection", () => seen.push("once"));
  process.on("unhandledRejection", () => seen.push("always"));
  using guard = watchLeaky();

  reject(new PluginApiCallError(leaky, "PluginApiFailure", "API call failed"));
  assert.deepStrictEqual(guard.rejected, ["leaky"]);
  assert.deepStrictEqual(seen, []);

  guard.uninstall();
  reject(new Error("first"));
  reject(new Error("second"));
  assert.deepStrictEqual(seen, ["once", "always", "always"]);
});

it("calls a listener added with once for one rejection", () => {
  using _runner = withoutRunnerListeners();
  const seen: Array<string> = [];
  process.once("unhandledRejection", (reason) => seen.push(messageOf(reason)));
  using _guard = watchLeaky();

  reject(new Error("first"));
  assert.isFalse(reject(new Error("second")));
  assert.deepStrictEqual(seen, ["first"]);
});

it("stops calling a listener its owner removes", () => {
  using _runner = withoutRunnerListeners();
  const seen: Array<string> = [];
  const listener = (reason: unknown) => seen.push(messageOf(reason));
  process.on("unhandledRejection", listener);
  using _guard = watchLeaky();

  process.off("unhandledRejection", listener);

  assert.isFalse(reject(new Error("T3 rejected")));
  assert.deepStrictEqual(seen, []);
});

it("stops calling a plugin's own listener once the plugin removes it on disable", async () => {
  using _runner = withoutRunnerListeners();
  using _guard = watchLeaky();
  const seen: Array<string> = [];
  const listener = (reason: unknown) => seen.push(messageOf(reason));
  pluginCodeScope.run({ pluginId: leaky }, () => process.on("unhandledRejection", listener));
  await Promise.resolve();
  process.off("unhandledRejection", listener);

  assert.isFalse(reject(new Error("T3 rejected")));
  assert.deepStrictEqual(seen, []);
});

it("leaves T3's own rejection whose message names a plugin file to T3", () => {
  using _runner = withoutRunnerListeners();
  using guard = watchLeaky();
  const error = new Error(`ENOENT: no such file, open '${leakyFile("t3-plugin.json")}'`);
  error.stack = `Error: ${error.message}\n    at readManifest (/server/src/pluginDiscovery.ts:1:1)`;

  assert.isFalse(reject(error));
  const wrapped = new Error(`Failed to load plugin:\n${pluginError("load failed").stack}`);
  assert.isFalse(reject(wrapped));
  assert.deepStrictEqual(guard.rejected, []);
});

it("leaves T3's own rejection whose frames name a plugin file only as text to T3", () => {
  using _runner = withoutRunnerListeners();
  using guard = watchLeaky();
  const error = new Error("T3 failed");
  error.stack = `Error: T3 failed\n    at load [${leakyFile("server.cjs")}] (${NodePath.resolve("/server/src/PluginHost.ts")}:1:1)`;
  assert.isFalse(reject(error));

  const fromPlugin = new Error("plugin failed");
  fromPlugin.stack = `Error: plugin failed\n    at async run (${NodeURL.pathToFileURL(leakyFile("web tools.js")).href}:2:3)`;
  assert.isTrue(reject(fromPlugin));
  assert.deepStrictEqual(guard.rejected, ["leaky"]);
});

it("keeps a late rejection from an ended activation out of T3 and the next activation", async () => {
  using _runner = withoutRunnerListeners();
  using guard = watchLeaky();
  const previous = { ended: new AbortController() };
  const current = { ended: new AbortController() };

  const late = pluginCodeScope.run({ pluginId: leaky, activation: previous }, async () => {
    await Promise.resolve();
    reject(new Error("from the old activation"));
  });
  previous.ended.abort();
  await late;
  assert.deepStrictEqual(guard.rejected, []);

  pluginCodeScope.run({ pluginId: leaky, activation: current }, () =>
    reject(new Error("from the running one")),
  );
  assert.deepStrictEqual(guard.rejected, ["leaky"]);
});
