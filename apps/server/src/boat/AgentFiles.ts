import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BoatThreadVmError,
  type BoatAgentFiles,
  type BoatAgentFilesMissing,
} from "@t3tools/contracts/boat";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerConfig as VmServerConfig } from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { rawAsset, runsFromSource } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  encodeAgentFiles,
  encodeScriptInput,
  KEEPS_NOTHING,
  packAgentFiles,
  toVmPaths,
  type AgentHomes,
} from "./AgentFilesPack.ts";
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
  Schema.fromJsonString(
    Schema.Struct({
      home: Schema.String,
      hash: Schema.NullOr(Schema.String),
      files: Schema.Number,
    }),
  ),
);
const decodeIsCurrent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ isCurrent: Schema.Boolean })),
);
const decodeFromSource = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ fromSource: Schema.Array(Schema.Boolean) })),
);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
/** Raise it when the same settings would be written differently, so that every VM gets them again. */
const SETTINGS_FORMAT = 1;
const patchBytes = (patch: ServerSettingsPatch) =>
  new TextEncoder().encode(JSON.stringify([SETTINGS_FORMAT, patch]));
const sumOfPatch = Effect.fn("AgentFiles.sumOfPatch")(function* (patch: ServerSettingsPatch) {
  const digest = yield* Digest.Digest;
  return Hex.encode(yield* digest.digest(Digest.sha256, patchBytes(patch)).pipe(Effect.orDie));
});
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

/** One change of a VM's settings, for a caller with a session on that VM. */
export interface SettingsHandOver {
  /** No server is the source, so this only removes what one brought. */
  readonly takesBack: boolean;
  /** Whether an earlier hand-over of the same settings finished there. */
  readonly isOnVm: (sandboxId: string) => Effect.Effect<boolean, SettingsHandOverError>;
  /** Notes on the VM what is about to come. Call `finish` once the VM took the patch. */
  readonly begin: (
    sandboxId: string,
    vm: Pick<VmServerConfig, "settings" | "homeDirectory">,
  ) => Effect.Effect<
    {
      readonly patch: ServerSettingsPatch;
      readonly finish: Effect.Effect<void, SettingsHandOverError>;
    },
    SettingsHandOverError
  >;
}
type SettingsHandOverError = BoatApi.BoatApiError | AgentFilesScriptError | Schema.SchemaError;

