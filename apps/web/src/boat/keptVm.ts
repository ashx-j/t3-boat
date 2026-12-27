import { keptVmText } from "@t3tools/client-runtime/boat/thread-delete";
import { BOAT_SANDBOXES_URL } from "@t3tools/client-runtime/state/boat";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatDeleteThreadResult } from "@t3tools/contracts/boat";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** Says that Boat still has the VM of something that T3 Code deleted. */
export async function showKeptVm(result: BoatDeleteThreadResult) {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Its cloud machine is still in your Boat account")),
      description: keptVmText(result, m),
      timeout: 0,
      actionProps: {
        children: m(msg("Open Boat")),
        onClick: () => void readLocalApi()?.shell.openExternal(BOAT_SANDBOXES_URL),
      },
    }),
  );
}

/** Drops this client's sign-in to a VM, with what it saved of the VM. */
export async function removeVmConnection(environmentId: EnvironmentId) {
  if (!appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId)) return;
  await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, {
    reportFailure: false,
    reportDefect: false,
  });
}
