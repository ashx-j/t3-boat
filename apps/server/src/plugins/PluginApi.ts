import type { PluginRpcAccess, PluginRpcHandler } from "@t3tools/plugin-sdk/server";
import type * as PubSub from "effect/PubSub";
import type * as Schema from "effect/Schema";

import { refused } from "./api/facade.ts";

export interface PluginPublication {
  readonly channel: string;
  readonly value: Schema.Json;
}

export interface PluginActivation {
  readonly methods: Map<
    string,
    { readonly handler: PluginRpcHandler; readonly access: PluginRpcAccess }
  >;
  readonly cleanups: Array<() => void | Promise<void>>;
  // Stop handlers and registrations first. Cleanups can still call the API until ended aborts.
  readonly controller: AbortController;
  readonly ended: AbortController;
  readonly publications: PubSub.PubSub<PluginPublication>;
  started: boolean;
  readonly pending: Array<() => void>;
}

export const makePluginActivation = (
  publications: PubSub.PubSub<PluginPublication>,
): PluginActivation => ({
  methods: new Map(),
  cleanups: [],
  controller: new AbortController(),
  ended: new AbortController(),
  publications,
  started: false,
  pending: [],
});

export const whenStarted = (activation: PluginActivation, register: () => void) => {
  if (activation.controller.signal.aborted) return;
  if (activation.started) register();
  else activation.pending.push(register);
};

export const markStarted = (activation: PluginActivation) => {
  if (activation.controller.signal.aborted) return;
  activation.started = true;
  for (const register of activation.pending.splice(0)) whenStarted(activation, register);
};

export const isServing = (activation: PluginActivation) =>
  activation.started && !activation.controller.signal.aborted;

export const notServing = () =>
  refused(new Error("The plugin is not running: it has not finished starting, or it stopped."));
