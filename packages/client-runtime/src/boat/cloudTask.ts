import { DELEGATE_START_FAILED } from "@t3tools/contracts/boat/delegate";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import { remoteChildHasThread } from "../state/threadSubagents.ts";

const decodeReason = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

/** The cause of a failed start, without the words around it that are for an agent. */
function startFailure(result: string | null | undefined): string | null {
  const text = result?.trim();
  if (!text) return null;
  if (!text.startsWith(DELEGATE_START_FAILED)) return text;
  const quoted = text.slice(DELEGATE_START_FAILED.length).replace(/\.$/, "");
  return Option.getOrElse(decodeReason(quoted), () => quoted);
}

export interface CloudTaskThread {
  /** Cloud does not run the task yet. */
  readonly isStarting: boolean;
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
    /** Whether this client lists the thread, from its VM, from the starter or from a copy. */
    readonly isListed: boolean;
    /** Whether neither the VM nor a copy of the thread exists any more. */
    readonly isGone: boolean;
  },
  resolve: M = mSource,
): CloudTaskThread {
  const { isGone, isListed, remoteChild, result, status } = task;
  const hasThread = remoteChildHasThread(remoteChild);
  const isStarting = !hasThread && isOrchestrationV2WorkActive(status);
  if (isListed || (hasThread && !isGone)) return { isStarting, closedNote: null, failure: null };
  if (hasThread) {
    return {
      isStarting,
      closedNote: resolve(msg("Its cloud machine and its thread are gone.")),
      failure: null,
    };
  }
  return {
    isStarting,
    closedNote: isStarting
      ? resolve(msg("You can open it once Cloud has started."))
      : status === "failed"
        ? resolve(msg("Ask the agent here to try again."))
        : resolve(msg("It has no thread to open.")),
    failure: status === "failed" ? startFailure(result) : null,
  };
}
