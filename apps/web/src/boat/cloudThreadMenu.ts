import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg, type M } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import type { useThreadActions } from "../hooks/useThreadActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { isTakingBackAtom, takeBack } from "./takeBack";
import { isThreadGone, readUnsentSend } from "./threadSends";

type CloudMenuId = "take-back" | "mark-unread" | "delete";

/**
 * What a thread offers whose first message is not on its VM yet, or whose VM is gone or has lost it. Null for any
 * other thread.
 */
export function readCloudThreadMenu(
  threadRef: ScopedThreadRef,
  m: M,
  actions: Pick<ReturnType<typeof useThreadActions>, "confirmAndDeleteThread" | "markThreadUnread">,
): {
  readonly items: ReadonlyArray<ContextMenuItem<CloudMenuId>>;
  readonly run: (action: string) => Promise<void>;
} | null {
  const { environmentId, threadId } = threadRef;
  const entry = readUnsentSend(environmentId);
  if (entry?.send.threadId === threadId) {
    return {
      items: [
        {
          id: "take-back",
          label: m(msg("Edit message")),
          disabled: appAtomRegistry.get(isTakingBackAtom(environmentId)),
        },
      ],
      run: async () => takeBack(entry),
    };
  }
  if (!isThreadGone(threadRef)) return null;
  const thread = readThreadShell(threadRef);
  // Where the VM's own record of the last visit counts, nobody can change it anymore.
  const canMarkUnread =
    thread !== null && thread.lastVisitedAt === undefined && thread.latestRun?.completedAt != null;
  return {
    items: [
      ...(canMarkUnread
        ? [{ id: "mark-unread" as const, label: m(msg("Mark unread")), icon: "mail-open" }]
        : []),
      {
        id: "delete",
        label: m(msg({ context: "verb, delete the thread" })`Delete`),
        destructive: true,
        icon: "trash",
      },
    ],
    run: async (action) => {
      if (action === "mark-unread") return actions.markThreadUnread(threadRef);
      const result = await actions.confirmAndDeleteThread(threadRef);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to delete thread")),
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
        }),
      );
    },
  };
}
