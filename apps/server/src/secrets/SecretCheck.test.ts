import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretCheck from "./SecretCheck.ts";

const FAKE_KIND = SecretProviderKind.make("fake");
const secretProvider = SecretProviderId.make("personal");
const wanted: SecretReference = { provider: secretProvider, reference: "fake://wanted" };
const other: SecretReference = { provider: secretProvider, reference: "fake://other" };
const driverKind = ProviderDriverKind.make("fake-provider");
const dependent = ProviderInstanceId.make("dependent");
const unrelated = ProviderInstanceId.make("unrelated");

const providerSnapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
  instanceId,
  driver: driverKind,
  status: "ready",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-10-03T00:00:00.000Z",
  version: "1.0.0",
  models: [],
  slashCommands: [],
  skills: [],
});

/**
 * A server whose `dependent` instance reads `wanted` and `unrelated` reads `other`, all through
 * the real resolver, instance registry and provider registry. `vault` answers each read of a
 * reference with the next queued value, repeating the last one.
 */
const setup = Effect.fn("SecretCheckTest.setup")(function* (
  vault: Map<string, Array<string | undefined | Effect.Effect<string>>>,
  ...companions: SecretReference[]
) {
  let account = "original";
  const reads: Array<string> = [];
  const created: Array<{ instanceId: ProviderInstanceId; secrets: ReadonlyArray<unknown> }> = [];
  const refreshed: Array<ProviderInstanceId> = [];

  const secretDriver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({ account: Schema.String }),
      isReference: (value) => value.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.forEach(references, (reference) =>
        Effect.suspend(() => {
          reads.push(reference);
          const answers = vault.get(reference) ?? [];
          const answer = answers.length > 1 ? answers.shift() : answers[0];
          return Effect.isEffect(answer) ? answer : Effect.succeed(answer);
        }),
      ),
  });

  const driver: AnyProviderDriver = {
    driverKind,
    metadata: { displayName: "Fake" },
    configSchema: Schema.Struct({
      keys: Schema.Record(Schema.String, SettingsSecretValue).pipe(
        Schema.withDecodingDefault(Effect.succeed({})),
      ),
    }),
    defaultConfig: () => ({}),
    create: (input) =>
      Effect.sync(() => {
        created.push({
          instanceId: input.instanceId,
          secrets: input.environment.map((variable) => variable.value),
        });
        const snapshot = providerSnapshot(input.instanceId);
        return {
          instanceId: input.instanceId,
          driverKind,
          continuationIdentity: { driverKind, continuationKey: `fake:${input.instanceId}` },
          displayName: undefined,
          enabled: input.enabled,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driverKind,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(snapshot),
            refresh: Effect.sync(() => {
              refreshed.push(input.instanceId);
              return snapshot;
            }),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
      }),
  };
  const instanceConfig = (...secrets: SecretReference[]) => ({
    driver: driverKind,
    config: {},
    environment: secrets.map((value, index) => ({
      name: `API_KEY_${index}`,
      value,
      sensitive: true,
    })),
  });

  const resolverContext = yield* Layer.build(
    SecretResolver.layer({
      drivers: [secretDriver],
      secretProviders: Effect.sync(() => ({
        [secretProvider]: { kind: FAKE_KIND, label: "Personal", config: { account } },
      })),
    }),
  );
  const configMap = {
    [dependent]: instanceConfig(wanted, ...companions),
    [unrelated]: instanceConfig(other),
  };
  const { registry, mutator } = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
    drivers: [driver],
    configMap,
  }).pipe(Effect.provide(resolverContext));
  // Secrets are read after startup, so wait for the change that applies them.
  const changes = yield* registry.subscribeChanges;
  yield* PubSub.take(changes);

  const services = yield* Layer.build(
    SecretCheck.layer.pipe(
      Layer.provideMerge(ProviderRegistry.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeedContext(resolverContext),
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, registry),
          Layer.succeed(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, mutator),
        ),
      ),
    ),
  );
  const secretCheck = yield* SecretCheck.SecretCheck.pipe(Effect.provide(services));
  const switchAccount = Effect.gen(function* () {
    account = "replacement";
    yield* mutator.reconcile(configMap, undefined, true);
    yield* mutator.reloadSecrets();
  });
  return {
    secretCheck,
    registry,
    reads,
    created,
    refreshed,
    switchAccount,
    reload: mutator.reloadSecrets(),
    reloadDependent: mutator.reloadSecrets(dependent),
    rebuildOther: mutator.rebuild([unrelated]),
    resolver: yield* SecretResolver.SecretResolver.pipe(Effect.provide(resolverContext)),
    setShared: (enabled: boolean) =>
      mutator.reconcile({ ...configMap, [unrelated]: { ...instanceConfig(wanted), enabled } }),
    setReferences: (...refs: SecretReference[]) =>
      mutator.reconcile({ ...configMap, [dependent]: instanceConfig(...refs) }),
  };
});

