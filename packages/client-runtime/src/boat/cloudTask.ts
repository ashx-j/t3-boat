import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { mSource, msg, type M } from "gt-i18n";

import { remoteChildHasThread } from "../state/threadSubagents.ts";
import { type CloudStartup, cloudStepText } from "./startup.ts";
import { threadSendFailureText } from "./threadSends.ts";

export interface CloudTaskThread {
  /** Cloud does not run the task yet. */
  readonly isStarting: boolean;
  /** What the startup does now. */
  readonly step: string | null;
  /** Null when the thread can be opened, else why it cannot and what the user can do. */
  readonly closedNote: string | null;
  /** Why the task never ran. */
  readonly failure: string | null;
}

/** What is known of the thread of a delegated task on a cloud VM. */
export function cloudTaskThread(
  task: {
    readonly remoteChild: OrchestrationV2RemoteTaskChild;
    readonly status: OrchestrationV2Subagent["status"];
    readonly result: string | null | undefined;
    /** Null once the VM has the thread, and when the starter does not say. */
    readonly startup: CloudStartup | null;
    /** The machine that starts the VM and sends the files. */
    readonly starter: string;
    readonly repositoryUrl: string | null;
    /** Whether this client lists the thread, from its VM, from the starter or from a copy. */
    readonly isListed: boolean;
    /** Whether neither the VM nor a copy of the thread exists any more. */
    readonly isGone: boolean;
  },
  resolve: M = mSource,
): CloudTaskThread {
  const { isGone, isListed, remoteChild, repositoryUrl, result, starter, startup, status } = task;
  const hasThread = remoteChildHasThread(remoteChild);
  const isStarting = !hasThread && isOrchestrationV2WorkActive(status);
  const open = { isStarting, step: null, closedNote: null, failure: null };
  if (isListed || (hasThread && !isGone)) return open;
  if (hasThread) {
    return { ...open, closedNote: resolve(msg("Its cloud machine and its thread are gone.")) };
  }
  if (isStarting) {
    const step = startup?.steps.find(({ status }) => status === "running");
    return {
      ...open,
      step:
        startup && step
          ? cloudStepText(
              startup,
              step,
              { filesFrom: starter, isAway: false, repositoryUrl },
              resolve,
            ).label
          : null,
      closedNote: resolve(msg("You can open it once Cloud has started.")),
    };
  }
  if (status !== "failed") {
    return { ...open, closedNote: resolve(msg("It has no thread to open.")) };
  }
  return {
    ...open,
    closedNote: resolve(msg("Ask the agent here to try again.")),
    failure:
      startup?.state?.phase === "failed"
        ? threadSendFailureText(startup.state.failure, resolve, {
            starter,
            machine: starter,
            isTask: true,
            repositoryUrl: startup.repositoryUrl ?? repositoryUrl ?? undefined,
          })
        : result?.trim() || null,
  };
}
