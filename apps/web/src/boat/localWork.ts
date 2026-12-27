import type { CloudDraft } from "@t3tools/client-runtime/boat/cloud-draft";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";

export const servesLocalWork = (config: ServerConfig | null) =>
  config?.environment.capabilities.boatLocalWork === true;

/** Also true for a machine that has not said it yet, because leaving local work out would go unnoticed. */
export function takesLocalWork(hostId: EnvironmentId): boolean {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(hostId));
  return config === null || servesLocalWork(config);
}

export const localWorkQuery = ({ host }: CloudDraft, baseRef: string | null) =>
  boatEnvironment.localWork({
    environmentId: host.environmentId,
    input: { projectId: host.projectId, baseRef },
  });

/** Whether the last read found merge conflicts, which is when the composer says that changes stay. */
export function hasConflicts(cloud: CloudDraft, baseRef: string | null): boolean {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(cloud.host.environmentId));
  if (!servesLocalWork(config)) return false;
  const result = appAtomRegistry.get(localWorkQuery(cloud, baseRef));
  return (AsyncResult.getOrElse(result, () => null)?.conflictedFiles ?? 0) > 0;
}
