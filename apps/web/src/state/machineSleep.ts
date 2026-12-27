import { useAtomValue } from "@effect/atom-react";
import { createMachineSleepAtoms } from "@t3tools/client-runtime/state/machine-sleep";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeDenied,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "./session";
import { canSendToMachine } from "./threadPermission";
import { waitForAtomValue } from "./waitForAtomValue";

const PERMISSION_TIMEOUT_MS = 6_000;

export const machineSleep = createMachineSleepAtoms(connectionAtomRuntime);

const connectionOf = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentPresentations.connectionAtom(environmentId));

/** See `readCanOperateThreads`. */
export function useCanOperateThreads(environmentId: EnvironmentId): boolean {
  const granted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const canWake = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => canSendToMachine(connection?.sleep),
  );
  return granted || (canWake && !denied);
}

/** Connects to the machine, which wakes it, and waits for what it lets this client do. */
export async function connectMachine(environmentId: EnvironmentId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    machineSleep.awaitConnection,
    environmentId,
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom: environmentSession.sessionStateAtom(environmentId),
      predicate: () =>
        readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
        readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope),
      timeoutMs: PERMISSION_TIMEOUT_MS,
    });
  }
  return result;
}

/**
 * Waits for a machine that sleeps before anything goes to it. Null once it is ready, or the
 * failure. Runs `onAwake` only if it had to wait.
 */
export async function awaitSleepingMachine(environmentId: EnvironmentId, onAwake?: () => void) {
  const connection = connectionOf(environmentId);
  if (
    connection?.sleep === undefined ||
    (connection.phase === "connected" &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
  ) {
    return null;
  }
  const result = await connectMachine(environmentId);
  if (result._tag === "Failure") return result;
  onAwake?.();
  return null;
}
