import * as NodeAsyncHooks from "node:async_hooks";

import type { PluginId } from "@t3tools/contracts/plugins";

interface PluginCodeOwner {
  readonly pluginId: PluginId;
  readonly activation?: { readonly ended: Pick<AbortController, "signal"> };
}

export const pluginCodeScope = new NodeAsyncHooks.AsyncLocalStorage<PluginCodeOwner>();

// oxlint-disable-next-line effecttsgo/extends-native-error -- Plugins receive native JavaScript errors.
export class PluginApiCallError extends Error {
  readonly code: string;
  readonly pluginId: PluginId;
  constructor(pluginId: PluginId, code: string, message: string) {
    super(message);
    this.name = "PluginApiError";
    this.code = code;
    this.pluginId = pluginId;
  }
}