/** Gives cloud VMs the user's instructions, skills and tools, when this server is their source. */
export class AgentFiles extends Context.Service<
  AgentFiles,
  {
    /** What would travel from this server and what would stay, whether or not it is the source. */
    readonly report: Effect.Effect<BoatAgentFiles, BoatThreadVmError>;
    /**
     * Brings the files of a running VM up to date. Takes them back when no server is the source, and
     * does nothing when it is another one. The log and `missing` say when it did not work.
     */
    readonly handOver: (vm: {
      readonly sandboxId: string;
      readonly environmentId: EnvironmentId;
      /** Whether it was just forked, so that nothing on it can be from a source. */
      readonly isNew: boolean;
    }) => Effect.Effect<void>;
    /** The same for T3 Code's settings on a thread's VM. Null when there is nothing to do. */
    readonly settingsFor: (
      projectId: ProjectId,
    ) => Effect.Effect<SettingsHandOver | null, BoatThreadVmError>;
    /** The VMs that lack something, since this server started. */
    readonly missing: Stream.Stream<ReadonlyArray<BoatAgentFilesMissing>>;
    readonly noteMissing: (
      environmentId: EnvironmentId,
      change: Partial<Pick<BoatAgentFilesMissing, "files" | "settings">>,
    ) => Effect.Effect<void>;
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

  /** Whose files VMs get. Without an answer from Boat nothing changes on a VM. */
  const source = templates.agentSource.pipe(
    Effect.map((source) => {
      if (source === undefined) return "unknown";
      if (source === null) return "none";
      return source === environmentId ? "this" : "other";
    }),
    Effect.catch(({ failure }) =>
      Effect.logWarning("Could not ask Boat for the source of the agent files", {
        reason: failure.reason,
      }).pipe(Effect.as("unknown" as const)),
    ),
  );

  const missing = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, BoatAgentFilesMissing>>(
    new Map(),
  );
  const noteMissing: AgentFiles["Service"]["noteMissing"] = (environmentId, change) =>
    SubscriptionRef.update(missing, (current) => {
      const before = current.get(environmentId) ?? { environmentId, files: false, settings: false };
      const next = new Map(current);
      next.delete(environmentId);
      const after = { ...before, ...change };
      if (after.files || after.settings) next.set(environmentId, after);
      return next;
    });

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
    action: "read" | "apply" | "settings",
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

  const sync = Effect.fn("AgentFiles.sync")(function* (sandboxId: string, from: "this" | "none") {
    const homes = yield* findHomes(yield* readSettings);
    if (homes === null) return;
    const pack =
      from === "this"
        ? yield* packAgentFiles(homes).pipe(Effect.provide(context))
        : { files: [], hash: "", keeps: KEEPS_NOTHING };
    const onVm = yield* run(sandboxId, "read").pipe(Effect.flatMap(decodeOnVm));
    if (from === "none" ? onVm.files === 0 : onVm.hash === pack.hash) return;
    yield* run(sandboxId, "apply", yield* encodeAgentFiles(pack, toVmPaths(homes, onVm.home)));
    yield* Effect.logInfo("A cloud VM has new agent files", {
      sandboxId,
      files: pack.files.length,
    });
  });

  const keepSettings = Effect.fn("AgentFiles.keepSettings")(function* (
    sandboxId: string,
    input: {
      readonly sum?: string | null;
      readonly onVm?: ReadonlyArray<string>;
      readonly servers?: ReadonlyArray<string>;
    },
  ) {
    return yield* run(sandboxId, "settings", yield* encodeScriptInput(input));
  });

  const settingsFor = Effect.fn("AgentFiles.settingsFor")(function* (projectId: ProjectId) {
    const from = yield* source;
    if (from === "other" || from === "unknown") return null;
    const current = yield* readSettings;
    const homes = yield* findHomes(current);
    if (homes === null) return null;
    const takesBack = from === "none";
    const wanted = takesBack ? DEFAULT_SERVER_SETTINGS : current;
    const onAnyVm = agentSettingsPatch(
      wanted,
      projectId,
      homes,
      { settings: DEFAULT_SERVER_SETTINGS },
      [],
    );
    const sum = takesBack ? null : yield* sumOfPatch(onAnyVm).pipe(Effect.provide(context));
    return {
      takesBack,
      isOnVm: (sandboxId) =>
        keepSettings(sandboxId, { sum }).pipe(
          Effect.flatMap(decodeIsCurrent),
          Effect.map(({ isCurrent }) => isCurrent),
        ),
      begin: Effect.fn("AgentFiles.beginSettings")(function* (sandboxId, vm) {
        const onVm = Object.keys(vm.settings.mcpServers);
        const servers = Object.keys(onAnyVm.mcpServers ?? {});
        const { fromSource } = yield* keepSettings(sandboxId, { onVm, servers }).pipe(
          Effect.flatMap(decodeFromSource),
        );
        const patch = agentSettingsPatch(
          wanted,
          projectId,
          homes,
          vm,
          onVm.filter((_name, index) => fromSource[index]),
        );
        const brought = Object.entries(patch.mcpServers ?? {}).flatMap(([name, server]) =>
          server === null ? [] : [name],
        );
        return {
          patch,
          finish: keepSettings(sandboxId, { sum, servers: brought }).pipe(Effect.asVoid),
        };
      }),
    } satisfies SettingsHandOver;
  });

  return AgentFiles.of({
    report,
    handOver: Effect.fn("AgentFiles.handOver")(function* ({ sandboxId, environmentId, isNew }) {
      const from = yield* source;
      const worked =
        from === "other" || from === "unknown" || (from === "none" && isNew)
          ? true
          : yield* locks.withLock(sandboxId, sync(sandboxId, from)).pipe(
              Effect.timeout(HAND_OVER_LIMIT),
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("A cloud VM's agent files are not up to date", {
                  sandboxId,
                  cause,
                }).pipe(Effect.as(from === "none")),
              ),
            );
      yield* noteMissing(environmentId, { files: !worked });
    }),
    settingsFor,
    missing: SubscriptionRef.changes(missing).pipe(Stream.map((all) => [...all.values()])),
    noteMissing,
  });
});

export const layer = Layer.effect(AgentFiles, make);
