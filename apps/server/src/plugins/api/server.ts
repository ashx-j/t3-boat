import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { ServerSettings } from "@t3tools/contracts/settings";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { asJsonObject } from "../pluginJson.ts";
import type { FacadeContext } from "./facade.ts";

const encodeDescriptor = Schema.encodeEffect(Schema.toCodecJson(ExecutionEnvironmentDescriptor));
const encodeSettings = Schema.encodeEffect(Schema.toCodecJson(ServerSettings));

export const makeServerApi = (
  facade: FacadeContext,
  services: {
    readonly version: string;
    readonly environment: ServerEnvironment.ServerEnvironment["Service"];
    readonly settings: ServerSettingsModule.ServerSettingsService["Service"];
  },
): PluginApi["server"] => ({
  version: services.version,
  environment: () =>
    facade.call(
      services.environment.getDescriptor.pipe(
        Effect.flatMap(encodeDescriptor),
        Effect.map(asJsonObject),
      ),
    ),
  settings: () =>
    facade.call(
      services.settings.getSettings.pipe(
        Effect.map((settings) =>
          ServerSettingsModule.redactServerSettingsForClient(settings, {
            secretReferences: true,
            httpUsageLimitSources: true,
          }),
        ),
        Effect.flatMap(encodeSettings),
        // Schema.Unknown fields can still reference nested objects in the settings cache.
        Effect.map((encoded) => structuredClone(asJsonObject(encoded))),
      ),
    ),
});
