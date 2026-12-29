import { useAtomValue } from "@effect/atom-react";
import {
  canFetchWork,
  createShownWorkAtom,
  hasAllWork,
  ignoredFilesText,
  isVmUnreachable,
  leftOutText,
  liveThreadWork,
  namedLeftOut,
  olderWorkText,
  resultTargets,
  type ShownThreadWork,
  ThreadBranch,
  threadBranchErrorText,
  threadWorkAction,
  threadWorkAmount,
  type ThreadWorkSource,
  type ThreadWorkTarget,
  threadWorkTargets,
  workKey,
} from "@t3tools/client-runtime/boat/thread-work";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, FileIcon, GitBranchIcon } from "lucide-react";
import { useRef, useState } from "react";

import { ThreadStatusLine } from "../components/chat/ThreadStatusLine";
import { isWaking, wake } from "../components/machineSleep";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../components/ui/anchoredCopyToast";
import { Button, InlineButton } from "../components/ui/button";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Spinner } from "../components/ui/spinner";
import { useClientSettings } from "../hooks/useSettings";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { announce } from "../lib/announce";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { environmentSnapshotAtom } from "../state/shell";
import { openThreadCopyAtom } from "../state/threads";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { cloudStateAtom } from "./cloudState";
import {
  awaitsCopiesAtom,
  isConnectedAtom,
  isThreadGoneAtom,
  threadKeptByAtom,
  threadSends,
} from "./threadSends";

const NOTHING_ATOM = Atom.make(null);
const BRANCHES_KEY = "t3code:cloud-branches:v1";
const BRANCHES_LIMIT = 200;
const ThreadBranches = Schema.Array(ThreadBranch);

const shownWorkAtom = createShownWorkAtom({
  copyAtom: threadSends.copyAtom,
  keptByAtom: threadKeptByAtom,
  isConnectedAtom,
  openCopyAtom: (ref) => openThreadCopyAtom(ref),
});

/** The project that the thread came from. Null when its work cannot be fetched from its VM. */
const sourceAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get): ThreadWorkSource | null => {
    if (ref === null || get(isThreadGoneAtom(key))) return null;
    const vm = get(serverEnvironment.configValueAtom(ref.environmentId));
    if (vm && !vm.environment.capabilities.boatThreadResults) return null;
    for (const starterId of get(threadSends.catalogValueAtom).entries.keys()) {
      const source = get(cloudStateAtom(starterId))?.sources?.find(
        ({ environmentId, threadId }) =>
          environmentId === ref.environmentId && threadId === ref.threadId,
      );
      if (source?.source === "github" && source.repository) {
        return { ...source, repository: source.repository, starterId };
      }
    }
    return null;
  });
});

// A copy also has a `projectId`, and the key of an object with one names the project.
const useSource = ({ environmentId, threadId }: ScopedThreadRef) =>
  useAtomValue(sourceAtom(scopedThreadKey({ environmentId, threadId })));

/** What the running VM says of its checkout. Asked again after each run, and not during one. */
const answerAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return null;
    const { environmentId, threadId } = ref;
    const thread = get(environmentSnapshotAtom(environmentId))?.threads.find(
      ({ id }) => id === threadId,
    );
    if (!thread || thread.activeRunId !== null) return null;
    const answer = get(boatEnvironment.threadLosses({ environmentId, input: { threadId } }));
    const work = AsyncResult.getOrElse(answer, () => null)?.work ?? null;
    if (work === null) return null;
    const { latestRunCompletedAt: endedAt } = thread;
    return { work, endedAt: endedAt ? DateTime.formatIso(endedAt) : null };
  });
});

/** The work that the thread's VM can hand over, while no copy at home tells of it. */
const liveWorkAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    const source = get(sourceAtom(key));
    if (ref === null || source === null) return null;
    const { environmentId } = ref;
    const isConnected = get(isConnectedAtom(environmentId));
    return liveThreadWork({
      source,
      isConnected,
      copy: get(threadSends.copyAtom(environmentId))?.copy ?? null,
      isOutdated: get(openThreadCopyAtom(ref))?.isOutdated === true,
      isAsleep:
        get(environmentPresentations.connectionAtom(environmentId))?.sleep?.power === "asleep" &&
        !get(awaitsCopiesAtom),
      answer: isConnected ? get(answerAtom(key)) : null,
    });
  });
});

export const useLiveWork = (ref: ScopedThreadRef) =>
  useAtomValue(liveWorkAtom(scopedThreadKey(ref)));

