import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";

import { makePluginActivation, markStarted, type PluginPublication } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";
import { makeAgentsApi } from "./agents.ts";
import { makeFacadeContext } from "./facade.ts";

it.effect("offers bounded instructions only while the plugin is active", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
    const facade = makeFacadeContext({
      pluginId: PluginId.make("release"),
      activation,
      context: yield* Effect.context<never>(),
    });
    const api = makeAgentsApi(facade, { hooks }, 'Release "helper"');
    const limit = "é".repeat(2_000);
    assert.throws(() => api.addInstructions("   "), TypeError);
    assert.throws(() => api.addInstructions(limit + " "), RangeError);

    api.addInstructions("  Write release notes in the past tense.\n");
    assert.isUndefined(yield* hooks.agentContext);
    markStarted(activation);
    api.addInstructions(limit);
    assert.deepStrictEqual((yield* hooks.agentContext)?.instructions, [
      `<t3_code_plugin name="Release 'helper'">\nWrite release notes in the past tense.\n</t3_code_plugin>`,
      `<t3_code_plugin name="Release 'helper'">\n${limit}\n</t3_code_plugin>`,
    ]);

    activation.controller.abort();
    assert.isUndefined(yield* hooks.agentContext);
    assert.throws(() => api.addInstructions("Late"), "ended");
  }).pipe(Effect.provide(PluginHooks.layer)),
);
