import { useAtomValue } from "@effect/atom-react";
import {
  leftOutText,
  threadBranchErrorText,
  threadWorkAction,
  type ThreadWorkAction,
  threadWorkAmount,
  type ThreadWorkTarget,
  threadWorkTargets,
} from "@t3tools/client-runtime/boat/thread-work";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  BoatCreateThreadBranchResult,
  BoatThreadCopy,
  BoatThreadWork,
} from "@t3tools/contracts/boat";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, GitBranchIcon } from "lucide-react";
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
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { useProjects } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { openThreadCopyAtom } from "../state/threads";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { threadKeptByAtom, threadSends } from "./threadSends";

/** What a branch was asked for, and what came of it. */
type Branch =
  | { readonly state: "idle" }
  | { readonly state: "pending" }
  | { readonly state: "done"; readonly result: BoatCreateThreadBranchResult }
  | { readonly state: "failed"; readonly error: unknown };

const NO_COPY_ATOM = Atom.make(null);

/** The copy of a thread while it tells what the VM has that GitHub lacks, so not while the VM can. */
const shownCopyAtom = Atom.family((threadKey: string) => {
  const ref = parseScopedThreadKey(threadKey);
  return Atom.make((get): BoatThreadCopy | null => {
    if (ref === null) return null;
    const copy = get(threadSends.copyAtom(ref.environmentId))?.copy;
    if (copy?.threadId !== ref.threadId || threadWorkAction(copy) === null) return null;
    if (get(environmentPresentations.connectionAtom(ref.environmentId))?.phase === "connected") {
      return null;
    }
    return get(openThreadCopyAtom(ref))?.isOutdated === true ? null : copy;
  });
});

/** One line about a cloud thread's work that GitHub lacks. Null when there is none. */
export function useThreadWorkLine(ref: ScopedThreadRef | null) {
  const copy = useAtomValue(ref === null ? NO_COPY_ATOM : shownCopyAtom(scopedThreadKey(ref)));
  const action = copy && threadWorkAction(copy);
  return copy === null || action === null || copy.work === null ? null : (
    <ThreadWorkLine
      key={`${copy.copyId}:${copy.work.savedAt}`}
      copy={copy}
      work={copy.work}
      action={action}
    />
  );
}

function ThreadWorkLine(props: {
  readonly copy: BoatThreadCopy;
  readonly work: BoatThreadWork;
  readonly action: ThreadWorkAction;
}) {
  const gt = useGT();
  const m = useMessages();
  const { action, copy, work } = props;
  const { environmentId } = copy;
  const [branch, setBranch] = useState<Branch>({ state: "idle" });
  const sleep = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.sleep,
  );
  // A machine that failed can lose work, which the banner above the composer says first.
  const canWake = action === "wake" && sleep?.power !== "failed" && !(sleep && isWaking(sleep));
  const amount = threadWorkAmount(work, m);
  const label =
    action === "lost"
      ? amount === null
        ? gt`The cloud machine may have had work that is not on GitHub`
        : gt`Was only on the cloud machine: ${{ amount }}`
      : amount === null
        ? gt`The cloud machine may have work that is not on GitHub`
        : gt`Not on GitHub: ${{ amount }}`;
  return (
    <ThreadStatusLine
      icon={<GitBranchIcon />}
      label={label}
      action={
        canWake ? (
          <InlineButton onClick={() => void wake({ environmentId })}>
            <T context="verb, starts a machine that sleeps">Wake</T>
          </InlineButton>
        ) : action === "branch" ? (
          <Popover>
            <PopoverTrigger render={<InlineButton />}>
              {branch.state === "pending"
                ? gt`Creating branch…`
                : branch.state === "done"
                  ? gt`Show branch`
                  : gt`Create branch`}
            </PopoverTrigger>
            <PopoverPopup align="end" side="top" width="md" aria-label={gt`Work not on GitHub`}>
              <BranchPopover copy={copy} work={work} branch={branch} onBranch={setBranch} />
            </PopoverPopup>
          </Popover>
        ) : work.leftOut.some(({ paths }) => paths.length > 0) ? (
          <Popover>
            <PopoverTrigger render={<InlineButton />}>
              <T>Details</T>
            </PopoverTrigger>
            <PopoverPopup align="end" side="top" width="md" aria-label={gt`Work not on GitHub`}>
              <LeftOut copy={copy} work={work} />
            </PopoverPopup>
          </Popover>
        ) : null
      }
    />
  );
}

