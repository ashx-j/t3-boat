import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BoatThreadBranchError,
  type BoatThreadCopy,
  type BoatThreadWork,
} from "@t3tools/contracts/boat";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/index.ts";
import type { EnvironmentProject } from "../state/shell.ts";
import { isCheckoutOf } from "./cloudDraft.ts";
import type { CloudThreadCopy } from "./threadCopies.ts";

type LeftOut = BoatThreadWork["leftOut"][number];

const isBranchError = Schema.is(BoatThreadBranchError);

/**
 * What the user can do about work that GitHub lacks: get it as a branch, wake the only machine that
 * has it, or nothing, because it is lost or stays on the VM by its nature.
 */
export type ThreadWorkAction = "branch" | "wake" | "lost" | "none";

export function threadWorkAction({ disk, work }: BoatThreadCopy): ThreadWorkAction | null {
  if (work === null || (work.state === "none" && work.leftOut.length === 0)) return null;
  if (work.state === "none") return disk === "kept" ? "none" : "lost";
  if (work.savedAt !== null) return "branch";
  if (disk !== "kept") return "lost";
  return work.state === "saved" || work.state === "coming" ? "branch" : "wake";
}

/** A checkout in which one of the user's machines can make the branch. */
export interface ThreadWorkTarget {
  readonly hostId: EnvironmentId;
  readonly project: EnvironmentProject;
}

/** The project that the thread was sent from comes first, then those whose machine has the same copy. */
export function threadWorkTargets(
  kept: ReadonlyArray<CloudThreadCopy>,
  projects: ReadonlyArray<EnvironmentProject>,
  shown: BoatThreadCopy,
): ReadonlyArray<ThreadWorkTarget> {
  const rank = ({ copy, project }: { readonly copy: BoatThreadCopy } & ThreadWorkTarget) =>
    (copy.copyId === shown.copyId ? 0 : 2) + (project.id === copy.projectId ? 0 : 1);
  return kept
    .filter(({ copy }) => copy.threadId === shown.threadId && threadWorkAction(copy) === "branch")
    .flatMap(({ copy, hostId }) =>
      projects
        .filter(
          (project) =>
            project.environmentId === hostId &&
            project.archivedAt == null &&
            isCheckoutOf(project.repositoryIdentity, shown.repository),
        )
        .map((project) => ({ copy, hostId, project })),
    )
    .sort((a, b) => rank(a) - rank(b))
    .map(({ hostId, project }) => ({ hostId, project }));
}

function commitsText(count: number, resolve: M) {
  return resolve(
    msg`${plural(
      { count },
      { one: part`${{ count }} commit`, other: part`${{ count }} commits` },
    )}`,
  );
}

/** One kind of what no branch can bring, with its number. */
export function leftOutText({ count, reason }: LeftOut, resolve: M = mSource): string {
  switch (reason) {
    case "too-large":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} large file`, other: part`${{ count }} large files` },
        )}`,
      );
    case "conflict":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} file with merge conflicts`,
            other: part`${{ count }} files with merge conflicts`,
          },
        )}`,
      );
    case "submodule":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} submodule`, other: part`${{ count }} submodules` },
        )}`,
      );
    case "nested-repository":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} nested repository`,
            other: part`${{ count }} nested repositories`,
          },
        )}`,
      );
    case "lfs":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} Git LFS file`, other: part`${{ count }} Git LFS files` },
        )}`,
      );
    case "filter":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} file that a Git filter converts`,
            other: part`${{ count }} files that a Git filter converts`,
          },
        )}`,
      );
    case "staged":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} staged file that changed again`,
            other: part`${{ count }} staged files that changed again`,
          },
        )}`,
      );
    case "other-worktrees":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`Changes in ${{ count }} other worktree`,
            other: part`Changes in ${{ count }} other worktrees`,
          },
        )}`,
      );
    case "other-branches":
      return resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} commit on other branches`,
            other: part`${{ count }} commits on other branches`,
          },
        )}`,
      );
    case "stash":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} stash`, other: part`${{ count }} stashes` },
        )}`,
      );
    case "other":
      return resolve(
        msg`${plural(
          { count },
          { one: part`${{ count }} more item`, other: part`${{ count }} more items` },
        )}`,
      );
  }
}

/** The numbers of what GitHub lacks, in one short line. Null when the VM could not count it. */
export function threadWorkAmount(work: BoatThreadWork, resolve: M = mSource): string | null {
  const { commits, leftOut, uncommittedFiles } = work;
  const parts = [
    ...(commits > 0 ? [commitsText(commits, resolve)] : []),
    ...(uncommittedFiles > 0
      ? [
          resolve(
            msg`${plural(
              { count: uncommittedFiles },
              {
                one: part`${{ count: uncommittedFiles }} change`,
                other: part`${{ count: uncommittedFiles }} changes`,
              },
            )}`,
          ),
        ]
      : []),
  ];
  if (parts.length > 0) return parts.join(", ");
  return leftOut.length === 0
    ? null
    : leftOut.map((entry) => leftOutText(entry, resolve)).join(", ");
}

/** Why there is no branch, and what helps. */
export function threadBranchErrorText(error: unknown, resolve: M = mSource): string {
  if (!isBranchError(error)) {
    return (
      thrownErrorMessage(error, resolve) ?? resolve(msg("The branch could not be made. Try again."))
    );
  }
  const { failure } = error;
  switch (failure.reason) {
    case "no-work":
      return resolve(msg("GitHub has all of this thread's work by now."));
    case "only-on-vm":
      return resolve(msg("Only the cloud machine has this work. Wake it to get the work."));
    case "not-here-yet":
      return resolve(msg("Boat did not give this work yet. Try again."));
    case "project-not-found":
      return resolve(msg("This project is no longer on that machine."));
    case "other-repository":
      return resolve(msg("This project's folder belongs to another repository."));
    case "base-missing":
      return resolve(msg("The work builds on a commit that GitHub no longer has."));
    case "checkout-behind":
      return resolve(
        msg("This checkout is too far behind GitHub. Run git fetch in it, then try again."),
      );
    case "github-unreachable":
      return resolve(
        msg(
          "This checkout lacks a commit, and GitHub did not give it. Check the sign-in to GitHub.",
        ),
      );
    case "partial-clone":
      return resolve(msg("This checkout is a partial clone and lacks files. A full clone works."));
    case "not-accepted":
      return resolve(
        msg("T3 Code refused this work, because it is too large, damaged or not safe."),
      );
    case "git-failed":
      return resolve(msg`Git could not make the branch: ${{ message: failure.message }}`);
    case "unknown":
      return resolve(msg("The branch could not be made. Try again."));
  }
}