function readBranches(): ReadonlyArray<ThreadBranch> {
  try {
    return getLocalStorageItem(BRANCHES_KEY, ThreadBranches) ?? [];
  } catch {
    return [];
  }
}

const branchesAtom = Atom.make(readBranches()).pipe(Atom.keepAlive);

function rememberBranch(branch: ThreadBranch) {
  const others = appAtomRegistry
    .get(branchesAtom)
    .filter(({ threadId }) => threadId !== branch.threadId);
  const next = [...others.slice(1 - BRANCHES_LIMIT), branch];
  appAtomRegistry.set(branchesAtom, next);
  try {
    setLocalStorageItem(BRANCHES_KEY, next, ThreadBranches);
  } catch {
    // After a reload the line offers the branch again, and the machine gives the same one.
  }
}

/**
 * What came of the last press of the button. Fetching wakes the VM, and what is known of the work
 * changes meanwhile. `shown` keeps the button and its panel there until the user closes the panel.
 */
type Attempt =
  | { readonly state: "idle" }
  | { readonly state: "pending" | "done"; readonly shown: ShownThreadWork }
  | { readonly state: "failed"; readonly shown: ShownThreadWork; readonly error: unknown };

const IDLE: Attempt = { state: "idle" };
const attemptAtom = Atom.family((_threadId: ThreadId) =>
  Atom.make<Attempt>(IDLE).pipe(Atom.keepAlive),
);

const shownInLineAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return null;
    const attempt = get(attemptAtom(ref.threadId));
    return (
      get(shownWorkAtom(ref)) ??
      get(liveWorkAtom(key)) ??
      (attempt.state === "idle" ? null : attempt.shown)
    );
  });
});

/** One line about work that GitHub lacks. Null when there is none. */
export function useThreadWorkLine(ref: ScopedThreadRef | null) {
  const shown = useAtomValue(ref === null ? NOTHING_ATOM : shownInLineAtom(scopedThreadKey(ref)));
  return shown === null ? null : <ThreadWorkLine key={shown.threadId} shown={shown} />;
}

function ThreadWorkLine({ shown }: { readonly shown: ShownThreadWork }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, work } = shown;
  const branch = useBranch(shown);
  const isComplete = useHasAllWork(shown, branch);
  const canFetch = useCanFetch(shown);
  const sleep = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.sleep,
  );
  const isConnected = useAtomValue(isConnectedAtom(environmentId));
  const action = threadWorkAction(shown, canFetch);
  // A machine that failed can lose work, which the banner above the composer says first.
  const canWake =
    action === "wake" && !isConnected && sleep?.power !== "failed" && !(sleep && isWaking(sleep));
  const hasDetails = work !== null && namedLeftOut(work).some(({ paths }) => paths.length > 0);
  const amount = work && threadWorkAmount(work, m);
  const noProject = shown.source === "empty";
  let label;
  if (noProject && amount === null) {
    label = gt`T3 Code cannot tell what is only on the cloud machine.`;
  } else if (action === "lost") {
    label =
      amount === null
        ? gt`The cloud machine may have had work that is not on GitHub`
        : gt`Was only on the cloud machine: ${{ amount }}`;
  } else if (action === "branch" && branch !== null && isComplete) {
    label = gt`In your branch ${{ branch: branch.branch }}`;
  } else if (amount === null) {
    label = gt`The cloud machine may have work that is not on GitHub`;
  } else {
    label = noProject
      ? gt`Only on the cloud machine: ${{ amount }}`
      : gt`Not on GitHub: ${{ amount }}`;
  }
  return (
    <ThreadStatusLine
      icon={noProject ? <FileIcon /> : <GitBranchIcon />}
      label={label}
      action={
        action === "branch" ? (
          <BranchButton shown={shown} />
        ) : hasDetails ? (
          <Popover>
            <PopoverTrigger render={<InlineButton />}>
              <T>Details</T>
            </PopoverTrigger>
            <PopoverPopup
              align="end"
              side="top"
              width="md"
              aria-label={noProject ? gt`Only on the cloud machine` : gt`Work not on GitHub`}
            >
              <div className="flex flex-col gap-3">
                <LeftOut work={work} disk={shown.disk} />
                {canWake ? (
                  <Button
                    size="sm"
                    className="self-end"
                    onClick={() => void wake({ environmentId })}
                  >
                    <T context="verb, starts a machine that sleeps">Wake</T>
                  </Button>
                ) : null}
              </div>
            </PopoverPopup>
          </Popover>
        ) : canWake ? (
          <InlineButton onClick={() => void wake({ environmentId })}>
            <T context="verb, starts a machine that sleeps">Wake</T>
          </InlineButton>
        ) : null
      }
    />
  );
}

