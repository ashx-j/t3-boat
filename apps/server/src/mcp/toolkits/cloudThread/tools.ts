import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { BoatGitHubRepositoryUrl } from "@t3tools/contracts/boat/threadVm";
import { BoatTemplate } from "@t3tools/contracts/boat/template";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { ThreadVm } from "../../../boat/ThreadVm.ts";
import * as BoatTemplateVm from "../../../boat/BoatTemplateVm.ts";
import * as BoatThreadSends from "../../../boat/BoatThreadSends.ts";
import * as CloudTaskWork from "../../../boat/CloudTaskWork.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// The rules of `git check-ref-format --branch`. A name that breaks them would cost a VM first.
const isBranchName = (name: string) =>
  name !== "HEAD" &&
  name !== "@" &&
  !name.startsWith("-") &&
  !name.endsWith(".") &&
  !name.includes("..") &&
  !name.includes("@{") &&
  !/[~^:?*[\\\s\p{Cc}]/u.test(name) &&
  name
    .split("/")
    .every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));

/** Without a key nobody can use it, and every thread would carry its schema. */
const whileKeyIsSaved = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.boatKey === true;
};

/** The calling thread's scope, or undefined where no thread could start a VM. */
const cloudScope = () => {
  const fiber = Fiber.getCurrent();
  if (!fiber || Context.get(fiber.context, ThreadVm)) return undefined;
  const scope = Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.boatKey && scope.thread ? scope : undefined;
};

/** For a tool that only makes sense for a thread that can have cloud tasks. */
export const whileDelegatingToCloud = (): boolean => cloudScope()?.cloudDelegation === true;

const HANDOFF_HINT =
  ' Set `environmentId` to "Cloud" to suggest Cloud, or "Cloud (files)" if the user asks to send the branch from here because Boat cannot read GitHub.';

const DELEGATE_HINT =
  ' `target.environmentId: "Cloud"` runs the child on its own paid cloud VM with a copy of your files, for work that runs in parallel or is heavy for this machine. Each new VM costs money, so ask the user first, unless they or their instructions already asked for Cloud or allow it. `target.size`: `small` for light work, `default` for builds and test suites.';

/** `delegate_task` as a thread that may use Cloud sees it. */
export const withCloudTarget = <Description extends string | undefined>(description: Description) =>
  `${description ?? ""}${DELEGATE_HINT}`;

/** Without `target.size`, which every thread without Cloud would pay for and no other target takes. */
export const withoutCloudSize = (schema: {
  readonly properties?: unknown;
  readonly [key: string]: unknown;
}) => {
  const { properties } = schema;
  if (!Predicate.isObject(properties)) return schema;
  const { target } = properties;
  if (!Predicate.isObject(target) || !Predicate.isObject(target.properties)) return schema;
  const { size: _size, ...withoutSize } = target.properties;
  return {
    ...schema,
    properties: { ...properties, target: { ...target, properties: withoutSize } },
  };
};

// MCP registers tools once, but a thread can gain or lose Cloud between list requests.
export function withCloudHints(tool: McpSchema.Tool) {
  if (tool.name !== "t3_thread_handoff" && tool.name !== "delegate_task") return tool;
  const { description, inputSchema } = tool;
  const advertised = new McpSchema.Tool({ ...tool, title: tool.title ?? tool.annotations?.title });
  if (tool.name === "t3_thread_handoff") {
    return Object.defineProperty(advertised, "description", {
      get() {
        const scope = cloudScope();
        return scope && !scope.thread?.subagent ? description + HANDOFF_HINT : description;
      },
    });
  }
  const withoutSize = withoutCloudSize(inputSchema);
  return Object.defineProperties(advertised, {
    description: {
      get: () => (cloudScope()?.cloudDelegation ? withCloudTarget(description) : description),
    },
    inputSchema: { get: () => (cloudScope()?.cloudDelegation ? inputSchema : withoutSize) },
  });
}

