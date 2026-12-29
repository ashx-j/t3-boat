import * as NodeURL from "node:url";

import type { PluginId } from "@t3tools/contracts/plugins";
import * as Predicate from "effect/Predicate";

import { PluginApiCallError, pluginCodeScope } from "./api/facade.ts";

const REJECTION = "unhandledRejection";
type Listener = (...args: ReadonlyArray<unknown>) => unknown;
const isListener = (value: unknown): value is Listener => typeof value === "function";

// V8 prints either a bare location or a function name followed by a parenthesized location.
const FRAME = /^\s+at (?:(?:async |new )?[^(]*\((.+):\d+:\d+\)|(?:async )?(.+):\d+:\d+)$/;

const frameFile = (line: string) => {
  const match = FRAME.exec(line);
  const location = match?.[1] ?? match?.[2];
  if (location === undefined) return undefined;
  if (!location.startsWith("file://")) return location;
  try {
    return NodeURL.fileURLToPath(location);
  } catch {
    return undefined;
  }
};

// Observe crashes without intercepting Node's exit. Only plugin rejections bypass other listeners.
export const makePluginFailureGuard = (handlers: {
  readonly onRejection: (pluginId: PluginId, reason: unknown) => void;
  // Node may exit as soon as the monitor returns, so this must finish synchronously.
  readonly onCrash: (pluginId: PluginId, error: unknown) => void;
}) => {
  // Node keeps loaded plugin code and its timers until exit, so a root is never dropped.
  const roots = new Map<string, PluginId>();
  // Keep the raw listener so uninstall can restore pending once wrappers.
  const wrapped = new WeakMap<Listener, Listener>();
  let installed = false;
  let syncing = false;

  const pluginOf = (error: unknown): PluginId | undefined => {
    const running = pluginCodeScope.getStore();
    if (running !== undefined) return running.pluginId;
    if (error instanceof PluginApiCallError) return error.pluginId;
    let stack: unknown;
    try {
      stack = Predicate.isObject(error) ? error.stack : undefined;
    } catch {
      // A plugin can throw an object whose `stack` getter throws.
      return undefined;
    }
    if (typeof stack !== "string") return undefined;
    // A T3 error can mention a plugin path in its message or a function name.
    for (const line of stack.split("\n")) {
      const file = frameFile(line);
      if (file === undefined) continue;
      for (const [root, pluginId] of roots) if (file.startsWith(root)) return pluginId;
    }
    return undefined;
  };

  const onUncaught = (error: unknown) => {
    const pluginId = pluginOf(error);
    if (pluginId === undefined) return;
    try {
      handlers.onCrash(pluginId, error);
    } catch (recordError) {
      // oxlint-disable-next-line effecttsgo/global-console -- Node may exit before the Effect runtime can log this.
      console.error(recordError);
    }
  };

  // Keep late rejections out of T3 without blaming the next activation.
  const report = (pluginId: PluginId, reason: unknown) => {
    if (pluginCodeScope.getStore()?.activation?.ended.signal.aborted === true) return;
    handlers.onRejection(pluginId, reason);
  };

  // What Node does with no listener, for rejections that aren't a plugin's.
  const alone = (reason: unknown) => {
    const pluginId = pluginOf(reason);
    if (pluginId !== undefined) return report(pluginId, reason);
    throw reason;
  };

  // Node's `off` and `listeners()` read `listener`, as on its own `once` wrappers.
  const wrap = (raw: Listener) => {
    const listener: unknown = Reflect.get(raw, "listener");
    const original = isListener(listener) ? listener : raw;
    const gated = Object.assign(
      (reason: unknown, promise: unknown) => {
        const pluginId = pluginOf(reason);
        if (pluginId !== undefined) {
          // Every wrapper sees the rejection; the first records it.
          const first = process
            .rawListeners(REJECTION)
            .find((other) => isListener(other) && wrapped.has(other));
          if (first === gated) report(pluginId, reason);
          return;
        }
        if (original !== raw) process.off(REJECTION, gated);
        Reflect.apply(original, process, [reason, promise]);
      },
      { listener: original },
    );
    wrapped.set(gated, raw);
    return gated;
  };

  // The Cursor SDK only exits on unexpected rejections when it is the sole listener.
  const sync = () => {
    if (!installed || syncing) return;
    syncing = true;
    try {
      const listeners = process.rawListeners(REJECTION).filter(isListener);
      const others = listeners.filter((other) => other !== alone);
      if (
        others.every((other) => wrapped.has(other)) &&
        (others.length === 0) === listeners.includes(alone)
      ) {
        return;
      }
      // Re-adding them all keeps their order.
      process.removeAllListeners(REJECTION);
      for (const other of others) {
        process.on(REJECTION, wrapped.has(other) ? other : wrap(other));
      }
      if (others.length === 0) process.on(REJECTION, alone);
    } finally {
      syncing = false;
    }
  };
  // Node adds a listener after announcing it, so it is wrapped once it is in.
  const onNewListener = (event: string | symbol) => {
    if (!syncing && event === REJECTION) queueMicrotask(sync);
  };
  const onRemoveListener = (event: string | symbol) => {
    if (!syncing && event === REJECTION) sync();
  };

  return {
    // Include the trailing separator so a sibling with the same prefix cannot match.
    watch: (root: string, pluginId: PluginId) => {
      roots.set(root, pluginId);
      if (installed) return;
      installed = true;
      sync();
      process.on("newListener", onNewListener);
      process.on("removeListener", onRemoveListener);
      process.on("uncaughtExceptionMonitor", onUncaught);
    },
    uninstall: () => {
      if (!installed) return;
      installed = false;
      process.off("newListener", onNewListener);
      process.off("removeListener", onRemoveListener);
      process.off("uncaughtExceptionMonitor", onUncaught);
      const others = process.rawListeners(REJECTION).filter(isListener);
      process.removeAllListeners(REJECTION);
      for (const other of others) {
        if (other !== alone) process.on(REJECTION, wrapped.get(other) ?? other);
      }
    },
  };
};
