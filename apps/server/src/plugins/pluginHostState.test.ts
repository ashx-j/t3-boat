import { assert, it } from "@effect/vitest";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { makePluginActivation, type PluginPublication } from "./PluginApi.ts";
import * as PluginHooks from "./PluginHooks.ts";
import type { DiscoveredPlugin } from "./pluginDiscovery.ts";
import { makePluginHostState, PluginNotFoundError } from "./pluginHostState.ts";

const id = PluginId.make("release");
const plugin = {
  id,
  source: "installed",
  folder: "/plugins/release",
  rootDir: "/plugins/release",
  manifest: {
    id,
    name: "Release",
    version: "1.0.0",
    engines: { t3: ">=1.0.0" },
    server: "server.cjs",
    web: "web.js",
  },
  hasSkills: true,
} satisfies DiscoveredPlugin;

const enabled = Effect.gen(function* () {
  const host = yield* makePluginHostState({
    current: Effect.succeed({ plugins: { [id]: { enabled: true } } }),
  });
  yield* host.publish((_, initial) => [initial(plugin)]);
  return host;
});

it.effect("publishes the agent tools choice with no plugins and skips unchanged snapshots", () =>
  Effect.gen(function* () {
    const saved = yield* Ref.make({ agentTools: false });
    const host = yield* makePluginHostState({ current: Ref.get(saved) });
    const snapshots = yield* SubscriptionRef.changes(host.states).pipe(
      Stream.take(3),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* host.publish();
    yield* Ref.set(saved, { agentTools: true });
    yield* host.publish();
    yield* host.publish();
    yield* host.publish((_, initial) => [initial(plugin)]);
    const state = yield* host.stateOf(id);
    assert.strictEqual(state.status, "disabled");
    assert.deepStrictEqual(yield* Fiber.join(snapshots), [
      { plugins: [], agentTools: false },
      { plugins: [], agentTools: true },
      { plugins: [state], agentTools: true },
    ]);
  }),
);

it.effect("keeps crash and shadow failures in discovery order and redacts the install URL", () =>
  Effect.gen(function* () {
    const crashed = PluginId.make("crashed");
    const host = yield* makePluginHostState({
      current: Effect.succeed({
        plugins: {
          [crashed]: { enabled: false, crashed: "exited" },
          [id]: {
            enabled: true,
            source: {
              type: "git" as const,
              url: "https://user:pw@example.com/plugin?token=abc#key",
            },
            availableUpdate: "abc123",
          },
        },
      }),
    });
    const shadow = (folder: string): DiscoveredPlugin => ({
      ...plugin,
      source: "dev",
      folder,
      failure: { stage: "discovery", message: "Another copy is installed." },
    });
    yield* host.publish((_, initial) =>
      [
        plugin,
        { ...plugin, id: crashed, manifest: { ...plugin.manifest, id: crashed } },
        shadow("/work/one"),
        shadow("/work/two"),
      ].map(initial),
    );
    assert.strictEqual((yield* host.stateOf(id)).status, "loading");
    yield* host.setRecord(id, { status: "active" });
    const { plugins } = yield* SubscriptionRef.get(host.states);
    assert.deepInclude(plugins[0], {
      status: "active",
      installSource: { type: "git", url: "https://example.com/plugin" },
      availableUpdate: { version: "abc123" },
    });
    assert.deepInclude(plugins[1], {
      enabled: false,
      status: "failed",
      failure: { stage: "crash", message: "exited" },
    });
    assert.deepStrictEqual(
      plugins
        .slice(2)
        .map((state) => [
          state.linkedFolder,
          state.name,
          state.failure?.stage,
          state.revision,
          state.installSource,
        ]),
      [
        ["/work/one", "Release", "discovery", undefined, undefined],
        ["/work/two", "Release", "discovery", undefined, undefined],
      ],
    );
  }),
);

it.effect("publishes only active skills and keeps the activation out of the snapshot", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    const host = yield* enabled;
    const activation = makePluginActivation(yield* PubSub.sliding<PluginPublication>(1));
    const prepared = {
      folder: { plugin: "/prepared", skills: "/prepared/skills" },
      skills: [
        {
          pluginId: id,
          pluginName: "Release",
          folder: "notes",
          path: "/prepared/skills/notes/SKILL.md",
        },
      ],
    };
    assert.isUndefined(yield* hooks.agentContext);
    yield* host.setRecord(id, { status: "active", activation, prepared });
    assert.strictEqual(host.findRecord(id)?.activation, activation);
    assert.notProperty(yield* host.stateOf(id), "activation");
    assert.deepStrictEqual((yield* hooks.agentContext)?.skillFolders, [prepared.folder]);
    assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).skills, prepared.skills);
    yield* host.setRecord(id, { status: "disabled" });
    assert.isUndefined(yield* hooks.agentContext);
    assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).skills, []);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("finishes a web report queued behind another publish when the client disconnects", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const hooks = yield* PluginHooks.PluginHooks;
    let hold = Effect.void;
    const host = yield* enabled.pipe(
      Effect.provideService(PluginHooks.PluginHooks, { ...hooks, setSkillFolders: () => hold }),
    );
    yield* host.setRecord(id, { status: "active" });
    const { revision } = yield* host.stateOf(id);
    assert.isDefined(revision);
    hold = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
    const other = PluginId.make("other");
    const publishing = yield* host
      .publish((records, initial) => [
        ...records,
        initial({ ...plugin, id: other, manifest: { ...plugin.manifest, id: other } }),
      ])
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(reached);
    const reporting = yield* host
      .reportWebFailure({ pluginId: id, revision, message: "load threw" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    const disconnect = yield* Fiber.interrupt(reporting).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(disconnect);
    yield* Fiber.join(publishing);
    assert.strictEqual((yield* host.stateOf(id)).webFailure, "load threw");
  }),
);

