import { takesLocalWork, type CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import { projectMachine } from "@t3tools/client-runtime/boat/machine-transfer";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  keepsChangesHere,
  githubRemote,
  type ProjectWork,
} from "@t3tools/client-runtime/boat/local-work";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { DraftSessionState } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment, servesBoat } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { readProject } from "../state/entities";
import { readEnvironment } from "../state/environments";
import { environmentSession } from "../state/session";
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
  recoverTryId?: string,
) {
  const project = readProject({ environmentId: source, projectId });
  const host = readEnvironment(source);
  const session = appAtomRegistry.get(environmentSession.sessionStateAtom(source));
  const machine = projectMachine(
    project,
    host?.connection.phase === "connected" ? host.serverConfig?.environment : undefined,
    AsyncResult.isSuccess(session) ? session.value : null,
  );
  void runAtomCommand(appAtomRegistry, boatEnvironment.sendProjectFiles, {
    starter,
    source,
    threadId,
    machine,
    ...(recoverTryId && { recoverTryId }),
  });
}

/** How long a send waits for a read of the checkout. */
const SETTLE_MS = 2_000;

/** What a send goes by. A merge can have ended without a sign of it, so one is read again. */
export async function settleLocalWork(
  cloud: CloudDraft,
  baseRef: string | null,
): Promise<ProjectWork | null> {
  if (!takesLocalWork(cloud)) return null;
  const source = cloud.source.environmentId;
  if (source !== cloud.starterId) {
    const project = readProject(cloud.source);
    const cwd = project?.workspaceRoot;
    if (!cwd || readEnvironment(source)?.connection.phase !== "connected") return null;
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.refreshProjectWork,
      { source, cwd, base: baseRef, remote: githubRemote(project.repositoryIdentity) },
      { reportFailure: false, reportDefect: false },
    );
    return result._tag === "Success" ? result.value : null;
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
