import { assert, it } from "@effect/vitest";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as PluginHooks from "./PluginHooks.ts";

const early = PluginId.make("early");
const late = PluginId.make("late");
const threadId = ThreadId.make("thread:hooks");
const projectId = ProjectId.make("project:hooks");
const instanceId = ProviderInstanceId.make("codex");
const target = Effect.succeed({ projectId, providerInstanceId: instanceId });
const fresh = Effect.succeed(false);
const message = (text: string) => ({
  threadId,
  messageId: MessageId.make("message:hooks"),
  text,
  createdBy: "user" as const,
  creationSource: "web" as const,
  attachments: [],
});
const deploy = { pluginId: late, pluginName: "Release", name: "deploy", inputHint: "environment" };

it.effect("leaves dispatch and rewrites inert when no host provides the registry", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    const unused = Effect.die("unexpected lookup without a host");
    const remove = yield* hooks.addBeforeDispatch(early, () => Effect.die("unexpected hook"));
    assert.isFalse(hooks.handlesMessages());
    assert.strictEqual(yield* hooks.beforeDispatch(message("Go"), unused, unused), "Go");
    assert.strictEqual(yield* hooks.beforeRewrite("Edited", unused, unused), "Edited");
    yield* remove;
  }),
);

it.effect(
  "orders hooks by plugin and registration, skipping the sender and accepted messages",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.PluginHooks;
      const removeLast = yield* hooks.addBeforeDispatch(late, ({ text }) =>
        Effect.succeed({ text: text + " last" }),
      );
      const removeFirst = yield* hooks.addBeforeDispatch(early, ({ text }) =>
        Effect.succeed({ text: text + " first" }),
      );
      const removeUpper = yield* hooks.addBeforeDispatch(early, ({ text }) =>
        Effect.succeed({ text: text.toUpperCase() }),
      );
      const send = Effect.gen(function* () {
        const sentByPlugin = yield* PluginHooks.PluginSendOrigin;
        return yield* hooks.beforeDispatch({ ...message("Go"), sentByPlugin }, fresh, target);
      });
      assert.isTrue(hooks.handlesMessages());
      assert.strictEqual(yield* send, "GO FIRST last");
      assert.strictEqual(
        yield* send.pipe(Effect.provideService(PluginHooks.PluginSendOrigin, early)),
        "Go last",
      );
      assert.strictEqual(
        yield* hooks.beforeDispatch(
          message("Go"),
          Effect.succeed(true),
          Effect.die("unexpected target read"),
        ),
        "Go",
      );
      yield* removeUpper;
      assert.strictEqual(yield* send, "Go first last");
      yield* removeFirst;
      yield* removeLast;
      assert.isFalse(hooks.handlesMessages());
    }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("blocks ordinary text even without a thread and stops the remaining hooks", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    yield* Effect.asVoid(
      hooks.addBeforeDispatch(early, ({ projectId }) =>
        Effect.succeed(
          projectId === null ? { block: "No project.", pluginName: "Guard" } : undefined,
        ),
      ),
    );
    yield* Effect.asVoid(hooks.addBeforeDispatch(late, () => Effect.die("ran after a block")));
    const error = yield* Effect.flip(
      hooks.beforeDispatch(message("/ship it"), fresh, Effect.undefined),
    );
    assert.instanceOf(error, PluginHooks.PluginMessageBlockedError);
    assert.strictEqual(error.message, "Guard: No project.");
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("keeps T3 commands out of plugin registration, dispatch and rewrites", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    yield* Effect.asVoid(
      hooks.addBeforeDispatch(early, () => Effect.die("intercepted a built-in")),
    );
    for (const name of [
      "model",
      "secret",
      "side",
      "btw",
      "clear",
      "fork",
      "wrapped",
      "compact",
      "goal",
      "logout",
      "feedback",
      "usage-limits",
      "skill",
      "reload-skills",
      "reload-plugins",
    ]) {
      const error = yield* hooks
        .addSlashCommand({ ...deploy, name }, () => Effect.undefined)
        .pipe(Effect.asVoid, Effect.flip);
      assert.instanceOf(error, PluginHooks.PluginSlashCommandTakenError);
      assert.strictEqual(
        yield* hooks.beforeDispatch(message(`/${name}`), fresh, target),
        `/${name}`,
      );
    }
    const queued = Effect.succeed({
      ...message("original"),
      projectId,
      model: { instanceId, model: "test" },
    });
    assert.strictEqual(yield* hooks.beforeRewrite("/LOGOUT", queued, fresh), "/LOGOUT");
    assert.strictEqual(yield* hooks.beforeRewrite("/skill:deploy", queued, fresh), "/skill:deploy");
    assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).commands, []);
  }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect(
  "prefers provider commands, then the earliest plugin id, and restores the next handler on removal",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.PluginHooks;
      const removeLate = yield* hooks.addSlashCommand(deploy, ({ args }) =>
        Effect.succeed({ text: `Ship to ${args}` }),
      );
      const first = { ...deploy, pluginId: early, pluginName: "Guard" };
      const removeEarly = yield* hooks.addSlashCommand(first, ({ args }) =>
        Effect.succeed({ reply: `Checking ${args}` }),
      );
      assert.instanceOf(
        yield* hooks
          .addSlashCommand(first, () => Effect.undefined)
          .pipe(Effect.asVoid, Effect.flip),
        PluginHooks.PluginSlashCommandTakenError,
      );
      const send = hooks.beforeDispatch(message("/deploy staging"), fresh, target);
      assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).commands, [first]);
      assert.deepStrictEqual(yield* send, { reply: "Checking staging" });
      assert.strictEqual(
        yield* hooks.beforeDispatch(message("/deploy"), Effect.succeed(true), target),
        "/deploy",
      );
      yield* hooks.setProviderSlashCommands((id, thread) =>
        Effect.succeed(id === instanceId && thread === threadId ? ["deploy"] : []),
      );
      assert.strictEqual(yield* send, "/deploy staging");
      yield* hooks.setProviderSlashCommands(() => Effect.succeed([]));
      yield* removeEarly;
      assert.strictEqual(yield* send, "Ship to staging");
      assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).commands, [deploy]);
      yield* removeLate;
      assert.isFalse(hooks.handlesMessages());
      assert.deepStrictEqual((yield* SubscriptionRef.get(hooks.catalog)).commands, []);
    }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect("runs hooks on edits and paths but never invokes a command while rewriting", () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.PluginHooks;
    yield* Effect.asVoid(
      hooks.addBeforeDispatch(early, ({ text }) => Effect.succeed({ text: text.toUpperCase() })),
    );
    yield* Effect.asVoid(
      hooks.addSlashCommand(deploy, () => Effect.die("ran a command on an edit")),
    );
    yield* hooks.setProviderSlashCommands(() => Effect.succeed(["provider:review"]));
    const task = { ...message("original"), projectId };
    const queued = Effect.succeed({ ...task, model: { instanceId, model: "test" } });
    assert.strictEqual(yield* hooks.beforeRewrite("/please go", queued, fresh), "/PLEASE GO");
    assert.strictEqual(
      yield* hooks.beforeRewrite("/please go", Effect.succeed(task), fresh),
      "/please go",
    );
    assert.strictEqual(
      yield* hooks.beforeRewrite("/provider:review", queued, fresh),
      "/provider:review",
    );
    assert.strictEqual(yield* hooks.beforeRewrite("/deploy now", queued, fresh), "/deploy now");
    const attachments = [
      { type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 4 },
    ] as const;
    for (const text of ["/deploy now", "/logout", "/provider:review"]) {
      const attached = { ...message(text), attachments };
      assert.strictEqual(yield* hooks.beforeDispatch(attached, fresh, target), text.toUpperCase());
      assert.strictEqual(
        yield* hooks.beforeRewrite(text, Effect.succeed({ ...attached, projectId }), fresh),
        text.toUpperCase(),
      );
    }
    assert.strictEqual(
      yield* hooks.beforeDispatch(message("/src/file.ts"), fresh, target),
      "/SRC/FILE.TS",
    );
    assert.strictEqual(
      yield* hooks.beforeDispatch(message("/deploy now"), fresh, Effect.undefined),
      "/deploy now",
    );
  }).pipe(Effect.provide(PluginHooks.layer)),
);

