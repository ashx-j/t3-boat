import { assert, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { PluginId } from "@t3tools/contracts/plugins";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";

import * as ServerSettings from "../../serverSettings.ts";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import { isJsonObject } from "../pluginJson.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeServerApi } from "./server.ts";

it.effect(
  "returns the current environment and redacted client settings as JSON until cleanup ends",
  () =>
    Effect.gen(function* () {
      const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
      const facade = makeFacadeContext({
        pluginId: PluginId.make("example"),
        activation,
        context: yield* Effect.context<never>(),
      });
      const descriptor = {
        environmentId: EnvironmentId.make("server"),
        label: "Example",
        platform: { os: "linux", arch: "arm64" },
        serverVersion: "1.2.3",
        capabilities: { repositoryIdentity: true },
      } satisfies ExecutionEnvironmentDescriptor;
      const settings = yield* ServerSettings.ServerSettingsService;
      const server = makeServerApi(facade, {
        version: descriptor.serverVersion,
        environment: {
          getEnvironmentId: Effect.succeed(descriptor.environmentId),
          getDescriptor: Effect.succeed(descriptor),
        },
        settings,
      });
      assert.strictEqual(server.version, descriptor.serverVersion);
      assert.deepStrictEqual(yield* Effect.promise(server.environment), descriptor);
      const reference = { provider: SecretProviderId.make("personal"), reference: "op://test/key" };
      const saved = yield* settings.updateSettings({
        automaticGitFetchInterval: Duration.minutes(2),
        sourceControlHosts: { bitbucket: { accessToken: reference } },
        usageLimitSources: {
          [UsageLimitSourceId.make("quota")]: {
            kind: "http",
            enabled: true,
            url: "https://quota.test",
            managementKey: "private-key",
          },
        },
      });
      activation.controller.abort();
      const snapshot = yield* Effect.promise(server.settings);
      expect(snapshot).toMatchObject({
        automaticGitFetchInterval: 120_000,
        sourceControlHosts: { bitbucket: { accessToken: reference } },
        usageLimitSources: { quota: { kind: "http", managementKey: SECRET_REDACTED } },
      });
      assert.notInclude(JSON.stringify(snapshot), "private-key");
      const hosts = snapshot.sourceControlHosts;
      assert(isJsonObject(hosts) && isJsonObject(hosts.bitbucket));
      assert.notStrictEqual(
        hosts.bitbucket.accessToken,
        saved.sourceControlHosts.bitbucket?.accessToken,
      );
      activation.ended.abort();
      yield* Effect.promise(() =>
        expect(server.settings()).rejects.toMatchObject({ code: "PluginDeactivated" }),
      );
    }).pipe(Effect.provide(ServerSettings.layerTest())),
);
