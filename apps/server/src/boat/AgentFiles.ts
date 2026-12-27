import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadVmError, type BoatAgentFiles } from "@t3tools/contracts/boat";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig as VmServerConfig } from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  CodexSettings,
  type ServerSettings as ServerSettingsValue,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { rawAsset, runsFromSource } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import { encodeAgentFiles, packAgentFiles, toVmPaths, type AgentHomes } from "./AgentFilesPack.ts";
import { agentSettingsPatch, reportAgentSettings } from "./AgentSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";

/** A thread does not wait longer for the files. It then starts without them. */
const HAND_OVER_LIMIT = "90 seconds";
const COMMAND_TIMEOUT_SECONDS = 60;
/** Both commands do the same when they run twice. */
const COMMAND_RETRY = { schedule: Schedule.spaced("2 seconds"), times: 3 };

const SCRIPT = rawAsset("boat/applyAgentFiles.raw.mjs");
/** Neither the script nor the files are in the command, which Boat keeps. */
const RUN_SCRIPT = 'exec node --input-type=module -e "$T3_AGENT_FILES_SCRIPT"';

class AgentFilesScriptError extends Schema.TaggedError<AgentFilesScriptError>()(
  "AgentFilesScriptError",
  { exitCode: Schema.NullOr(Schema.Number), timedOut: Schema.Boolean, systemError: Schema.String },
) {
  override get message(): string {
    return "The cloud VM could not take the agent files.";
  }
}

const decodeOnVm = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ home: Schema.String, hash: Schema.NullOr(Schema.String) })),
);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

/** Gives cloud VMs the user's instructions, skills and tools, when this server is their source. */
export class AgentFiles extends Context.Service<
  AgentFiles,
  {
    /** What would travel from this server and what would stay, whether or not it is the source. */
    readonly report: Effect.Effect<BoatAgentFiles, BoatThreadVmError>;
    /**
     * Brings the files of a running sandbox up to date. Does nothing when another server is the
     * source or none is. False when it did not work, which the log explains.
     */
    readonly handOver: (sandboxId: string) => Effect.Effect<boolean>;
    /** What to change in the settings of a thread's VM. Null when this server is not the source. */
    readonly settingsFor: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ((vm: Pick<VmServerConfig, "settings" | "homeDirectory">) => ServerSettingsPatch) | null,
      BoatThreadVmError
    >;
  }
