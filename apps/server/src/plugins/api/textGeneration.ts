import { TextGenerationUnsupportedError } from "@t3tools/contracts/git";
import type { PluginApi, PluginTextGenerationTasks } from "@t3tools/plugin-sdk/server";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as ServerSettings from "../../serverSettings.ts";
import type * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { whenStarted } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import { type FacadeContext, refused, stopOnAbort } from "./facade.ts";

const TEXT_GENERATION_DEADLINE = Duration.seconds(30);
const isKind = Schema.is(PluginHooks.PluginTextGenerationKind);

export const makeGenerateText =
  (
    facade: FacadeContext,
    services: {
      readonly textGeneration: TextGeneration.TextGeneration["Service"];
      readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
    },
    rootDir: string,
  ): PluginApi["textGeneration"]["generate"] =>
  ({ prompt, signal }) => {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      return refused(new TypeError("textGeneration.generate needs a prompt."));
    }
    return facade.call(
      Effect.gen(function* () {
        const { textGenerationModelSelection: modelSelection } =
          yield* services.serverSettings.getSettings;
        const { generateText } = services.textGeneration;
        if (generateText === undefined) {
          return yield* new TextGenerationUnsupportedError({
            instanceId: modelSelection.instanceId,
          });
        }
        const generated = yield* generateText({ cwd: rootDir, prompt, modelSelection });
        return generated.text;
      }).pipe(stopOnAbort(facade.activation, signal)),
    );
  };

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
