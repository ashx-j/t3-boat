import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { InvalidProviderClientError } from "../plugins/providerClient.ts";
import type { BuiltInDriversEnv } from "./builtInDrivers.ts";

export class ProviderDriverKindTakenError extends Schema.TaggedError<ProviderDriverKindTakenError>()(
  "ProviderDriverKindTakenError",
  { driverKind: ProviderDriverKind, builtIn: Schema.Boolean },
) {
  override get message(): string {
    return this.builtIn
      ? `'${this.driverKind}' is a built-in provider driver and cannot be replaced.`
      : `Another plugin already provides the '${this.driverKind}' provider driver.`;
  }
}

export type AddDriver<R> = (
  driver: AnyProviderDriver<R>,
) => Effect.Effect<Effect.Effect<void>, ProviderDriverKindTakenError | InvalidProviderClientError>;

export class ProviderDriverRegistration extends Context.Service<
  ProviderDriverRegistration,
  {
    /** Runs with the built-in drivers' services. Run the returned effect on unload. */
    readonly add: AddDriver<BuiltInDriversEnv>;
  }
>()("t3/provider/ProviderDriverRegistration") {}

export function withAddedDriverDefaults<R>(
  saved: ProviderInstanceConfigMap,
  drivers: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
  addedKinds: Iterable<ProviderDriverKind>,
  projectEnabledDefaults?: ReadonlySet<ProviderInstanceId>,
): ProviderInstanceConfigMap {
  let merged: Record<ProviderInstanceId, ProviderInstanceConfig> | undefined;
  for (const kind of addedKinds) {
    if (drivers.get(kind)?.metadata.hasDefaultInstance === false) continue;
    const id = defaultInstanceIdForDriver(kind);
    if (Object.hasOwn(saved, id)) continue;
    merged ??= { ...saved };
    merged[id] = { driver: kind, enabled: projectEnabledDefaults?.has(id) ?? false };
  }
  return merged ?? saved;
}
