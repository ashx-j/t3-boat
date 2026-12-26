import { createBoatEnvironmentAtoms } from "@t3tools/client-runtime/state/boat";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const boatEnvironment = createBoatEnvironmentAtoms(connectionAtomRuntime);

export function refreshBoatAccount(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(boatEnvironment.account({ environmentId, input: {} }));
}
