import { EnvironmentId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatCloudState,
  BoatThreadVm,
  BoatThreadVmFailure,
  BoatTemplate,
} from "@t3tools/contracts/boat";
import {
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/index.ts";
import { boatProblemText } from "../state/boat.ts";

/** What an unsent draft remembers about the VM it will run on. */
export const CloudDraft = Schema.Struct({
  /** The id the VM answers under. The draft moves to this environment once the VM is ready. */
  environmentId: EnvironmentId,
  /** The project on the machine that starts the VM. */
  host: Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
  /** The branch of the first start. A VM keeps it, so a repeated start has to name the same one. */
  ref: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type CloudDraft = typeof CloudDraft.Type;

export const isCloudDraft = Schema.is(CloudDraft);

/** The agents that the template signs in to. */
const CLOUD_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export const runsInCloud = (driver: string) => CLOUD_DRIVERS.has(driver);

/** The same draft and project always give the same id, so two windows and a reload share one VM. */
export function cloudDraftEnvironmentId(
  threadId: ThreadId,
  projectId: ProjectId,
  attempt = 1,
): EnvironmentId {
  const id = `cloud-${threadId}-${projectId}`;
  return EnvironmentId.make(attempt === 1 ? id : `${id}-try-${attempt}`);
}

/** The draft with a new VM for one that broke or lacks the branch. Boat answers a repeated id with the broken VM. */
export function withNextAttempt({ environmentId, host }: CloudDraft): CloudDraft {
  const attempt = /-try-(\d+)$/.exec(environmentId);
  const base = attempt ? environmentId.slice(0, attempt.index) : environmentId;
  const next = attempt ? Number(attempt[1]) + 1 : 2;
  return { environmentId: EnvironmentId.make(`${base}-try-${next}`), host };
}

/** A draft stops being a cloud draft when it goes to a project or machine other than its own VM. */
export function cloudDraftAfterChange(
  existing: (ScopedProjectRef & { readonly cloud?: CloudDraft }) | undefined,
  change: {
    readonly cloud?: CloudDraft | null | undefined;
    readonly projectRef?: ScopedProjectRef | undefined;
    readonly environmentSelection?: "auto" | "manual" | undefined;
  },
): CloudDraft | undefined {
  if (change.cloud !== undefined) return change.cloud ?? undefined;
  if (change.environmentSelection === "auto") return undefined;
  const { projectRef } = change;
  const moves =
    projectRef !== undefined &&
    projectRef.environmentId !== existing?.cloud?.environmentId &&
    (projectRef.environmentId !== existing?.environmentId ||
      projectRef.projectId !== existing.projectId);
  return moves ? undefined : existing?.cloud;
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

export type CloudDraftFailure =
  | BoatThreadVmFailure
  /** A pasted key is saved on the machine it was pasted on, and stays there. */
  | { readonly reason: "secured-key" }
  | { readonly reason: "request-failed"; readonly error: unknown };

export type CloudDraftStep =
  | { readonly step: "idle" }
  | { readonly step: "start" }
  | {
      readonly step: "waiting";
      readonly for: "host" | "starting" | "booting" | "cloning" | "connecting";
    }
  | { readonly step: "connect" }
  | { readonly step: "move" }
  | { readonly step: "ready" }
  | { readonly step: "failed"; readonly failure: CloudDraftFailure };

export interface CloudDraftInput {
  readonly hasContent: boolean;
  readonly hasSecuredKey: boolean;
  readonly hostConnected: boolean;
  /** Undefined until the host's list arrives, null when the VM is not in it. */
  readonly vm: BoatThreadVm | null | undefined;
  /** This client asked for the VM on the host's current connection. */
  readonly started: boolean;
  /** This client is pairing with the VM or waiting for its first connection. */
  readonly connecting: boolean;
  readonly machineConnected: boolean;
  /** The VM's project has arrived and its agents have reported whether they are ready. */
  readonly projectReady: boolean;
  /** This client has paired with the VM before. */
  readonly known: boolean;
  /** A send waits for the VM. */
  readonly held: boolean;
  /** The draft already lives on the VM. */
  readonly moved: boolean;
  readonly failure: CloudDraftFailure | null;
}

/** What to do next for a cloud draft. The caller acts on `start`, `connect` and `move`, once each. */
export function cloudDraftStep(input: CloudDraftInput): CloudDraftStep {
  if (input.moved && input.machineConnected) return { step: "ready" };
  if (!input.moved && input.hasSecuredKey) {
    return { step: "failed", failure: { reason: "secured-key" } };
  }
  if (input.failure !== null) return { step: "failed", failure: input.failure };
  if (input.machineConnected) {
    return input.projectReady ? { step: "move" } : { step: "waiting", for: "connecting" };
  }
  if (!input.hasContent) return { step: "idle" };
  if (!input.hostConnected) return { step: "waiting", for: "host" };
  // Such a VM fell asleep. Only a send wakes it, or an open draft would keep it running.
  if (input.known && !input.held) return { step: "waiting", for: "connecting" };
  if (input.vm === undefined) return { step: "waiting", for: "starting" };
  if (input.vm === null) {
    return input.started ? { step: "waiting", for: "starting" } : { step: "start" };
  }
  const { state } = input.vm;
  if (state.phase === "failed") return { step: "failed", failure: state.failure };
  if (state.phase !== "ready") return { step: "waiting", for: state.phase };
  return input.connecting ? { step: "waiting", for: "connecting" } : { step: "connect" };
}

/** The VM of `cloud` in the host's list. `replaced` is an entry from before a retry, which no longer counts. */
export function threadVmOf(
  state: BoatCloudState | null,
  cloud: CloudDraft,
  replaced: BoatThreadVm | null,
): BoatThreadVm | null | undefined {
  if (state === null) return undefined;
  const vm = state.threadVms.find(({ environmentId }) => environmentId === cloud.environmentId);
  return vm === undefined || vm === replaced ? null : vm;
}

/** Whether another try needs a new VM, because this one started and is broken. */
export const needsNewVm = ({ reason }: CloudDraftFailure) =>
  reason === "vm-failed" || reason === "project-failed";

/** The branch to ask the VM for: the base the user picked, or null for the repository's default. */
export function cloudRef(draft: {
  readonly envMode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
}): string | null {
  if (draft.envMode !== "worktree" || draft.worktreePath !== null) return null;
  return draft.branch?.replace(/^origin\//, "") ?? null;
}

/** The draft's model on the VM, through the VM's own sign-in. Null when the VM does not have it. */
export function cloudModelSelection(
  selection: ModelSelection,
  driver: string,
  providers: ReadonlyArray<
    Pick<ServerProvider, "instanceId" | "driver" | "enabled"> & {
      readonly models: ReadonlyArray<{ readonly slug: string }>;
    }
  >,
): ModelSelection | null {
  const able = providers.filter(
    (provider) =>
      provider.driver === driver &&
      provider.enabled &&
      provider.models.some(({ slug }) => slug === selection.model),
  );
  const provider =
    able.find(({ instanceId }) => instanceId === selection.instanceId) ?? able[0] ?? null;
  return provider && { ...selection, instanceId: provider.instanceId };
}

export function cloudDraftFailureText(failure: CloudDraftFailure, resolve: M = mSource): string {
  switch (failure.reason) {
    case "boat":
      return boatProblemText(failure.problem, resolve);
    case "project-not-found":
      return resolve(msg("This project is no longer on the machine that starts it."));
    case "project-not-on-github":
      return resolve(msg("This project has no GitHub repository."));
    case "template-missing":
      return resolve(msg("Cloud is not set up. Set it up in Settings."));
    case "template-outdated":
      return resolve(msg("Cloud needs an update. Update it in Settings."));
    case "vm-failed":
      return resolve(msg("The cloud machine did not start."));
    case "timed-out":
      return resolve(msg("The cloud machine did not answer in time."));
    case "project-failed":
      return failure.message;
    case "secured-key":
      return resolve(
        msg("A saved key in this message cannot leave your machine. Remove it first."),
      );
    case "request-failed":
      return (
        thrownErrorMessage(failure.error, resolve) ??
        resolve(msg("The cloud machine did not start."))
      );
  }
}
