import * as NodeUtil from "node:util";

import { TextGenerationError } from "@t3tools/contracts/git";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import type { PluginProviderRuntime } from "@t3tools/plugin-sdk/server/providers";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderDriverMetadata,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenance";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type * as ProviderDriverRegistration from "../../provider/ProviderDriverRegistration.ts";
import { buildUnavailableProviderSnapshot } from "../../provider/unavailableProviderSnapshot.ts";
import { type AcpAgentDriverEnv, makeAcpAgentDriver } from "../acpAgentDriver.ts";
import { errorText, type FacadeContext, refused } from "./facade.ts";

const PROVIDER_RUNTIME: PluginProviderRuntime = {
  Effect,
  Stream,
  Schema,
  Scope,
  Context,
  Layer,
  Ref,
  PubSub,
  Queue,
  Deferred,
  Option,
  Exit,
  Cause,
  Duration,
  DateTime,
  Fiber,
  FileSystem: FileSystem.FileSystem,
  Path: Path.Path,
  SecureRandom: SecureRandom.SecureRandom,
  ChildProcessSpawner: ChildProcessSpawner.ChildProcessSpawner,
  ProviderHost: ProviderHost.ProviderHost,
  ProviderAdapterV2: ProviderAdapter.ProviderAdapter,
  ProviderDriverError,
  TextGenerationError,
  defaultProviderContinuationIdentity,
  buildServerProvider,
  withInstanceIdentity,
  makeManagedServerProvider,
  makeManualOnlyProviderMaintenanceCapabilities,
};

// The registry holds its lock while creating each instance.
const CREATE_DEADLINE = Duration.seconds(20);
const SNAPSHOT_DEADLINE = Duration.seconds(20);
const CLEANUP_DEADLINE = Duration.seconds(5);

const observeInvalidPromise = (value: unknown) => {
  if (!NodeUtil.types.isPromise(value)) return false;
  value.catch(() => undefined);
  return true;
};

// Interrupt without waiting for uninterruptible plugin work.
const waitForPlugin = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.forkDetach(effect, { startImmediately: true }),
    Fiber.join,
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );

const runPluginEffect = <A, E, R>(
  run: () => Effect.Effect<A, E, R> | undefined,
  invalid: () => Effect.Effect<A, E>,
) =>
  Effect.suspend(() => {
    const result = run();
    if (observeInvalidPromise(result) || !Effect.isEffect(result)) return invalid();
    return result;
  });

const guardedRead = <A, E = never>(
  read: () => Effect.Effect<A, E> | undefined,
  failed: (cause?: Cause.Cause<E>) => Effect.Effect<A, E>,
  timedOut = failed,
) =>
  runPluginEffect(read, failed).pipe(
    waitForPlugin,
    Effect.catchCauseIf((cause) => !Cause.hasInterruptsOnly(cause), failed),
    Effect.timeoutOrElse({ duration: SNAPSHOT_DEADLINE, orElse: timedOut }),
  );

const guardVersionRefresh = (
  source: NonNullable<ProviderMaintenanceCapabilities["refreshLatestVersionSource"]>,
) => {
  const { key, lockKey } = source;
  observeInvalidPromise(Object.getOwnPropertyDescriptor(source, "run")?.value);
  // The installation lock must stay held until the interrupted writer finishes.
  const run = runPluginEffect(
    () => source.run,
    () => Effect.void,
  ).pipe(
    Effect.timeoutOption(SNAPSHOT_DEADLINE),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () => Effect.void,
    ),
    Effect.asVoid,
  );
  return { key, lockKey, run };
};

const guardMaintenance = (
  maintenance: ProviderMaintenanceCapabilities,
): ProviderMaintenanceCapabilities => {
  const source = maintenance.refreshLatestVersionSource;
  const lookup = Object.getOwnPropertyDescriptor(maintenance, "lookupLatestVersion");
  const hasLookup = lookup
    ? lookup.get !== undefined || lookup.value !== undefined
    : "lookupLatestVersion" in maintenance;
  if (!source && !hasLookup) return maintenance;
  // Spreading the capabilities would invoke the lookup getter even with update checks disabled.
  const fields: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(maintenance);
  if (hasLookup) {
    observeInvalidPromise(lookup?.value);
    fields.lookupLatestVersion = {
      enumerable: true,
      value: guardedRead(
        () => maintenance.lookupLatestVersion,
        () => Effect.succeed(null),
      ),
    };
  }
  if (source) {
    fields.refreshLatestVersionSource = { enumerable: true, value: guardVersionRefresh(source) };
  }
  return Object.create(Object.getPrototypeOf(maintenance), fields);
};

