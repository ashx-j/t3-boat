import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ClientSettings } from "@t3tools/contracts/settings";

export type CloudCapacity = {
  preference: ClientSettings["cloudLoadPreference"];
  cpuCount: number;
};

export const CLOUD = Symbol("Cloud");

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment<Id extends string>(
  candidates: ReadonlyArray<{
    environmentId: Id;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
  }>,
  now: number,
  cloud?: CloudCapacity,
): Id | typeof CLOUD | null {
  let selected: Id | null = null;
  let bestScore = 0;
  let measured = 0;
  let unknown = false;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const { environmentId, resources, receivedAt, weight, alwaysOn } of candidates) {
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      unknown = true;
      continue;
    }
    measured++;
    if (resources.cpuUtilization >= 0.95) continue;
    const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
    if (memoryAvailable <= 0.05) continue;
    const score = weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  // A missing reading is never a reason to spend Cloud credits.
  if (cloud?.preference && !unknown) {
    if (cloud.preference === "fallback") {
      if (measured > 0 && selected === null) return CLOUD;
    } else if (cloud.preference * cloud.cpuCount > bestScore) {
      return CLOUD;
    }
  }
  return selected;
}