it.effect("accepts bounded web failures only for the current start", () =>
  Effect.gen(function* () {
    const host = yield* enabled;
    yield* host.setRecord(id, { status: "active" });
    const { revision } = yield* host.stateOf(id);
    assert.isDefined(revision);
    const report = { pluginId: id, revision, message: "x".repeat(1_001) };
    yield* host.reportWebFailure(report);
    const current = yield* host.stateOf(id);
    assert.strictEqual(current.webFailure?.length, 1_000);
    yield* host.publish();
    assert.strictEqual(yield* host.stateOf(id), current);
    yield* host.setRecord(id, { status: "loading" });
    yield* host.setRecord(id, { status: "active" });
    yield* host.reportWebFailure(report);
    const next = yield* host.stateOf(id);
    assert.isUndefined(next.webFailure);
    assert.isDefined(next.revision);
    assert.isAbove(next.revision, revision);
    yield* host.reportWebFailure({ pluginId: id, revision: next.revision, message: "fresh" });
    assert.strictEqual((yield* host.stateOf(id)).webFailure, "fresh");
    yield* host.publish(() => []);
    assert.instanceOf(yield* Effect.flip(host.reportWebFailure(report)), PluginNotFoundError);
  }),
);

it.effect(
  "publishes the first and latest server failures per start, even across other publishes",
  () =>
    Effect.gen(function* () {
      const host = yield* enabled;
      host.reportServerFailure(id, new Error("while starting"));
      yield* host.setRecord(id, {
        status: "failed",
        failure: { stage: "activate", message: "failed" },
      });
      assert.strictEqual((yield* host.stateOf(id)).serverFailure, "while starting");
      yield* host.setRecord(id, { status: "disabled" });
      assert.isUndefined((yield* host.stateOf(id)).serverFailure);
      yield* host.setRecord(id, { status: "active" });
      const failures = yield* SubscriptionRef.changes(host.states).pipe(
        Stream.map(({ plugins }) => plugins[0]?.serverFailure),
        Stream.takeUntil((failure) => failure === "latest"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      host.reportServerFailure(id, new Error("first"));
      host.reportServerFailure(id, new Error("first"));
      host.reportServerFailure(id, new Error("second"));
      yield* host.publish();
      host.reportServerFailure(id, new Error("latest"));
      yield* TestClock.adjust("5 seconds");
      assert.deepStrictEqual(yield* Fiber.join(failures), [undefined, "first", "latest"]);

      host.reportServerFailure(id, "old timer");
      yield* host.setRecord(id, { status: "disabled" });
      yield* host.setRecord(id, { status: "active" });
      host.reportServerFailure(id, "new start");
      assert.strictEqual((yield* host.stateOf(id)).serverFailure, "new start");
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual((yield* host.stateOf(id)).serverFailure, "new start");
    }),
);