const guardedInstance = (instance: ProviderInstance): ProviderInstance => {
  const { snapshot, snapshotForCwd, refreshModels, invalidateCaches, ...rest } = instance;
  const { driverKind, instanceId, displayName, accentColor } = instance;
  // A stored Promise can reject before the first read. Leave getters for the read itself.
  observeInvalidPromise(invalidateCaches);
  for (const field of ["getSnapshot", "refresh", "isAwaitingFirstCheck"]) {
    observeInvalidPromise(Object.getOwnPropertyDescriptor(snapshot, field)?.value);
  }
  const unavailable = (reason: string) =>
    buildUnavailableProviderSnapshot({ driverKind, instanceId, displayName, accentColor, reason });
  const read = (method: "getSnapshot" | "refresh") =>
    guardedRead(
      () => snapshot[method],
      () => unavailable("The plugin's provider could not report its status."),
      () =>
        unavailable(
          `The plugin's provider did not report its status within ${Duration.toSeconds(SNAPSHOT_DEADLINE)} seconds.`,
        ),
    );
  const readModels = <A>(run: () => Effect.Effect<A, ProviderDriverError>, detail: string) =>
    guardedRead(run, (cause) =>
      cause && Cause.hasFails(cause)
        ? Effect.failCause(cause)
        : Effect.fail(new ProviderDriverError({ driver: driverKind, instanceId, detail })),
    );
  return {
    ...rest,
    ...(snapshotForCwd && {
      snapshotForCwd: (cwd: string) =>
        readModels(
          () => snapshotForCwd.call(instance, cwd),
          "The plugin's provider could not scan the workspace.",
        ),
    }),
    ...(refreshModels && {
      refreshModels: () =>
        readModels(
          () => refreshModels.call(instance),
          "The plugin's provider could not refresh its models.",
        ),
    }),
    ...(invalidateCaches && {
      invalidateCaches: guardedRead(
        () => invalidateCaches,
        () => Effect.void,
      ),
    }),
    snapshot: {
      getSnapshot: read("getSnapshot"),
      refresh: read("refresh"),
      streamChanges: Stream.suspend(() => snapshot.streamChanges),
      resolveMaintenance: (options) =>
        guardedRead(
          () => snapshot.resolveMaintenance(options),
          () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: driverKind,
                packageName: null,
              }),
            ),
        ).pipe(Effect.map(guardMaintenance)),
      applyUsageLimits: (update) => snapshot.applyUsageLimits(update),
      ...("isAwaitingFirstCheck" in snapshot && {
        isAwaitingFirstCheck: guardedRead(
          () => snapshot.isAwaitingFirstCheck,
          () => Effect.succeed(false),
        ),
      }),
      ...("refreshUsage" in snapshot && {
        refreshUsage: (options) =>
          guardedRead(
            () => snapshot.refreshUsage?.(options),
            (cause) => (cause && Cause.hasFails(cause) ? Effect.failCause(cause) : Effect.void),
          ),
      }),
    },
  };
};

// Only successful creations join the instance scope. Failed cleanup can outlive the registry lock.
const withCreationScope = <A, E, R>(create: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Scope.make(),
    (scope) => Scope.provide(create, scope),
    (scope, exit) =>
      Exit.isSuccess(exit)
        ? Effect.addFinalizer((instanceExit) =>
            // Only the wait expires. The plugin's finalizers keep running in their original order.
            Scope.close(scope, instanceExit).pipe(
              Effect.forkDetach({ startImmediately: true }),
              Effect.flatMap(Fiber.await),
              Effect.timeoutOption(CLEANUP_DEADLINE),
              Effect.asVoid,
            ),
          )
        : Scope.close(scope, exit).pipe(Effect.forkDetach, Effect.asVoid),
  );