const layerTest = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-check-" }),
  ModelManifest.layerTest,
  ProviderLatestVersions.layer,
  ServerSettings.layerTest(),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
    ),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.layer(layerTest)("SecretCheck", (it) => {
  const companion = { ...wanted, reference: "fake://companion" };
  const setupBlockedRead = Effect.fn("SecretCheckTest.setupBlockedRead")(function* (
    ...companions: SecretReference[]
  ) {
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const blockedRead = Deferred.succeed(reading, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.as("other-key"),
    );
    const server = yield* setup(
      new Map([
        [wanted.reference, ["old-key", "new-key", "next-key"]],
        [companion.reference, ["old-companion", "new-companion"]],
        [other.reference, ["other-key", blockedRead]],
      ]),
      ...companions,
    );
    const readsBefore = server.reads.length;
    const read = yield* server.resolver.read([other], { fresh: true }).pipe(Effect.forkChild);
    yield* Deferred.await(reading);
    return {
      ...server,
      readsBefore,
      release: Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(read))),
    };
  });

  it.effect("a host rebuild is ready for its probe while an unrelated reload waits", () =>
    Effect.gen(function* () {
      const server = yield* setupBlockedRead();
      const reload = yield* server.reloadDependent.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const old = yield* server.registry.getInstance(unrelated);
      yield* server.rebuildOther;
      const replacement = yield* server.registry.getInstance(unrelated);
      assert.isDefined(replacement);
      assert.notStrictEqual(replacement, old);
      yield* server.release;
      yield* Fiber.join(reload);
    }),
  );

  it.effect(
    "a full reload rotates a shared secret for an instance enabled during invalidation",
    () =>
      Effect.gen(function* () {
        const server = yield* setupBlockedRead();
        yield* server.setShared(false);
        const createdBefore = server.created.length;
        const reload = yield* server.reload.pipe(Effect.forkChild({ startImmediately: true }));
        yield* server.setShared(true);
        yield* server.release;
        yield* Fiber.join(reload);

        assert.deepStrictEqual(server.created.slice(createdBefore), [
          { instanceId: dependent, secrets: ["new-key"] },
          { instanceId: unrelated, secrets: ["new-key"] },
        ]);
        assert.deepStrictEqual(server.reads.slice(server.readsBefore), [
          other.reference,
          wanted.reference,
        ]);
        const beforeTargeted = server.created.length;
        yield* server.reloadDependent;
        assert.deepStrictEqual(server.created.slice(beforeTargeted), [
          { instanceId: dependent, secrets: ["next-key"] },
        ]);
      }),
  );

  it.effect.each([
    { edit: "remove", refs: [wanted], expected: ["new-key"] },
    { edit: "reorder", refs: [companion, wanted], expected: ["new-companion", "new-key"] },
    {
      edit: "add",
      refs: [wanted, other, companion],
      expected: ["new-key", "other-key", "new-companion"],
    },
    { edit: "replace", refs: [other, wanted], expected: ["other-key", "new-key"] },
    { edit: "replace both", refs: [other], expected: ["other-key"] },
  ])(
    "keeps the right credentials when a reload overlaps a reference edit ($edit)",
    ({ refs, expected }) =>
      Effect.gen(function* () {
        const server = yield* setupBlockedRead(companion);
        const createdBefore = server.created.length;
        const reload = yield* server.reloadDependent.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* server.setReferences(...refs);
        yield* server.release;
        yield* Fiber.join(reload);
        const changes = yield* server.registry.subscribeChanges;
        if (!(yield* server.registry.getInstance(dependent))) yield* PubSub.take(changes);

        assert.deepStrictEqual(server.created.slice(createdBefore), [
          { instanceId: dependent, secrets: expected },
        ]);
        assert.deepStrictEqual(server.reads.slice(server.readsBefore), [
          other.reference,
          wanted.reference,
          companion.reference,
        ]);
      }),
  );

  it.effect.each(["reload", "switchAccount"] as const)(
    "applies the latest values after %s during a fresh check",
    (update) =>
      Effect.gen(function* () {
        const reading = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const oldRead = Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as("old-check"),
        );
        const server = yield* setup(
          new Map([
            [wanted.reference, ["initial", oldRead, "new-key"]],
            [other.reference, ["initial-other", "new-other"]],
          ]),
          other,
        );
        const createdBefore = server.created.length;
        const check = yield* server.secretCheck.check(wanted).pipe(Effect.forkChild);
        yield* Deferred.await(reading);
        const reload = yield* server[update].pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(check);
        yield* Fiber.join(reload);

        assert.deepStrictEqual(
          server.created
            .slice(createdBefore)
            .filter((entry) => entry.instanceId === dependent)
            .map((entry) => entry.secrets),
          update === "switchAccount"
            ? [["new-key", "new-other"]]
            : [
                ["old-check", "initial-other"],
                ["new-key", "new-other"],
              ],
        );
        assert.deepStrictEqual(server.refreshed, update === "switchAccount" ? [] : [dependent]);
      }),
  );

  it.effect(
    "a readable secret rebuilds and refreshes only the instances that read it, from that one read",
    () =>
      Effect.gen(function* () {
        const vault = new Map<string, Array<string | undefined>>([
          [wanted.reference, [undefined]],
          [other.reference, ["other-key"]],
        ]);
        const server = yield* setup(vault);
        assert.deepStrictEqual(
          (yield* server.registry.listUnavailable).map((entry) => entry.instanceId),
          [dependent],
        );
        const createdBefore = server.created.length;
        const readsBefore = server.reads.length;

        // Unlocked for the check's own read only: any second read would fail again.
        vault.set(wanted.reference, ["wanted-key", undefined]);
        const result = yield* server.secretCheck.check(wanted);

        assert.deepStrictEqual(result, { _tag: "Resolved" });
        assert.notInclude(JSON.stringify(result), "wanted-key");
        assert.deepStrictEqual(server.reads.slice(readsBefore), [wanted.reference]);
        assert.deepStrictEqual(server.created.slice(createdBefore), [
          { instanceId: dependent, secrets: ["wanted-key"] },
        ]);
        assert.deepStrictEqual(server.refreshed, [dependent]);
        assert.deepStrictEqual(yield* server.registry.listUnavailable, []);
      }),
  );

  it.effect("an unreadable secret fails naming its provider and leaves instances alone", () =>
    Effect.gen(function* () {
      const vault = new Map<string, Array<string | undefined>>([
        [wanted.reference, [undefined]],
        [other.reference, ["other-key"]],
      ]);
      const server = yield* setup(vault);
      const createdBefore = server.created.length;

      const result = yield* server.secretCheck.check(wanted);

      assert.strictEqual(result._tag, "Failed");
      if (result._tag === "Failed") assert.include(result.detail, "Personal");
      assert.deepStrictEqual(server.created.slice(createdBefore), []);
      assert.deepStrictEqual(server.refreshed, []);
      assert.deepStrictEqual(
        (yield* server.registry.listUnavailable).map((entry) => entry.instanceId),
        [dependent],
      );
    }),
  );
});
