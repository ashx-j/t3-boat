import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import * as PluginSettingsStore from "../PluginSettingsStore.ts";
import * as PluginStorage from "../PluginStorage.ts";
import { makeCoreApi, T3_STORAGE_PREFIX } from "./core.ts";
import { makeFacadeContext } from "./facade.ts";

const layer = Layer.merge(PluginSettingsStore.layer, PluginStorage.layer).pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-plugin-api-test-" })),
  Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const pluginId = PluginId.make("example");
const setup = Effect.gen(function* () {
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(4));
  const facade = makeFacadeContext({
    pluginId,
    activation,
    context: yield* Effect.context<never>(),
  });
  const settings = yield* PluginSettingsStore.PluginSettingsStore;
  const storage = yield* PluginStorage.PluginStorage;
  const api = makeCoreApi(
    facade,
    { settings, storage },
    {
      rootDir: "/example",
      settingsSchema: {
        type: "object",
        properties: {
          greeting: { type: "string", default: "hello" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    },
  );
  return { api, activation, storage };
});

it.layer(layer)("plugin core API", (it) => {
  it.effect("streams validated settings changes until the activation stops", () =>
    Effect.gen(function* () {
      const { api, activation } = yield* setup;
      yield* Effect.promise(async () => {
        assert.deepStrictEqual(await api.settings.get(), { greeting: "hello" });
        const changes = api.settings.changes()[Symbol.asyncIterator]();
        const next = changes.next();
        await expect(api.settings.update({ greeting: 1 })).rejects.toMatchObject({
          code: "PluginSettingsValidationError",
        });
        await expect(api.settings.update({ greeting: NaN })).rejects.toThrow(TypeError);
        const tags = ["saved"];
        assert.isUndefined(await api.settings.update({ greeting: "hey", tags }));
        tags.push("unsaved");
        const changed = await next;
        assert.deepStrictEqual(changed, {
          done: false,
          value: { greeting: "hey", tags: ["saved"] },
        });
        if (!changed.done && Array.isArray(changed.value.tags)) changed.value.tags.push("unsaved");
        const saved = await api.settings.get();
        assert.deepStrictEqual(saved.tags, ["saved"]);
        assert.notStrictEqual(saved.tags, (await api.settings.get()).tags);
        activation.controller.abort();
        assert.isTrue((await changes.next()).done);
      });
    }),
  );

  it.effect("hides T3 cursors from lists and refuses to overwrite or delete them", () =>
    Effect.gen(function* () {
      const { api, storage } = yield* setup;
      const cursor = `${T3_STORAGE_PREFIX}turns.afterRunCompleted.1`;
      yield* storage.set(pluginId, cursor, { sequence: 3 });
      yield* Effect.promise(async () => {
        await api.storage.set("test", 1);
        assert.deepStrictEqual(await api.storage.list("t"), ["test"]);
        assert.deepStrictEqual(await api.storage.list("t3."), []);
        await expect(api.storage.set(cursor, 0)).rejects.toThrow('keys starting with "t3."');
        await expect(api.storage.delete(cursor)).rejects.toThrow('keys starting with "t3."');
        assert.deepStrictEqual(await api.storage.get(cursor), { sequence: 3 });
        await expect(api.storage.set("test", NaN)).rejects.toThrow(TypeError);
        assert.strictEqual(await api.storage.get("test"), 1);
        await api.storage.delete("test");
        assert.isUndefined(await api.storage.get("test"));
      });
    }),
  );

  it.effect("requires explicit RPC access and preserves the original registration", () =>
    Effect.gen(function* () {
      const { api, activation } = yield* setup;
      const handler = () => 1;
      assert.throws(
        // @ts-expect-error Plain JavaScript plugins can misspell an access level.
        () => api.rpc.register("count", handler, { access: "Write" }),
        'needs access "read" or "write"',
      );
      assert.throws(() => api.rpc.register("bad name", handler, { access: "read" }), TypeError);
      api.rpc.register("count", handler, { access: "write" });
      assert.throws(
        () => api.rpc.register("count", () => 2, { access: "read" }),
        "already registered",
      );
      assert.deepStrictEqual(activation.methods.get("count"), { handler, access: "write" });

      const subscription = yield* PubSub.subscribe(activation.publications);
      assert.throws(() => api.rpc.publish("bad name", 1), TypeError);
      assert.throws(() => api.rpc.publish("counted", NaN), TypeError);
      api.rpc.publish("counted", 1);
      assert.deepStrictEqual(yield* PubSub.take(subscription), { channel: "counted", value: 1 });
    }),
  );

  it.effect("retains the newest publication and snapshots reused payloads", () =>
    Effect.gen(function* () {
      const { api, activation } = yield* setup;
      const subscription = yield* PubSub.subscribe(activation.publications);
      const value = { counts: [0] };
      for (let count = 1; count <= 5; count++) {
        value.counts[0] = count;
        api.rpc.publish("counted", value);
      }
      value.counts[0] = 6;
      assert.deepStrictEqual(
        yield* PubSub.takeUpTo(subscription, 5),
        [2, 3, 4, 5].map((count) => ({ channel: "counted", value: { counts: [count] } })),
      );
    }),
  );

  it.effect("stops RPCs before cleanup and runs late cleanups immediately", () =>
    Effect.gen(function* () {
      const { api, activation } = yield* setup;
      api.onDeactivate(() => api.storage.set("deactivated", true));
      activation.controller.abort();
      assert.throws(() => api.rpc.register("late", () => 1, { access: "read" }), "ended");
      assert.throws(() => api.rpc.publish("late", 1), "ended");
      yield* Effect.promise(async () => {
        for (const cleanup of activation.cleanups.splice(0)) await cleanup();
        assert.strictEqual(await api.storage.get("deactivated"), true);
        activation.ended.abort();
        await expect(api.storage.get("deactivated")).rejects.toMatchObject({
          code: "PluginDeactivated",
        });
        const late = Promise.withResolvers<void>();
        api.onDeactivate(late.resolve);
        await late.promise;
        assert.isEmpty(activation.cleanups);
      });
    }),
  );
});
