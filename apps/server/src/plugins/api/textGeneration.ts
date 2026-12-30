import type { PluginApi, PluginTextGenerationTasks } from "@t3tools/plugin-sdk/server";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { whenStarted } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import type { FacadeContext } from "./facade.ts";

const TEXT_GENERATION_DEADLINE = Duration.seconds(30);
const isKind = Schema.is(PluginHooks.PluginTextGenerationKind);

export const makeTextGenerationApi = (
  facade: FacadeContext,
  services: { readonly hooks: typeof PluginHooks.PluginHooks.Service },
): Pick<PluginApi["textGeneration"], "register"> => ({
  register: (kind, generate) => {
    facade.assertActive();
    if (!isKind(kind)) throw new TypeError(`"${kind}" is not a kind of text T3 Code generates.`);
    whenStarted(facade.activation, () => {
      const remove = Effect.runSyncWith(facade.context)(
        services.hooks.addTextGenerator(facade.pluginId, kind, (input) =>
          facade.runOrSkip(
            // The registry stores JSON. withPluginTextGeneration builds the input for this kind.
            (signal) =>
              generate(input as PluginTextGenerationTasks[typeof kind]["input"], { signal }),
            TEXT_GENERATION_DEADLINE,
          ),
        ),
      );
      facade.onStop(() => facade.fork(remove));
    });
  },
});
