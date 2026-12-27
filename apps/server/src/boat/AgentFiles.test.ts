import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AgentFiles from "./AgentFiles.ts";
import { packAgentFiles, toVmPaths } from "./AgentFilesPack.ts";
import { agentSettingsPatch, reportAgentSettings } from "./AgentSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";

/** In everything that must stay behind. */
const POISON = "must-stay-behind";
// Put together here, so that no scanner takes this file for a leak.
const GITHUB_TOKEN = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
const PRIVATE_KEY = [
  "-----BEGIN",
  "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n",
].join(" ");

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

type Tree = Readonly<Record<string, string>>;

const writeTree = Effect.fn("writeTree")(function* (root: string, tree: Tree) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [name, text] of Object.entries(tree)) {
    const file = path.join(root, name);
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* text.startsWith("-> ")
      ? fs.symlink(text.slice(3), file)
      : fs.writeFileString(file, text);
  }
});

const makeHome = Effect.fn("makeHome")(function* (tree: Tree) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-home-" }));
  yield* writeTree(home, tree);
  return home;
});

const homesIn = (home: string) => ({
  home,
  claude: `${home}/.claude`,
  codex: `${home}/.codex`,
});

it.effect("takes the user's own files and nothing else out of the agents' folders", () =>
  Effect.gen(function* () {
    const home = yield* makeHome({
      ".claude/CLAUDE.md": [
        "Read @RTK.md, @~/notes/style.md and @docs/deep.md. Mail me@example.com.",
        "@~/.ssh/config @~/.claude/projects/app/memory/MEMORY.md @~/.codex/memories/note.md",
        "@/etc/hostname.md @~/notes/token.md `@~/notes/in-code.md` @~/notes/linked.md",
      ].join("\n"),
      ".claude/RTK.md": "Imports @~/notes/second.md",
      ".claude/docs/deep.md": POISON,
      "notes/style.md": "Style",
      "notes/second.md": "Second",
      "notes/in-code.md": POISON,
      "notes/token.md": `${POISON} ${GITHUB_TOKEN}`,
      "notes/linked.md": "-> ../.ssh/id_ed25519",
      ".ssh/config": POISON,
      ".ssh/id_ed25519": `${POISON}\n${PRIVATE_KEY}`,
      ".claude/rules/web/css.md": "CSS",
      ".claude/rules/memory.md": "-> ../projects/app/memory/MEMORY.md",
      ".claude/.credentials.json": POISON,
      ".claude/history.jsonl": POISON,
      ".claude/projects/app/session.jsonl": POISON,
      ".claude/projects/app/memory/MEMORY.md": POISON,
      ".claude/agent-memory/reviewer/MEMORY.md": POISON,
      ".claude/plugins/cache/tool/skills/x/SKILL.md": POISON,
      ".claude/a-later-version-adds-this.json": POISON,
      ".claude/settings.json": JSON.stringify({
        env: { API_KEY: POISON },
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: POISON }] }] },
        statusLine: { type: "command", command: POISON },
        apiKeyHelper: POISON,
        enabledPlugins: { "tool@market": true },
        permissions: { allow: [POISON] },
        model: POISON,
      }),
      ".claude.json": JSON.stringify({
        oauthAccount: POISON,
        mcpServers: { tracker: { command: "x", env: { TOKEN: POISON } } },
      }),
      ".claude/skills/deploy/SKILL.md": "---\nname: deploy\n---\nRun scripts/run.sh",
      ".claude/skills/deploy/scripts/run.sh": "#!/bin/sh\n",
      ".claude/skills/deploy/.env": POISON,
      ".claude/skills/deploy/.env.example": "TOKEN=",
      ".claude/skills/deploy/signing.pem": POISON,
      ".claude/skills/deploy/config.ts": `export const token = "${GITHUB_TOKEN}"; // ${POISON}`,
      ".claude/skills/deploy/ssh": "-> ../../../.ssh",
      ".claude/skills/deploy/.git/config": POISON,
      ".claude/skills/deploy/node_modules/x/index.js": POISON,
      ".claude/skills/shared": "-> ../../code/shared-skill",
      "code/shared-skill/SKILL.md": "Shared",
      ".claude/skills/sessions": "-> ../projects",
      ".claude/skills/synced/from-account/SKILL.md": POISON,
      ".claude/skills/.trash/old/SKILL.md": POISON,
      ".claude/skills/notes/todo.md": POISON,
      ".claude/agents/reviewer.md": [
        "---",
        "name: reviewer",
        "tools:",
        "- Read",
        "mcpServers:",
        "  - tracker:",
        `      env: { TOKEN: ${POISON} }`,
        '"hooks":',
        `  Stop: ${POISON}`,
        "model: haiku",
        "---",
        "Review it.",
      ].join("\n"),
      ".claude/commands/ship.md": "Ship",
      ".claude/commands/ship.sh": POISON,
      ".codex/AGENTS.md": "-> ../.claude/CLAUDE.md",
      ".codex/auth.json": POISON,
      ".codex/config.toml": `model = "${POISON}"\n[mcp_servers.docs.env]\nTOKEN = "${POISON}"\n`,
      ".codex/sessions/one.jsonl": POISON,
      ".codex/memories/note.md": POISON,
      ".codex/state_5.sqlite": POISON,
      ".codex/skills/.system/builtin/SKILL.md": POISON,
      ".codex/agents/worker.toml": `name = "worker"\ndeveloper_instructions = "Work"\n[mcp_servers.docs]\nbearer_token = "${POISON}"\n`,
      ".codex/prompts/fix.md": "Fix",
      ".agents/skills/plan/SKILL.md": "Plan",
    });

    const { files, report } = yield* packAgentFiles(homesIn(home));

    assert.deepStrictEqual(
      files.map(({ path }) => path),
      [
        ".agents/skills/plan/SKILL.md",
        ".claude/CLAUDE.md",
        ".claude/RTK.md",
        ".claude/agents/reviewer.md",
        ".claude/commands/ship.md",
        ".claude/rules/web/css.md",
        ".claude/skills/deploy/.env.example",
        ".claude/skills/deploy/SKILL.md",
        ".claude/skills/deploy/scripts/run.sh",
        ".claude/skills/shared/SKILL.md",
        ".codex/AGENTS.md",
        ".codex/agents/worker.toml",
        ".codex/prompts/fix.md",
        "notes/second.md",
        "notes/style.md",
      ],
    );
    const text = files.map(({ content }) => new TextDecoder().decode(content)).join("\n");
    assert.notInclude(text, POISON);
    assert.include(text, "tools:\n- Read\nmodel: haiku");
    assert.notInclude(JSON.stringify(report), POISON);
    const left = report.leftBehind.map(({ name, reason }) => `${name}: ${reason}`);
    for (const line of [
      "docs/deep.md: agent-data",
      "projects/app/memory/MEMORY.md: agent-data",
      "~/.codex/memories/note.md: agent-data",
      "~/.ssh/config: unsupported-file",
      "~/notes/token.md: looks-like-secret",
      "~/notes/linked.md: unsupported-file",
      "rules/memory.md: agent-data",
      "deploy/.env: looks-like-secret",
      "deploy/signing.pem: looks-like-secret",
      "deploy/config.ts: looks-like-secret",
      "deploy/ssh: link-leaves-folder",
      "deploy/node_modules: installed-packages",
      "sessions: agent-data",
      "synced: from-account",
      "notes: not-a-skill",
      "agents/reviewer.md: mcpServers: not-supported",
      "agents/reviewer.md: hooks: not-supported",
      "commands/ship.sh: unsupported-file",
      "API_KEY: environment-value",
      "PreToolUse: not-supported",
      "permissions: not-supported",
      "tracker: not-supported",
      "docs: not-supported",
    ]) {
      assert.include(left, line);
    }
  }).pipe(Effect.provide(layerNode)),
);

