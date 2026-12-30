import { useAtomValue } from "@effect/atom-react";
import { describeCloudProject } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  githubRemote,
  keepsChangesHere,
  projectLocalWork,
  uncommittedFiles,
} from "@t3tools/client-runtime/boat/local-work";
import {
  cloudMoveModel,
  isMovingToCloud,
  selectMoveHost,
} from "@t3tools/client-runtime/boat/thread-move";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useNavigate } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CloudIcon } from "lucide-react";
import { useState } from "react";

import {
  ComposerBannerStack,
  type ComposerBannerStackItem,
} from "../components/chat/ComposerBannerStack";
import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { Switch } from "../components/ui/switch";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { formatBytes } from "../lib/formatBytes";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { boatEnvironment } from "../state/boat";
import { useProject, useThreadShell } from "../state/entities";
import { useEnvironmentConnectedWithConfig } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScopeDenied } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  ChangedFiles,
  ChangesTitle,
  CommitsTitle,
  LeftBehind,
  Section,
  UnfinishedMerge,
} from "./CloudLocalWork";
import {
  isStartingMoveAtom,
  offersCloud,
  remindWhenReady,
  startCloudMove,
  threadMoves,
} from "./cloudMoveActions";
import { useHostSetup } from "./CloudSetup";
import { projectStatus } from "./localWork";
import { cloudHostsAtom } from "./pickCloud";
import { useSendProgress } from "./useCloudSend";

/** What the thread's own folder has that GitHub lacks. */
function useThreadWork(thread: EnvironmentThreadShell | null, project: EnvironmentProject | null) {
  const environmentId = thread?.environmentId ?? null;
  const isConnected = useEnvironmentConnectedWithConfig(environmentId);
  const isDenied = useEnvironmentScopeDenied(environmentId, AuthFilesystemReadScope);
  const capabilities = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities,
  );
  const scratch = project?.isScratch === true;
  const cwd = scratch ? undefined : (thread?.worktreePath ?? project?.workspaceRoot);
  const folder =
    environmentId !== null && cwd !== undefined && isConnected && !isDenied
      ? { environmentId, cwd }
      : null;
  const status = useEnvironmentQuery(folder && projectStatus(folder.environmentId, folder.cwd));
  const branch = status.data?.refName ?? null;
  const refs = useEnvironmentQuery(
    folder && branch
      ? vcsEnvironment.listRefs({
          environmentId: folder.environmentId,
          input: { cwd: folder.cwd, includeMatchingRemoteRefs: true, query: branch },
        })
      : null,
  );
  const counted = useEnvironmentQuery(
    scratch && thread && isConnected && !isDenied && capabilities?.boatFolderMoves
      ? boatEnvironment.localWork({
          environmentId: thread.environmentId,
          input: { projectId: thread.projectId, threadId: thread.id, baseRef: null },
        })
      : folder && project && capabilities?.boat && (branch || capabilities.boatFileProjects)
        ? boatEnvironment.localWork({
            environmentId: folder.environmentId,
            input: { projectId: project.id, baseRef: branch },
          })
        : null,
  );
  const remote = githubRemote(project?.repositoryIdentity);
  const listed = projectLocalWork(
    status.data,
    null,
    cwd ?? "",
    refs.data,
    remote,
    !!project && describeCloudProject(project).source === "files",
  );
  const work = counted.data ?? listed;
  return {
    work,
    /** Null when only the starter or the script finds out. */
    commits: counted.data?.commits ?? null,
    isRepo: status.data?.isRepo,
  };
}

