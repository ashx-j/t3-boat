import { takesLocalWork, type CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { keepsChangesHere, projectLocalWork } from "@t3tools/client-runtime/boat/local-work";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { DraftSessionState } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { readProject } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { readEnvironmentScope } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { waitForAtomValue } from "../state/waitForAtomValue";

export const localWorkQuery = ({ source: host }: CloudDraft, baseRef: string | null) =>
  boatEnvironment.localWork({
    environmentId: host.environmentId,
    input: { projectId: host.projectId, baseRef },
  });

export const projectStatus = (environmentId: EnvironmentId, cwd: string) =>
  vcsEnvironment.status({ environmentId, input: { cwd, omitWorkingTreeFiles: false } });

export function sendProjectFiles(
  starter: EnvironmentId,
  source: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
) {
  const project = readProject({ environmentId: source, projectId });
  const host = readEnvironment(source);
  const config = host?.serverConfig?.environment;
  const machine =
    !project || !config || host?.connection.phase !== "connected"
      ? "disconnected"
      : !readEnvironmentScope(source, AuthTerminalOperateScope) ||
          !readEnvironmentScope(source, AuthTerminalReadScope)
        ? "permission"
        : {
            cwd: project.workspaceRoot,
            os: config.platform.os,
            serverVersion: config.serverVersion,
          };
  void runAtomCommand(appAtomRegistry, boatEnvironment.sendProjectFiles, {
    starter,
    source,
    threadId,
    machine,
  });
}

/** How long a send waits for a read of the checkout. */
const SETTLE_MS = 2_000;

/** What a send goes by. A merge can have ended without a sign of it, so one is read again. */
export async function settleLocalWork(
  cloud: CloudDraft,
  baseRef: string | null,
): Promise<BoatLocalWork | null> {
  if (!takesLocalWork(cloud)) return null;
  const source = cloud.source.environmentId;
  if (source !== cloud.starterId) {
    const cwd = readProject(cloud.source)?.workspaceRoot;
    if (!cwd || readEnvironment(source)?.connection.phase !== "connected") return null;
    const result = appAtomRegistry.get(projectStatus(source, cwd));
    return AsyncResult.isSuccess(result) ? projectLocalWork(result.value, baseRef, cwd) : null;
  }
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(cloud.source.environmentId));
  if (!servesBoat(config)) return null;
  const query = localWorkQuery(cloud, baseRef);
  const read = () => {
    const result = appAtomRegistry.get(query);
    return AsyncResult.isSuccess(result) ? result.value : null;
  };
  const before = read();
  if (before !== null && keepsChangesHere(before) && !appAtomRegistry.get(query).waiting) {
    appAtomRegistry.refresh(query);
  }
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: query,
    predicate: ({ waiting }) => !waiting,
    timeoutMs: SETTLE_MS,
  });
  return read();
}

/**
 * Whether a draft without a base starts from what is checked out, as it would on the user's machine.
 * From the default branch, the changes in that checkout would stay behind.
 */
export const startsFromCheckout = (draft: DraftSessionState | null) =>
  draft?.cloud !== undefined && draft.envMode === "local";