const SERVER = EnvironmentId.make("server-1");
const settingsWith = (settings: Partial<ServerSettings>): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...settings,
});

const decodeCommand = Schema.decodeUnknownSync(
  Schema.Struct({
    command: Schema.String,
    env: Schema.Record(Schema.String, Schema.String),
    stdin: Schema.optionalKey(Schema.String),
  }),
);

/** A Boat account with a template, and a VM that is a folder of this machine. */
const layerVm = (input: {
  readonly vmHome: string;
  readonly source: string | null;
  readonly agentHome: string;
  readonly commands: Array<string>;
}) => {
  const template = {
    id: "template",
    state: "archived",
    access: "owner",
    environment: "base",
    variables: [],
    labels: {
      "t3.role": "template",
      ...(input.source === null ? {} : { "t3.agent-source": input.source }),
    },
  };
  const layerHttp = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(ProcessRunner.ProcessRunner, (runner) =>
      HttpClient.make((request) =>
        Effect.gen(function* () {
          if (!request.url.endsWith("/sandboxes/box-1/commands")) {
            return Response.json({ sandboxes: [template] });
          }
          const sent = request.body.toJSON() as { readonly body: string };
          const { command, env, stdin } = decodeCommand(JSON.parse(sent.body));
          const { stdout, stderr, code } = yield* runner
            .run({
              command: "bash",
              args: ["-c", command],
              env: { ...env, HOME: input.vmHome },
              ...(stdin === undefined ? {} : { stdin }),
            })
            .pipe(Effect.orDie);
          input.commands.push(`${command}\n${stdout}\n${stderr}`);
          return Response.json({ stdout, stderr, exitCode: Number(code), timedOut: false });
        }).pipe(Effect.map((answer) => HttpClientResponse.fromWeb(request, answer))),
      ),
    ),
  );
  return AgentFiles.layer.pipe(
    Layer.provide(BoatTemplateVm.layer),
    Layer.provide(BoatApi.layer),
    Layer.provide(
      Layer.mergeAll(
        layerHttp,
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            read: (references) => Effect.succeed(references.map(() => undefined)),
            invalidate: () => Effect.void,
            label: Effect.succeed,
          }),
        ),
        ServerSettingsService.layerTest({ boat: { apiKey: "boat_key" } }),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-files-" }),
        Layer.succeed(
          ServerEnvironment.ServerEnvironment,
          ServerEnvironment.ServerEnvironment.of({
            getEnvironmentId: Effect.succeed(SERVER),
            getDescriptor: Effect.die("unused"),
          }),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            T3_BOAT_AGENT_HOME: input.agentHome,
            T3_BOAT_SERVER_VERSION: "1.0.0",
          }),
        ),
        SecureRandom.layerWebCrypto,
      ),
    ),
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(layerNode),
  );
};

