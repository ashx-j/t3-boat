import type { BoatLocalWork, BoatThreadSendError } from "@t3tools/contracts/boat";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import type { LocalWorkChoice } from "./cloudDraft.ts";

export const uncommittedFiles = ({ changedFiles, untrackedFiles }: BoatLocalWork) =>
  changedFiles + untrackedFiles;

/** Whether GitHub lacks something of the base that a VM could get. */
export const hasLocalWork = (work: BoatLocalWork) => work.commits > 0 || uncommittedFiles(work) > 0;

export const takesUncommitted = (work: BoatLocalWork, choice: LocalWorkChoice) =>
  choice === "all" && work.conflictedFiles === 0;

/** What goes along and what does not, in one short line. */
export function localWorkText(
  work: BoatLocalWork,
  choice: LocalWorkChoice,
  resolve: M = mSource,
): string {
  if (choice === "none") return resolve(msg("Without local work"));
  const { commits } = work;
  const changes = uncommittedFiles(work);
  if (changes === 0) {
    return resolve(
      msg`${plural(
        { commits },
        {
          one: part`With ${{ commits }} commit`,
          other: part`With ${{ commits }} commits`,
        },
      )}`,
    );
  }
  const withChanges = takesUncommitted(work, choice);
  if (commits === 0) {
    return withChanges
      ? resolve(
          msg`${plural(
            { changes },
            {
              one: part`With ${{ changes }} change`,
              other: part`With ${{ changes }} changes`,
            },
          )}`,
        )
      : resolve(
          msg`${plural(
            { changes },
            {
              one: part`Without ${{ changes }} change`,
              other: part`Without ${{ changes }} changes`,
            },
          )}`,
        );
  }
  return withChanges
    ? resolve(
        msg`With ${plural(
          { changes },
          { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
        )}, ${plural(
          { commits },
          { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
        )}`,
      )
    : resolve(
        msg`With ${plural(
          { commits },
          { one: part`${{ commits }} commit`, other: part`${{ commits }} commits` },
        )}, without ${plural(
          { changes },
          { one: part`${{ changes }} change`, other: part`${{ changes }} changes` },
        )}`,
      );
}

/** What a send took along, and the files whose contents the VM lacks. Null when there was nothing. */
export function sentLocalWorkText(work: BoatLocalWork, resolve: M = mSource): string | null {
  const taken = hasLocalWork(work) ? localWorkText(work, "all", resolve) : null;
  const files = work.leftBehind.lfsPaths.length;
  if (files === 0) return taken;
  const left = resolve(
    msg`${plural(
      { files },
      {
        one: part`The contents of ${{ files }} Git LFS file stay here`,
        other: part`The contents of ${{ files }} Git LFS files stay here`,
      },
    )}`,
  );
  return taken === null ? left : `${taken}. ${left}.`;
}

type Failure = BoatThreadSendError["failure"];

/** Whether the machine refused the message for its project or local work, before it took it. */
export function isLocalWorkRefusal({ reason }: Failure): boolean {
  switch (reason) {
    case "project-not-found":
    case "project-not-on-github":
    case "no-commit-on-github":
    case "local-work-conflicts":
    case "local-work-too-large":
    case "local-work-unreadable":
      return true;
    default:
      return false;
  }
}

/** With how much less the refused message can go. Null when it cannot. */
export function smallerLocalWork(
  failure: Failure,
):
  | { readonly choice: "commits" }
  | { readonly choice: "none"; readonly githubBranch: string }
  | null {
  switch (failure.reason) {
    case "local-work-conflicts":
      return { choice: "commits" };
    case "local-work-too-large":
    case "local-work-unreadable": {
      if (failure.reason === "local-work-too-large" && failure.hasUncommitted) {
        return { choice: "commits" };
      }
      const { githubBranch } = failure;
      return githubBranch === null ? null : { choice: "none", githubBranch };
    }
    default:
      return null;
  }
}
