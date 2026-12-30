import {
  type CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { Project, ProjectCreatePayload, ProjectUpdatePayload } from "@t3tools/contracts/project";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import type * as EventSink from "../../orchestration-v2/EventSink.ts";
import type * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import type * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectService from "../../project/ProjectService.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { asJsonObject } from "../pluginJson.ts";
import { type FacadeContext, newCommandId } from "./facade.ts";

const encodeThreadShell = Schema.encodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadShell),
);
const encodeProjectShell = Schema.encodeUnknownEffect(
  Schema.toCodecJson(OrchestrationProjectShell),
);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeNotification = Schema.decodeUnknownEffect(OrchestrationV2Notification);
const decodeProjectId = Schema.decodeUnknownEffect(ProjectId);
const decodeLaunch = Schema.decodeUnknownEffect(
  Schema.Struct({
    projectId: ProjectId,
    title: TrimmedNonEmptyString,
    message: Schema.optional(Schema.String),
    model: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspace: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  }),
);
const decodeSnoozedUntil = Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString);
const decodeTitle = Schema.decodeUnknownEffect(TrimmedNonEmptyString);
const decodeSend = Schema.decodeUnknownEffect(
  Schema.Struct({
    text: TrimmedNonEmptyString,
    mode: Schema.optional(Schema.Literals(["auto", "queue", "steer"])),
  }),
);
const MAX_NOTE_SUMMARY_CHARS = 200;
const MAX_NOTE_DETAIL_CHARS = 20_000;
const decodeProjectCreate = Schema.decodeUnknownEffect(Schema.toCodecJson(ProjectCreatePayload));
const decodeProjectUpdate = Schema.decodeUnknownEffect(Schema.toCodecJson(ProjectUpdatePayload));
const encodeProject = Schema.encodeUnknownEffect(Schema.toCodecJson(Project));

class PluginThreadNotFoundError extends Schema.TaggedError<PluginThreadNotFoundError>()(
  "PluginThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} does not exist.`;
  }
}

export class PluginProjectNotFoundError extends Schema.TaggedError<PluginProjectNotFoundError>()(
  "PluginProjectNotFoundError",
  { projectId: Schema.String },
) {
  override get message(): string {
    return `Project ${this.projectId} does not exist.`;
  }
}

class PluginThreadModelMissingError extends Schema.TaggedError<PluginThreadModelMissingError>()(
  "PluginThreadModelMissingError",
  { projectId: Schema.String },
) {
  override get message(): string {
    return `Project ${this.projectId} has no default model. Specify a model to start the thread.`;
  }
}

