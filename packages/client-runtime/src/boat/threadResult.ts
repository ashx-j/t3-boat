import { BoatThreadBranchError } from "@t3tools/contracts/boat/threadBranch";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { branchResult } from "@t3tools/shared/boat/transfer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { runEnvironmentRpcCommand } from "../state/runtime.ts";
import { runMachineTransfer } from "./machineTransfer.ts";
import type { ThreadWorkSource, ThreadWorkTarget } from "./threadWork.ts";

const isBranchError = Schema.is(BoatThreadBranchError);

/** Fetches a thread's work from its VM into a new branch of `target`, and wakes the VM for that. */
export const getThreadWork = Effect.fn("Boat.getThreadWork")(function* (input: {
  readonly source: ThreadWorkSource;
  readonly target: ThreadWorkTarget;
  readonly machine: ExecutionEnvironmentDescriptor;
  readonly canUseTerminal: boolean;
}) {
  const { source, target, machine, canUseTerminal } = input;
  const { environmentId, threadId, repository, starterId } = source;
  const isStarter = target.hostId === starterId;
  if (!isStarter && !canUseTerminal)
    return yield* new BoatThreadBranchError({ failure: { reason: "terminal-denied" } });
  const { result, ...fetched } = yield* runEnvironmentRpcCommand(
    starterId,
    BOAT_WS_METHODS.getThreadWork,
    {
      environmentId,
      threadId,
      repository,
      mode: "branch",
      ...(isStarter && { destinationProjectId: target.project.id }),
    },
  );
  if ("branch" in result) return { ...fetched, ...result };
  const { tryId, name, url, token } = result;
  const answer = yield* runMachineTransfer(target.hostId, {
    threadId,
    tryId,
    cwd: target.project.workspaceRoot,
    os: machine.platform.os,
    serverVersion: machine.serverVersion,
    action: { mode: "branch", name, url, token },
  });
  const branch = branchResult(result, answer);
  if (isBranchError(branch)) return yield* branch;
  return { ...fetched, ...branch };
});
