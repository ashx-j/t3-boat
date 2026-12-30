import type { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginId } from "@t3tools/contracts/plugins";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProvider,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

interface PluginOutgoingMessage {
  readonly sentByPlugin?: PluginId | undefined;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly messageId: MessageId;
  readonly text: string;
  readonly createdBy: Exclude<OrchestrationV2Actor, "system">;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly attachments: ReadonlyArray<
    Pick<ChatAttachment, "type" | "name" | "mimeType" | "sizeBytes">
  >;
  readonly model?: Pick<ModelSelection, "instanceId" | "model">;
}

type PluginDispatchedMessage = Omit<PluginOutgoingMessage, "projectId">;

type PluginMessageTarget =
  | { readonly projectId: ProjectId; readonly providerInstanceId: ProviderInstanceId }
  | undefined;

// Only the server can identify a plugin send. Clients choose their own command ids.
export const PluginSendOrigin = Context.Reference<PluginId | undefined>(
  "t3/plugins/PluginSendOrigin",
  { defaultValue: () => undefined },
);

export class PluginMessageBlockedError extends Schema.TaggedError<PluginMessageBlockedError>()(
  "PluginMessageBlockedError",
  { pluginName: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return `${this.pluginName}: ${this.reason}`;
  }
}

export class PluginSlashCommandTakenError extends Schema.TaggedError<PluginSlashCommandTakenError>()(
  "PluginSlashCommandTakenError",
  { command: Schema.String, pluginName: Schema.String },
) {
  override get message(): string {
    return isReservedSlashCommand(this.command)
      ? `T3 Code already handles /${this.command}.`
      : `${this.pluginName} already handles /${this.command}.`;
  }
}

type DispatchOutcome =
  | { readonly text: string }
  | { readonly block: string; readonly pluginName: string }
  | undefined;

interface PluginCommandReply {
  readonly reply: string;
}

type BeforeDispatchHook = (message: PluginOutgoingMessage) => Effect.Effect<DispatchOutcome>;

interface PluginSlashCommand {
  readonly pluginId: PluginId;
  readonly pluginName: string;
  readonly name: string;
  readonly description?: string;
  readonly inputHint?: string;
}

export const PluginTextGenerationKind = Schema.Literals([
  "threadTitle",
  "commitMessage",
  "prContent",
  "branchName",
  "reviewGuide",
]);
export type PluginTextGenerationKind = typeof PluginTextGenerationKind.Type;

type TextGenerator = (input: Schema.JsonObject) => Effect.Effect<unknown>;

type SkillFolder = { readonly plugin: string; readonly skills: string };

export interface PluginSkill {
  readonly pluginId: PluginId;
  readonly pluginName: string;
  readonly folder: string;
  readonly name?: string;
  readonly description?: string;
  readonly path: string;
}

interface PluginAgentContext {
  readonly instructions: ReadonlyArray<string>;
  readonly skillFolders: ReadonlyArray<SkillFolder>;
}

type SlashCommandHandler = (
  message: PluginDispatchedMessage & { readonly projectId: ProjectId; readonly args: string },
) => Effect.Effect<DispatchOutcome | PluginCommandReply>;

// Keep the composer names in sync with apps/web/src/composer-logic.ts.
const T3_SLASH_COMMAND_NAMES = new Set([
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
  "skill",
  "reload-skills",
  "reload-plugins",
  USAGE_LIMITS_COMMAND.name,
]);

export const isReservedSlashCommand = (name: string) => {
  const lower = name.toLowerCase();
  return T3_SLASH_COMMAND_NAMES.has(lower) || lower.startsWith("skill:");
};

// Providers also use names like /plugin:cmd and /mcp__server__prompt.
const SLASH_COMMAND = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/;

const commandMatch = (text: string, message: PluginDispatchedMessage) =>
  message.attachments.length === 0 ? SLASH_COMMAND.exec(text.trimStart()) : null;

export interface PluginCatalog {
  readonly commands: ReadonlyArray<PluginSlashCommand>;
  readonly skills: ReadonlyArray<PluginSkill>;
}

const mergeByName = <A extends { readonly name: string }>(
  own: ReadonlyArray<A>,
  listed: ReadonlyArray<A>,
) => {
  if (listed.length === 0) return own;
  const names = new Set(own.map((item) => item.name));
  return [...own, ...listed.filter((item) => !names.has(item.name))];
};

