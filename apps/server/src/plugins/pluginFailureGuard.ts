import * as NodeURL from "node:url";

import type { PluginId } from "@t3tools/contracts/plugins";
import * as Predicate from "effect/Predicate";

import { PluginApiCallError, pluginCodeScope } from "./api/facade.ts";

const REJECTION = "unhandledRejection";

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
  let restore: (() => void) | undefined;

  const pluginOf = (error: unknown): PluginId | undefined => {
    const running = pluginCodeScope.getStore();
    if (running !== undefined) return running.pluginId;
    if (!Predicate.isObject(error)) return undefined;
    let stack: string;
    try {
      if (error instanceof PluginApiCallError) return error.pluginId;
      const trace = error.stack;
      if (typeof trace !== "string") return undefined;
      stack = trace;
      // A server error can quote another stack in its multiline message.
      const message = error.message;
      if (typeof message === "string" && message.includes("\n")) {
        const start = trace.indexOf(message);
        if (start >= 0 && start <= trace.indexOf("\n")) stack = trace.slice(start + message.length);
      }
    } catch {
      // A thrown value can have getters that throw.
      return undefined;
    }
    for (const line of stack.split("\n")) {
      const file = frameFile(line);
      if (file === undefined) continue;
      // Linked plugin folders can be nested. The closest root owns this frame.
      let owner: PluginId | undefined;
      let longest = 0;
      for (const [root, pluginId] of roots) {
        if (root.length > longest && file.startsWith(root)) {
          owner = pluginId;
          longest = root.length;
        }
      }
      if (owner !== undefined) return owner;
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

  return {
    // Include the trailing separator so a sibling with the same prefix cannot match.
    watch: (root: string, pluginId: PluginId) => {
      roots.set(root, pluginId);
      if (restore) return;
      const previous = process.emit;
      const descriptor = Object.getOwnPropertyDescriptor(process, "emit");
      let active = true;
      // A rejection listener would override Node's unhandled-rejection policy even if it did nothing.
      const emit = new Proxy(previous, {
        apply(target, receiver: unknown, args: ReadonlyArray<unknown>) {
          if (active && receiver === process && args[0] === REJECTION) {
            const reason = args[1];
            const pluginId = pluginOf(reason);
            if (pluginId !== undefined) {
              report(pluginId, reason);
              return true;
            }
          }
          return Reflect.apply(target, receiver, args);
        },
      });
      process.emit = emit;
      process.on("uncaughtExceptionMonitor", onUncaught);
      restore = () => {
        active = false;
        process.off("uncaughtExceptionMonitor", onUncaught);
        if (process.emit !== emit) return;
        if (descriptor) Object.defineProperty(process, "emit", descriptor);
        else Reflect.deleteProperty(process, "emit");
      };
    },
    uninstall: () => {
      restore?.();
      restore = undefined;
    },
  };
};
