import { useAtomValue } from "@effect/atom-react";
import {
  type CloudDraft,
  localWorkChoice,
  type LocalWorkChoice,
  withLocalWork,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  hasLocalWork,
  localWorkText,
  takesUncommitted,
  uncommittedFiles,
} from "@t3tools/client-runtime/boat/local-work";
import { type BoatLocalWork, isLikelySecret } from "@t3tools/contracts/boat";
import { msg, part, plural, useMessages } from "gt-react";
import { CloudAlertIcon, CloudUploadIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent } from "react";

import { ComposerControl } from "../components/chat/ComposerControl";
import { useComposerMenuProps } from "../components/chat/composerEventScope";
import { ComposerContextLabel } from "../components/ComposerContextLabel";
import { Button } from "../components/ui/button";
import { MiddleTruncate } from "../components/ui/middle-truncate";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { Switch } from "../components/ui/switch";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { subscribeDocumentReturn } from "../lib/documentActivity";
import { cn } from "../lib/utils";
import { useEnvironmentConnectedWithConfig } from "../state/environments";
import { useEnvironmentQuery, useEnvironmentQueryRefresh } from "../state/query";
import { serverEnvironment } from "../state/server";
import { localWorkQuery, servesLocalWork } from "./localWork";

const MAX_NAMES = 5;

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium text-muted-foreground text-xs">{title}</h3>
      {children}
    </section>
  );
}

function Commits({ hint, work }: { readonly hint?: string; readonly work: BoatLocalWork }) {
  const m = useMessages();
  const { commits } = work;
  if (commits === 0) return null;
  return (
    <div>
      <p>
        {m(
          msg`${plural(
            { count: commits },
            {
              one: part`${{ count: commits }} unpushed commit`,
              other: part`${{ count: commits }} unpushed commits`,
            },
          )}`,
        )}
      </p>
      {hint ? <p className="text-muted-foreground text-xs">{hint}</p> : null}
    </div>
  );
}

function ChangesTitle({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  const count = uncommittedFiles(work);
  return (
    <span>
      {m(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} uncommitted change`,
            other: part`${{ count }} uncommitted changes`,
          },
        )}`,
      )}
    </span>
  );
}