>()("t3/boat/AgentFiles") {}

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const { devUrl } = yield* ServerConfig.ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const locks = yield* KeyedLock.make<string>();
  const homeOverride = yield* Config.String("T3_BOAT_AGENT_HOME").pipe(Config.option);

  const readSettings = settings.getSettings.pipe(
    Effect.tapError((cause) => Effect.logWarning("Could not read the settings", { cause })),
    Effect.mapError(
      () =>
        new BoatThreadVmError({
          failure: { reason: "boat", problem: { reason: "key-unreadable" } },
        }),
    ),
  );

  /** Null on a development server, which must not take anything of the person who runs it. */
  const findHomes = Effect.fn("AgentFiles.findHomes")(function* (
    current: ServerSettingsValue,
  ): Effect.fn.Return<AgentHomes | null, never, Path.Path> {
    if (Option.isSome(homeOverride)) {
      const home = path.resolve(homeOverride.value);
      return { home, claude: path.join(home, ".claude"), codex: path.join(home, ".codex") };
    }
    // The desktop app runs a built server in development too.
    if (runsFromSource || devUrl !== undefined) return null;
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    /** The user's first account of an agent, and a variable as that account sees it. */
    const accountOf = (driver: string) => {
      const instance =
        current.providerInstances[defaultInstanceIdForDriver(ProviderDriverKind.make(driver))] ??
        Object.values(current.providerInstances).find((other) => other.driver === driver);
      return {
        config: instance?.config ?? {},
        variable: (name: string) => {
          const own = instance?.environment?.findLast((entry) => entry.name === name)?.value;
          return typeof own === "string" ? expandHomeVariable(name, own, home) : environment[name];
        },
      };
    };
    const claude = accountOf("claudeAgent");
    const claudeHome = yield* resolveClaudeHomePath(
      Option.getOrElse(decodeClaudeSettings(claude.config), () => ({ homePath: "" })),
      { CLAUDE_CONFIG_DIR: claude.variable("CLAUDE_CONFIG_DIR") },
    );
    const codex = accountOf("codex");
    const codexSettings = Option.getOrElse(
      decodeCodexSettings(codex.config),
      () => DEFAULT_CODEX_SETTINGS,
    );
    const { sharedHomePath } = yield* resolveCodexHomeLayout({
      ...codexSettings,
      homePath:
        codexSettings.homePath ||
        (codexSettings.setupMode === "managed" ? "" : (codex.variable("CODEX_HOME")?.trim() ?? "")),
    });
    return { home, claude: claudeHome, codex: sharedHomePath };
  }, Effect.provide(context));

  const isSource = Effect.map(templates.agentSource, (source) => source === environmentId);

  const report = Effect.gen(function* () {
    const current = yield* readSettings;
    if (!current.boat.apiKey) {
      return yield* new BoatThreadVmError({
        failure: { reason: "boat", problem: { reason: "key-missing" } },
      });
    }
    const homes = yield* findHomes(current);
    if (homes === null) return { files: [], leftBehind: [] };
    const fromSettings = reportAgentSettings(current);
    const { report } = yield* packAgentFiles(homes).pipe(Effect.provide(context));
    return {
      files: [...report.files, ...fromSettings.files],
      leftBehind: [...report.leftBehind, ...fromSettings.leftBehind],
    };
  }).pipe(Effect.withSpan("AgentFiles.report"));

  const run = Effect.fn("AgentFiles.run")(function* (
    sandboxId: string,
    action: "read" | "apply",
    stdin?: string,
  ) {
    const { exitCode, stderr, stdout, timedOut } = yield* boat
      .runCommand({
        sandboxId,
        command: RUN_SCRIPT,
        env: { T3_AGENT_FILES: action, T3_AGENT_FILES_SCRIPT: SCRIPT },
        timeoutSeconds: COMMAND_TIMEOUT_SECONDS,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(
        Effect.retry({
          ...COMMAND_RETRY,
          while: ({ _tag }) => _tag === "BoatConflictError" || _tag === "BoatUnavailableError",
        }),
      );
    if (exitCode === 0) return stdout;
    const systemError = stderr.trim().split("\n").at(-1)?.slice(0, 100) ?? "";
    return yield* new AgentFilesScriptError({ exitCode, timedOut, systemError });
  });

  const sync = Effect.fn("AgentFiles.sync")(function* (sandboxId: string) {
    if (!(yield* isSource)) return;
    const homes = yield* findHomes(yield* readSettings);
    if (homes === null) return;
    const pack = yield* packAgentFiles(homes).pipe(Effect.provide(context));
    const onVm = yield* run(sandboxId, "read").pipe(Effect.flatMap(decodeOnVm));
    if (onVm.hash === pack.hash) return;
    yield* run(sandboxId, "apply", yield* encodeAgentFiles(pack, toVmPaths(homes, onVm.home)));
    yield* Effect.logInfo("A cloud VM has new agent files", {
      sandboxId,
      files: pack.files.length,
    });
  });

  return AgentFiles.of({
    report,
    handOver: Effect.fn("AgentFiles.handOver")((sandboxId) =>
      locks.withLock(sandboxId, sync(sandboxId)).pipe(
        Effect.timeout(HAND_OVER_LIMIT),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("A cloud VM did not get the agent files", { sandboxId, cause }).pipe(
            Effect.as(false),
          ),
        ),
      ),
    ),
    settingsFor: Effect.fn("AgentFiles.settingsFor")(function* (projectId) {
      if (!(yield* isSource)) return null;
      const current = yield* readSettings;
      const homes = yield* findHomes(current);
      if (homes === null) return null;
      return (vm) => agentSettingsPatch(current, projectId, homes, vm);
    }),
  });
});

export const layer = Layer.effect(AgentFiles, make);