const CloudThreadStartTool = Tool.make("t3_cloud_thread_start", {
  description:
    "Top-level thread on a new cloud VM, only when the user asks for a cloud thread. Task in `message`. Default: your project. Choose one of `projectId` here, `repositoryUrl` (https://github.com/owner/repo), or `noProject: true` for an empty folder. A project here can be any Git repository or a plain folder. Plain folders send their files except ignored and known credential files. Only a project here takes `localWork`.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    repositoryUrl: Schema.optional(BoatGitHubRepositoryUrl),
    noProject: Schema.optional(Schema.Boolean),
    source: Schema.optional(
      Schema.Literal("files").annotate({
        description:
          "Only with user approval, send this machine’s branch history instead of cloning from GitHub. Requires a project here. On an access failure repeat the call with the same clientRequestId and this option.",
      }),
    ),
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120_000)),
    title: Schema.optional(TrimmedNonEmptyString),
    // Agents do not get the description of a trimmed string.
    branch: Schema.optional(
      Schema.String.annotate({
        description:
          "Without GitHub or with `localWork`, a local branch, default yours. Otherwise a GitHub branch without `origin/`, default the repository default.",
      }).check(Schema.makeFilter(isBranchName, { expected: "a Git branch name" })),
    ),
    localWork: Schema.optional(
      Schema.Literals(["commits", "all"]).annotate({
        description:
          "Take unpushed commits. Without GitHub all branch commits go automatically. Use `all` for uncommitted and new files, required for a repository without commits. Ignored files and uncommitted .env changes stay here.",
      }),
    ),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["started", "starting"]),
    threadId: ThreadId,
    link: Schema.String,
    /** The VM's own environment. This server has no link to it. */
    environmentId: EnvironmentId,
    clientRequestId: Schema.String,
    /** What went along, if `localWork` asked for it. */
    localWork: Schema.optionalKey(BoatLocalWork),
    runsOn: Schema.String,
    next: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BoatThreadSends.BoatThreadSends,
    ManagedProjectFolders.ManagedProjectFolders,
    ProviderRegistry.ProviderRegistry,
    ServerSettings.ServerSettingsService,
    Digest.Digest,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Start a cloud thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, whileKeyIsSaved);

const CloudSetUpTool = Tool.make("t3_cloud_set_up", {
  description:
    'Read whether cloud threads are set up in the user\'s Boat account. `start: "if-needed"` sets them up or updates them in about 2 minutes, `"again"` also replaces a setup that works; read again for progress. `no-key`: the user saves a Boat key in Settings > Cloud.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    start: Schema.optionalKey(Schema.Literals(["if-needed", "again"])),
  }),
  success: BoatTemplate,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BoatTemplateVm.BoatTemplateVm,
  ],
}).annotate(Tool.Destructive, false);

const CloudGetTaskWorkTool = Tool.make("t3_cloud_get_task_work", {
  description:
    "Bring the files that a finished cloud task of yours left to this machine, as a new branch or a new folder. Your checkout stays as it is, and nothing is merged or pushed. Merge or copy what you need yourself. It uses a saved copy when there is one. Otherwise it wakes the task's paid VM.",
  parameters: Schema.Struct({
    taskId: NodeId,
    as: Schema.Literals(["branch", "folder"]).annotate({
      description: "`branch` for a Git project. `folder` for a plain folder or no project.",
    }),
    clientRequestId: Schema.optional(
      OrchestratorMcpClientRequestId.annotate({
        description:
          "The same one returns the same branch or folder. Omit it unless you need a second copy.",
      }),
    ),
  }),
  success: CloudTaskWork.CloudTaskWorkResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    CloudTaskWork.CloudTaskWork,
  ],
})
  .annotate(Tool.Title, "Bring back a cloud task's work")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, whileDelegatingToCloud);

export const CloudThreadToolkit = Toolkit.make(
  CloudThreadStartTool,
  CloudSetUpTool,
  CloudGetTaskWorkTool,
);