/** Cloud as a place that a started thread can move to. Null for a thread that cannot go there. */
export function useCloudMove(threadRef: ScopedThreadRef, close: () => void) {
  const gt = useGT();
  const m = useMessages();
  const thread = useThreadShell(threadRef);
  const { environmentId } = threadRef;
  const project = useProject(thread && { environmentId, projectId: thread.projectId });
  const source = project && describeCloudProject(project).source;
  const { host, step } = useAtomValue(cloudHostsAtom, (hostsFor) =>
    selectMoveHost(
      thread ? hostsFor(thread) : [],
      environmentId,
      project?.isScratch,
      source === "files",
    ),
  );
  const navigate = useNavigate();
  const remind = () => {
    if (thread)
      remindWhenReady(thread, () =>
        navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }),
      );
  };
  const setup = useHostSetup(host, step, () => {
    remind();
    close();
  });
  const { commits, work, isRepo } = useThreadWork(thread, project);
  const agent = useAtomValue(environmentPresentations.providersByEnvironmentAtom, (providers) =>
    providers
      .get(environmentId)
      ?.find(({ instanceId }) => instanceId === thread?.modelSelection.instanceId),
  );
  const [takesChanges, setTakesChanges] = useState(true);
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const hasOtherMove = useAtomValue(threadMoves.uncertainAtom(scopedThreadKey(threadRef)));
  if (thread === null || project === null || !offersCloud(thread)) return null;

  const scratch = source === "empty";
  const count = work?.folder?.files;
  const folder =
    scratch || (source === "files" && (work?.folder || work?.unborn || (!work && !isRepo)));
  const isIdle = threadCanMoveNow(thread);
  const own = host && cloudMoveModel(host.agents, thread.modelSelection, agent?.driver ?? null);
  const { model } = thread.modelSelection;
  const modelName = agent?.models.find(({ slug }) => slug === model)?.name ?? model;
  const selection = own ?? picked ?? host?.model ?? null;
  const staysHere = work !== null && keepsChangesHere(work);
  const includeUncommitted = !!folder || (takesChanges && !staysHere);

  const move = async () => {
    if (!host || !selection) return;
    const starterId = host.environmentId;
    const error = await startCloudMove({
      thread,
      starterId,
      includeUncommitted,
      modelSelection: selection,
    });
    if (error === null) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not move the thread to Cloud")),
        description: thrownErrorMessage(error, m) ?? undefined,
      }),
    );
  };

  const panel = setup ? (
    <ComposerBannerStack items={[setup.item]} detached />
  ) : (
    <div className="flex flex-col gap-4 text-sm">
      {isIdle ? null : (
        <p className="text-warning-foreground">
          {gt`This thread is working. Stop it or wait until it is done.`}
        </p>
      )}
      {hasOtherMove ? (
        <p className="text-warning-foreground">
          {gt`The move you cancelled may still start this thread in Cloud. Then there would be 2.`}
        </p>
      ) : null}
      {own === null && host && selection ? (
        <Section title={gt`Model`}>
          <p>{gt`${{ model: modelName }} is not available in Cloud`}</p>
          <ProviderModelPicker
            triggerClassName="self-start border-input bg-background text-foreground dark:bg-input/32"
            environmentId={host.environmentId}
            activeInstanceId={selection.instanceId}
            model={selection.model}
            lockedProvider={null}
            instanceEntries={deriveProviderInstanceEntries(host.agents)}
            modelOptionsByInstance={
              new Map(host.agents.map(({ instanceId, models }) => [instanceId, models]))
            }
            onInstanceModelChange={(instanceId, model) => setPicked({ instanceId, model })}
          />
        </Section>
      ) : null}
      <Section title={gt`Goes to Cloud`}>
        <p>{gt`The conversation`}</p>
        {folder ? (
          <p>
            {gt`Files in this thread’s folder`}
            {count !== undefined && work?.folder
              ? ` · ${m(msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`)} · ${formatBytes(work.folder.bytes)}`
              : null}
          </p>
        ) : source === "files" ? (
          <p>{gt`All commits on this branch`}</p>
        ) : commits === null || work === null ? (
          <p>{gt`Unpushed commits`}</p>
        ) : commits > 0 ? (
          <CommitsTitle work={work} />
        ) : null}
        {!folder && (work === null || uncommittedFiles(work) > 0) ? (
          <div className="flex flex-col gap-1">
            <label className="flex items-center justify-between gap-3">
              {work === null ? gt`Uncommitted changes` : <ChangesTitle work={work} />}
              <Switch
                size="sm"
                checked={includeUncommitted}
                disabled={staysHere}
                onCheckedChange={setTakesChanges}
              />
            </label>
            {work === null ? null : staysHere ? (
              <UnfinishedMerge work={work} />
            ) : includeUncommitted ? (
              <ChangedFiles work={work} />
            ) : (
              <p className="text-muted-foreground text-xs">{gt`Stays on your machine.`}</p>
            )}
          </div>
        ) : null}
      </Section>
      <LeftBehind work={work} title={gt`Stays on your machine`}>
        <p>{gt`Attachments, tool outputs and subagent reports`}</p>
        <p>
          {scratch
            ? gt`Git history including unpushed commits, ignored files, node_modules, known credential files and .env files`
            : folder && !work?.unborn
              ? gt`Ignored files, node_modules, known credential files and .env files`
              : gt`Ignored files and uncommitted changes to .env files`}
        </p>
      </LeftBehind>
    </div>
  );
  return {
    label: gt`Cloud`,
    description: gt`The thread continues in Cloud. This one settles once Cloud has everything, and a new message brings it back.`,
    moveLabel: gt`Move to Cloud`,
    panel,
    /** Null while something is missing. */
    move: setup === null && isIdle && selection !== null ? move : null,
    onClose: () => {
      if (step === "building") remind();
    },
  };
}

/** Where the thread went or is going, for the page of the original. */
export function useCloudMoveBanner(threadRef: ScopedThreadRef): ComposerBannerStackItem | null {
  const gt = useGT();
  const navigate = useNavigate();
  const threadKey = scopedThreadKey(threadRef);
  const move = useAtomValue(threadMoves.moveAtom(threadKey));
  const wentOn = useAtomValue(
    threadMoves.wentOnAtom,
    (moves) => move !== null && moves.has(move.original.handoffId),
  );
  const isStarting = useAtomValue(isStartingMoveAtom(threadKey));
  const isUnderWay = isMovingToCloud(move);
  const progress = useSendProgress(
    isUnderWay && move?.send ? { hostId: move.hostId, send: move.send } : null,
  );
  if (isStarting && !isUnderWay) {
    return {
      id: "cloud-move",
      variant: "info",
      icon: <Spinner size="xs" aria-hidden />,
      title: gt`Moving to Cloud`,
    };
  }
  if (move === null) return null;
  const open = (
    <Button
      size="xs"
      variant="ghost"
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(move.environmentId, move.threadId)),
        })
      }
    >
      {gt`Open in Cloud`}
      <ArrowUpRightIcon />
    </Button>
  );
  if (progress) return { ...progress.item, id: "cloud-move" };
  return {
    id: "cloud-move",
    variant: "info",
    icon: <CloudIcon />,
    title: wentOn
      ? gt`This thread continues here and in Cloud`
      : gt`This thread continues in Cloud`,
    actions: open,
  };
}
