/** Reconcile closes removed/replaced scopes before creating replacements: at most one live instance per id. */
import type {
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface ProviderInstanceRegistryMutatorShape {
  readonly reconcile: (
    configMap: ProviderInstanceConfigMap,
    projectEnabledDefaults?: ReadonlySet<ProviderInstanceId>,
    vaultsChanged?: boolean,
  ) => Effect.Effect<void>;
  /** Re-reads the secrets of every instance, or one, and rebuilds those whose secrets changed. */
  readonly reloadSecrets: (instanceId?: ProviderInstanceId) => Effect.Effect<void>;
  /** Rebuilds these live instances from their current configuration and the host environment. */
  readonly rebuild: (instanceIds: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<void>;
  /**
   * Scope the permit to the vault read and update. Account changes invalidate the checked value.
   * Live instances keep their other secrets. Parked instances read theirs from the resolver.
   */
  readonly prepareSecretUpdate: (
    reference: SecretReference,
  ) => Effect.Effect<
    (value: string) => Effect.Effect<ReadonlyArray<ProviderInstanceId>>,
    never,
    Scope.Scope
  >;
}

export class ProviderInstanceRegistryMutator extends Context.Service<
  ProviderInstanceRegistryMutator,
  ProviderInstanceRegistryMutatorShape
>()("t3/provider/ProviderInstanceRegistryMutator") {}
