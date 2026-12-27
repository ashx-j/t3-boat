import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BoatThreadVmError,
  type BoatAgentFiles,
  type BoatAgentFilesProblem,
  type BoatAgentFilesProblemKind,
} from "@t3tools/contracts/boat";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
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
import {
  agentSettingsPatch,
  modelsForVm,
  reportAgentSettings,
  serversForVm,
  withoutServersInT3,
} from "./AgentSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import {
  readVmConfig,
  updateVmSettings,
  type ThreadDeliveryError,
  type VmClient,
} from "./VmClient.ts";

/** A thread does not wait longer for either. It then starts without them. */
const FILES_LIMIT = "90 seconds";
const SETTINGS_LIMIT = "2 minutes";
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
const decodeApplied = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ hasOwnClaudeSettings: Schema.Boolean })),
);
const decodeIsCurrent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ isCurrent: Schema.Boolean })),
);
const decodeBegun = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      fromSource: Schema.Array(Schema.Boolean),
      isUnchanged: Schema.Array(Schema.Boolean),
    }),
  ),
);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
/** Raise it when the same settings would be written differently, so that every VM gets them again. */
const SETTINGS_FORMAT = 1;
/** Everything that a VM gets from these settings, before it is fitted to the VM. */
const settingsBytes = (settings: ServerSettingsValue, projectId: ProjectId, homes: AgentHomes) => {
  const vm = { settings: DEFAULT_SERVER_SETTINGS };
  const patch = agentSettingsPatch(settings, projectId, homes, vm, []);
  // The patch has the models only for the agents that a VM lists.
  return new TextEncoder().encode(JSON.stringify([SETTINGS_FORMAT, patch, modelsForVm(settings)]));
};
/** By name. The script on the VM keeps a checksum of each version. */
type ServerVersions = ReadonlyArray<readonly [name: string, version: string]>;
const versionsOf = (servers: ServerSettingsValue["mcpServers"]): ServerVersions =>
  Object.entries(servers).map(([name, server]) => [name, JSON.stringify(server)]);

class UnconfirmedProjectError extends Schema.TaggedError<UnconfirmedProjectError>()(
  "UnconfirmedProjectError",
  {},
) {
  override get message(): string {
    return "The cloud VM names another project than the one it was started for.";
  }
}
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

type Part = "files" | "settings";
interface VmToChange {
  readonly sandboxId: string;
  readonly environmentId: EnvironmentId;
}

