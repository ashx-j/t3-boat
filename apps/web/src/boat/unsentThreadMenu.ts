import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg, type M } from "gt-react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { isTakingBackAtom, takeBack } from "./takeBack";
import { threadSends } from "./threadSends";

/** What a thread offers whose first message is not on its VM yet. Null for any other thread. */
export function readUnsentThreadMenu({ environmentId, threadId }: ScopedThreadRef, m: M) {
  const entry = appAtomRegistry.get(threadSends.sendAtom(environmentId));
  if (entry?.send.threadId !== threadId || entry.send.state.phase === "sent") return null;
  const items: ReadonlyArray<ContextMenuItem<"take-back">> = [
    {
      id: "take-back",
      label: m(msg("Edit message")),
      disabled: appAtomRegistry.get(isTakingBackAtom(environmentId)),
    },
  ];
  return { items, run: async () => takeBack(entry) };
}
