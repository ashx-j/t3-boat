import {
  type CommandId,
  EnvironmentId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatSendThreadInput, BoatTemplate } from "@t3tools/contracts/boat";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Schema from "effect/Schema";

import type { StartThreadTurnInput } from "../operations/commands.ts";

/** What an unsent draft remembers about the VM it will run on. */
export const CloudDraft = Schema.Struct({
  /** The id the VM answers under. The draft itself stays on the machine that starts the VM. */
  environmentId: EnvironmentId,
  /** The project on the machine that starts the VM. */
  host: Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
  /** The branch of the first start. A VM keeps it, so a repeated start has to name the same one. */
  ref: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What goes along of the base's local work. Absent for all of it. */
  localWork: Schema.optionalKey(Schema.Literals(["commits", "none"])),
  /** The text and the ids of what was attached, from the last time the user pressed send. */
  handedOver: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});
export type CloudDraft = typeof CloudDraft.Type;

export const isCloudDraft = Schema.is(CloudDraft);

/** The agents that the template signs in to. */
const CLOUD_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export const runsInCloud = (driver: string) => CLOUD_DRIVERS.has(driver);

/** The same draft and project always give the same id, so two windows and a reload share one VM. */
export const cloudDraftEnvironmentId = (threadId: ThreadId, projectId: ProjectId) =>
  EnvironmentId.make(`cloud-${threadId}-${projectId}`);

/** The id of a new VM for one that cannot be used. Boat answers a repeated id with the same VM. */
export function nextVmId(environmentId: EnvironmentId): EnvironmentId {
  const attempt = /-try-(\d+)$/.exec(environmentId);
  const base = attempt ? environmentId.slice(0, attempt.index) : environmentId;
  return EnvironmentId.make(`${base}-try-${attempt ? Number(attempt[1]) + 1 : 2}`);
}

export type LocalWorkChoice = "all" | NonNullable<CloudDraft["localWork"]>;

/** A VM that started from a named branch cannot take local work. */
export const localWorkChoice = ({ localWork, ref }: CloudDraft): LocalWorkChoice =>
  typeof ref === "string" ? "none" : (localWork ?? "all");

export function withLocalWork(cloud: CloudDraft, choice: LocalWorkChoice): CloudDraft {
  const { localWork: _localWork, ref, ...rest } = cloud;
  const needsNewVm = choice !== "none" && typeof ref === "string";
  return {
    ...rest,
    ...(needsNewVm ? { environmentId: nextVmId(cloud.environmentId) } : {}),
    ...(needsNewVm || ref === undefined ? {} : { ref }),
    ...(choice === "all" ? {} : { localWork: choice }),
  };
}

/**
 * A draft stops being a cloud draft when it goes to another project or machine. Leaving all local
 * work behind was a choice for one base, and GitHub may lack the next one.
 */
export function cloudDraftAfterChange(
  existing:
    | (ScopedProjectRef & { readonly branch?: string | null; readonly cloud?: CloudDraft })
    | undefined,
  change: {
    readonly cloud?: CloudDraft | null | undefined;
    readonly projectRef?: ScopedProjectRef | undefined;
    readonly branch?: string | null | undefined;
    readonly environmentSelection?: "auto" | "manual" | undefined;
  },
): CloudDraft | undefined {
  if (change.cloud !== undefined) return change.cloud ?? undefined;
  if (change.environmentSelection === "auto") return undefined;
  const { projectRef } = change;
  const moves =
    projectRef !== undefined &&
    (projectRef.environmentId !== existing?.environmentId ||
      projectRef.projectId !== existing.projectId);
  const cloud = existing?.cloud;
  if (moves || cloud === undefined) return undefined;
  const changesBase =
    change.branch !== undefined && existing?.branch != null && change.branch !== existing.branch;
  if (!changesBase || cloud.localWork !== "none") return cloud;
  const { localWork: _localWork, ...rest } = cloud;
  return rest;
}

export function isOnGitHub(identity: RepositoryIdentity | null | undefined): boolean {
  // GitHub also serves SSH at ssh.github.com, for networks that block port 22.
  return identity != null && /^(ssh\.)?github\.com\//.test(repositoryGroupingKeyOf(identity));
}

export interface CloudHost extends ScopedProjectRef {
  readonly isPrimary: boolean;
  /** Null when it cannot start VMs, or its answer is still on the way. */
  readonly template: BoatTemplate["status"] | null;
  readonly outdated: boolean;
}

/** The machine that starts a draft's VM: one whose template is current, the draft's own first, then the primary. */
export function selectCloudHost(
  hosts: ReadonlyArray<CloudHost>,
  draftEnvironmentId: EnvironmentId | null,
): CloudHost | null {
  const able = hosts.filter((host) => host.template === "ready");
  const rank = (host: CloudHost) =>
    (host.outdated ? 4 : 0) +
    (host.environmentId === draftEnvironmentId ? 0 : host.isPrimary ? 1 : 2);
  return [...able].sort((left, right) => rank(left) - rank(right))[0] ?? null;
}

interface DraftBase {
  readonly envMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

/** The branch of GitHub's to start from: the base the user picked, or null for the default one. */
export function cloudRef(draft: DraftBase): string | null {
  if (draft.envMode !== "worktree" || draft.worktreePath !== null) return null;
  return draft.branch?.replace(/^origin\//, "") ?? null;
}

export type CloudTurn = Pick<
  StartThreadTurnInput,
  "threadId" | "message" | "runtimeMode" | "interactionMode" | "titleSeed" | "bootstrap"
> & { readonly modelSelection: ModelSelection };

/** What the user's machine keeps of a draft's first message until the VM has it. */
export function cloudThreadSend(input: {
  readonly cloud: CloudDraft;
  readonly draft: DraftBase;
  /** Whether the machine that sends it can pack local work. */
  readonly takesLocalWork: boolean;
  /** The machine refuses to pack files with merge conflicts. */
  readonly hasConflicts: boolean;
  readonly commandId: CommandId;
  readonly turn: CloudTurn;
}): BoatSendThreadInput {
  const { cloud, draft, takesLocalWork, turn } = input;
  const choice = takesLocalWork ? localWorkChoice(cloud) : "none";
  // With `origin/` the machine finds no local work, and without it the local branch of that name.
  const baseRef = choice === "none" ? cloudRef(draft) : draft.branch;
  const { messageId, text, context } = turn.message;
  const group = turn.bootstrap?.createThread?.group;
  // The machine only takes uploads, and one that takes sends always had them.
  const attachments = turn.message.attachments.filter(
    (attachment): attachment is ChatAttachment => !("dataUrl" in attachment),
  );
  return {
    environmentId: cloud.environmentId,
    projectId: cloud.host.projectId,
    ref: cloud.ref === undefined ? (takesLocalWork ? null : baseRef) : cloud.ref,
    ...(choice === "none"
      ? {}
      : { localWork: { includeUncommitted: choice === "all" && !input.hasConflicts } }),
    launch: {
      commandId: input.commandId,
      creationSource: "web",
      threadId: turn.threadId,
      title: turn.titleSeed ?? text,
      generateTitle: true,
      modelSelection: turn.modelSelection,
      runtimeMode: turn.runtimeMode,
      interactionMode: turn.interactionMode,
      workspaceStrategy: { type: "worktree", ...(baseRef === null ? {} : { baseRef }) },
      ...(group ? { group } : {}),
      initialMessage: { messageId, text, attachments, ...(context ? { context } : {}) },
    },
  };
}
