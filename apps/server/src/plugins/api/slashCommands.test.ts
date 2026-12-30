import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { makePluginActivation, markStarted, type PluginPublication } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import { makeFacadeContext } from "./facade.ts";
import { makeSlashCommandsApi } from "./slashCommands.ts";

const pluginId = PluginId.make("workbench");
const pluginName = "Workbench";
const projectId = ProjectId.make("project:hooks");
const message = {
  threadId: ThreadId.make("thread:hooks"),
  messageId: MessageId.make("message:hooks"),
  createdBy: "user",
  creationSource: "web",
  attachments: [],
} as const;
const deploy = {
  name: "deploy",
  description: "Deploy to an environment",
  inputHint: "environment",
};

const setup = Effect.gen(function* () {
  const hooks = yield* PluginHooks.PluginHooks;
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const failures: Array<unknown> = [];
  const facade = makeFacadeContext({
    pluginId,
    activation,
    context: yield* Effect.context<never>(),
    onFailure: (error) => failures.push(error),
  });
  const api = makeSlashCommandsApi(facade, { hooks }, pluginName);
  const send = (text: string) =>
    hooks.beforeDispatch(
      { ...message, text },
      Effect.succeed(false),
      Effect.succeed({ projectId, providerInstanceId: ProviderInstanceId.make("codex") }),
    );
  return { hooks, activation, api, failures, send };
});

it.effect("offers commands only after successful activation and removes them on stop", () =>
  Effect.gen(function* () {
    const failed = yield* setup;
    failed.api.register(deploy, () => ({ reply: "Never active" }));
    failed.activation.controller.abort();
    failed.activation.ended.abort();
    markStarted(failed.activation);
    assert.isFalse(failed.hooks.handlesMessages());

    const { hooks, activation, api } = yield* setup;
    api.register(deploy, () => undefined);
    assert.isEmpty((yield* SubscriptionRef.get(hooks.catalog)).commands);
    markStarted(activation);
    assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).commands, [
      { ...deploy, pluginId, pluginName },
    ]);
    activation.controller.abort();
    assert.throws(() => api.register({ name: "late" }, () => undefined), "ended");
    yield* SubscriptionRef.changes(hooks.catalog).pipe(
      Stream.filter(({ commands }) => commands.length === 0),
      Stream.runHead,
    );
    assert.isFalse(hooks.handlesMessages());
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("rejects unavailable names immediately and reports conflicts at startup", () =>
  Effect.gen(function* () {
    const { api, activation, failures, send } = yield* setup;
    const register = (name: string) => api.register({ name }, () => undefined);
    for (const name of ["clear", "usage-limits", "Deploy", "-deploy", "a".repeat(65)]) {
      assert.throws(() => register(name), TypeError, `"/${name}" is not available`);
    }
    register("deploy");
    assert.throws(() => register("deploy"), PluginHooks.PluginSlashCommandTakenError);
    const other = yield* setup;
    other.api.register(deploy, () => ({ reply: "Already running" }));
    markStarted(other.activation);
    markStarted(activation);
    assert.lengthOf(failures, 1);
    assert.instanceOf(failures[0], PluginHooks.PluginSlashCommandTakenError);
    assert.deepStrictEqual(yield* send("/deploy"), { reply: "Already running" });
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("passes the SDK invocation and bounds replies and block reasons", () =>
  Effect.gen(function* () {
    const { api, activation, send } = yield* setup;
    markStarted(activation);
    api.register(deploy, (invocation) => {
      if (!invocation.args) return { block: "  " + "x".repeat(501) };
      assert.deepStrictEqual(invocation, {
        ...message,
        projectId,
        name: "deploy",
        args: "staging",
      });
      return { text: `Deploy to ${invocation.args}.\n` };
    });
    api.register({ name: "status" }, ({ args }) =>
      Promise.resolve({ reply: args ? "x".repeat(20_001) : "  " }),
    );
    api.register({ name: "pass" }, () => undefined);
    assert.strictEqual(yield* send("/deploy   staging  "), "Deploy to staging.\n");
    assert.strictEqual(
      (yield* Effect.flip(send("/deploy"))).message,
      "Workbench: " + "x".repeat(500),
    );
    assert.deepStrictEqual(yield* send("/status all"), { reply: "x".repeat(20_000) });
    assert.strictEqual(yield* send("/status"), "/status");
    assert.strictEqual(yield* send("/pass"), "/pass");
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("blocks the message when the handler throws", () =>
  Effect.gen(function* () {
    const { api, activation, send } = yield* setup;
    api.register(deploy, () => {
      throw new Error("offline");
    });
    markStarted(activation);
    assert.strictEqual(
      (yield* Effect.flip(send("/deploy"))).message,
      "Workbench: /deploy failed: offline",
    );
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect.each(["stop", "deadline"] as const)(
  "aborts the command and blocks a late answer on %s",
  (reason) =>
    Effect.gen(function* () {
      const { api, activation, send } = yield* setup;
      const started = Promise.withResolvers<AbortSignal>();
      const answer = Promise.withResolvers<{ text: string }>();
      api.register(deploy, (_, { signal }) => {
        started.resolve(signal);
        return answer.promise;
      });
      markStarted(activation);
      const sending = yield* send("/deploy").pipe(Effect.flip, Effect.forkChild);
      const signal = yield* Effect.promise(() => started.promise);
      if (reason === "stop") activation.controller.abort();
      else yield* TestClock.adjust("10 seconds");
      answer.resolve({ text: "Too late" });
      const error = yield* Fiber.join(sending);
      assert.isTrue(signal.aborted);
      assert.strictEqual(
        error.message,
        reason === "stop"
          ? "Workbench: /deploy stopped because the plugin was turned off."
          : "Workbench: /deploy took too long.",
      );
    }).pipe(Effect.provide(PluginHooks.layer)),
);