function BranchPopover(props: {
  readonly copy: BoatThreadCopy;
  readonly work: BoatThreadWork;
  readonly branch: Branch;
  readonly onBranch: (branch: Branch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { branch, copy, onBranch, work } = props;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const kept = useAtomValue(threadKeptByAtom(copy.environmentId));
  const projects = useProjects();
  const targets = threadWorkTargets(kept, projects, copy);
  const [picked, setPicked] = useState<string | null>(null);
  const target = targets.find((candidate) => keyOf(candidate) === picked) ?? targets[0];

  const create = async ({ hostId, project }: ThreadWorkTarget) => {
    onBranch({ state: "pending" });
    const result = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.createThreadBranch,
      {
        environmentId: hostId,
        input: {
          environmentId: copy.environmentId,
          threadId: copy.threadId,
          projectId: project.id,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    onBranch(
      result._tag === "Success"
        ? { state: "done", result: result.value }
        : { state: "failed", error: squashAtomCommandFailure(result) },
    );
  };

  if (branch.state === "done") return <CreatedBranch result={branch.result} />;
  const hasNewerOnVm = work.state === "too-large" || work.state === "unreadable";
  return (
    <div className="flex flex-col gap-3 text-sm">
      <div className="flex flex-col gap-1">
        <MiddleTruncate value={copy.repository} />
        <p className="text-muted-foreground text-xs">
          <T>T3 Code did not check this work. Look through it before you run it.</T>
        </p>
        {hasNewerOnVm && work.savedAt !== null ? (
          <p className="text-warning-foreground text-xs">
            {gt`This is from ${{
              time: formatDayAwareTimestamp(work.savedAt, timestampFormat, undefined, undefined, m),
            }}. Only the cloud machine has newer work.`}
          </p>
        ) : null}
      </div>
      <LeftOut copy={copy} work={work} />
      {branch.state === "failed" ? (
        <p role="alert" className="wrap-anywhere text-destructive-foreground text-xs">
          {threadBranchErrorText(branch.error, m)}
        </p>
      ) : null}
      {target === undefined ? (
        <p className="text-muted-foreground text-xs">
          <T>None of your connected machines has this project</T>
        </p>
      ) : (
        <div className="flex items-center justify-end gap-2">
          {targets.length > 1 ? (
            <TargetSelect
              targets={targets}
              target={target}
              isDisabled={branch.state === "pending"}
              onPick={setPicked}
            />
          ) : null}
          <Button
            size="sm"
            disabled={branch.state === "pending"}
            onClick={() => void create(target)}
          >
            {branch.state === "pending" ? <Spinner className="size-3.5" /> : null}
            <T>Create branch</T>
          </Button>
        </div>
      )}
    </div>
  );
}

const keyOf = ({ hostId, project }: ThreadWorkTarget) => `${hostId}:${project.id}`;

/** In which of several checkouts the branch goes. */
function TargetSelect(props: {
  readonly targets: ReadonlyArray<ThreadWorkTarget>;
  readonly target: ThreadWorkTarget;
  readonly isDisabled: boolean;
  readonly onPick: (key: string) => void;
}) {
  const gt = useGT();
  const machines = useAtomValue(threadSends.catalogValueAtom, ({ entries }) => entries);
  const items = props.targets.map((target) => ({
    value: keyOf(target),
    label: [target.project.title, machines.get(target.hostId)?.target.label]
      .filter((part) => part !== undefined)
      .join(" · "),
  }));
  return (
    <div className="min-w-0 flex-1">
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
function LeftOut({ copy, work }: { readonly copy: BoatThreadCopy; readonly work: BoatThreadWork }) {
  const m = useMessages();
  if (work.leftOut.length === 0) return null;
  return (
    <section className="flex flex-col gap-1.5 text-sm">
      <h3 className="font-medium text-muted-foreground text-xs">
        {copy.disk === "kept" ? (
          <T>Stays on the cloud machine</T>
        ) : (
          <T>Was only on the cloud machine</T>
        )}
      </h3>
      <ul className="flex flex-col gap-1">
        {work.leftOut.map((entry) => (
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
    </section>
  );
}

function CreatedBranch({ result }: { readonly result: BoatCreateThreadBranchResult }) {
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
        {result.created ? <T>Branch created</T> : <T>You already have this branch</T>}
      </p>
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 select-text wrap-anywhere font-mono text-xs">
          {result.branch}
        </span>
        <SharedTooltipTrigger
          render={
            <Button
              ref={ref}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={isCopied ? gt`Copied` : gt`Copy branch name`}
              onClick={() => copyToClipboard(result.branch, undefined)}
            />
          }
          label={isCopied ? gt`Copied` : gt`Copy branch name`}
        >
          {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
        </SharedTooltipTrigger>
      </div>
      {result.isNewest ? null : (
        <p className="text-warning-foreground text-xs">
          <T>The cloud machine may have newer work.</T>
        </p>
      )}
    </div>
  );
}