const provider = (driver: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-01-01T00:00:00Z",
  models: [],
  slashCommands: [],
  skills: [],
});

it.effect(
  "keeps native provider items and lists plugin skills by the name each driver invokes",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.PluginHooks;
      const ownCommand = { name: "deploy", description: "Provider deploy" };
      const ownSkill = { name: "notes", path: "/existing", enabled: true };
      const codex = provider("codex");
      const providers = [
        {
          ...codex,
          slashCommands: [ownCommand, { name: "goal" }],
          skills: [ownSkill],
          workspaceSnapshots: [
            {
              cwd: "/repo",
              checkedAt: codex.checkedAt,
              slashCommands: [{ name: "goal" }],
              skills: [],
            },
          ],
        },
        provider("claudeAgent"),
        provider("cursor"),
      ];
      yield* Effect.asVoid(hooks.addSlashCommand(deploy, () => Effect.undefined));
      yield* hooks.setSkillFolders(
        [{ plugin: "/plugin", skills: "/plugin/skills" }],
        [
          {
            pluginId: late,
            pluginName: "Release",
            folder: "release.notes",
            name: "notes",
            path: "/plugin/skills/release.notes/SKILL.md",
          },
          {
            pluginId: late,
            pluginName: "Release",
            folder: "Goal",
            path: "/plugin/skills/Goal/SKILL.md",
          },
        ],
      );
      const listed = PluginHooks.withPluginItems(
        providers,
        yield* SubscriptionRef.get(hooks.catalog),
      );
      assert.deepStrictEqual(listed[0]?.slashCommands, [ownCommand, { name: "goal" }]);
      assert.deepStrictEqual(listed[0]?.skills, [ownSkill]);
      const snapshot = listed[0]?.workspaceSnapshots?.[0];
      assert.deepStrictEqual(snapshot?.slashCommands, [
        { name: "goal" },
        { name: "deploy", input: { hint: "environment" } },
      ]);
      assert.deepStrictEqual(
        snapshot?.skills.map((skill) => skill.name),
        ["notes"],
      );
      assert.strictEqual(listed[1]?.skills[0]?.name, "late:release-notes");
      assert.deepStrictEqual(listed[2]?.skills, []);
    }).pipe(Effect.provide(PluginHooks.layer)),
);

