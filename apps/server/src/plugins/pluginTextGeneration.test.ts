import { assert, expect, it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts/git";
import { PluginId } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import { makeFacadeContext } from "./api/facade.ts";
import { makeGenerateText, makeTextGenerationApi } from "./api/textGeneration.ts";
import { makePluginActivation, markStarted, type PluginPublication } from "./PluginApi.ts";
import * as PluginHooks from "./PluginHooks.ts";
import { withPluginTextGeneration } from "./pluginTextGeneration.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
const unavailable = (operation: string) =>
  Effect.fail(new TextGenerationError({ operation, detail: "T3's generator was asked." }));
const own = {
  generateThreadTitle: () => Effect.succeed({ title: "T3 title" }),
  generateCommitMessage: () => unavailable("generateCommitMessage"),
  generatePrContent: () => unavailable("generatePrContent"),
  generateBranchName: () => unavailable("generateBranchName"),
  generateReviewGuide: () => unavailable("generateReviewGuide"),
  generateTranscriptionPostProcessing: () => unavailable("generateTranscriptionPostProcessing"),
} satisfies ProviderTextGeneration;

const setup = Effect.fn(function* (pluginId = "writer") {
  const hooks = yield* PluginHooks.PluginHooks;
  const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
  const failures: Array<unknown> = [];
  const facade = makeFacadeContext({
    pluginId: PluginId.make(pluginId),
    activation,
    context: yield* Effect.context<never>(),
    onFailure: (error) => failures.push(error),
  });
  const api = makeTextGenerationApi(facade, { hooks });
  return { activation, facade, api, failures, generation: withPluginTextGeneration(hooks, own) };
});

it.effect("uses the plugin root and current text model and preserves unsupported errors", () =>
  Effect.gen(function* () {
    const { facade } = yield* setup();
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const request = { prompt: "Summarize the week." };
    const textGeneration: ProviderTextGeneration = {
      ...own,
      generateText: (input) => {
        expect(input).toMatchObject({ cwd: "/plugin", modelSelection, ...request });
        return Effect.succeed({ text: "Two commits." });
      },
    };
    const generate = makeGenerateText(facade, { textGeneration, serverSettings }, "/plugin");
    yield* serverSettings.updateSettings({ textGenerationModelSelection: modelSelection });
    assert.strictEqual(yield* Effect.promise(() => generate(request)), "Two commits.");
    const unsupported = makeGenerateText(
      facade,
      { textGeneration: own, serverSettings },
      "/plugin",
    );
    yield* Effect.promise(() =>
      expect(unsupported(request)).rejects.toMatchObject({
        code: "TextGenerationUnsupportedError",
      }),
    );
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);

it.effect.each(["stop", "cancel"] as const)(
  "interrupts a pending plugin prompt on %s",
  (reason) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const { facade, activation } = yield* setup();
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const started = Promise.withResolvers<AbortSignal>();
      const textGeneration = {
        ...own,
        generateText: () => Effect.callback<never>((_, signal) => started.resolve(signal)),
      };
      const generate = makeGenerateText(facade, { textGeneration, serverSettings }, "/plugin");
      const pending = generate({ prompt: "Summarize", signal: caller.signal });
      const signal = yield* Effect.promise(() => started.promise);
      if (reason === "stop") activation.controller.abort();
      else caller.abort();
      yield* Effect.promise(() => expect(pending).rejects.toThrow());
      assert.isTrue(signal.aborted);
    }).pipe(Effect.provide(ServerSettings.layerTest()));
  },
);

it.effect("aborts slow generators and skips unusable answers before formatting the branch", () =>
  Effect.gen(function* () {
    const { activation, api, generation } = yield* setup();
    markStarted(activation);
    const asked = Promise.withResolvers<AbortSignal>();
    api.register("branchName", (_, { signal }) => {
      asked.resolve(signal);
      return new Promise(() => undefined);
    });
    api.register("branchName", (input) => {
      Object.assign(input, { message: "Other message" });
      if (input.naming) Object.assign(input.naming, { instructions: "Other prefix" });
      return { branch: "   " };
    });
    api.register("branchName", ({ message, naming }) => ({
      branch: `${naming?.instructions} ${message}`,
    }));

    const naming = yield* generation
      .generateBranchName({
        cwd: "/repo",
        message: "the login bug",
        naming: { mode: "static", prefix: "ash", instructions: "Fix" },
        modelSelection,
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const signal = yield* Effect.promise(() => asked.promise);
    yield* TestClock.adjust("30 seconds");
    assert.deepStrictEqual(yield* Fiber.join(naming), { branch: "ash/fix-the-login-bug" });
    assert.isTrue(signal.aborted);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("asks active plugins in id order and falls back to T3 when none answers", () =>
  Effect.gen(function* () {
    const writer = yield* setup();
    const title = writer.generation.generateThreadTitle({
      cwd: "/repo",
      message: "Hi",
      modelSelection,
    });
    writer.api.register("threadTitle", () => ({
      get title(): string {
        throw new Error("Unreadable title");
      },
    }));
    writer.api.register("threadTitle", () => ({ title: ' "Title" ' }));
    writer.api.register("threadTitle", () => ({ title: '" "' }));
    writer.api.register("threadTitle", () => ({ title: "Writer title" }));
    assert.deepStrictEqual(yield* title, { title: "T3 title" });
    markStarted(writer.activation);
    const titler = yield* setup("a-titler");
    titler.api.register("threadTitle", () => ({ title: ' "Titler   title" ' }));
    markStarted(titler.activation);
    assert.deepStrictEqual(yield* title, { title: "Titler title" });
    titler.activation.controller.abort();
    assert.deepStrictEqual(yield* title, { title: "Writer title" });
    writer.activation.controller.abort();
    const broken = yield* setup("broken");
    broken.api.register("threadTitle", () => {
      throw new Error("offline");
    });
    markStarted(broken.activation);
    assert.deepStrictEqual(yield* title, { title: "T3 title" });
    assert.lengthOf(broken.failures, 1);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("passes the user's commit style and only requests and returns a branch when asked", () =>
  Effect.gen(function* () {
    const { activation, api, generation } = yield* setup();
    api.register("commitMessage", ({ instructions, branchInstructions }) => ({
      subject: [instructions, branchInstructions].join(" "),
      body: "  Summary  ",
      branch: "Fix Login",
    }));
    markStarted(activation);
    const input = {
      cwd: "/repo",
      branch: null,
      stagedSummary: "M a.ts",
      stagedPatch: "",
      policy: {
        kind: "custom",
        commitInstructions: "Start with a verb.",
        branchInstructions: "Prefix with fix.",
        inferRepositoryConventions: false,
      },
      modelSelection,
    } as const;
    assert.deepStrictEqual(
      yield* generation.generateCommitMessage({ ...input, includeBranch: true }),
      {
        subject: "Start with a verb. Prefix with fix",
        body: "Summary",
        branch: "feature/fix-login",
      },
    );
    assert.deepStrictEqual(yield* generation.generateCommitMessage(input), {
      subject: "Start with a verb",
      body: "Summary",
    });
  }).pipe(Effect.provide(PluginHooks.layer)),
);
