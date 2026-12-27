import { useAtomValue } from "@effect/atom-react";
import {
  hasLosses,
  lossesOfCopy,
  lossesOfVm,
  NO_LOSSES,
  otherLossTexts,
  type ThreadLosses as Losses,
  workLossText,
} from "@t3tools/client-runtime/boat/thread-delete";
import {
  hasAllWork,
  ignoredFilesText,
  threadWorkAction,
} from "@t3tools/client-runtime/boat/thread-work";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";

import { Spinner } from "../components/ui/spinner";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { BranchButton, useBranch } from "./ThreadWorkLine";
import { arrivedThreadsAtom, isConnectedAtom, isMachineGoneAtom, threadSends } from "./threadSends";

/** Git on the VM can need 15 seconds for a large checkout. */
const READ_TIMEOUT_MS = 20_000;

/** The threads of a VM that the user has in a list, without subagents and side chats. */
export const listedThreads = (environmentId: EnvironmentId) =>
  (appAtomRegistry.get(sentThreads.snapshotAtom(environmentId))?.threads ?? []).filter(
    ({ lineage }) => isListedThreadLineage(lineage),
  );

/** What only the thread's VM has. Null while the VM still looks. */
const lossesAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): Losses | null => {
    if (ref === null) return NO_LOSSES;
    const { environmentId, threadId } = ref;
    const send = get(threadSends.sendAtom(environmentId))?.send;
    if (
      send !== undefined &&
      send.state.phase !== "sent" &&
      !get(arrivedThreadsAtom).includes(threadId)
    ) {
      return NO_LOSSES;
    }
    const others = listedThreads(environmentId).filter(({ id }) => id !== threadId).length;
    if (!get(isConnectedAtom(environmentId))) {
      return lossesOfCopy(get(threadSends.copyAtom(environmentId))?.copy ?? null, others);
    }
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.boatThreadDelete !== true) {
      return lossesOfVm(null, others);
    }
    const answer = get(boatEnvironment.threadLosses({ environmentId, input: { threadId } }));
    return AsyncResult.isInitial(answer) || answer.waiting
      ? null
      : lossesOfVm(
          AsyncResult.getOrElse(answer, () => null),
          others,
        );
  });
});

/** Whether the user has to hear of something before the thread goes. */
export async function readHasLosses(threadRef: ScopedThreadRef) {
  const atom = lossesAtom(scopedThreadKey(threadRef));
  const release = appAtomRegistry.mount(atom);
  try {
    await waitForAtomValue({
      registry: appAtomRegistry,
      atom,
      predicate: (losses) => losses !== null,
      timeoutMs: READ_TIMEOUT_MS,
    });
    const losses = appAtomRegistry.get(atom);
    return losses === null || hasLosses(losses);
  } finally {
    release();
  }
}

/** What goes with a cloud thread and exists nowhere else, for the question before a delete. */
export function ThreadLosses({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const losses = useAtomValue(lossesAtom(scopedThreadKey(threadRef)));
  const isConnected = useAtomValue(isConnectedAtom(environmentId));
  const isGone = useAtomValue(isMachineGoneAtom(environmentId));
  const copy = useAtomValue(threadSends.copyAtom(environmentId), (copied) => copied?.copy ?? null);
  const branch = useBranch(copy);
  if (losses === null) {
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground text-sm">
        <Spinner className="size-3.5" />
        <T>Looking for work that is only on the cloud machine</T>
      </p>
    );
  }
  const { isUncertain, work } = losses;
  const amount = workLossText(losses, m);
  const others = otherLossTexts(losses, m);
  const ignored = work && ignoredFilesText(work, m);
  const branchCopy =
    amount !== null && !isConnected && copy !== null && threadWorkAction(copy) === "branch"
      ? copy
      : null;
  const savedIn = branchCopy && branch && hasAllWork(branch, branchCopy) ? branch.branch : null;
  if (amount === null && others.length === 0 && !isUncertain && ignored === null) return null;
  const heading = (
    <h3 className="font-medium text-muted-foreground text-xs">
      {isGone ? <T>Not on GitHub</T> : <T>Only on the cloud machine, as of its last Git fetch</T>}
    </h3>
  );
  return (
    <section className="flex flex-col gap-1.5 text-sm">
      {amount !== null && savedIn === null ? heading : null}
      {amount === null ? null : (
        <div className="flex items-center gap-2">
          <span className="min-w-0 truncate">
            {savedIn === null ? amount : gt`In your branch ${{ branch: savedIn }}`}
          </span>
          {branchCopy?.work ? (
            <BranchButton copy={branchCopy} work={branchCopy.work} isOutlined />
          ) : null}
        </div>
      )}
      {others.length > 0 ? (
        <>
          {amount === null || savedIn !== null ? heading : null}
          <ul className="flex flex-col gap-1">
            {others.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </>
      ) : null}
      {amount !== null && isConnected ? (
        <p className="text-muted-foreground text-xs">
          <T>T3 Code can make a branch of the commits and changes once the cloud machine sleeps.</T>
        </p>
      ) : null}
      {isUncertain ? (
        <p className="text-warning-foreground">
          {amount !== null || others.length > 0 ? (
            <T>T3 Code cannot tell what else is only there.</T>
          ) : (
            <T>T3 Code cannot tell what is only on the cloud machine.</T>
          )}
        </p>
      ) : null}
      {ignored ? (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">{ignored}</p>
      ) : null}
    </section>
  );
}