/** The files behind the number, with the new ones that may hold a secret first. */
function ChangedFiles({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  const { changedFiles, untrackedFiles, untrackedPaths } = work;
  const shown = untrackedPaths.slice(0, MAX_NAMES);
  const more = untrackedFiles - shown.length;
  const changed = m(
    msg`${plural(
      { count: changedFiles },
      {
        one: part`${{ count: changedFiles }} changed file`,
        other: part`${{ count: changedFiles }} changed files`,
      },
    )}`,
  );
  const added = m(
    msg`${plural(
      { count: untrackedFiles },
      {
        one: part`${{ count: untrackedFiles }} new file`,
        other: part`${{ count: untrackedFiles }} new files`,
      },
    )}`,
  );
  return (
    <div className="flex flex-col gap-1 text-muted-foreground text-xs">
      <p>
        {[...(changedFiles > 0 ? [changed] : []), ...(untrackedFiles > 0 ? [added] : [])].join(
          ", ",
        )}
      </p>
      {shown.length > 0 ? (
        <ul className="flex flex-col gap-0.5 border-border border-s ps-2.5">
          {shown.map((path) => {
            const isSecret = isLikelySecret(path);
            return (
              <li
                key={path}
                className={cn(
                  "flex min-w-0 items-center gap-1.5",
                  isSecret && "font-medium text-warning-foreground",
                )}
              >
                <MiddleTruncate value={path} />
                {isSecret ? (
                  <span className="flex shrink-0 items-center gap-1 font-normal">
                    <TriangleAlertIcon className="size-3" aria-hidden />
                    {m(msg("may hold a secret"))}
                  </span>
                ) : null}
              </li>
            );
          })}
          {more > 0 ? <li>{m(msg`and ${{ count: more }} more`)}</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

function LeftFiles({
  paths,
  title,
  total,
}: {
  readonly paths: ReadonlyArray<string>;
  readonly title: string;
  readonly total: number;
}) {
  const m = useMessages();
  const shown = paths.slice(0, MAX_NAMES);
  const more = total - shown.length;
  if (total === 0) return null;
  return (
    <div>
      <p>{title}</p>
      <p className="line-clamp-2 wrap-anywhere text-muted-foreground text-xs">
        <bdi dir="ltr">{shown.join(", ")}</bdi>
        {more > 0 ? ` ${m(msg`and ${{ count: more }} more`)}` : null}
      </p>
    </div>
  );
}

function LeftBehind({ work, title }: { readonly work: BoatLocalWork; readonly title: string }) {
  const m = useMessages();
  const { ignoredFiles, ignoredPaths, lfsPaths, submodulePaths } = work.leftBehind;
  if (ignoredFiles + lfsPaths.length + submodulePaths.length === 0) return null;
  return (
    <Section title={title}>
      <LeftFiles
        title={m(
          msg`${plural(
            { count: ignoredFiles },
            {
              one: part`${{ count: ignoredFiles }} file that Git ignores`,
              other: part`${{ count: ignoredFiles }} files that Git ignores`,
            },
          )}`,
        )}
        paths={ignoredPaths}
        total={ignoredFiles}
      />
      <LeftFiles
        title={m(msg("Contents of Git LFS files"))}
        paths={lfsPaths}
        total={lfsPaths.length}
      />
      <LeftFiles
        title={m(msg("Submodules and nested repositories"))}
        paths={submodulePaths}
        total={submodulePaths.length}
      />
    </Section>
  );
}

/** What a send took along, for the thread's page. */
export function SentLocalWork({ work }: { readonly work: BoatLocalWork }) {
  const m = useMessages();
  return (
    <div className="flex flex-col gap-4 text-sm">
      {hasLocalWork(work) ? (
        <Section title={m(msg("Came along from your machine"))}>
          <Commits work={work} />
          {uncommittedFiles(work) > 0 ? (
            <div className="flex flex-col gap-1">
              <ChangesTitle work={work} />
              <ChangedFiles work={work} />
            </div>
          ) : null}
        </Section>
      ) : null}
      <LeftBehind work={work} title={m(msg("Stayed on your machine"))} />
    </div>
  );
}

function DraftLocalWork({
  choice,
  onChoice,
  work,
}: {
  readonly choice: LocalWorkChoice;
  readonly onChoice: (choice: LocalWorkChoice) => void;
  readonly work: BoatLocalWork;
}) {
  const m = useMessages();
  if (choice === "none") {
    return (
      <div className="flex flex-col items-start gap-3 text-sm">
        <p>{m(msg("The thread starts from what GitHub has of this branch."))}</p>
        <Button size="xs" variant="outline" onClick={() => onChoice("all")}>
          {m(msg("Take local work along"))}
        </Button>
      </div>
    );
  }
  const hasConflicts = work.conflictedFiles > 0;
  const goesAlong = takesUncommitted(work, choice);
  return (
    <div className="flex flex-col gap-4 text-sm">
      <Section title={m(msg("Goes to Cloud"))}>
        <Commits work={work} hint={m(msg("Not on GitHub yet, so always included."))} />
        {uncommittedFiles(work) > 0 ? (
          <div className="flex flex-col gap-1">
            <label className="flex items-center justify-between gap-3">
              <ChangesTitle work={work} />
              <Switch
                size="sm"
                checked={goesAlong}
                disabled={hasConflicts}
                onCheckedChange={(checked) => onChoice(checked ? "all" : "commits")}
              />
            </label>
            {hasConflicts ? (
              <p className="text-warning-foreground text-xs">
                {m(msg("Stays here until you resolve the merge conflicts."))}
              </p>
            ) : goesAlong ? (
              <ChangedFiles work={work} />
            ) : (
              <p className="text-muted-foreground text-xs">{m(msg("Stays on your machine."))}</p>
            )}
          </div>
        ) : null}
        {work.checkout === null ? (
          <p className="text-muted-foreground text-xs">
            {m(msg("Only commits can go, because no folder has this branch checked out."))}
          </p>
        ) : null}
      </Section>
      <LeftBehind work={work} title={m(msg("Stays on your machine"))} />
    </div>
  );
}

/** Says what a cloud draft takes along of the work that GitHub lacks. Nothing if there is none. */
export function CloudLocalWork({ draftId }: { readonly draftId: DraftId }) {
  const draft = useComposerDraftStore((store) => store.getDraftSession(draftId));
  return draft?.cloud ? (
    <LocalWorkControl draftId={draftId} cloud={draft.cloud} baseRef={draft.branch} />
  ) : null;
}

function LocalWorkControl({
  baseRef,
  cloud,
  draftId,
}: {
  readonly baseRef: string | null;
  readonly cloud: CloudDraft;
  readonly draftId: DraftId;
}) {
  const m = useMessages();
  const menuProps = useComposerMenuProps();
  const hostId = cloud.host.environmentId;
  const isServed = useAtomValue(serverEnvironment.configValueAtom(hostId), servesLocalWork);
  const isConnected = useEnvironmentConnectedWithConfig(hostId);
  const query = isServed ? localWorkQuery(cloud, baseRef) : null;
  const { data: work, error } = useEnvironmentQuery(query);
  const { isPending, refresh } = useEnvironmentQueryRefresh(query);
  const readAgain = useEffectEvent(() => {
    if (query !== null && !isPending()) refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the user changes files in other apps, and no event tells about it
  useEffect(() => subscribeDocumentReturn(readAgain), []);

  const failure = isConnected ? error : null;
  if (failure === null && (work === null || !hasLocalWork(work))) return null;
  const choice = localWorkChoice(cloud);
  const label =
    failure === null && work !== null
      ? localWorkText(work, choice, m)
      : choice === "none"
        ? m(msg("Without local work"))
        : m(msg("Local work not read"));
  const Icon = failure === null ? CloudUploadIcon : CloudAlertIcon;
  return (
    <Popover onOpenChange={(open) => open && readAgain()}>
      <PopoverTrigger
        render={<ComposerControl size="xs" />}
        className="min-w-0 flex-initial justify-start"
        aria-label={m(msg`Local work: ${{ summary: label }}`)}
        data-composer-context-control
      >
        <Icon className="size-3 shrink-0" aria-hidden />
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        side="top"
        width="md"
        aria-label={m(msg("Local work"))}
        {...menuProps}
      >
        {failure === null && work !== null ? (
          <DraftLocalWork
            choice={choice}
            work={work}
            onChoice={(next) =>
              useComposerDraftStore
                .getState()
                .setDraftThreadContext(draftId, { cloud: withLocalWork(cloud, next) })
            }
          />
        ) : (
          <div className="flex flex-col items-start gap-3 text-sm">
            <p className="wrap-anywhere">{failure}</p>
            <Button size="xs" variant="outline" onClick={readAgain}>
              {m(msg("Try again"))}
            </Button>
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
}
