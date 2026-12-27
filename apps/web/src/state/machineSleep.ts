import { createMachineSleepAtoms } from "@t3tools/client-runtime/state/machine-sleep";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";

export const machineSleep = createMachineSleepAtoms(connectionAtomRuntime);

/** Waits for a machine that sleeps before anything goes to it. Null once it can, or the failure. */
export async function awaitSleepingMachine(environmentId: EnvironmentId) {
  const connection = appAtomRegistry.get(environmentPresentations.connectionAtom(environmentId));
  if (connection?.sleep === undefined || connection.phase === "connected") return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    machineSleep.awaitConnection,
    environmentId,
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Failure" ? result : null;
}