// The command is a real process.
it.live("keeps a VM's files in step with the source, and leaves what somebody else wrote", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const agentHome = yield* makeHome({
      ".claude/skills/private-name/SKILL.md": "One",
      ".claude/skills/gone/SKILL.md": "Gone",
      ".claude/skills/gone/edited.md": "Gone too",
      ".claude/skills/boat/SKILL.md": "The user's",
      ".claude/skills/boat/extra.md": "The user's",
      ".claude/commands/a.md": "A",
      ".claude/commands/b.md": "B",
      ".claude/commands/deleted.md": "Deleted on the VM",
      ".claude/commands/theirs.md": "Written twice",
      ".claude/skills/private-name/notes/one.md": "In a folder",
    });
    yield* writeTree(agentHome, {
      ".claude/CLAUDE.md": `Run ${agentHome}/.claude/x.sh, not ${agentHome}-old/x.sh`,
    });
    const vmHome = yield* makeHome({
      ".claude/skills/boat/SKILL.md": "Boat's",
      ".claude/commands/theirs.md": "Written twice",
    });
    const commands: Array<string> = [];
    const layer = (source: string | null) => layerVm({ vmHome, source, agentHome, commands });
    const handOver = AgentFiles.AgentFiles.use((files) => files.handOver("box-1"));
    const onVm = (file: string) =>
      fs.readFileString(`${vmHome}/.claude/${file}`).pipe(Effect.orElseSucceed(() => null));

    yield* handOver.pipe(Effect.provide(layer(null)));
    yield* handOver.pipe(Effect.provide(layer("server-2")));
    assert.deepStrictEqual(commands, []);

    assert.isTrue(yield* handOver.pipe(Effect.provide(layer(SERVER))));
    assert.strictEqual(
      yield* onVm("CLAUDE.md"),
      `Run ${vmHome}/.claude/x.sh, not ${agentHome}-old/x.sh`,
    );
    assert.strictEqual(yield* onVm("skills/private-name/SKILL.md"), "One");
    assert.strictEqual(yield* onVm("skills/boat/SKILL.md"), "Boat's");
    assert.isNull(yield* onVm("skills/boat/extra.md"));
    const { length } = commands;
    yield* handOver.pipe(Effect.provide(layer(SERVER)));
    assert.strictEqual(commands.length, length + 1);

    yield* writeTree(vmHome, {
      ".claude/skills/gone/edited.md": "Edited on the VM",
      ".claude/commands/a.md": "Edited on the VM",
      ".claude/commands/b.md": "Edited on the VM",
    });
    yield* fs.remove(`${vmHome}/.claude/commands/deleted.md`);
    for (const dropped of ["skills/gone", "commands/theirs.md", "skills/private-name/notes"]) {
      yield* fs.remove(`${agentHome}/.claude/${dropped}`, { recursive: true });
    }
    yield* writeTree(agentHome, {
      ".claude/commands/b.md": "B, second version",
      ".claude/skills/private-name/notes": "A file now",
    });
    assert.isTrue(yield* handOver.pipe(Effect.provide(layer(SERVER))));
    assert.isNull(yield* onVm("skills/gone/SKILL.md"));
    assert.strictEqual(yield* onVm("skills/gone/edited.md"), "Edited on the VM");
    assert.strictEqual(yield* onVm("commands/a.md"), "Edited on the VM");
    assert.strictEqual(yield* onVm("commands/b.md"), "B, second version");
    assert.strictEqual(yield* onVm("skills/private-name/SKILL.md"), "One");
    assert.strictEqual(yield* onVm("skills/private-name/notes"), "A file now");
    assert.isNull(yield* onVm("commands/deleted.md"));
    assert.strictEqual(yield* onVm("commands/theirs.md"), "Written twice");

    // Boat keeps commands and their output.
    assert.notInclude(commands.join("\n"), "private-name");
  }).pipe(Effect.scoped, Effect.provide(layerNode)),
);

