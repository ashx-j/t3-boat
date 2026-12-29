import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import * as Effect from "effect/Effect";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { request, subscribe } from "../rpc/client.ts";
import { runEnvironmentCommand, runEnvironmentRpcCommand } from "../state/runtime.ts";
import { type MachineTransfer, runTransferTerminal } from "./transferTerminal.ts";

/** @public */
export const runMachineTransfer = (environmentId: EnvironmentId, input: MachineTransfer) =>
  runEnvironmentCommand(
    environmentId,
    runTransferTerminal(
      {
        open: (args) => request(WS_METHODS.terminalOpen, args),
        write: (args) => request(WS_METHODS.terminalWrite, args),
        close: (args) => request(WS_METHODS.terminalClose, args),
        attach: (args) => subscribe(WS_METHODS.terminalAttach, args),
      },
      input,
    ),
  );

type ProjectMachine = Pick<
  Extract<MachineTransfer, { cwd: string }>,
  "cwd" | "os" | "serverVersion"
>;

export const sendProjectFiles = Effect.fn("Boat.sendProjectFiles")(function* (input: {
  readonly starter: EnvironmentId;
  readonly source: EnvironmentId;
  readonly threadId: ThreadId;
  readonly machine: ProjectMachine | "disconnected" | "permission";
}) {
  const { starter, source, threadId, machine } = input;
  // A retry first checks the previous VM copy, even when the project machine is offline.
  const ticket = yield* runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.readTransfer, {
    threadId,
    claim: true,
  });
  if (!ticket) return;
  const { tryId, url, token, baseRef, includeUncommitted } = ticket;
  const fail = (problem: string) =>
    runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.failTransfer, { threadId, tryId, problem });
  if (typeof machine === "string") return yield* fail(machine);
  const result = yield* runMachineTransfer(source, {
    ...machine,
    threadId,
    tryId,
    action: {
      mode: "send",
      url,
      token,
      base: baseRef ?? null,
      includeUncommitted: includeUncommitted === true,
    },
  }).pipe(Effect.orElseSucceed(() => ({ status: "disconnected" }) as const));
  if (result.status === "await-answer") return;
  // The VM has the authoritative refusal, including both byte counts.
  if (result.status === "refused" && result.reason !== "no-space") return;
  yield* fail(result.status === "refused" ? result.reason : result.status);
});