const guardedDriver = <Config>(
  driver: ProviderDriver<Config, AcpAgentDriverEnv>,
  client: ProviderDriverMetadata["client"],
): ProviderDriver<Config, AcpAgentDriverEnv> => {
  const { driverKind } = driver;
  return {
    driverKind,
    metadata: { ...driver.metadata, ...(client === undefined ? {} : { client }) },
    configSchema: driver.configSchema.pipe(
      Schema.middlewareDecoding((decode) =>
        Exit.isExit(decode)
          ? decode
          : waitForPlugin(decode).pipe(
              Effect.timeoutOrElse({
                duration: CREATE_DEADLINE,
                orElse: () =>
                  Effect.fail(
                    new SchemaIssue.InvalidValue({
                      message: `The plugin's config did not decode within ${Duration.toSeconds(CREATE_DEADLINE)} seconds.`,
                    }),
                  ),
              }),
            ),
      ),
    ),
    defaultConfig: () => {
      const config = driver.defaultConfig();
      if (observeInvalidPromise(config)) {
        throw new TypeError("The plugin's defaultConfig must be synchronous.");
      }
      return config;
    },
    create: (input) => {
      const identity = { driver: driverKind, instanceId: input.instanceId };
      return runPluginEffect(
        () => driver.create(input),
        () =>
          Effect.fail(
            new ProviderDriverError({
              ...identity,
              detail: "The plugin's create did not return an Effect from runtime.Effect.",
            }),
          ),
      ).pipe(
        waitForPlugin,
        Effect.map(guardedInstance),
        Effect.catchDefect((cause) =>
          Effect.fail(
            new ProviderDriverError({
              ...identity,
              detail: `The plugin's driver failed: ${errorText(cause)}`,
              cause,
            }),
          ),
        ),
        Effect.timeoutOrElse({
          duration: CREATE_DEADLINE,
          orElse: () =>
            Effect.fail(
              new ProviderDriverError({
                ...identity,
                detail: `The plugin's create did not finish within ${Duration.toSeconds(CREATE_DEADLINE)} seconds.`,
              }),
            ),
        }),
        withCreationScope,
      );
    },
  };
};

const isStringList = Schema.is(Schema.Array(Schema.String));
const isStringRecord = Schema.is(Schema.Record(Schema.String, Schema.String));
const isModelList = Schema.is(
  Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
);

const acpAgentSettingsSchema = (command: string): Schema.JsonObject => ({
  type: "object",
  properties: {
    command: {
      type: "string",
      title: "Command",
      description: `Leave empty to run ${command}.`,
    },
    args: {
      type: "array",
      items: { type: "string" },
      title: "Arguments",
      description: "Leave empty for the plugin's arguments.",
    },
  },
});

export const makeProvidersApi = (
  facade: FacadeContext,
  services: {
    readonly providerDrivers: {
      readonly add: ProviderDriverRegistration.AddDriver<AcpAgentDriverEnv>;
    };
  },
): PluginApi["providers"] => {
  const register = <Config>(
    driver: ProviderDriver<Config, AcpAgentDriverEnv>,
    client: ProviderDriverMetadata["client"],
  ) =>
    facade.addUntilStop(
      services.providerDrivers.add(guardedDriver(driver, client)),
      Effect.logInfo("plugin provider driver removed", {
        pluginId: facade.pluginId,
        driverKind: driver.driverKind,
      }),
    );

  return {
    runtime: PROVIDER_RUNTIME,
    registerDriver: (driver) => {
      if (
        !isProviderDriverKind(driver?.driverKind) ||
        typeof driver.metadata?.displayName !== "string" ||
        !Schema.isSchema(driver.configSchema) ||
        typeof driver.defaultConfig !== "function" ||
        typeof driver.create !== "function"
      ) {
        return refused(
          new TypeError(
            "A provider driver needs a driverKind, metadata.displayName, a configSchema from runtime.Schema, defaultConfig and create.",
          ),
        );
      }
      return register(driver, driver.client);
    },
    registerAcpAgent: (agent) => {
      const kind = agent?.kind;
      if (
        !isProviderDriverKind(kind) ||
        typeof agent.label !== "string" ||
        typeof agent.command !== "string" ||
        agent.command.trim() === "" ||
        (agent.args !== undefined && !isStringList(agent.args)) ||
        (agent.env !== undefined && !isStringRecord(agent.env)) ||
        (agent.models !== undefined && !isModelList(agent.models))
      ) {
        return refused(
          new TypeError(
            "An ACP agent needs a kind, a label and a command, with string arguments, environment and models.",
          ),
        );
      }
      return register(makeAcpAgentDriver({ ...agent, kind }), {
        settingsSchema: acpAgentSettingsSchema(agent.command),
        ...(agent.iconUrl === undefined ? {} : { iconUrl: agent.iconUrl }),
      });
    },
  };
};