it("sends a VM the user's servers and models, and nothing about this machine", () => {
  const project = ProjectId.make("project-1");
  const claude = ProviderInstanceId.make("claudeAgent");
  const driver = ProviderDriverKind.make("claudeAgent");
  const variable = (value: string) => ({
    name: "TOKEN",
    value,
    sensitive: true,
    valueRedacted: true,
  });
  const http = (url: string, enabled = true) => ({
    enabled,
    transport: { type: "http" as const, url, headers: [variable("mcp-secret")] },
  });
  const settings = settingsWith({
    boat: { apiKey: POISON },
    cloudSpeechCredentials: { openai: POISON, xai: "", openrouter: "", elevenlabs: "" },
    worktreesDirectory: POISON,
    disabledSkills: ["noisy"],
    mcpServers: {
      tracker: http("https://mcp.example.com/mcp"),
      browser: http("http://localhost:9222/mcp"),
      nas: http("http://nas.local/mcp"),
      unused: http("https://unused.example.com/mcp", false),
      "off-here": http("https://off.example.com/mcp"),
      script: {
        enabled: true,
        transport: { type: "stdio", command: "/home/me/bin/mcp", args: [], env: [] },
      },
    },
    providerInstances: {
      [claude]: {
        driver,
        environment: [{ name: "ANTHROPIC_API_KEY", value: POISON, sensitive: true }],
        config: { binaryPath: POISON, homePath: POISON, customModels: ["my-model"] },
      },
    },
    projectSettingsOverrides: {
      [project]: {
        defaultThreadEnvMode: "local",
        threadTitleInstructions: "Short",
        mcpServers: { "off-here": { enabled: false } },
      },
    },
  });
  const onVm = { driver, config: { binaryPath: "/home/user/.t3/boat/claude" } };
  const patch = agentSettingsPatch(settings, project, homesIn("/home/me"), {
    homeDirectory: "/home/user",
    settings: settingsWith({
      providerInstances: { [claude]: onVm },
      projectSettingsOverrides: { [project]: { defaultProjectScripts: [] } },
    }),
  });

  assert.notInclude(JSON.stringify(patch), POISON);
  assert.deepStrictEqual(Object.keys(patch.mcpServers ?? {}), ["tracker", "script"]);
  assert.deepStrictEqual(patch.mcpServers?.tracker?.transport, {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "TOKEN", value: "mcp-secret", sensitive: true }],
  });
  assert.include(patch.mcpServers?.script?.transport, { command: "/home/user/bin/mcp" });
  assert.deepStrictEqual(patch.providerInstances?.[claude], {
    ...onVm,
    config: { ...onVm.config, customModels: ["my-model"] },
  });
  assert.deepStrictEqual(patch.projectSettingsOverrides?.[project], {
    defaultProjectScripts: [],
    threadTitleInstructions: "Short",
  });
  const report = JSON.stringify(reportAgentSettings(settings));
  assert.notInclude(report, POISON);
  assert.notInclude(report, "mcp-secret");
});