it.effect(
  "removes instructions, skill folders and generators without changing other plugins' order",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.PluginHooks;
      const removeLate = yield* hooks.addAgentInstructions(late, "Last");
      const removeEarly = yield* hooks.addAgentInstructions(early, "First");
      const folders = [{ plugin: "/plugin", skills: "/plugin/skills" }];
      yield* hooks.setSkillFolders(folders, []);
      assert.deepStrictEqual(yield* hooks.agentContext, {
        instructions: ["First", "Last"],
        skillFolders: folders,
      });
      yield* removeEarly;
      yield* hooks.setSkillFolders([], []);
      assert.deepStrictEqual(yield* hooks.agentContext, {
        instructions: ["Last"],
        skillFolders: [],
      });
      yield* removeLate;
      assert.isUndefined(yield* hooks.agentContext);

      const last = () => Effect.succeed("last");
      const first = () => Effect.succeed("first");
      yield* Effect.asVoid(hooks.addTextGenerator(late, "threadTitle", last));
      yield* Effect.asVoid(hooks.addTextGenerator(early, "branchName", first));
      const removeFirst = yield* hooks.addTextGenerator(early, "threadTitle", first);
      assert.deepStrictEqual(yield* hooks.textGenerators("threadTitle"), [first, last]);
      yield* removeFirst;
      assert.deepStrictEqual(yield* hooks.textGenerators("threadTitle"), [last]);
    }).pipe(Effect.provide(PluginHooks.layer)),
);
