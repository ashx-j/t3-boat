import { assert, expect, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import type { ProviderDriverCreateInput } from "@t3tools/plugin-sdk/server/providers";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";

import { makeProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { type AcpAgentDriverEnv, makeAcpAgentDriver } from "../acpAgentDriver.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeProvidersApi } from "./providers.ts";

const kind = ProviderDriverKind.make("example");
const iconUrl = "https://example.test/agent.svg";
const layer = SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }).pipe(
  Layer.provideMerge(AdapterHarness.testLayer()),
);
const setup = Effect.gen(function* () {
  const { registry, addDriver, mutator } = yield* makeProviderInstanceRegistry<AcpAgentDriverEnv>({
    drivers: [],
    configMap: {},
  });
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const facade = makeFacadeContext({
    pluginId: PluginId.make("example"),
    activation,
    context: yield* Effect.context<never>(),
  });
  const api = makeProvidersApi(facade, { providerDrivers: { add: addDriver } });
  return { activation, api, registry, mutator };
});

const exampleInstance = Effect.gen(function* () {
  const driver = makeAcpAgentDriver({ kind, label: "Example", command: "example-acp" });
  const instanceId = ProviderInstanceId.make(kind);
  const base = yield* driver.create({
    instanceId,
    displayName: "Local example",
    environment: [],
    enabled: true,
    config: driver.defaultConfig(),
  });
  return { driver, instanceId, base };
});

