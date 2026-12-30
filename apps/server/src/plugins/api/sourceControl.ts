import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";
import { UNKNOWN_SOURCE_CONTROL_CLIENT } from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as SourceControlPluginDrivers from "../SourceControlPluginDrivers.ts";
import { type FacadeContext, refused } from "./facade.ts";

const isKind = Schema.is(SourceControlProviderKind);

export const makeSourceControlApi = (
  facade: FacadeContext,
  services: {
    readonly sourceControlDrivers: SourceControlPluginDrivers.SourceControlPluginDrivers["Service"];
  },
): PluginApi["sourceControl"] => ({
  runtime: { unknownDefinition: UNKNOWN_SOURCE_CONTROL_CLIENT, providerAuth },
  registerDriver: (driver) => {
    if (
      !isKind(driver?.kind) ||
      driver.kind === UNKNOWN_SOURCE_CONTROL_CLIENT.kind ||
      driver.definition?.kind !== driver.kind ||
      typeof driver.definition.recognizeRemote !== "function" ||
      !Effect.isEffect(driver.make)
    ) {
      return refused(
        new TypeError(
          "A source control driver needs a kind, a definition of the same kind with recognizeRemote, and make built with runtime.Effect.",
        ),
      );
    }
    return facade.addUntilStop(
      services.sourceControlDrivers.add(driver),
      Effect.logInfo("plugin source control host removed", {
        pluginId: facade.pluginId,
        kind: driver.kind,
      }),
    );
  },
});
