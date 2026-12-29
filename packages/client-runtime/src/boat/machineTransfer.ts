import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { request, subscribe } from "../rpc/client.ts";
import { runEnvironmentCommand } from "../state/runtime.ts";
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
