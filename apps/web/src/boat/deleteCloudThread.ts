import { isThreadMachine } from "@t3tools/client-runtime/boat/thread-machines";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg } from "gt-react";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { hideDeletedThread } from "./threadSends";

const QUIET = { reportFailure: false, reportDefect: false };

/** The connected machines of the user that can keep copies of cloud threads. */
const readCopyHosts = () =>
  [...appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries].flatMap(([id, entry]) => {
    const connection = appAtomRegistry.get(environmentCatalog.stateAtom(id));
    const keepsCopies =
      entry.enabled &&
      !isThreadMachine(entry) &&
      AsyncResult.isSuccess(connection) &&
      connection.value.phase === "connected" &&
      appAtomRegistry.get(serverEnvironment.configValueAtom(id))?.environment.capabilities
        .boatThreadCopies === true &&
      appAtomRegistry.get(boatEnvironment.deleteThreadCopy.permissionAtom(id));
    return keepsCopies ? [id] : [];
  });

/**
 * Deletes what the user's machines keep of a cloud thread, and lets none of them collect it again.
 * A machine that is not connected keeps its copy, which this client no longer shows.
 */
export async function deleteThreadCopies({ environmentId, threadId }: ScopedThreadRef) {
  const hosts = readCopyHosts();
  const results = await Promise.all(
    hosts.map((hostId) =>
      runAtomCommand(
        appAtomRegistry,
        boatEnvironment.deleteThreadCopy,
        { environmentId: hostId, input: { environmentId, threadId } },
        QUIET,
      ),
    ),
  );
  const failure = results.find((result) => result._tag === "Failure");
  if (failure !== undefined) return failure;
  if (hosts.length === 0) {
    const m = await getMessages();
    return AsyncResult.failure(
      Cause.fail(new Error(m(msg("Connect to one of your machines first.")))),
    );
  }
  hideDeletedThread(threadId);
  return AsyncResult.success(undefined);
}

/** Forgets a VM that never comes back. */
export async function forgetThreadVm({ environmentId }: Pick<ScopedThreadRef, "environmentId">) {
  if (!appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.has(environmentId)) return;
  await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, QUIET);
}