const skillsFor = (
  driver: ServerProvider["driver"],
  skills: ReadonlyArray<PluginSkill>,
): ReadonlyArray<ServerProviderSkill> => {
  if (driver !== "claudeAgent" && driver !== "codex") return [];
  return skills.map((skill) => ({
    name:
      driver === "codex"
        ? (skill.name ?? skill.folder)
        : `${skill.pluginId}:${skill.folder.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
    path: skill.path,
    enabled: true,
    scope: "plugin",
    displayName: `${skill.pluginName}: ${skill.name ?? skill.folder}`,
    ...(skill.description === undefined ? {} : { description: skill.description }),
  }));
};

// A native machine entry can hide a plugin entry that a workspace still lists.
export const workspaceCatalogKey = (driver: ServerProvider["driver"], catalog: PluginCatalog) => {
  const skills = skillsFor(driver, catalog.skills);
  return catalog.commands.length === 0 && skills.length === 0
    ? ""
    : JSON.stringify([catalog.commands, skills]);
};

// Match the composer's skill comparison so a plugin skill cannot hide a provider command.
const skillNameKey = (name: string) => name.trim().toLowerCase().normalize("NFC");

export const withPluginItems = <P extends ServerProvider>(
  providers: ReadonlyArray<P>,
  { commands, skills }: PluginCatalog,
): ReadonlyArray<P> => {
  if (commands.length === 0 && skills.length === 0) return providers;
  const listed: ReadonlyArray<ServerProviderSlashCommand> = commands.map((command) => ({
    name: command.name,
    ...(command.description === undefined ? {} : { description: command.description }),
    ...(command.inputHint === undefined ? {} : { input: { hint: command.inputHint } }),
  }));
  return providers.map((provider) => {
    const listedSkills = skillsFor(provider.driver, skills);
    if (listed.length === 0 && listedSkills.length === 0) return provider;
    const merge = (items: Pick<ServerProvider, "slashCommands" | "skills">) => {
      const nativeCommands = new Set(items.slashCommands.map(({ name }) => skillNameKey(name)));
      return {
        slashCommands: mergeByName(items.slashCommands, listed),
        skills: mergeByName(
          items.skills,
          listedSkills.filter(({ name }) => !nativeCommands.has(skillNameKey(name))),
        ),
      };
    };
    return {
      ...provider,
      ...merge(provider),
      ...(provider.workspaceSnapshots === undefined
        ? {}
        : {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              ...merge(snapshot),
            })),
          }),
    };
  });
};

type ProviderSlashCommandNames = (
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
) => Effect.Effect<ReadonlyArray<string>>;

interface PluginHooksRegistry {
  readonly addBeforeDispatch: (
    pluginId: PluginId,
    hook: BeforeDispatchHook,
  ) => Effect.Effect<Effect.Effect<void>>;
  readonly beforeDispatch: (
    message: PluginDispatchedMessage,
    alreadyAccepted: Effect.Effect<boolean>,
    target: Effect.Effect<PluginMessageTarget>,
  ) => Effect.Effect<string | PluginCommandReply, PluginMessageBlockedError>;
  readonly beforeRewrite: (
    text: string,
    message: Effect.Effect<PluginOutgoingMessage | undefined>,
    alreadyAccepted: Effect.Effect<boolean>,
  ) => Effect.Effect<string, PluginMessageBlockedError>;
  readonly handlesMessages: () => boolean;
  readonly setProviderSlashCommands: (names: ProviderSlashCommandNames) => Effect.Effect<void>;
  readonly addSlashCommand: (
    command: PluginSlashCommand,
    handler: SlashCommandHandler,
  ) => Effect.Effect<Effect.Effect<void>, PluginSlashCommandTakenError>;
  readonly addTextGenerator: (
    pluginId: PluginId,
    kind: PluginTextGenerationKind,
    generator: TextGenerator,
  ) => Effect.Effect<Effect.Effect<void>>;
  readonly addAgentInstructions: (
    pluginId: PluginId,
    text: string,
  ) => Effect.Effect<Effect.Effect<void>>;
  readonly setSkillFolders: (
    folders: ReadonlyArray<SkillFolder>,
    skills: ReadonlyArray<PluginSkill>,
  ) => Effect.Effect<void>;
  readonly catalog: SubscriptionRef.SubscriptionRef<PluginCatalog>;
  readonly agentContext: Effect.Effect<PluginAgentContext | undefined>;
  readonly textGenerators: (
    kind: PluginTextGenerationKind,
  ) => Effect.Effect<ReadonlyArray<TextGenerator>>;
}

// Callers without a plugin host can skip providing the layer.
export class PluginHooks extends Context.Reference<PluginHooksRegistry>("t3/plugins/PluginHooks", {
  defaultValue: () => ({
    addBeforeDispatch: () => Effect.succeed(Effect.void),
    beforeDispatch: (message) => Effect.succeed(message.text),
    beforeRewrite: (text) => Effect.succeed(text),
    handlesMessages: () => false,
    setProviderSlashCommands: () => Effect.void,
    addSlashCommand: () => Effect.succeed(Effect.void),
    addTextGenerator: () => Effect.succeed(Effect.void),
    textGenerators: () => Effect.succeed([]),
    addAgentInstructions: () => Effect.succeed(Effect.void),
    setSkillFolders: () => Effect.void,
    catalog: Effect.runSync(SubscriptionRef.make<PluginCatalog>({ commands: [], skills: [] })),
    agentContext: Effect.undefined,
  }),
}) {}

const applyOutcome = (text: string, outcome: DispatchOutcome) =>
  outcome === undefined
    ? Effect.succeed(text)
    : "block" in outcome
      ? Effect.fail(
          new PluginMessageBlockedError({ pluginName: outcome.pluginName, reason: outcome.block }),
        )
      : Effect.succeed(outcome.text);

const applyCommandOutcome = (
  text: string,
  outcome: DispatchOutcome | PluginCommandReply,
): Effect.Effect<string | PluginCommandReply, PluginMessageBlockedError> =>
  outcome !== undefined && "reply" in outcome
    ? Effect.succeed(outcome)
    : applyOutcome(text, outcome);

type SlashCommandEntry = {
  readonly command: PluginSlashCommand;
  readonly run: SlashCommandHandler;
};

export const inPluginOrder = <E extends { readonly pluginId: PluginId }>(
  all: ReadonlyArray<E>,
  entry: E,
): ReadonlyArray<E> => {
  const after = all.findIndex((other) => other.pluginId > entry.pluginId);
  return after === -1 ? [...all, entry] : [...all.slice(0, after), entry, ...all.slice(after)];
};

const register = <A extends { readonly pluginId: PluginId }>(
  entries: Ref.Ref<ReadonlyArray<A>>,
  value: A,
) =>
  Ref.modify(entries, (all) => {
    const entry = { ...value };
    const remove = Ref.update(entries, (current) => current.filter((other) => other !== entry));
    return [remove, inPluginOrder(all, entry)];
  });

const make = Effect.gen(function* () {
  const hooks = yield* Ref.make<
    ReadonlyArray<{ readonly pluginId: PluginId; readonly run: BeforeDispatchHook }>
  >([]);
  const instructions = yield* Ref.make<
    ReadonlyArray<{ readonly pluginId: PluginId; readonly text: string }>
  >([]);
  const skillFolders = yield* Ref.make<ReadonlyArray<SkillFolder>>([]);
  const generators = yield* Ref.make<
    ReadonlyArray<{
      readonly pluginId: PluginId;
      readonly kind: PluginTextGenerationKind;
      readonly run: TextGenerator;
    }>
  >([]);
  const catalog = yield* SubscriptionRef.make<PluginCatalog>({ commands: [], skills: [] });
  const providerCommands = yield* Ref.make<ProviderSlashCommandNames>(() => Effect.succeed([]));
  const loggedCollisions = new Set<string>();

  // Update the handlers under the catalog lock so listing and dispatch always agree.
  let commands: ReadonlyArray<SlashCommandEntry> = [];
  let winningCommands = new Map<string, SlashCommandEntry>();
  const publishCommands = (current: PluginCatalog, entries: ReadonlyArray<SlashCommandEntry>) => {
    commands = entries;
    winningCommands = new Map();
    for (const entry of entries) {
      const { name, pluginId } = entry.command;
      const winner = winningCommands.get(name);
      if (winner === undefined || pluginId < winner.command.pluginId) {
        winningCommands.set(name, entry);
      }
    }
    const listed = entries
      .filter((entry) => winningCommands.get(entry.command.name) === entry)
      .map((entry) => entry.command);
    return Equal.equals(current.commands, listed)
      ? Option.none()
      : Option.some({ ...current, commands: listed });
  };
  const addSlashCommand = Effect.fn("PluginHooks.addSlashCommand")(function* (
    command: PluginSlashCommand,
    run: SlashCommandHandler,
  ) {
    const entry = { command, run };
    yield* SubscriptionRef.updateSomeEffect(catalog, (current) => {
      const { name, pluginId, pluginName } = command;
      const same = commands.filter((other) => other.command.name === name);
      if (
        isReservedSlashCommand(name) ||
        same.some((other) => other.command.pluginId === pluginId)
      ) {
        return Effect.fail(new PluginSlashCommandTakenError({ command: name, pluginName }));
      }
      const previous = winningCommands.get(name)?.command.pluginId;
      const warn =
        previous === undefined
          ? Effect.void
          : Effect.logWarning("Plugins share a slash command name.", {
              command: name,
              usedPluginId: pluginId < previous ? pluginId : previous,
              plugins: [...same, entry].map((other) => other.command.pluginId),
            });
      return Effect.map(warn, () => publishCommands(current, [...commands, entry]));
    });
    return SubscriptionRef.updateSome(catalog, (current) =>
      publishCommands(
        current,
        commands.filter((other) => other !== entry),
      ),
    );
  });

  // These checks run on the send path of each hooked message.
  const providerHas = Effect.fnUntraced(function* (
    name: string,
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
    shadowed?: PluginSlashCommand,
  ) {
    const names = yield* Ref.get(providerCommands);
    if (!(yield* names(instanceId, threadId)).includes(name)) return false;
    const key = `${instanceId}/${name}`;
    if (shadowed !== undefined && !loggedCollisions.has(key)) {
      loggedCollisions.add(key);
      yield* Effect.logWarning("The provider's slash command takes precedence over a plugin's.", {
        pluginId: shadowed.pluginId,
        command: name,
        instanceId,
      });
    }
    return true;
  });
  const runHooks = Effect.fnUntraced(function* (
    message: PluginDispatchedMessage,
    projectId: Effect.Effect<ProjectId | null>,
    alreadyAccepted: Effect.Effect<boolean>,
  ) {
    const all = (yield* Ref.get(hooks)).filter((entry) => entry.pluginId !== message.sentByPlugin);
    if (all.length === 0 || (yield* alreadyAccepted)) return message.text;
    const project = yield* projectId;
    let text = message.text;
    for (const entry of all) {
      const outcome = yield* entry.run({ ...message, projectId: project, text });
      text = yield* applyOutcome(text, outcome);
    }
    return text;
  });

  return {
    addBeforeDispatch: (pluginId, run) => register(hooks, { pluginId, run }),
    handlesMessages: () => Ref.getUnsafe(hooks).length > 0 || winningCommands.size > 0,
    setProviderSlashCommands: (names) => Ref.set(providerCommands, names),
    addSlashCommand,
    beforeDispatch: Effect.fnUntraced(function* (message, alreadyAccepted, target) {
      const match = commandMatch(message.text, message);
      const name = match?.[1];
      if (name === undefined) {
        return yield* runHooks(
          message,
          Effect.map(target, (read) => read?.projectId ?? null),
          alreadyAccepted,
        );
      }
      if (isReservedSlashCommand(name)) return message.text;
      const entry = winningCommands.get(name);
      if (entry === undefined && (yield* Ref.get(hooks)).length === 0) return message.text;
      const read = yield* target;
      if (
        read !== undefined &&
        (yield* providerHas(name, message.threadId, read.providerInstanceId, entry?.command))
      ) {
        return message.text;
      }
      if (entry === undefined) {
        return yield* runHooks(message, Effect.succeed(read?.projectId ?? null), alreadyAccepted);
      }
      if (read === undefined || (yield* alreadyAccepted)) return message.text;
      const outcome = yield* entry.run({
        ...message,
        projectId: read.projectId,
        args: match?.[2]?.trim() ?? "",
      });
      return yield* applyCommandOutcome(message.text, outcome);
    }),
    beforeRewrite: Effect.fnUntraced(function* (text, message, alreadyAccepted) {
      if ((yield* Ref.get(hooks)).length === 0) return text;
      const read = yield* message;
      if (read === undefined) return text;
      const name = commandMatch(text, read)?.[1];
      if (name !== undefined && (isReservedSlashCommand(name) || winningCommands.has(name)))
        return text;
      // Without a provider, a delegated prompt's /name could be a provider command.
      if (
        name !== undefined &&
        (read.model === undefined ||
          (yield* providerHas(name, read.threadId, read.model.instanceId)))
      ) {
        return text;
      }
      return yield* runHooks({ ...read, text }, Effect.succeed(read.projectId), alreadyAccepted);
    }),
    addTextGenerator: (pluginId, kind, run) => register(generators, { pluginId, kind, run }),
    textGenerators: (kind) =>
      Ref.get(generators).pipe(
        Effect.map((all) => all.filter((entry) => entry.kind === kind).map((entry) => entry.run)),
      ),
    addAgentInstructions: (pluginId, text) => register(instructions, { pluginId, text }),
    agentContext: Effect.gen(function* () {
      const texts = yield* Ref.get(instructions);
      const folders = yield* Ref.get(skillFolders);
      return texts.length === 0 && folders.length === 0
        ? undefined
        : { instructions: texts.map((entry) => entry.text), skillFolders: folders };
    }),
    setSkillFolders: (folders, listed) =>
      Ref.set(skillFolders, folders).pipe(
        Effect.andThen(
          SubscriptionRef.updateSome(catalog, (current) =>
            Equal.equals(current.skills, listed)
              ? Option.none()
              : Option.some({ ...current, skills: listed }),
          ),
        ),
      ),
    catalog,
  } satisfies PluginHooksRegistry;
});

export const layer = Layer.effect(PluginHooks, make);