/** The last branch that this client made of the thread's work. It can lack what came later. */
export const useBranch = (copy: ScopedThreadRef | null) =>
  useAtomValue(
    branchesAtom,
    (branches) => branches.find(({ threadId }) => threadId === copy?.threadId) ?? null,
  );

/** Whether the branch has everything that is known of the work. */
function useHasAllWork(shown: ShownThreadWork, branch: ThreadBranch | null) {
  const attempt = useAtomValue(attemptAtom(shown.threadId));
  if (branch === null) return false;
  // Nothing is known of a sleeping machine's work, so a branch counts right after the fetch.
  return shown.work === null
    ? attempt.state === "done" && attempt.shown.work === null
    : hasAllWork(branch, shown);
}

function useCanFetch(shown: ShownThreadWork) {
  const source = useSource(shown);
  const power = useAtomValue(
    environmentPresentations.connectionAtom(shown.environmentId),
    (connection) => connection?.sleep?.power ?? null,
  );
  return source !== null && canFetchWork(shown, power);
}

/** Makes a branch of the thread's work, or shows the one that has it. */
export function BranchButton(props: {
  readonly shown: ShownThreadWork;
  /** Beside text of the same color, where a link would not stand out. */
  readonly isOutlined?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { shown } = props;
  const { environmentId, threadId, work } = shown;
  const branch = useBranch(shown);
  const attempt = useAtomValue(attemptAtom(threadId));
  const setAttempt = (next: Attempt) => appAtomRegistry.set(attemptAtom(threadId), next);
  const isPending = attempt.state === "pending";
  const isComplete = useHasAllWork(shown, branch);
  const [picked, setPicked] = useState<string | null>(null);
  const [createdCount, setCreatedCount] = useState(0);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const isConnected = useAtomValue(isConnectedAtom(environmentId));
  const source = useSource(shown);
  const canFetch = useCanFetch(shown);
  const { away, copy, older, targets, usesCopy } = useTargets({
    shown,
    source: canFetch ? source : null,
    isVmUnreachable: attempt.state === "failed" && isVmUnreachable(attempt.error),
  });
  const target =
    targets.find((candidate) => keyOf(candidate) === picked) ??
    (isComplete ? targets.find(({ place }) => place === branch?.place) : undefined) ??
    targets[0];
  const wakesVm = !isConnected && canFetch && target?.isAtHome === false;
  const copiedAt =
    copy?.work.savedAt &&
    formatDayAwareTimestamp(copy.work.savedAt, timestampFormat, undefined, undefined, m);

  const create = async ({ hostId, isAtHome, place, project }: PlacedTarget) => {
    setAttempt({ state: "pending", shown });
    const input = { environmentId, threadId, projectId: project.id };
    const machine = appAtomRegistry.get(serverEnvironment.configValueAtom(hostId))?.environment;
    const session = appAtomRegistry.get(environmentSession.sessionStateAtom(hostId));
    const result =
      isAtHome || source === null || !machine
        ? await runAtomCommand(
            appAtomRegistry,
            boatEnvironment.createThreadBranch,
            { environmentId: hostId, input },
            { reportFailure: false, reportDefect: false },
          )
        : await runAtomCommand(
            appAtomRegistry,
            boatEnvironment.getThreadWork,
            {
              source,
              target: { hostId, project },
              machine,
              canUseTerminal:
                sessionHasScope(session, AuthTerminalOperateScope) &&
                sessionHasScope(session, AuthTerminalReadScope),
            },
            { reportFailure: false, reportDefect: false },
          );
    if (result._tag !== "Success") {
      setAttempt({ state: "failed", shown, error: squashAtomCommandFailure(result) });
      return;
    }
    const { branch: name, created, savedAt } = result.value;
    const made =
      "work" in result.value
        ? result.value
        : copy?.work.savedAt === savedAt
          ? { work: copy.work, endedAt: copy.endedAt }
          : null;
    rememberBranch({
      threadId,
      place,
      branch: name,
      created,
      savedAt,
      ...(made && { workKey: workKey(made.endedAt, made.work) }),
    });
    setAttempt({ state: "done", shown });
    setCreatedCount((count) => count + 1);
    announce(
      created
        ? m(msg`Branch created: ${{ branch: name }}`)
        : m(msg("You already have this branch")),
    );
  };

  return (
    <Popover
      onOpenChange={(open) => {
        if (!open && !isPending) setAttempt(IDLE);
      }}
    >
      <PopoverTrigger
        render={props.isOutlined ? <Button size="xs" variant="outline" /> : <InlineButton />}
      >
        {isPending ? gt`Creating branch…` : isComplete ? gt`Show branch` : gt`Create branch`}
      </PopoverTrigger>
      <PopoverPopup align="end" side="top" width="md" aria-label={gt`Work not on GitHub`}>
        <div className="flex flex-col gap-3 text-sm">
          {branch === null ? null : (
            <CreatedBranch key={createdCount} branch={branch} isComplete={isComplete} />
          )}
          {isComplete ? null : (
            <div className="flex flex-col gap-1">
              <MiddleTruncate value={shown.repository} />
              <p className="text-muted-foreground text-xs">
                <T>T3 Code did not check this work. Look through it before you run it.</T>
              </p>
            </div>
          )}
          {work === null ? null : <LeftOut work={work} disk={shown.disk} />}
          {away === null || isComplete ? null : (
            <p className="text-muted-foreground text-xs">
              {targets.length > 0
                ? gt`${{ machine: away }} is not connected. The branch goes into another checkout of this project.`
                : gt`${{ machine: away }} is not connected. Connect it to create the branch there.`}
            </p>
          )}
          {attempt.state === "failed" ? (
            <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
              {threadBranchErrorText(attempt.error, m)}
            </p>
          ) : null}
          {usesCopy && copiedAt ? (
            <p className="text-warning-foreground text-xs">
              {gt`You can create the branch from the copy of ${{ time: copiedAt }}. It may lack newer work.`}
            </p>
          ) : copy && copiedAt && older ? (
            <p className="text-warning-foreground text-xs">{olderWorkText(copy, copiedAt, m)}</p>
          ) : null}
          {wakesVm && (isPending || !isComplete) ? (
            <p className="text-muted-foreground text-xs">
              <T>If the cloud machine sleeps, it wakes for this. That can take a minute.</T>
            </p>
          ) : null}
          {target === undefined && away !== null ? null : (
            <CreateBranch
              targets={targets}
              target={target}
              createdIn={isComplete ? (branch?.place ?? null) : null}
              isPending={isPending}
              onPick={setPicked}
              onCreate={(picked) => void create(picked)}
            />
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function CreateBranch(props: {
  readonly targets: ReadonlyArray<PlacedTarget>;
  readonly target: PlacedTarget | undefined;
  /** Where the user has it already. */
  readonly createdIn: string | null;
  readonly isPending: boolean;
  readonly onPick: (key: string) => void;
  readonly onCreate: (target: PlacedTarget) => void;
}) {
  const { createdIn, isPending, onCreate, onPick, target, targets } = props;
  if (target === undefined) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>None of your connected machines has this project</T>
      </p>
    );
  }
  return (
    <div
      className={
        targets.length > 1 ? "flex flex-col items-end gap-2" : "flex items-center justify-end gap-2"
      }
    >
      {targets.length > 1 ? (
        <TargetSelect targets={targets} target={target} isDisabled={isPending} onPick={onPick} />
      ) : target.place === createdIn ? null : (
        <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
          {target.place}
        </span>
      )}
      <Button
        size="sm"
        variant={createdIn === null ? "default" : "outline"}
        disabled={isPending}
        onClick={() => onCreate(target)}
      >
        {isPending ? <Spinner className="size-3.5" /> : null}
        {createdIn === null ? <T>Create branch</T> : <T>Create again</T>}
      </Button>
    </div>
  );
}

interface PlacedTarget extends ThreadWorkTarget {
  /** The project and its machine, as the user knows them. */
  readonly place: string;
  /** Whether that machine makes the branch from its copy, without the VM. */
  readonly isAtHome: boolean;
}

/**
 * Where the branch can go. With `source` that is every connected checkout, and a machine whose copy
 * has all of the work uses that. Without it, or when the VM cannot be reached, only copies are left.
 */
function useTargets(input: {
  readonly shown: ShownThreadWork;
  readonly source: ThreadWorkSource | null;
  readonly isVmUnreachable: boolean;
}) {
  const { shown, source } = input;
  const kept = useAtomValue(threadKeptByAtom(shown.environmentId));
  const machines = useAtomValue(environmentPresentations.presentationsAtom);
  const newest = useAtomValue(threadSends.copyAtom(shown.environmentId));
  const projects = useProjects();
  const isConnected = (id: EnvironmentId) => machines.get(id)?.connection.phase === "connected";
  const copy =
    "copyId" in shown ? shown : newest?.copy.threadId === shown.threadId ? newest.copy : null;
  const copies = copy ? threadWorkTargets(kept, projects, copy) : [];
  const usesCopy = input.isVmUnreachable && copies.length > 0;
  const fetches = source !== null && !usesCopy;
  const older = copy !== null && olderWorkText(copy, "") !== null;
  const atHome = new Set(fetches && (older || !("copyId" in shown)) ? [] : copies.map(keyOf));
  const home = source && (source.projectEnvironmentId ?? source.starterId);
  const targets = fetches
    ? resultTargets(source, projects, new Set([...machines.keys()].filter(isConnected)))
    : copies;
  return {
    copy,
    older: older && !fetches,
    usesCopy,
    /** The project's machine while it is not connected. */
    away:
      home && fetches && !isConnected(home)
        ? (machines.get(home)?.entry.target.label ?? null)
        : null,
    targets: targets.map((target): PlacedTarget => ({
      ...target,
      isAtHome: atHome.has(keyOf(target)),
      place: [target.project.title, machines.get(target.hostId)?.entry.target.label]
        .filter((part) => part !== undefined)
        .join(" · "),
    })),
  };
}

const keyOf = ({ hostId, project }: ThreadWorkTarget) => `${hostId}:${project.id}`;

/** In which of several checkouts the branch goes. */
function TargetSelect(props: {
  readonly targets: ReadonlyArray<PlacedTarget>;
  readonly target: PlacedTarget;
  readonly isDisabled: boolean;
  readonly onPick: (key: string) => void;
}) {
  const gt = useGT();
  const items = props.targets.map((target) => ({ value: keyOf(target), label: target.place }));
  return (
    <div className="w-full min-w-0">
      <Select
        items={items}
        value={keyOf(props.target)}
        disabled={props.isDisabled}
        onValueChange={(value) => value !== null && props.onPick(value)}
      >
        <SelectTrigger size="sm" aria-label={gt`Project for the branch`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {items.map(({ label, value }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

/** What no branch brings along, by kind. */
function LeftOut(props: { readonly work: BoatThreadWork; readonly disk: ShownThreadWork["disk"] }) {
  const { disk, work } = props;
  const m = useMessages();
  const leftOut = namedLeftOut(work);
  const ignored = ignoredFilesText(work, m);
  if (leftOut.length === 0 && ignored === null) return null;
  return (
    <section className="flex flex-col gap-1.5 text-sm">
      <h3 className="font-medium text-muted-foreground text-xs">
        {work.savedAt !== null && work.state === "none" ? (
          disk === "kept" ? (
            <T>On the cloud machine</T>
          ) : (
            <T>Was on the cloud machine</T>
          )
        ) : disk === "kept" ? (
          <T>Stays on the cloud machine</T>
        ) : (
          <T>Was only on the cloud machine</T>
        )}
      </h3>
      {leftOut.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {leftOut.map((entry) => (
            <li key={entry.reason}>
              <p>{leftOutText(entry, m)}</p>
              {entry.paths.length > 0 ? (
                <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">
                  <bdi dir="ltr">{entry.paths.join(", ")}</bdi>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {ignored === null ? null : (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">{ignored}</p>
      )}
    </section>
  );
}

function CreatedBranch(props: { readonly branch: ThreadBranch; readonly isComplete: boolean }) {
  const { branch, isComplete } = props;
  const gt = useGT();
  const m = useMessages();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) => showAnchoredCopyErrorToast(ref, error, m),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p className="font-medium text-muted-foreground text-xs">
        {branch.created || !isComplete ? (
          <T>Branch created</T>
        ) : (
          <T>You already have this branch</T>
        )}
      </p>
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 select-text wrap-anywhere font-mono text-xs">
          {branch.branch}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              ref={ref}
              // The button that had the focus is gone.
              autoFocus
              size="icon-xs"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : gt`Copy branch name`}
              onClick={() => copyToClipboard(branch.branch, undefined)}
            />
          }
          label={isCopied ? gt`Copied` : gt`Copy branch name`}
        >
          {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
        </SharedTooltipTrigger>
      </div>
      <p className="truncate text-muted-foreground text-xs">{branch.place}</p>
      {isComplete ? null : (
        <p className="text-warning-foreground text-xs">
          <T>This branch may lack newer work.</T>
        </p>
      )}
    </div>
  );
}
