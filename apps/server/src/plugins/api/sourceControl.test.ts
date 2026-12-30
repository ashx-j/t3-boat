import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import type { SourceControlDriver } from "@t3tools/source-control-core/server/driver";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  fakeDiscovery,
  fakeSourceControlDriverInstance,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as PullRequestProviderRegistry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import * as PluginDrivers from "../SourceControlPluginDrivers.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeSourceControlApi } from "./sourceControl.ts";

const kind = SourceControlProviderKind.make("examplegit");
const layerDrivers = Layer.merge(
  PluginDrivers.layer,
  Layer.effect(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.make),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.succeed(BuiltInDrivers.DriverLoaders, {
        github: async () => ({
          driver: { make: Effect.succeed(fakeSourceControlDriverInstance("github")) },
        }),
      }),
      TestSourceControlHost.layer(),
      SourceControlRateLimit.layer,
      FeatureFlags.layerTest(),
      NodeCrypto.layer,
      NodeServices.layer,
      FetchHttpClient.layer,
    ),
  ),
);

const setup = Effect.gen(function* () {
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const facade = makeFacadeContext({
    pluginId: PluginId.make("example"),
    activation,
    context: yield* Effect.context<never>(),
  });
  const api = makeSourceControlApi(facade, {
    sourceControlDrivers: yield* PluginDrivers.SourceControlPluginDrivers,
  });
  return { activation, api, definition: { ...api.runtime.unknownDefinition, kind } };
});

const layerRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-plugin-source-control-" }),
  ),
  Layer.provideMerge(VcsDriverRegistry.layer),
  Layer.provide(
    Layer.succeed(VcsProcess.VcsProcess, {
      run: ({ cwd, args }) =>
        Effect.succeed(
          TestSourceControlHost.processOutput(
            args.includes("rev-parse")
              ? `true\n${cwd}\n\n`
              : "origin\tgit@private.example.test:team/app.git (fetch)\n",
          ),
        ),
    }),
  ),
  Layer.provideMerge(layerDrivers),
);

it.effect("adds and removes a host across existing registries and cached checkout lookups", () =>
  Effect.gen(function* () {
    const { activation, api, definition } = yield* setup;
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    const pullRequests = yield* PullRequestProviderRegistry.make;
    const builtIns = yield* BuiltInDrivers.SourceControlDrivers;
    const rateLimit = yield* SourceControlRateLimit.SourceControlRateLimit;
    const host = yield* SourceControlHost.SourceControlHost;
    const remote = "git@git.example.test:team/app.git";
    const checkout = registry.resolveHandle({ cwd: "/repo" });
    const released = yield* Deferred.make<void>();
    const instance = fakeSourceControlDriverInstance(kind, {
      discovery: fakeDiscovery(kind, {
        label: "Example Git",
        refineUnknownRemote: ({ context }) =>
          Effect.succeed({
            kind,
            name: "Example Git",
            baseUrl: context.provider.baseUrl,
          }),
      }),
    });
    const driver = {
      kind,
      definition: {
        ...definition,
        recognizeRemote: ({ host }) =>
          host === "private.example.test"
            ? null
            : {
                kind,
                name: "Example Git",
                baseUrl: `https://${host}`,
              },
      },
      make: Effect.gen(function* () {
        assert.strictEqual(yield* SourceControlHost.SourceControlHost, host);
        assert.strictEqual(yield* SourceControlRateLimit.SourceControlRateLimit, rateLimit);
        yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
        return instance;
      }),
    } satisfies SourceControlDriver;
    const github = sourceControlDefinitions.get("github");
    yield* Effect.promise(() =>
      expect(
        api.registerDriver({ ...driver, kind: github.kind, definition: github }),
      ).rejects.toThrow("already provides"),
    );
    assert.isEmpty(builtIns.loaded());
    assert.strictEqual((yield* checkout).provider.kind, "unknown");
    yield* Effect.promise(() => api.registerDriver(driver));
    yield* Effect.promise(() =>
      expect(api.registerDriver(driver)).rejects.toThrow("already provides"),
    );
    assert.strictEqual(sourceControlDefinitions.recognizeRemote(remote)?.kind, kind);
    assert.strictEqual(
      sourceControlDefinitions.recognizeRemote("git@github.com:team/app.git")?.kind,
      "github",
    );
    assert.isNull(yield* builtIns.get(kind));
    assert.strictEqual(yield* registry.get(kind), instance.sourceControl);
    assert.strictEqual((yield* checkout).provider.kind, kind);
    assert.deepStrictEqual(
      (yield* registry.discover).map((item) => item.label),
      ["github", "Example Git"],
    );
    assert.strictEqual(yield* pullRequests.get(kind), instance.pullRequests);
    assert.strictEqual(pullRequests.loaded().at(-1), instance.pullRequests);

    activation.controller.abort();
    yield* Deferred.await(released);
    assert.strictEqual(sourceControlDefinitions.recognizeRemote(remote)?.kind, "unknown");
    assert.strictEqual((yield* checkout).provider.kind, "unknown");
    assert.deepStrictEqual(
      (yield* registry.discover).map((item) => item.label),
      ["github"],
    );
    assert.isNull(yield* pullRequests.get(kind));
    assert.deepStrictEqual(
      pullRequests.loaded().map((provider) => provider.kind),
      ["github"],
    );
  }).pipe(Effect.provide(layerRegistry)),
);

it.effect("snapshots a JavaScript host before startup and defaults missing URL parsers", () =>
  Effect.gen(function* () {
    const { activation, api } = yield* setup;
    const github = sourceControlDefinitions.get("github");
    const definition = { kind, recognizeRemote: () => null };
    const released = yield* Deferred.make<void>();
    yield* Effect.promise(() =>
      api.registerDriver({
        kind,
        // @ts-expect-error JavaScript plugins can supply only the fields required at registration.
        definition,
        make: Effect.gen(function* () {
          definition.kind = SourceControlProviderKind.make("changed");
          yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
          return fakeSourceControlDriverInstance(kind);
        }),
      }),
    );
    definition.kind = github.kind;
    assert.strictEqual(sourceControlDefinitions.find(kind)?.kind, kind);
    const url = "https://other.example.test/unrecognized";
    assert.isNull(sourceControlDefinitions.parseChangeRequestUrl(url));
    assert.isNull(sourceControlDefinitions.changeRequestUrlFromReferenceAutolink(url));

    activation.controller.abort();
    yield* Deferred.await(released);
    assert.strictEqual(sourceControlDefinitions.find(github.kind), github);
    assert.isUndefined(sourceControlDefinitions.find(kind));
  }).pipe(Effect.provide(layerDrivers)),
);

it.effect.each(["stop", "deadline", "failure"] as const)(
  "releases resources acquired during driver startup on %s",
  (reason) =>
    Effect.gen(function* () {
      const { activation, api, definition } = yield* setup;
      const started = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const registration = api.registerDriver({
        kind,
        definition,
        make: Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
          Deferred.succeed(released, undefined),
        ).pipe(Effect.andThen(reason === "failure" ? Effect.die("failed") : Effect.never)),
      });
      yield* Deferred.await(started);
      if (reason === "stop") activation.controller.abort();
      if (reason === "deadline") yield* TestClock.adjust("20 seconds");
      yield* Effect.promise(() => expect(registration).rejects.toThrow());
      yield* Deferred.await(released);
      assert.isUndefined(sourceControlDefinitions.find(kind));
    }).pipe(Effect.provide(layerDrivers)),
);
