import { useAtomValue } from "@effect/atom-react";
import { describeCloudProject } from "@t3tools/client-runtime/boat/cloud-draft";
import { cloudTaskThread } from "@t3tools/client-runtime/boat/cloud-task";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { remoteChildHasThread } from "@t3tools/client-runtime/state/thread-subagents";
import type { EnvironmentId, NodeId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages } from "gt-react";

import { threadRelationshipStatusLabel } from "../components/chat/ThreadRelationshipIcon";
import { useMachineSleepLabel } from "../components/machineSleep";
import { useQuietThreadShellSelector, useReopenedRemoteTasks } from "../state/entities";
import { useEnvironmentLabel } from "../state/environments";
import { environmentProjects } from "../state/projects";
import { textDirection } from "../textDirection";
import { createStartupAtom } from "./startups";
import { awaitsSendAtom, cloudOfHostAtom, threadSends } from "./threadSends";

const NOT_GONE_ATOM = Atom.make(false);

/** Whether the machine that started this VM answers, and knows neither the VM nor a copy of its thread. */
const isVmGoneAtom = Atom.family((starterId: EnvironmentId) =>
  Atom.family((vmId: EnvironmentId) =>
    Atom.make(
      (get) =>
        !get(threadSends.catalogValueAtom).entries.has(vmId) &&
        get(cloudOfHostAtom(starterId)) !== null &&
        !get(awaitsSendAtom(vmId)),
    ),
  ),
);

const delegateAtom = Atom.family((starterId: EnvironmentId) =>
  Atom.family((vmId: EnvironmentId) =>
    Atom.make(
      (get) =>
        get(cloudOfHostAtom(starterId))?.delegates?.find(
          ({ environmentId }) => environmentId === vmId,
        ) ?? null,
    ),
  ),
);

const delegateStartupAtom = Atom.family((starterId: EnvironmentId) =>
  Atom.family((vmId: EnvironmentId) =>
    createStartupAtom((get) => {
      const send = get(delegateAtom(starterId)(vmId));
      return send && { vmId, entry: { hostId: starterId, send } };
    }),
  ),
);

const NOTHING_ATOM = Atom.make(null);

type Shell = Parameters<Parameters<typeof useQuietThreadShellSelector>[1]>[0];
const isShell = (shell: Shell) => shell !== null;
const requestOf = (shell: Shell) =>
  shell?.hasPendingApprovals ? "approval" : shell?.hasPendingUserInput ? "user_input" : null;

/** What the row of a delegated task says about its cloud VM. Null for a task that runs elsewhere. */
export function useCloudTask(
  parentRef: ScopedThreadRef,
  task: {
    readonly id: NodeId;
    readonly remoteChild: OrchestrationV2RemoteTaskChild | undefined;
    readonly status: OrchestrationV2Subagent["status"];
    readonly result: string | null | undefined;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const starterId = parentRef.environmentId;
  const remoteChild = task.remoteChild?.cloud ? task.remoteChild : undefined;
  const childRef = remoteChild
    ? scopeThreadRef(remoteChild.environmentId, remoteChild.threadId)
    : null;
  const isListed = useQuietThreadShellSelector(childRef, isShell);
  const request = useQuietThreadShellSelector(childRef, requestOf);
  const reopened = useReopenedRemoteTasks(remoteChild ? parentRef : null);
  const isGone = useAtomValue(
    remoteChild ? isVmGoneAtom(starterId)(remoteChild.environmentId) : NOT_GONE_ATOM,
  );
  const waiting = remoteChild && !remoteChildHasThread(remoteChild) ? remoteChild : undefined;
  const send = useAtomValue(
    waiting ? delegateAtom(starterId)(waiting.environmentId) : NOTHING_ATOM,
  );
  const startup = useAtomValue(
    waiting ? delegateStartupAtom(starterId)(waiting.environmentId) : NOTHING_ATOM,
  );
  const project = useAtomValue(
    send
      ? environmentProjects.projectAtom(scopeProjectRef(starterId, send.projectId))
      : NOTHING_ATOM,
  );
  const starter = useEnvironmentLabel(starterId) ?? m(msg("your machine"));
  const sleepLabel = useMachineSleepLabel(remoteChild?.environmentId ?? null);
  if (!remoteChild) return null;
  const described = project && describeCloudProject(project);
  const { closedNote, failure, isStarting, step } = cloudTaskThread(
    {
      remoteChild,
      status: task.status,
      result: task.result,
      startup,
      starter,
      repositoryUrl: described?.source === "github" ? described.repositoryUrl : null,
      isListed,
      isGone,
    },
    m,
  );
  const isActive = isOrchestrationV2WorkActive(task.status);
  // Follow-ups share the thread, so its request is not about a task that is over.
  const attention =
    request === null || !(isActive || reopened.has(task.id))
      ? null
      : request === "approval"
        ? gt`Needs approval`
        : gt`Needs input`;
  const isHeldUp = !isStarting && sleepLabel !== null && isActive;
  return {
    attention,
    /** Whether the task is open but its VM does nothing for it now. */
    isHeldUp,
    /** Replaces the word for the task's status and its running time. */
    stateLabel: isStarting
      ? threadRelationshipStatusLabel("starting", m)
      : isHeldUp
        ? sleepLabel
        : null,
    step,
    closedNote,
    failure,
  };
}

/** The tooltip of a task whose thread cannot be opened. */
export function CloudTaskNote({
  title,
  task: { closedNote, failure, step },
}: {
  readonly title: string;
  readonly task: NonNullable<ReturnType<typeof useCloudTask>>;
}) {
  const detail = failure ?? step;
  return (
    <span className="block max-w-80 whitespace-normal wrap-break-word">
      <span className="block font-medium" dir={textDirection(title)}>
        {title}
      </span>
      {detail ? (
        <span className="block" dir="auto">
          {detail}
        </span>
      ) : null}
      <span className="block text-muted-foreground">{closedNote}</span>
    </span>
  );
}