export const makeThreadsApi = (
  facade: FacadeContext,
  services: {
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly ids: IdAllocator.IdAllocatorV2["Service"];
    readonly threadCommands: ThreadCommandExecutor.ThreadCommandExecutor["Service"];
    readonly threads: ThreadManagementService.ThreadManagementService["Service"];
    readonly launches: ThreadLaunchService.ThreadLaunchService["Service"];
    readonly projectService: ProjectService.ProjectService["Service"];
    readonly providers: ProviderRegistry.ProviderRegistry["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
    readonly crypto: SecureRandom.SecureRandom["Service"];
  },
  pluginName: string,
): PluginApi["threads"] => {
  const { threads, crypto } = services;
  const newId = crypto.uuidV4().pipe(Effect.orDie);
  const commandId = newCommandId(facade.pluginId, crypto);
  const organize = (
    threadId: string,
    command: (common: {
      readonly commandId: CommandId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<OrchestrationV2ServerCommand, Schema.SchemaError>,
  ) =>
    facade.call(
      Effect.gen(function* () {
        const shell = yield* shellOf(threadId);
        yield* threads.dispatch(
          yield* command({ commandId: yield* commandId, threadId: shell.id }),
        );
      }),
    );
  const liveShell = Effect.fn("PluginThreads.liveShell")(function* (threadId: ThreadId) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) {
      return yield* new PluginThreadNotFoundError({ threadId });
    }
    return shell;
  });
  const shellOf = (threadId: string) => decodeThreadId(threadId).pipe(Effect.flatMap(liveShell));
  const recordNotification = Effect.fn("PluginThreads.recordNotification")(
    function* (threadId: ThreadId, notification: OrchestrationV2Notification) {
      const shell = yield* liveShell(threadId);
      // A note belongs after the last finished run. Dispatching a message would wake the agent.
      const { runs } = yield* threads.getProjectThreadRecords(
        { threadId: shell.id, projectId: shell.projectId },
        ["runs"],
        { runStatuses: ["completed", "failed", "cancelled", "interrupted"] },
      );
      const run = runs.at(-1);
      const now = yield* DateTime.now;
      const noteCommandId = yield* commandId;
      yield* services.eventSink.write({
        commandId: noteCommandId,
        events: [
          {
            id: yield* services.ids.allocate.event({
              threadId: shell.id,
              commandId: noteCommandId,
            }),
            type: "turn-item.updated",
            threadId: shell.id,
            ...(run === undefined
              ? {}
              : {
                  runId: run.id,
                  ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                  providerInstanceId: run.providerInstanceId,
                }),
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`turn-item:plugin:${facade.pluginId}:${yield* newId}`),
              threadId: shell.id,
              runId: run?.id ?? null,
              nodeId: run?.rootNodeId ?? null,
              providerThreadId: run?.providerThreadId ?? null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "notification",
              ...notification,
              summary: `${pluginName}: ${notification.summary.slice(0, MAX_NOTE_SUMMARY_CHARS)}`,
              ...(notification.detail === undefined
                ? {}
                : { detail: notification.detail.slice(0, MAX_NOTE_DETAIL_CHARS) }),
            },
          },
        ],
      });
    },
    // Deletion and rollback must not invalidate the selected run before the note commits.
    (effect, threadId) => services.threadCommands.withLock(threadId, effect),
  );
  return {
    list: (options) =>
      facade.call(
        Effect.gen(function* () {
          const projectId =
            options?.projectId === undefined
              ? undefined
              : yield* decodeProjectId(options.projectId);
          const snapshot = yield* threads.getShellSnapshot({
            location: options?.archived === true ? "archive" : "active",
            ...(projectId === undefined ? {} : { projectId }),
          });
          const shells = (options?.archived === true ? snapshot.archivedThreads : snapshot.threads)
            .filter(
              (thread) =>
                thread.deletedAt === null &&
                isListedThreadLineage(thread.lineage) &&
                !isDelegatedAppThread(thread),
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
                right.id.localeCompare(left.id),
            );
          return yield* Effect.forEach(shells, (shell) =>
            encodeThreadShell(shell).pipe(Effect.map(asJsonObject)),
          );
        }),
      ),
    read: (threadId) =>
      facade.call(
        shellOf(threadId).pipe(Effect.flatMap(encodeThreadShell), Effect.map(asJsonObject)),
      ),
    sendMessage: (input) =>
      facade.call(
        Effect.gen(function* () {
          const shell = yield* shellOf(input.threadId);
          const { text, mode } = yield* decodeSend(input);
          yield* threads.sendToThread({
            projectId: shell.projectId,
            commandId: yield* commandId,
            threadId: shell.id,
            messageId: MessageId.make(yield* newId),
            text,
            attachments: [],
            mode: mode ?? "auto",
            createdBy: "agent",
            creationSource: "server",
          });
        }),
      ),
    notify: (input) =>
      facade.call(
        Effect.gen(function* () {
          const threadId = yield* decodeThreadId(input.threadId);
          const notification = yield* decodeNotification({
            source: { kind: "system" },
            outcome: input.outcome ?? "updated",
            summary: input.summary,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
          });
          yield* recordNotification(threadId, notification);
        }),
      ),
    interrupt: (threadId) =>
      facade.call(
        Effect.gen(function* () {
          const shell = yield* shellOf(threadId);
          yield* threads.interruptThread({
            projectId: shell.projectId,
            commandId: yield* commandId,
            threadId: shell.id,
          });
        }),
      ),
    create: (input) =>
      facade.call(
        Effect.gen(function* () {
          const launch = yield* decodeLaunch(input);
          const project = yield* services.projectService.getById(launch.projectId);
          if (Option.isNone(project)) {
            return yield* new PluginProjectNotFoundError({ projectId: launch.projectId });
          }
          const defaults = resolveProjectSettings(
            yield* services.serverSettings.getSettings,
            launch.projectId,
            project.value,
          ).settings;
          const providers = yield* services.providers.getProviders;
          const modelSelection =
            launch.model ??
            resolveNewThreadModelSelection({
              defaultSelection: defaults.defaultModelSelection,
              fallbackSelection: defaults.fallbackModelSelection,
              providers,
              settings: defaults,
              projectId: launch.projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection;
          if (modelSelection == null) {
            return yield* new PluginThreadModelMissingError({ projectId: launch.projectId });
          }
          const runtimeMode = yield* resolveRuntimeMode(
            launch.runtimeMode ?? defaults.defaultRuntimeMode,
            undefined,
            {
              modelSelection,
              supportedRuntimeModes: providers.find(
                (provider) => provider.instanceId === modelSelection.instanceId,
              )?.supportedRuntimeModes,
            },
          );
          const launchCommandId = yield* commandId;
          const result = yield* services.launches.launch({
            commandId: launchCommandId,
            threadId: ThreadId.make(launchCommandId),
            projectId: launch.projectId,
            title: launch.title,
            modelSelection,
            runtimeMode,
            interactionMode: launch.interactionMode ?? "default",
            workspaceStrategy: launch.workspace ?? { type: "root" },
            ...(launch.message === undefined || launch.message.trim().length === 0
              ? {}
              : {
                  initialMessage: {
                    messageId: MessageId.make(yield* newId),
                    text: launch.message,
                    attachments: [],
                  },
                }),
            createdBy: "agent",
            creationSource: "server",
          });
          return { threadId: result.threadId };
        }),
      ),
    archive: (threadId) =>
      organize(threadId, (common) => Effect.succeed({ ...common, type: "thread.archive" })),
    unarchive: (threadId) =>
      organize(threadId, (common) => Effect.succeed({ ...common, type: "thread.unarchive" })),
    delete: (threadId) =>
      organize(threadId, (common) => Effect.succeed({ ...common, type: "thread.delete" })),
    settle: (threadId) =>
      facade.call(
        Effect.gen(function* () {
          const shell = yield* shellOf(threadId);
          yield* threads.closeThread({
            action: "settle",
            commandId: yield* commandId,
            threadId: shell.id,
            // The SDK uses the same deferred settlement as an agent finishing its own turn.
            byOwnAgent: true,
          });
        }),
      ),
    unsettle: (threadId) =>
      organize(threadId, (common) =>
        Effect.succeed({ ...common, type: "thread.unsettle", reason: "user" }),
      ),
    snooze: (threadId, until) =>
      organize(threadId, (common) =>
        decodeSnoozedUntil(until instanceof Date ? until.toJSON() : until).pipe(
          Effect.map((snoozedUntil) => ({
            ...common,
            type: "thread.snooze",
            snoozedUntil: DateTime.formatIso(snoozedUntil),
          })),
        ),
      ),
    unsnooze: (threadId) =>
      organize(threadId, (common) =>
        Effect.succeed({ ...common, type: "thread.unsnooze", reason: "user" }),
      ),
    rename: (threadId, title) =>
      organize(threadId, (common) =>
        decodeTitle(title).pipe(
          Effect.map((title) => ({ ...common, type: "thread.metadata.update", title })),
        ),
      ),
  };
};

export const makeProjectsApi = (
  facade: FacadeContext,
  services: {
    readonly projects: ProjectStore.ProjectStoreV2["Service"];
    readonly projectService: ProjectService.ProjectService["Service"];
    readonly crypto: SecureRandom.SecureRandom["Service"];
  },
): PluginApi["projects"] => ({
  create: (input) =>
    facade.call(
      Effect.gen(function* () {
        const payload = yield* decodeProjectCreate(input);
        const commandId = yield* newCommandId(facade.pluginId, services.crypto);
        const project = yield* services.projectService.create({
          ...payload,
          commandId,
          projectId: ProjectId.make(commandId),
        });
        return asJsonObject(yield* encodeProject(project));
      }),
    ),
  update: (projectId, patch) =>
    facade.call(
      Effect.gen(function* () {
        const payload = yield* decodeProjectUpdate(patch);
        const project = yield* services.projectService.update({
          ...payload,
          projectId: yield* decodeProjectId(projectId),
          commandId: yield* newCommandId(facade.pluginId, services.crypto),
        });
        return asJsonObject(yield* encodeProject(project));
      }),
    ),
  list: () =>
    facade.call(
      Effect.gen(function* () {
        const shells = yield* services.projects.listShells();
        return yield* Effect.forEach(shells, (shell) =>
          encodeProjectShell(shell).pipe(Effect.map(asJsonObject)),
        );
      }),
    ),
  read: (projectId) =>
    facade.call(
      Effect.gen(function* () {
        const shell = yield* services.projects.getShell(yield* decodeProjectId(projectId));
        return Option.isNone(shell)
          ? undefined
          : asJsonObject(yield* encodeProjectShell(shell.value));
      }),
    ),
});