it.layer(layer)("plugin providers", (it) => {
  it.effect("keeps a class driver's receiver and isolates failures to the instance", () =>
    Effect.gen(function* () {
      const { api, registry, activation } = yield* setup;
      class Driver {
        readonly driverKind = kind;
        readonly metadata = { displayName: "Example" };
        readonly client = { iconUrl };
        readonly configSchema = api.runtime.Schema.Struct({ model: api.runtime.Schema.String });
        readonly #model = "local";

        defaultConfig() {
          return { model: this.#model };
        }

        create({ config }: ProviderDriverCreateInput<{ model: string }>): never {
          throw new Error(`Cannot run ${config.model} on ${this.#model}`);
        }
      }
      yield* Effect.promise(() => api.registerDriver(new Driver()));
      yield* Effect.promise(() =>
        api.registerDriver({
          driverKind: ProviderDriverKind.make("broken"),
          metadata: { displayName: "Broken" },
          configSchema: api.runtime.Schema.Struct({}),
          defaultConfig: () => ({}),
          // @ts-expect-error An async JavaScript driver can return a rejected Promise.
          create: () => Promise.reject("creation failed"),
        }),
      );
      yield* Effect.promise(() =>
        api.registerDriver({
          driverKind: ProviderDriverKind.make("asyncConfig"),
          metadata: { displayName: "Async config" },
          configSchema: api.runtime.Schema.Unknown,
          defaultConfig: () => Promise.reject("config failed"),
          create: () => Effect.die("unexpected creation"),
        }),
      );
      expect(yield* registry.listUnavailable).toMatchObject([
        { iconUrl, unavailableReason: expect.stringContaining("Cannot run local on local") },
        { unavailableReason: expect.stringContaining("did not return an Effect") },
        { unavailableReason: expect.stringContaining("defaultConfig must be synchronous") },
      ]);
      activation.controller.abort();
    }),
  );

  it.effect("bounds config decoding and keeps secret references visible on retry", () =>
    Effect.gen(function* () {
      const { api, registry, activation, mutator } = yield* setup;
      const { driver, base, instanceId } = yield* exampleInstance;
      const { Schema } = api.runtime;
      const finish = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      const configSchema = Schema.Struct({ token: SettingsSecretValue }).pipe(
        Schema.middlewareDecoding((decode) =>
          Deferred.await(finish).pipe(Effect.uninterruptible, Effect.andThen(decode)),
        ),
      );
      const token = { provider: SecretProviderId.make("vault"), reference: "token" };
      const config = { [instanceId]: { driver: kind, enabled: true, config: { token } } };
      yield* Effect.promise(() =>
        api.registerDriver({
          ...driver,
          metadata: { ...driver.metadata, hasDefaultInstance: false },
          configSchema,
          defaultConfig: () => ({ token: "" }),
          create: ({ config }) =>
            config.token === "resolved" ? Effect.succeed(base) : Effect.die("unresolved"),
        }),
      );
      const pending = yield* mutator
        .reconcile(config)
        .pipe(Effect.forkChild({ startImmediately: true }));
      // The registry decodes once for secret discovery and once for instance creation.
      yield* TestClock.adjust("40 seconds");
      const result = pending.pollUnsafe();
      yield* Deferred.succeed(finish, undefined);
      assert.isDefined(result);
      yield* result;
      expect(yield* registry.listUnavailable).toMatchObject([
        { unavailableReason: expect.stringContaining("within 20 seconds") },
      ]);
      yield* mutator.reconcile(config);
      yield* mutator.prepareSecretUpdate(token).pipe(
        Effect.flatMap((apply) => apply("resolved")),
        Effect.scoped,
      );
      assert.isDefined(yield* registry.getInstance(instanceId));
      activation.controller.abort();
    }),
  );

  it.effect.each(["deadline", "stop"] as const)(
    "releases the registry and instance resources on %s during creation",
    (reason) =>
      Effect.gen(function* () {
        const { api, registry, activation } = yield* setup;
        const { driver, base } = yield* exampleInstance;
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
        const released = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const cleaned = yield* Deferred.make<void>();
        const registration = api.registerDriver({
          ...driver,
          create: () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Deferred.succeed(cleaned, undefined));
              const worker = yield* Deferred.await(finish).pipe(
                Effect.uninterruptible,
                Effect.forkScoped({ startImmediately: true }),
              );
              return yield* api.runtime.Effect.acquireRelease(
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Fiber.await(worker)),
                  Effect.as(base),
                ),
                () => Deferred.succeed(released, undefined),
              ).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)));
            }),
        });
        yield* Deferred.await(started);
        if (reason === "stop") {
          activation.controller.abort();
          yield* Effect.promise(() => expect(registration).rejects.toThrow());
          assert.isEmpty(yield* registry.listUnavailable);
        } else {
          yield* TestClock.adjust("20 seconds");
          yield* Effect.promise(() => registration);
          expect(yield* registry.listUnavailable).toMatchObject([
            { unavailableReason: expect.stringContaining("did not finish within 20 seconds") },
          ]);
        }
        yield* Deferred.succeed(finish, undefined);
        yield* Deferred.await(interrupted);
        yield* Deferred.await(released);
        yield* Deferred.await(cleaned);
        assert.isEmpty(yield* registry.listInstances);
        activation.controller.abort();
      }),
  );

  it.effect("stops waiting for a stuck worker on unload while its finalizers continue", () =>
    Effect.gen(function* () {
      const { api, registry, activation } = yield* setup;
      const { driver, base } = yield* exampleInstance;
      const finish = yield* Deferred.make<void>();
      const closing = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      yield* Effect.promise(() =>
        api.registerDriver({
          ...driver,
          create: () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
              yield* Deferred.await(finish).pipe(
                Effect.uninterruptible,
                Effect.forkScoped({ startImmediately: true }),
              );
              yield* Effect.addFinalizer(() => Deferred.succeed(closing, undefined));
              return base;
            }),
        }),
      );
      const changes = yield* registry.subscribeChanges;
      const removed = yield* PubSub.take(changes).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      activation.controller.abort();
      yield* Deferred.await(closing);
      assert.isUndefined(removed.pollUnsafe());
      yield* TestClock.adjust("5 seconds");
      const result = removed.pollUnsafe();
      assert.isFalse(yield* Deferred.isDone(closed));
      yield* Deferred.succeed(finish, undefined);
      yield* Deferred.await(closed);
      assert.isDefined(result);
      assert.isEmpty(yield* registry.listInstances);
    }),
  );

  it.effect("bounds usage and model refresh work and keeps typed errors", () =>
    Effect.gen(function* () {
      const { api, registry, activation } = yield* setup;
      const { driver, base, instanceId } = yield* exampleInstance;
      const finish = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      const stalled = Deferred.await(finish).pipe(Effect.uninterruptible);
      const error = new ServerSettingsError({
        operation: "read-file",
        settingsPath: "settings.json",
      });
      const modelError = new api.runtime.ProviderDriverError({
        driver: kind,
        instanceId,
        detail: "model refresh failed",
      });
      const snapshot: typeof base.snapshot = {
        ...base.snapshot,
        refreshUsage(options) {
          if (this !== snapshot) throw new Error("lost receiver");
          return options?.fresh ? Effect.fail(error) : stalled;
        },
        resolveMaintenance(options) {
          if (this !== snapshot) throw new Error("lost receiver");
          const maintenance = Effect.succeed({
            provider: kind,
            packageName: "example",
            update: null,
          });
          return options?.fresh ? maintenance : stalled.pipe(Effect.andThen(maintenance));
        },
      };
      let refreshes = 0;
      const provider = {
        ...base,
        snapshot,
        invalidateCaches: stalled,
        refreshModels() {
          if (this !== provider) throw new Error("lost receiver");
          return ++refreshes === 1 ? stalled : Effect.fail(modelError);
        },
      };
      yield* Effect.promise(() =>
        api.registerDriver({ ...driver, create: () => Effect.succeed(provider) }),
      );
      const instance = yield* registry.getInstance(instanceId);
      assert.isDefined(instance);
      assert.isDefined(instance.snapshot.refreshUsage);
      assert.isDefined(instance.refreshModels);
      assert.isDefined(instance.invalidateCaches);
      const refresh = yield* Effect.all(
        {
          usage: instance.snapshot.refreshUsage(),
          models: Effect.flip(instance.refreshModels()),
          invalidate: instance.invalidateCaches,
          maintenance: instance.snapshot.resolveMaintenance(),
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("20 seconds");
      const completed = refresh.pollUnsafe();
      yield* Deferred.succeed(finish, undefined);
      assert.isDefined(completed);
      const result = yield* completed;
      expect(result.models).toMatchObject({
        _tag: "ProviderDriverError",
        driver: kind,
        instanceId,
      });
      assert.strictEqual(yield* Effect.flip(instance.refreshModels()), modelError);
      assert.deepStrictEqual(result.maintenance, {
        provider: kind,
        packageName: null,
        update: null,
      });
      assert.strictEqual(
        yield* Effect.flip(instance.snapshot.refreshUsage({ fresh: true })),
        error,
      );
      assert.strictEqual(
        (yield* instance.snapshot.resolveMaintenance({ fresh: true })).packageName,
        "example",
      );
      activation.controller.abort();
    }),
  );

  it.effect(
    "bounds lazy version lookups while waiting for advisory writes to stop under the lock",
    () =>
      Effect.gen(function* () {
        const { api, registry, activation } = yield* setup;
        const { driver, base, instanceId } = yield* exampleInstance;
        const interrupted = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
        const run = Deferred.await(finish).pipe(
          Effect.onInterrupt(() =>
            Deferred.succeed(interrupted, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ),
        );
        let lookups = 0;
        const managedUpdate = { lockKey: "install", run: () => Effect.void };
        const refreshLatestVersionSource = { key: "version", lockKey: "install", run };
        const snapshot: typeof base.snapshot = {
          ...base.snapshot,
          resolveMaintenance: (options) =>
            Effect.succeed({
              provider: kind,
              packageName: null,
              update: null,
              managedUpdate,
              latestVersion: null,
              requireVerifiedLatestVersion: true,
              ...(!options?.fresh && { refreshLatestVersionSource }),
              get lookupLatestVersion() {
                lookups++;
                return Deferred.await(finish).pipe(Effect.uninterruptible, Effect.as("1.2.3"));
              },
            }),
        };
        yield* Effect.promise(() =>
          api.registerDriver({
            ...driver,
            create: () => Effect.succeed({ ...base, snapshot }),
          }),
        );
        const instance = yield* registry.getInstance(instanceId);
        assert.isDefined(instance);
        const capabilities = yield* instance.snapshot.resolveMaintenance();
        const fresh = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.isUndefined(fresh.refreshLatestVersionSource);
        assert.isTrue(fresh.requireVerifiedLatestVersion);
        assert.isNull(fresh.latestVersion);
        assert.isDefined(fresh.lookupLatestVersion);
        assert.isDefined(capabilities.lookupLatestVersion);
        assert.strictEqual(lookups, 0);
        const versions = yield* Effect.all(
          [fresh.lookupLatestVersion, capabilities.lookupLatestVersion],
          {
            concurrency: "unbounded",
          },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        assert.strictEqual(capabilities.managedUpdate, managedUpdate);
        const source = capabilities.refreshLatestVersionSource;
        assert.isDefined(source);
        assert.strictEqual(source.lockKey, "install");
        const refresh = yield* source.run.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("20 seconds");
        const stopping = yield* Deferred.isDone(interrupted);
        const result = versions.pollUnsafe();
        assert.isUndefined(refresh.pollUnsafe());
        yield* Deferred.succeed(finish, undefined);
        assert.isDefined(result);
        assert.deepStrictEqual(yield* result, [null, null]);
        assert.strictEqual(yield* fresh.lookupLatestVersion, "1.2.3");
        assert.isTrue(stopping);
        yield* Fiber.join(refresh);
        activation.controller.abort();
      }),
  );

  it.effect("bounds each snapshot read and retries the plugin on the next read", () =>
    Effect.gen(function* () {
      const { api, registry, activation } = yield* setup;
      const { driver, instanceId, base } = yield* exampleInstance;
      const client = { iconUrl, settingsSchema: { type: "object" } };
      const finish = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(finish, undefined));
      const stalled = Deferred.await(finish).pipe(
        Effect.uninterruptible,
        Effect.andThen(base.snapshot.getSnapshot),
      );
      let reads = 0;
      let refreshes = 0;
      let checks = 0;
      const closed: string[] = [];
      yield* Effect.promise(() =>
        api.registerDriver({
          ...driver,
          client,
          create: () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => Effect.sync(() => closed.push("first")));
              yield* Effect.addFinalizer(() => Effect.die("broken cleanup"));
              yield* Effect.addFinalizer(() => Effect.sync(() => closed.push("second")));
              return {
                ...base,
                snapshotForCwd(cwd: string) {
                  if (this.instanceId !== instanceId) throw new Error("lost receiver");
                  return cwd === "blocked" ? stalled : base.snapshot.getSnapshot;
                },
                snapshot: {
                  ...base.snapshot,
                  get getSnapshot() {
                    if (++reads === 1) return stalled;
                    if (reads === 2) throw new Error("snapshot getter failed");
                    return base.snapshot.getSnapshot;
                  },
                  get refresh(): typeof base.snapshot.refresh {
                    if (++refreshes === 1) return stalled;
                    // @ts-expect-error A JavaScript plugin can return a rejected Promise.
                    if (refreshes === 2) return Promise.reject("refresh failed");
                    return base.snapshot.refresh;
                  },
                  get isAwaitingFirstCheck() {
                    if (++checks === 1) return Effect.never;
                    if (checks === 2) throw new Error("first check failed");
                    if (checks === 3) return Effect.interrupt;
                    return Effect.succeed(true);
                  },
                },
              };
            }),
        }),
      );
      const instance = yield* registry.getInstance(instanceId);
      assert.isDefined(instance);
      assert.strictEqual(reads + refreshes + checks, 0);
      const check = instance.snapshot.isAwaitingFirstCheck;
      assert.isDefined(check);
      const checking = yield* check.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("20 seconds");
      const checked = checking.pollUnsafe();
      assert.isDefined(checked);
      assert.isFalse(yield* checked);
      assert.isFalse(yield* check);
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(check)));
      assert.isTrue(yield* check);
      assert.isDefined(instance.snapshotForCwd);
      const scan = yield* instance
        .snapshotForCwd("blocked")
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("20 seconds");
      const scanned = scan.pollUnsafe();
      assert.isDefined(scanned);
      expect(yield* scanned).toMatchObject({
        _tag: "ProviderDriverError",
        instanceId,
        driver: kind,
      });
      expect(yield* instance.snapshotForCwd("ready")).toMatchObject({ ...client, status: "ready" });
      for (const read of [instance.snapshot.getSnapshot, instance.snapshot.refresh]) {
        const pending = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("20 seconds");
        const result = pending.pollUnsafe();
        assert.isDefined(result);
        expect(yield* result).toMatchObject({
          ...client,
          instanceId,
          driver: kind,
          displayName: "Local example",
          availability: "unavailable",
          unavailableReason: expect.stringContaining("within 20 seconds"),
        });
        expect(yield* read).toMatchObject({
          ...client,
          instanceId,
          availability: "unavailable",
          unavailableReason: expect.stringContaining("could not report its status"),
        });
        expect(yield* read).toMatchObject({ ...client, status: "ready" });
      }
      assert.isEmpty(closed);
      const changes = yield* registry.subscribeChanges;
      activation.controller.abort();
      yield* PubSub.take(changes);
      assert.deepStrictEqual(closed, ["second", "first"]);
    }),
  );

  it.effect("observes eager promise rejections before any provider refresh", () =>
    Effect.gen(function* () {
      const { api, registry, activation } = yield* setup;
      const { driver, instanceId, base } = yield* exampleInstance;
      const create = () =>
        Effect.succeed({
          ...base,
          invalidateCaches: Promise.reject("invalidation failed"),
          snapshot: {
            ...base.snapshot,
            getSnapshot: Promise.reject("snapshot failed"),
            refresh: Promise.reject("refresh failed"),
            isAwaitingFirstCheck: Promise.reject("first check failed"),
          },
        });
      yield* Effect.promise(() =>
        // @ts-expect-error JavaScript drivers can initialize snapshot fields with promises.
        api.registerDriver({ ...driver, create }),
      );
      assert.isDefined(yield* registry.getInstance(instanceId));
      activation.controller.abort();
    }),
  );

  it.effect("registers an ACP agent with its form only for this activation", () =>
    Effect.gen(function* () {
      const { api, registry, activation } = yield* setup;
      const agent = { kind, label: "Example", command: "example-acp", iconUrl };
      yield* Effect.promise(() => api.registerAcpAgent(agent));
      const instance = yield* registry.getInstance(ProviderInstanceId.make(kind));
      assert.isDefined(instance);
      expect(yield* instance.snapshot.getSnapshot).toMatchObject({
        iconUrl,
        settingsSchema: {
          properties: { command: { type: "string" }, args: { type: "array" } },
        },
        supportsTextGeneration: false,
      });
      const changes = yield* registry.subscribeChanges;
      activation.controller.abort();
      yield* PubSub.take(changes);
      assert.isEmpty(yield* registry.listInstances);
      yield* Effect.promise(() => expect(api.registerAcpAgent(agent)).rejects.toThrow("ended"));
    }),
  );
});