it("gives a VM the servers of its project, and takes back what an earlier delivery left", () => {
  const project = ProjectId.make("project-1");
  const http = (name: string, enabled = true) => ({
    enabled,
    transport: { type: "http" as const, url: `https://${name}.example.com/mcp`, headers: [] },
  });
  const command = {
    enabled: true,
    transport: { type: "stdio" as const, command: "watch", args: [], env: [] },
  };
  const deliver = (vm: ServerSettings, source: Partial<ServerSettings>) =>
    applyServerSettingsPatch(
      vm,
      agentSettingsPatch(settingsWith(source), project, null, { settings: vm }),
    );
  const mcpServers = {
    everywhere: http("everywhere"),
    replaced: http("replaced"),
    "off-here": http("off-here"),
    "on-here": http("on-here", false),
  };
  const overrides = {
    threadTitleInstructions: "Short",
    mcpServers: {
      replaced: http("own", false),
      "off-here": { enabled: false },
      "on-here": { enabled: true },
      watcher: { ...command, eager: true },
    },
  };
  const source = { mcpServers, projectSettingsOverrides: { [project]: overrides } };

  const first = deliver(DEFAULT_SERVER_SETTINGS, source);
  assert.deepStrictEqual(resolveProjectSettings(first, project).settings.mcpServers, {
    everywhere: mcpServers.everywhere,
    "on-here": http("on-here"),
    watcher: command,
  });
  assert.isTrue(mcpServerStartsEagerly(first, project, "watcher"));
  const listed = reportAgentSettings(settingsWith(source));
  assert.include(
    listed.files.map(({ name }) => name),
    "on-here",
  );
  assert.deepStrictEqual(
    listed.leftBehind.map(({ name, reason }) => [name, reason]),
    [["replaced", "turned-off"]],
  );

  const second = deliver(first, { mcpServers: { "on-here": http("on-here") } });
  assert.deepStrictEqual(second.mcpServers, { "on-here": http("on-here") });
  assert.isUndefined(second.projectSettingsOverrides[project]);
});

it("fits every way to write a Windows home folder to the VM", () => {
  const home = String.raw`C:\Users\me`;
  const toVm = toVmPaths(
    { home, claude: String.raw`${home}\.claude`, codex: String.raw`D:\codex` },
    "/home/user",
  );
  for (const [written, onVm] of [
    [
      String.raw`Run C:\Users\me\.claude\commands\ship.md.`,
      "Run /home/user/.claude/commands/ship.md.",
    ],
    ["c:/Users/me/.claude/x.sh", "/home/user/.claude/x.sh"],
    [String.raw`"C:\\Users\\me\\bin\\x\n"`, String.raw`"/home/user/bin/x\n"`],
    ["bash /c/Users/me/bin/x", "bash /home/user/bin/x"],
    [String.raw`D:\codex\prompts`, "/home/user/.codex/prompts"],
    [String.raw`C:\Users\me-too\x`, String.raw`C:\Users\me-too\x`],
  ] as const) {
    assert.strictEqual(toVm(written), onVm);
  }
});
