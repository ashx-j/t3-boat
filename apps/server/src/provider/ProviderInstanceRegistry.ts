import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import {
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironment,
  type ProviderDriverKind,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import { providerInstanceConfigEnabledFlag } from "@t3tools/contracts/settings";
import {
  secretReferencesInSettings,
  withSettingsSecrets,
  type SettingsSecretSlot,
} from "@t3tools/contracts/settingsSecretValue";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import { buildUnavailableProviderSnapshot } from "./unavailableProviderSnapshot.ts";
import * as ProviderDriverRegistration from "./ProviderDriverRegistration.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";

export class ProviderInstanceRegistry extends Context.Service<
  ProviderInstanceRegistry,
  {
    readonly getInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstance | undefined>;
    readonly listInstances: Effect.Effect<ReadonlyArray<ProviderInstance>>;
    readonly listUnavailable: Effect.Effect<ReadonlyArray<ServerProvider>>;
    /** streamChanges subscribes on consumption; use subscribeChanges before forking to avoid missing the next publish. */
    readonly streamChanges: Stream.Stream<void>;
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  }
>()("t3/provider/ProviderInstanceRegistry") {}

interface InstanceSecrets {
  readonly environment: ResolvedProviderInstanceEnvironment;
  readonly config: ReadonlyArray<SettingsSecretSlot & { readonly value: string }>;
}

interface LiveEntry {
  readonly instance: ProviderInstance;
  readonly scope: Scope.Closeable;
  readonly entry: ProviderInstanceConfig;
  readonly secrets: InstanceSecrets;
  readonly enabledByDefault: boolean;
  readonly drain: (onClosed: () => void) => Effect.Effect<boolean>;
  readonly setPresentation: (entry: ProviderInstanceConfig) => void;
}

interface ParkedSecrets {
  readonly entry: ProviderInstanceConfig;
  readonly pending?: ReadonlyArray<SecretReference>;
}

interface RegistryConfig {
  readonly configMap: ProviderInstanceConfigMap;
  readonly projectEnabledDefaults?: ReadonlySet<ProviderInstanceId> | undefined;
}

interface RegistryState {
  readonly config: Ref.Ref<RegistryConfig>;
  readonly entries: Ref.Ref<ReadonlyMap<ProviderInstanceId, LiveEntry>>;
  readonly unavailable: Ref.Ref<ReadonlyMap<ProviderInstanceId, ServerProvider>>;
  // Unrelated settings saves must neither wait on a pending vault prompt nor retry a failed one.
  readonly parkedSecrets: Ref.Ref<ReadonlyMap<ProviderInstanceId, ParkedSecrets>>;
  readonly changes: PubSub.PubSub<void>;
}

const entryEqual = (a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean =>
  Equal.equals(a, b);

const withoutPresentation = ({
  displayName: _displayName,
  accentColor: _accentColor,
  usageAccess: _usageAccess,
  ...runtime
}: ProviderInstanceConfig) => runtime;

// Labels and the usage access grant must not stop the instance's sessions; drivers read the grant live.
const runtimeEqual = (a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean =>
  Equal.equals(withoutPresentation(a), withoutPresentation(b));

// Only a catalog edit can leave an old provider alive. Never delay a credential,
// permission, executable, environment, disable or removal change.
function catalogOnly(a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean {
  const omitModels = (config: unknown) => {
    // The first custom model turns an implicit default instance into an explicit config.
    if (config == null) return {};
    if (typeof config !== "object" || Array.isArray(config)) return config;
    const { customModels: _models, ...rest } = config as Record<string, unknown>;
    return rest;
  };
  return (
    a.usageAccess === b.usageAccess &&
    runtimeEqual({ ...a, config: omitModels(a.config) }, { ...b, config: omitModels(b.config) })
  );
}

// Drivers stamp the presentation they were created with into every snapshot, so a renamed
// instance kept live restamps what it reports. Clients learn `investigatesCheckout` here too.
const withLivePresentation = (
  instance: ProviderInstance,
  created: ProviderInstanceConfig,
  defaultSnapshotDisplayName: string | undefined,
) => {
  let current = created;
  const restamp = <S extends ServerProvider>(snapshot: S): S => {
    const next: { -readonly [K in keyof S]: S[K] } = {
      ...snapshot,
      investigatesCheckout: instance.investigatesCheckout === true,
    };
    for (const key of ["displayName", "accentColor"] as const) {
      const value = current[key];
      if (value === created[key]) continue;
      const stamped = value || (key === "displayName" ? defaultSnapshotDisplayName : undefined);
      if (stamped) next[key] = stamped;
      else delete next[key];
    }
    return next;
  };
  const { snapshot, snapshotForCwd } = instance;
  const wrapped: ProviderInstance = {
    ...instance,
    get displayName() {
      return current.displayName;
    },
    get accentColor() {
      return current.accentColor;
    },
    snapshot: {
      ...snapshot,
      getSnapshot: Effect.suspend(() => snapshot.getSnapshot).pipe(Effect.map(restamp)),
      refresh: Effect.suspend(() => snapshot.refresh).pipe(Effect.map(restamp)),
      streamChanges: Stream.suspend(() => snapshot.streamChanges).pipe(Stream.map(restamp)),
    },
    ...(snapshotForCwd
      ? { snapshotForCwd: (cwd: string) => snapshotForCwd(cwd).pipe(Effect.map(restamp)) }
      : {}),
  };
  const setPresentation = (entry: ProviderInstanceConfig) => {
    current = entry;
  };
  return { instance: wrapped, setPresentation };
};

const secretReferencesIn = (environment: ProviderInstanceEnvironment): Array<SecretReference> =>
  environment.flatMap((variable) => (typeof variable.value === "string" ? [] : [variable.value]));

const configSecretReferences = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
) => (driver === undefined ? [] : secretReferencesInSettings(driver.configSchema, entry.config));

const secretReferencesOf = <R>(
  driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
  entry: ProviderInstanceConfig,
): ReadonlyArray<SecretReference> => [
  ...secretReferencesIn(entry.environment ?? []),
  ...configSecretReferences(driversById.get(entry.driver), entry).map(({ reference }) => reference),
];

const withoutSecretReferences = (
  environment: ProviderInstanceEnvironment,
): ResolvedProviderInstanceEnvironment =>
  environment.flatMap((variable) =>
    typeof variable.value === "string" ? [{ ...variable, value: variable.value }] : [],
  );

type ResolvedSecret = (reference: SecretReference) => string | undefined;

interface CheckedSecret {
  readonly reference: SecretReference;
  readonly value: string;
  readonly vaultRevision: number;
}

const sameReference = (a: SecretReference, b: SecretReference) =>
  a.provider === b.provider && a.reference === b.reference;

const readInstanceSecrets = Effect.fn("ProviderInstanceRegistry.readInstanceSecrets")(function* <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  resolved?: ResolvedSecret,
) {
  const variables = entry.environment ?? [];
  const configFields = configSecretReferences(driver, entry);
  const references = [
    ...secretReferencesIn(variables),
    ...configFields.map(({ reference }) => reference),
  ];
  const values = resolved
    ? references.map(resolved)
    : references.length === 0
      ? []
      : yield* (yield* SecretResolver.SecretResolver).read(references);
  const unreadable: Array<string> = [];
  let index = 0;
  // An empty secret reads as unreadable, so a driver cannot fall back to an inherited credential.
  const next = () => {
    const secret = values[index++];
    return secret === undefined || secret.trim() === "" ? undefined : secret;
  };
  const environment: ResolvedProviderInstanceEnvironment = variables.flatMap((variable) => {
    if (typeof variable.value === "string") return [{ ...variable, value: variable.value }];
    const secret = next();
    if (secret === undefined) {
      unreadable.push(variable.name);
      return [];
    }
    return [{ ...variable, value: secret, sensitive: true }];
  });
  const config = configFields.flatMap(({ field, key }) => {
    const secret = next();
    if (secret !== undefined) return [{ field, key, value: secret }];
    unreadable.push(field);
    return [];
  });
  const secrets: InstanceSecrets = { environment, config };
  return { secrets, unreadable };
});

// Keep live values for references added after a reload began, or outside a single Settings check.
const mergeLiveSecrets = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  current: InstanceSecrets,
  resolve: ResolvedSecret,
): InstanceSecrets => {
  // A live instance resolved every variable in order, so slots line up with the entry's variables
  // by position; names may repeat.
  const variables = entry.environment ?? [];
  const fields = configSecretReferences(driver, entry);
  return {
    environment: current.environment.map((variable, index) => {
      const source = variables[index]?.value;
      const value =
        source !== undefined && typeof source !== "string" ? resolve(source) : undefined;
      return value === undefined ? variable : { ...variable, value };
    }),
    config: current.config.map((slot) => {
      const source = fields.find(({ field, key }) => field === slot.field && key === slot.key);
      const value = source && resolve(source.reference);
      return value === undefined ? slot : { ...slot, value };
    }),
  };
};

/** Conflicting saved flags must preserve any explicit disable. */
const resolveEntryEnabled = (entry: ProviderInstanceConfig, typedConfig: unknown): boolean => {
  const rawConfigEnabled = providerInstanceConfigEnabledFlag(entry.config);
  if (entry.enabled === false || rawConfigEnabled === false) {
    return false;
  }
  return entry.enabled ?? providerInstanceConfigEnabledFlag(typedConfig) ?? true;
};

type BlockedReason = (driver: ProviderDriverKind) => string | undefined;

// A defective driver config must not stop reconciliation of the other providers.
const decodeEntryConfig = <R>(driver: AnyProviderDriver<R>, entry: ProviderInstanceConfig) =>
  Effect.suspend(() => {
    const decode = Schema.decodeUnknownEffect(driver.configSchema);
    return decode(entry.config ?? driver.defaultConfig());
  }).pipe(
    Effect.mapError((issue) => issue.message),
    Effect.catchDefect((defect) =>
      Effect.fail(defect instanceof Error ? defect.message : "Driver config decoding failed."),
    ),
  );

// The enabled state `buildEntry` decodes, so a disabled instance never reads its secrets.
const isEntryEnabled = Effect.fn("ProviderInstanceRegistry.isEntryEnabled")(function* <R>(
  driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
  entry: ProviderInstanceConfig,
) {
  const driver = driversById.get(entry.driver);
  if (!driver) return false;
  const decoded = yield* decodeEntryConfig(driver, entry).pipe(Effect.option);
  return Option.isSome(decoded) && resolveEntryEnabled(entry, decoded.value);
});

const buildEntry = Effect.fn("ProviderInstanceRegistry.buildEntry")(function* <R>(input: {
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly blockedReason: BlockedReason;
  readonly parentScope: Scope.Scope;
  readonly instanceId: ProviderInstanceId;
  readonly rawInstanceId: string;
  readonly entry: ProviderInstanceConfig;
  readonly pending: ReadonlyArray<SecretReference> | undefined;
  readonly resolved: ResolvedSecret | undefined;
  readonly carriedSecrets?: InstanceSecrets | undefined;
}): Effect.fn.Return<
  | { readonly kind: "live"; readonly live: LiveEntry }
  | {
      readonly kind: "unavailable";
      readonly snapshot: ServerProvider;
      readonly parked?: ParkedSecrets;
      readonly secrets?: InstanceSecrets;
    },
  never,
  R | SecretResolver.SecretResolver
> {
  const {
    driversById,
    parentScope,
    instanceId,
    rawInstanceId,
    entry,
    pending,
    resolved,
    carriedSecrets,
  } = input;
  const blocked = input.blockedReason(entry.driver);
  if (blocked !== undefined) {
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: blocked,
      }),
    };
  }
  const driver = driversById.get(entry.driver);
  if (!driver) {
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName:
          entry.displayName ??
          (Object.hasOwn(PROVIDER_DISPLAY_NAMES, entry.driver)
            ? PROVIDER_DISPLAY_NAMES[entry.driver]
            : undefined),
        accentColor: entry.accentColor,
        reason:
          entry.driver === "grok"
            ? "The legacy Grok Build ACP integration was retired. You can read existing threads and start new work with Grok Build."
            : `Driver '${entry.driver}' is not registered in this build.`,
      }),
    };
  }

  const decodeResult = yield* decodeEntryConfig(driver, entry).pipe(Effect.result);
  if (decodeResult._tag === "Failure") {
    const detail = decodeResult.failure;
    yield* Effect.logError("Failed to decode provider instance config", {
      instanceId: rawInstanceId,
      driver: entry.driver,
      detail,
    });
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Invalid config for instance '${rawInstanceId}': ${detail}`,
      }),
    };
  }

  const typedConfig = decodeResult.success;
  const enabled = resolveEntryEnabled(entry, typedConfig);
  if (pending && enabled) {
    return {
      kind: "unavailable" as const,
      parked: { entry, pending },
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: "Reading secrets…",
      }),
    };
  }
  const { secrets, unreadable } = carriedSecrets
    ? { secrets: carriedSecrets, unreadable: [] }
    : enabled
      ? yield* readInstanceSecrets(driver, entry, resolved)
      : {
          secrets: { environment: withoutSecretReferences(entry.environment ?? []), config: [] },
          unreadable: [],
        };
  // Starting with a blank credential would fail later with a less useful error, or fall back to
  // whatever the server inherited.
  if (unreadable.length > 0) {
    return {
      kind: "unavailable" as const,
      parked: { entry },
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Could not read ${unreadable.join(", ")} from its secret provider. Unlock it, then refresh.`,
      }),
    };
  }

  const childScope = yield* Scope.fork(parentScope);
  let usageAccess = entry.usageAccess === "allowed";

  const createResult = yield* driver
    .create({
      instanceId,
      displayName: entry.displayName,
      accentColor: entry.accentColor,
      environment: secrets.environment,
      enabled,
      usageAccess: Effect.sync(() => usageAccess),
      config:
        secrets.config.length === 0
          ? typedConfig
          : withSettingsSecrets(typedConfig, secrets.config),
    })
    .pipe(Effect.provideService(Scope.Scope, childScope), Effect.result);
  if (createResult._tag === "Failure") {
    yield* Effect.logError("Failed to create provider instance", {
      instanceId: rawInstanceId,
      driver: entry.driver,
      detail: createResult.failure.detail,
    });
    yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
    return {
      kind: "unavailable" as const,
      secrets,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Driver '${entry.driver}' failed to create instance: ${createResult.failure.detail}`,
      }),
    };
  }

  // Added after the driver's finalizers so it runs first: sessions learn of teardown before
  // their processes are stopped.
  const retired = yield* Deferred.make<void>();
  yield* Scope.addFinalizer(childScope, Deferred.done(retired, Exit.void));
  const created = createResult.success;
  const superseded = yield* Deferred.make<void>();
  let sessions = 0;
  let onDrained: (() => void) | undefined;
  const lease = Effect.acquireRelease(
    Effect.sync(() => {
      if (onDrained) return false;
      sessions++;
      return true;
    }),
    (acquired) =>
      Effect.suspend(() => {
        if (!acquired) return Effect.void;
        sessions--;
        if (sessions !== 0 || !onDrained) return Effect.void;
        onDrained();
        return Scope.close(childScope, Exit.void);
      }),
  );
  const { instance, setPresentation } = withLivePresentation(
    {
      ...created,
      orchestrationAdapter: {
        ...created.orchestrationAdapter,
        retired: Deferred.await(retired),
        superseded: Deferred.await(superseded),
        openSession: Effect.fn("ProviderInstanceRegistry.openSession")(function* (
          input: Parameters<typeof created.orchestrationAdapter.openSession>[0],
        ) {
          if (!(yield* lease) || (yield* Deferred.isDone(retired))) {
            return yield* new ProviderAdapterOpenSessionError({
              driver: entry.driver,
              providerSessionId: input.providerSessionId,
              cause: "Provider configuration changed before session start.",
            });
          }
          return yield* created.orchestrationAdapter.openSession(input);
        }),
      },
    },
    entry,
    driver.metadata.snapshotOmitsDisplayName ? undefined : driver.metadata.displayName,
  );
  const setLiveEntry = (next: ProviderInstanceConfig) => {
    setPresentation(next);
    usageAccess = next.usageAccess === "allowed";
  };
  return {
    kind: "live" as const,
    live: {
      instance,
      scope: childScope,
      entry,
      secrets,
      enabledByDefault: providerInstanceConfigEnabledFlag(typedConfig) ?? true,
      setPresentation: setLiveEntry,
      drain: (onClosed) =>
        Effect.suspend(() => {
          onDrained = onClosed;
          return Deferred.succeed(superseded, undefined).pipe(Effect.as(sessions !== 0));
        }),
    },
  };
});

interface ReconcileOptions {
  readonly rebuild?: ReadonlySet<ProviderInstanceId>;
  readonly vaultsChanged?: boolean;
  readonly deferSecrets?: boolean;
  readonly resolved?: ResolvedSecret;
  readonly carried?: ReadonlyMap<ProviderInstanceId, InstanceSecrets>;
  readonly retryUnavailable?: (id: ProviderInstanceId, kind: ProviderDriverKind) => boolean;
}

const makeReconcile = <R>(input: {
  readonly driverScopes: ReadonlyMap<ProviderDriverKind, Scope.Closeable>;
  readonly state: RegistryState;
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly blockedReason: BlockedReason;
  readonly parentScope: Scope.Scope;
}): ((
  options?: ReconcileOptions,
) => Effect.Effect<
  ReadonlyMap<Scope.Scope, Array<SecretReference>>,
  never,
  R | SecretResolver.SecretResolver
>) => {
  const { state, driversById, blockedReason, parentScope, driverScopes } = input;
  const draining = new Set<LiveEntry>();
  // A project may set enabled explicitly even when a late driver's schema already enables it.
  const matches = (live: LiveEntry, next: ProviderInstanceConfig, compare: typeof runtimeEqual) => {
    if (live.entry.enabled === next.enabled || !driverScopes.has(live.entry.driver)) {
      return compare(live.entry, next);
    }
    const enabled = live.enabledByDefault;
    return compare({ enabled, ...live.entry }, { enabled, ...next });
  };
  return ({
    rebuild = new Set(),
    vaultsChanged = false,
    deferSecrets = false,
    resolved,
    carried = new Map(),
    retryUnavailable,
  } = {}) =>
    Effect.gen(function* () {
      const { configMap: saved, projectEnabledDefaults } = yield* Ref.get(state.config);
      const configMap = ProviderDriverRegistration.withAddedDriverDefaults(
        saved,
        driversById,
        driverScopes.keys(),
        projectEnabledDefaults,
      );
      const previousEntries = yield* Ref.get(state.entries);
      const previousUnavailable = yield* Ref.get(state.unavailable);
      const previousParked = yield* Ref.get(state.parkedSecrets);
      const nextRaw = Object.entries(configMap);
      const nextKeys = new Set<ProviderInstanceId>(
        nextRaw.map(([raw]) => ProviderInstanceId.make(raw)),
      );

      // A failed replacement has no current entry. Compare each lease against its own config.
      for (const live of draining) {
        const id = live.instance.instanceId;
        const next = configMap[id];
        if (next && !rebuild.has(id) && matches(live, next, catalogOnly)) continue;
        draining.delete(live);
        yield* Scope.close(live.scope, Exit.void);
      }

      // New sessions see the replacement while open sessions finish on the old catalog.
      const removedIds: Array<ProviderInstanceId> = [];
      const replacedIds = new Set<ProviderInstanceId>();
      const catalogChanges = new Map<ProviderInstanceId, LiveEntry>();
      for (const [instanceId, live] of previousEntries) {
        if (!nextKeys.has(instanceId)) {
          removedIds.push(instanceId);
          continue;
        }
        const nextEntry = configMap[instanceId];
        if (
          rebuild.has(instanceId) ||
          (nextEntry !== undefined && !matches(live, nextEntry, runtimeEqual))
        ) {
          replacedIds.add(instanceId);
          if (nextEntry && !rebuild.has(instanceId) && matches(live, nextEntry, catalogOnly)) {
            catalogChanges.set(instanceId, live);
          }
        }
      }
      // Keep the published catalog available until its replacement is ready.
      const retiredIds = [...removedIds, ...replacedIds].filter((id) => !catalogChanges.has(id));
      if (retiredIds.length > 0) {
        const remaining = new Map(previousEntries);
        for (const id of retiredIds) remaining.delete(id);
        yield* Ref.set(state.entries, remaining);
      }
      for (const id of retiredIds) {
        const live = previousEntries.get(id);
        if (live) {
          yield* Scope.close(live.scope, Exit.void).pipe(Effect.ignore);
        }
      }

      const keptUnavailable = new Map<ProviderInstanceId, ServerProvider>();
      const batches = new Map<Scope.Scope, Array<SecretReference>>();
      const pending = new Map<ProviderInstanceId, ReadonlyArray<SecretReference>>();
      // Read every secret the builds below need in one go, so a vault unlocks once.
      const references = yield* Effect.forEach(nextRaw, ([rawInstanceId, entry]) =>
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make(rawInstanceId);
          const kept = previousEntries.has(instanceId) && !replacedIds.has(instanceId);
          if (kept || carried.has(instanceId)) return [];

          const snapshot = previousUnavailable.get(instanceId);
          const parked =
            resolved || rebuild.has(instanceId) ? undefined : previousParked.get(instanceId);
          if (
            snapshot &&
            (retryUnavailable?.(instanceId, entry.driver) === false ||
              (parked && entryEqual(parked.entry, entry)))
          ) {
            keptUnavailable.set(instanceId, snapshot);
            return [];
          }
          if (
            resolved ||
            blockedReason(entry.driver) !== undefined ||
            !(yield* isEntryEnabled(driversById, entry))
          ) {
            return [];
          }
          const needed = secretReferencesOf(driversById, entry);
          if (needed.length === 0) return [];
          if (
            snapshot &&
            parked?.pending &&
            parked.entry.driver === entry.driver &&
            needed.every((ref) => parked.pending?.some((old) => sameReference(old, ref)))
          ) {
            keptUnavailable.set(instanceId, snapshot);
            return [];
          }
          if (deferSecrets || parked?.pending || driverScopes.has(entry.driver)) {
            const scope = driverScopes.get(entry.driver) ?? parentScope;
            const batch = batches.get(scope) ?? [];
            batch.push(...needed);
            batches.set(scope, batch);
            pending.set(instanceId, batch);
            return [];
          }
          return needed;
        }),
      ).pipe(Effect.map((perEntry) => perEntry.flat()));
      if (references.length > 0) {
        yield* (yield* SecretResolver.SecretResolver).read(references);
      }

      const builtEntries = new Map<ProviderInstanceId, LiveEntry>();
      const builtUnavailable = new Map<ProviderInstanceId, ServerProvider>();
      const builtParked = new Map<ProviderInstanceId, ParkedSecrets>();
      const failedSecrets = new Map<ProviderInstanceId, InstanceSecrets>();
      let orderChanged = false;
      let presentationChanged = false;
      const previousOrder = [...previousEntries.keys()];
      const nextOrder: Array<ProviderInstanceId> = [];

      for (const [rawInstanceId, entry] of nextRaw) {
        const instanceId = ProviderInstanceId.make(rawInstanceId);
        nextOrder.push(instanceId);

        const existing = previousEntries.get(instanceId);
        if (existing !== undefined && !replacedIds.has(instanceId)) {
          if (entryEqual(existing.entry, entry)) {
            builtEntries.set(instanceId, existing);
          } else {
            existing.setPresentation(entry);
            builtEntries.set(instanceId, { ...existing, entry });
            presentationChanged = true;
            if (existing.entry.usageAccess !== entry.usageAccess) {
              const { snapshot } = existing.instance;
              // The user changed access, so read now instead of waiting out a provider's interval.
              yield* (snapshot.refreshUsage?.({ fresh: true }) ?? snapshot.refresh).pipe(
                Effect.ignore,
                Effect.forkIn(existing.scope),
              );
            }
          }
          continue;
        }
        const parked = keptUnavailable.get(instanceId);
        if (parked !== undefined) {
          const secrets = previousParked.get(instanceId);
          // Hydration will reload these references against the new vault after the old read finishes.
          if (secrets)
            builtParked.set(instanceId, vaultsChanged ? { entry } : { ...secrets, entry });
          if (secrets && !entryEqual(secrets.entry, entry)) {
            builtUnavailable.set(instanceId, {
              ...parked,
              displayName: entry.displayName ?? entry.driver,
              accentColor: entry.accentColor,
            });
          } else {
            builtUnavailable.set(instanceId, parked);
          }
          continue;
        }

        const result = yield* buildEntry({
          driversById,
          blockedReason,
          parentScope: driverScopes.get(entry.driver) ?? parentScope,
          instanceId,
          rawInstanceId,
          entry,
          pending: pending.get(instanceId),
          resolved,
          carriedSecrets: carried.get(instanceId),
        });
        if (result.kind === "live") {
          builtEntries.set(instanceId, result.live);
        } else {
          builtUnavailable.set(instanceId, result.snapshot);
          if (result.parked) builtParked.set(instanceId, result.parked);
          if (result.secrets) failedSecrets.set(instanceId, result.secrets);
        }
      }

      if (previousOrder.length === nextOrder.length) {
        for (let i = 0; i < previousOrder.length; i++) {
          if (previousOrder[i] !== nextOrder[i]) {
            orderChanged = true;
            break;
          }
        }
      } else {
        orderChanged = true;
      }

      const entriesChanged =
        presentationChanged ||
        orderChanged ||
        removedIds.length > 0 ||
        replacedIds.size > 0 ||
        builtEntries.size !== previousEntries.size;
      const unavailableChanged =
        builtUnavailable.size !== previousUnavailable.size ||
        [...builtUnavailable].some(([id, snapshot]) => {
          const prev = previousUnavailable.get(id);
          return prev === undefined || !Equal.equals(prev, snapshot);
        }) ||
        [...previousUnavailable].some(([id]) => !builtUnavailable.has(id));

      yield* Effect.gen(function* () {
        yield* Ref.set(state.entries, builtEntries);
        // Stop admission on every old adapter before waiting for any driver's finalizers.
        const closing: Array<Scope.Closeable> = [];
        for (const live of catalogChanges.values()) {
          if (yield* live.drain(() => draining.delete(live))) draining.add(live);
          else closing.push(live.scope);
        }
        // A secret can rotate behind the same reference even if driver creation fails.
        for (const live of draining) {
          const id = live.instance.instanceId;
          const secrets = builtEntries.get(id)?.secrets ?? failedSecrets.get(id);
          if (!secrets || Equal.equals(live.secrets, secrets)) continue;
          draining.delete(live);
          closing.push(live.scope);
        }
        for (const scope of closing) yield* Scope.close(scope, Exit.void);
      }).pipe(Effect.uninterruptible);
      yield* Ref.set(state.unavailable, builtUnavailable);
      yield* Ref.set(state.parkedSecrets, builtParked);

      if (entriesChanged || unavailableChanged) {
        yield* PubSub.publish(state.changes, undefined);
      }
      return batches;
    });
};

export const makeProviderInstanceRegistry = Effect.fn(
  "ProviderInstanceRegistry.makeProviderInstanceRegistry",
)(function* <R>(
  input: RegistryConfig & {
    readonly drivers: ReadonlyArray<AnyProviderDriver<R>>;
    /** A reason to show instead of running a driver, such as an administrator's policy. */
    readonly blockedReason?: BlockedReason | undefined;
  },
): Effect.fn.Return<
  {
    readonly registry: ProviderInstanceRegistry["Service"];
    readonly addDriver: ProviderDriverRegistration.AddDriver<R>;
    readonly mutator: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape;
  },
  never,
  R | SecretResolver.SecretResolver | Scope.Scope
> {
  // The registry semaphore serializes all access to the driver maps.
  const driverScopes = new Map<ProviderDriverKind, Scope.Closeable>();
  const driversById = new Map<ProviderDriverKind, AnyProviderDriver<R>>(
    input.drivers.map((driver) => [driver.driverKind, driver]),
  );

  // Capture the enclosing scope so per-instance child scopes can be
  // attached to it at `reconcile` time. Without this, `reconcile`
  // called later (e.g. from the hydration layer) would attach child
  // scopes to the *caller's* scope instead of the registry's.
  const parentScope = yield* Scope.Scope;

  const driverContext = yield* Effect.context<R | SecretResolver.SecretResolver>();

  const entries = yield* Ref.make<ReadonlyMap<ProviderInstanceId, LiveEntry>>(new Map());
  const unavailable = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ServerProvider>>(new Map());
  const parkedSecrets = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ParkedSecrets>>(new Map());
  const config = yield* Ref.make<RegistryConfig>({
    configMap: input.configMap,
    projectEnabledDefaults: input.projectEnabledDefaults,
  });
  const changes = yield* PubSub.unbounded<void>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes));

  const state: RegistryState = { config, entries, unavailable, parkedSecrets, changes };
  const reconcileEntries = makeReconcile({
    state,
    driverScopes,
    driversById,
    blockedReason: input.blockedReason ?? (() => undefined),
    parentScope,
  });
  const semaphore = yield* Semaphore.make(1);
  // Serialize checks and reloads through application without blocking registry edits on vault prompts.
  const secretUpdates = yield* Semaphore.make(1);
  // A vault prompt can outlive every instance that requested it.
  const driverReads = yield* FiberSet.make<void | ReadonlyArray<ProviderInstanceId>>();
  let activeReload:
    | {
        readonly references: ReadonlyArray<SecretReference>;
        readonly fiber: Fiber.Fiber<ReadonlyArray<ProviderInstanceId>>;
      }
    | undefined;
  let vaultRevision = 0;
  const reconcileWithR = Effect.fn("ProviderInstanceRegistry.reconcile")(function* (
    options?: ReconcileOptions,
  ) {
    if (options?.vaultsChanged) vaultRevision++;
    const deferSecrets = options?.vaultsChanged || (yield* FiberSet.size(driverReads)) > 0;
    const batches = yield* reconcileEntries(deferSecrets ? { ...options, deferSecrets } : options);
    const reads: Fiber.Fiber<void>[] = [];
    for (const [scope, references] of batches) {
      const reload = activeReload;
      const read = yield* Effect.gen(function* () {
        // Cache hits bypass the resolver lock, so wait for an overlapping reload to invalidate them.
        if (
          reload &&
          references.some((ref) => reload.references.some((other) => sameReference(ref, other)))
        ) {
          yield* Fiber.await(reload.fiber);
          const parked = yield* Ref.get(parkedSecrets);
          if (![...parked.values()].some((item) => item.pending === references)) return;
        }
        const values = yield* (yield* SecretResolver.SecretResolver).read(references);
        yield* semaphore.withPermits(1)(
          Effect.gen(function* () {
            const ready = new Set<ProviderInstanceId>();
            // A settings edit or driver replacement may have started a newer read for the same id.
            for (const [id, parked] of yield* Ref.get(parkedSecrets)) {
              if (parked.pending === references) ready.add(id);
            }
            if (ready.size === 0) return;
            yield* reconcileEntries({
              retryUnavailable: (id) => ready.has(id),
              resolved: (ref) => values[references.findIndex((other) => sameReference(ref, other))],
            });
          }),
        );
      }).pipe(Effect.forkIn(scope));
      yield* FiberSet.add(driverReads, read);
      reads.push(read);
    }
    return reads;
  });
  const reconcile: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["reconcile"] =
    (configMap, projectEnabledDefaults, vaultsChanged = false) =>
      semaphore.withPermits(1)(
        Ref.set(config, { configMap, projectEnabledDefaults }).pipe(
          Effect.andThen(reconcileWithR({ vaultsChanged })),
          Effect.asVoid,
          Effect.provideContext(driverContext),
        ),
      );

  // Rebuilds an instance only when it was unavailable or its secrets changed, so a refresh does
  // not restart providers whose credentials are the same. Without `checked` the cached values are
  // dropped first; with it, only that reference takes the checked value and the rest carry over.
  const reloadWhere = Effect.fn("ProviderInstanceRegistry.reloadWhere")(
    function* (
      select: (rawInstanceId: string, entry: ProviderInstanceConfig) => boolean,
      checked?: CheckedSecret,
    ) {
      const revision = checked?.vaultRevision ?? vaultRevision;
      if (revision !== vaultRevision) return Effect.succeed([]);
      const { configMap } = yield* Ref.get(config);
      const selectTargets = (map: ProviderInstanceConfigMap) =>
        Effect.filter(Object.entries(map), ([rawInstanceId, entry]) =>
          input.blockedReason?.(entry.driver) === undefined &&
          select(rawInstanceId, entry) &&
          secretReferencesOf(driversById, entry).length > 0
            ? isEntryEnabled(driversById, entry)
            : Effect.succeed(false),
        );
      const targets = yield* selectTargets(configMap);
      if (targets.length === 0) return Effect.succeed([]);
      const live = yield* Ref.get(entries);
      const references = targets.flatMap(([id, entry]) => {
        if (checked && live.has(ProviderInstanceId.make(id))) return [];
        return secretReferencesOf(driversById, entry).filter(
          (ref) => !checked || !sameReference(ref, checked.reference),
        );
      });
      if (references.length > 0 && (yield* FiberSet.size(driverReads)) > 0) return undefined;

      const registrations = new Map(driverScopes);
      const apply = Effect.fn("ProviderInstanceRegistry.applyReload")(function* (
        values: ReadonlyArray<string | undefined>,
      ) {
        if (revision !== vaultRevision) return [];
        const latest = (yield* Ref.get(config)).configMap;
        const currentEntries = yield* Ref.get(entries);
        const resolved: ResolvedSecret = (ref) =>
          checked && sameReference(ref, checked.reference)
            ? checked.value
            : values[references.findIndex((other) => sameReference(ref, other))];
        const inBatch = (ref: SecretReference) =>
          references.some((other) => sameReference(ref, other));
        const refreshed = (ref: SecretReference) =>
          checked ? sameReference(ref, checked.reference) : inBatch(ref);
        const ids: ProviderInstanceId[] = [];
        const retry = new Set<ProviderInstanceId>();
        const carried = new Map<ProviderInstanceId, InstanceSecrets>();
        // Settings may have enabled another instance sharing a refreshed reference.
        const currentTargets = latest === configMap ? targets : yield* selectTargets(latest);
        for (const [rawInstanceId, entry] of currentTargets) {
          const id = ProviderInstanceId.make(rawInstanceId);
          const original = configMap[id];
          const current = currentEntries.get(id);
          if (
            (original && entry.driver !== original.driver) ||
            driverScopes.get(entry.driver) !== registrations.get(entry.driver) ||
            input.blockedReason?.(entry.driver) !== undefined
          )
            continue;
          const needed = secretReferencesOf(driversById, entry);
          const updates = needed.filter(refreshed);
          if (updates.length === 0) continue;
          if (!current) {
            // A parked instance has no live values to fill in missing references.
            if (
              !needed.every(
                (ref) => inBatch(ref) || (checked && sameReference(ref, checked.reference)),
              )
            )
              continue;
            retry.add(id);
          } else if (updates.every((ref) => resolved(ref)?.trim())) {
            const secrets = mergeLiveSecrets(
              driversById.get(entry.driver),
              entry,
              current.secrets,
              (ref) => (refreshed(ref) ? resolved(ref) : undefined),
            );
            if (!Equal.equals(secrets, current.secrets)) carried.set(id, secrets);
          }
          ids.push(id);
        }
        if (retry.size > 0 || carried.size > 0) {
          yield* reconcileEntries({
            rebuild: new Set(carried.keys()),
            carried,
            resolved,
            retryUnavailable: (id) => retry.has(id),
          });
        }
        return ids;
      });

      if (references.length === 0) return Effect.succeed(yield* apply([]));
      const resolver = yield* SecretResolver.SecretResolver;
      const refresh = yield* Effect.gen(function* () {
        if (!checked) yield* resolver.invalidate(references);
        const values = yield* resolver.read(references);
        return yield* semaphore.withPermits(1)(apply(values));
      }).pipe(Effect.forkChild);
      if (!checked) {
        activeReload = { references, fiber: refresh };
        refresh.addObserver(() => {
          activeReload = undefined;
        });
      }
      yield* FiberSet.add(driverReads, refresh);
      return Fiber.join(refresh);
    },
    (effect) =>
      Effect.gen(function* () {
        const attempt = semaphore.withPermits(1)(effect);
        // Wait outside the registry lock for both earlier reads and our own refresh.
        while (true) {
          const result = yield* attempt;
          if (result !== undefined) return yield* result;
          yield* FiberSet.awaitEmpty(driverReads);
        }
      }),
    Effect.provideContext(driverContext),
  );
  const reloadSecrets: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["reloadSecrets"] =
    (instanceId) =>
      reloadWhere(
        (rawInstanceId) => instanceId === undefined || rawInstanceId === instanceId,
        undefined,
      ).pipe(Effect.asVoid, secretUpdates.withPermits(1));
  const rebuild = Effect.fn("ProviderInstanceRegistry.rebuild")(function* (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
  ) {
    const ids = new Set(instanceIds);
    const reads = yield* semaphore.withPermits(1)(
      reconcileWithR({
        rebuild: ids,
        retryUnavailable: (id) => ids.has(id),
        deferSecrets: true,
      }).pipe(Effect.provideContext(driverContext)),
    );
    // PATH refresh probes the replacements immediately. Driver removal can cancel their reads.
    for (const read of reads) {
      const exit = yield* Fiber.await(read);
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
    }
  });
  const prepareSecretUpdate = Effect.fn("ProviderInstanceRegistry.prepareSecretUpdate")(function* (
    reference: SecretReference,
  ) {
    yield* secretUpdates.takeScoped(1);
    const revision = vaultRevision;
    return (value: string) =>
      reloadWhere(
        (_, entry) =>
          secretReferencesOf(driversById, entry).some((candidate) =>
            sameReference(candidate, reference),
          ),
        { reference, value, vaultRevision: revision },
      );
  });

  yield* reconcileWithR({ deferSecrets: true }).pipe(Effect.provideContext(driverContext));

  const addDriver = Effect.fn("ProviderInstanceRegistry.addDriver")(
    function* (driver: AnyProviderDriver<R>) {
      const kind = driver.driverKind;
      if (kind === "grok" || driversById.has(kind)) {
        return yield* new ProviderDriverRegistration.ProviderDriverKindTakenError({
          driverKind: kind,
          builtIn: !driverScopes.has(kind),
        });
      }
      const scope = yield* Scope.fork(parentScope);
      const remove = Effect.gen(function* () {
        if (driverScopes.get(kind) !== scope) return;
        driverScopes.delete(kind);
        driversById.delete(kind);
        const { configMap } = yield* Ref.get(config);
        const rebuild = new Set(
          Object.entries(configMap).flatMap(([id, entry]) =>
            entry.driver === kind ? [ProviderInstanceId.make(id)] : [],
          ),
        );
        yield* reconcileWithR({
          retryUnavailable: (_, driverKind) => driverKind === kind,
          rebuild,
        }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)));
      }).pipe(Effect.provideContext(driverContext));
      driversById.set(kind, driver);
      driverScopes.set(kind, scope);
      yield* reconcileWithR({
        deferSecrets: true,
        retryUnavailable: (_, driverKind) => driverKind === kind,
      }).pipe(
        Effect.provideContext(driverContext),
        Effect.onError(() => remove),
      );
      return semaphore.withPermits(1)(remove).pipe(Effect.uninterruptible);
    },
    (effect) => semaphore.withPermits(1)(effect),
  );

  const registry: ProviderInstanceRegistry["Service"] = {
    getInstance: (id) => Ref.get(entries).pipe(Effect.map((map) => map.get(id)?.instance)),
    listInstances: Ref.get(entries).pipe(
      Effect.map(
        (map) =>
          Array.from(map.values(), (live) => live.instance) as ReadonlyArray<ProviderInstance>,
      ),
    ),
    listUnavailable: Ref.get(unavailable).pipe(
      Effect.map((map) => Array.from(map.values()) as ReadonlyArray<ServerProvider>),
    ),
    get streamChanges() {
      return Stream.fromPubSub(changes);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changes);
    },
  };

  const mutator: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape = {
    reconcile,
    reloadSecrets,
    rebuild,
    prepareSecretUpdate,
  };

  return { registry, mutator, addDriver };
});

export const layerEmpty: Layer.Layer<ProviderInstanceRegistry> = Layer.effect(
  ProviderInstanceRegistry,
  Effect.map(PubSub.unbounded<void>(), (changes) =>
    ProviderInstanceRegistry.of({
      getInstance: Effect.fn("ProviderInstanceRegistry.getInstance")(() => Effect.undefined),
      listInstances: Effect.succeed([]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    }),
  ),
);