/** Gives cloud VMs the user's instructions, skills and tools, when this server is their source. */
export class AgentFiles extends Context.Service<
  AgentFiles,
  {
    /** What would travel from this server and what would stay, whether or not it is the source. */
    readonly report: Effect.Effect<BoatAgentFiles, BoatThreadVmError>;
    /**
     * Brings the files of a running VM up to date. Takes them back when no server is the source, and
     * does nothing when it is another one. The log and `problems` say when it did not work.
     */
    readonly handOver: (
      vm: VmToChange & {
        /** Whether it was just forked, so that nothing on it can be from a source. */
        readonly isNew: boolean;
      },
    ) => Effect.Effect<void>;
    /** Whether `handOverSettings` can have something to do on this VM. */
    readonly needsSettings: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    /** The same as `handOver` for T3 Code's settings on a thread's VM. */
    readonly handOverSettings: (
      vm: VmToChange & {
        /** The one that the VM works with. */
        readonly projectId: ProjectId;
        /** False if only the VM says that this is its project. It then gets nothing new. */
        readonly isProjectConfirmed: boolean;
        /** With a sign-in that may change settings. Runs only if the VM needs a change. */
        readonly connect: Effect.Effect<
          VmClient,
          BoatThreadVmError | ThreadDeliveryError,
          Scope.Scope
        >;
      },
    ) => Effect.Effect<void>;
    /** The VMs that are not up to date, as far as this server knows since it started. */
    readonly problems: Stream.Stream<ReadonlyArray<BoatAgentFilesProblem>>;
    /** Ends what `problems` says about a VM whose thread is deleted. */
    readonly forget: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/boat/AgentFiles") {}

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const { devUrl } = yield* ServerConfig.ServerConfig;
  const ownId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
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

  /**
   * What had nothing from a source when this server last looked, and no source was seen since. Only
   * good enough to say nothing, because another machine can have shared something meanwhile.
   */
  const clean = new Set<string>();

  /** Whose files VMs get. Without an answer from Boat nothing changes on a VM. */
  const source = templates.agentSource.pipe(
    Effect.map((source) => {
      if (source === undefined) return "unknown";
      if (source === null) return "none";
      clean.clear();
      return source === ownId ? "this" : "other";
    }),
    Effect.catch(({ failure }) =>
      Effect.logWarning("Could not ask Boat for the source of the agent files", {
        reason: failure.reason,
      }).pipe(Effect.as("unknown" as const)),
    ),
  );

  const problems = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, BoatAgentFilesProblem>>(
    new Map(),
  );
  const forgotten = new Set<EnvironmentId>();
  const noteProblem = Effect.fn("AgentFiles.noteProblem")(function* (
    environmentId: EnvironmentId,
    part: Part,
    problem: BoatAgentFilesProblemKind | null,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* SubscriptionRef.update(problems, (current) => {
      if (forgotten.has(environmentId)) return current;
      const before: BoatAgentFilesProblem = current.get(environmentId) ?? {
        environmentId,
        since: now,
      };
      if ((before[part] ?? null) === problem) return current;
      const { [part]: _earlier, ...others } = before;
      const next = new Map(current);
      if (problem !== null) next.set(environmentId, { ...others, [part]: problem, since: now });
      else if (Object.keys(others).length > 2) next.set(environmentId, others);
      else next.delete(environmentId);
      return next;
    });
  });

  const cleanKey = (environmentId: EnvironmentId, part: Part) => `${environmentId} ${part}`;

  /** What is wrong with a VM while nobody can tell who the source is, going by the last answer. */
  const problemWhileUnclear = (environmentId: EnvironmentId, part: Part) =>
    Effect.map(templates.lastAgentSource, (last): BoatAgentFilesProblemKind | null => {
      if (last === ownId) return "missing";
      return last === "ended" && !clean.has(cleanKey(environmentId, part)) ? "not-removed" : null;
    });

  /**
   * The only way to change a VM. One change runs after the other, and each asks for the source when
   * its turn comes, so the last one to run follows the user's last decision.
   */
  const change = <E>(
    { sandboxId, environmentId }: VmToChange,
    part: Part,
    limit: Duration.Input,
    /** Null if the VM is up to date. */
    run: (from: "this" | "none") => Effect.Effect<BoatAgentFilesProblemKind | null, E>,
  ) =>
    locks.withLock(
      sandboxId,
      Effect.gen(function* () {
        const key = cleanKey(environmentId, part);
        const from = yield* source;
        if (from === "unknown") {
          const problem = yield* problemWhileUnclear(environmentId, part);
          if (problem !== null) yield* noteProblem(environmentId, part, problem);
          return;
        }
        if (from === "other") return yield* noteProblem(environmentId, part, null);
        const problem = yield* run(from).pipe(
          Effect.timeout(limit),
          Effect.catchCause((cause) =>
            Effect.logWarning("A cloud VM does not have what its source has", {
              sandboxId,
              part,
              source: from,
              cause,
            }).pipe(Effect.as(from === "this" ? ("missing" as const) : ("not-removed" as const))),
          ),
        );
        if (problem === null && from === "none") clean.add(key);
        yield* noteProblem(environmentId, part, problem);
      }),
    );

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
      leftBehind: [...withoutServersInT3(report.leftBehind, current), ...fromSettings.leftBehind],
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
    if (homes === null) return null;
    const pack =
      from === "this"
        ? yield* packAgentFiles(homes).pipe(Effect.provide(context))
        : { files: [], hash: "", keeps: KEEPS_NOTHING };
    const onVm = yield* run(sandboxId, "read").pipe(Effect.flatMap(decodeOnVm));
    if (from === "none" ? onVm.files === 0 : onVm.hash === pack.hash) return null;
    const input = yield* encodeAgentFiles(pack, toVmPaths(homes, onVm.home));
    const { hasOwnClaudeSettings } = yield* run(sandboxId, "apply", input).pipe(
      Effect.flatMap(decodeApplied),
    );
    yield* Effect.logInfo("A cloud VM has new agent files", {
      sandboxId,
      files: pack.files.length,
      hasOwnClaudeSettings,
    });
    return hasOwnClaudeSettings ? "own-claude-settings" : null;
  });

  const keepSettings = Effect.fn("AgentFiles.keepSettings")(function* (
    sandboxId: string,
    input:
      | { readonly step: "ask"; readonly sum: string | null }
      | {
          readonly step: "begin";
          readonly id: string;
          readonly onVm: ReadonlyArray<string>;
          readonly servers: ServerVersions;
        }
      | {
          readonly step: "finish";
          readonly id: string;
          readonly sum: string | null;
          readonly servers: ServerVersions;
        },
  ) {
    return yield* run(sandboxId, "settings", yield* encodeScriptInput(input));
  });

  /**
   * A server stays as it is on the VM until the source changes or removes it, also when somebody
   * edited it there. After that the source wins, so that an old secret leaves every VM. The VM's list
   * has each server before the VM gets it, so a change that stops halfway leaves none without an owner.
   */
  const syncSettings = Effect.fn("AgentFiles.syncSettings")(function* (
    {
      sandboxId,
      projectId,
      isProjectConfirmed,
      connect,
    }: Parameters<AgentFiles["Service"]["handOverSettings"]>[0],
    from: "this" | "none",
  ) {
    if (from === "this" && !isProjectConfirmed) return yield* new UnconfirmedProjectError();
    const current = yield* readSettings;
    const homes = yield* findHomes(current);
    if (homes === null) return;
    const wanted = from === "none" ? DEFAULT_SERVER_SETTINGS : current;
    const sum =
      from === "none"
        ? null
        : Hex.encode(
            yield* digest
              .digest(Digest.sha256, settingsBytes(wanted, projectId, homes))
              .pipe(Effect.orDie),
          );
    const { isCurrent } = yield* keepSettings(sandboxId, { step: "ask", sum }).pipe(
      Effect.flatMap(decodeIsCurrent),
    );
    if (isCurrent) return;

    const client = yield* connect;
    const vm = yield* readVmConfig(client);
    const id = yield* random.uuidV4();
    const onVm = Object.keys(vm.settings.mcpServers);
    const servers = versionsOf(serversForVm(wanted, projectId, homes, vm));
    const { fromSource, isUnchanged } = yield* keepSettings(sandboxId, {
      step: "begin",
      id,
      onVm,
      servers,
    }).pipe(Effect.flatMap(decodeBegun));
    const known = onVm.filter((_name, index) => fromSource[index]);
    const patch = agentSettingsPatch(wanted, projectId, homes, vm, known);
    const unchanged = servers.filter((_server, index) => isUnchanged[index]).map(([name]) => name);
    yield* updateVmSettings(client, {
      ...patch,
      mcpServers: Struct.omit(patch.mcpServers ?? {}, unchanged),
    });
    const arrived = servers.filter(([name]) => Object.hasOwn(patch.mcpServers ?? {}, name));
    yield* keepSettings(sandboxId, { step: "finish", id, sum, servers: arrived });
  }, Effect.scoped);

  return AgentFiles.of({
    report,
    handOver: Effect.fn("AgentFiles.handOver")(function* ({ isNew, ...vm }) {
      if (isNew) {
        clean.add(cleanKey(vm.environmentId, "files"));
        clean.add(cleanKey(vm.environmentId, "settings"));
      }
      yield* change(vm, "files", FILES_LIMIT, (from) =>
        from === "none" && isNew ? Effect.succeed(null) : sync(vm.sandboxId, from),
      );
    }),
    needsSettings: Effect.fn("AgentFiles.needsSettings")(function* (environmentId) {
      const from = yield* source;
      if (from === "none") return !clean.has(cleanKey(environmentId, "settings"));
      if (from !== "unknown") return from === "this";
      return (yield* problemWhileUnclear(environmentId, "settings")) !== null;
    }),
    handOverSettings: Effect.fn("AgentFiles.handOverSettings")(function* (vm) {
      yield* change(vm, "settings", SETTINGS_LIMIT, (from) =>
        syncSettings(vm, from).pipe(Effect.as(null)),
      );
    }),
    problems: SubscriptionRef.changes(problems).pipe(Stream.map((all) => [...all.values()])),
    forget: Effect.fn("AgentFiles.forget")((environmentId) =>
      SubscriptionRef.update(problems, (current) => {
        forgotten.add(environmentId);
        const others = new Map(current);
        return others.delete(environmentId) ? others : current;
      }),
    ),
  });
});

export const layer = Layer.effect(AgentFiles, make);
