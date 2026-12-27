import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadResult,
  type BoatProblem,
  type BoatThreadCopy,
  type BoatThreadLosses,
  type BoatThreadWork,
} from "@t3tools/contracts/boat";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/index.ts";
import { boatProblemText } from "../state/boat.ts";
import { HOST_PROBLEMS } from "./threadVmSleep.ts";
import { branchAmount, leftOutText, namedLeftOut, threadWorkAmount } from "./threadWork.ts";

const isDeleteError = Schema.is(BoatDeleteThreadError);

/** What exists nowhere else and goes with a cloud thread. */
export interface ThreadLosses {
  readonly work: BoatThreadWork | null;
  /** Null when there are some, and nobody knows how many. */
  readonly otherThreads: number | null;
  /** Whether there can be more than that. */
  readonly isUncertain: boolean;
}

export const NO_LOSSES: ThreadLosses = { work: null, otherThreads: 0, isUncertain: false };

/** For a VM that nobody can ask. `listedOthers` is how many other threads this client saw on it. */
export function lossesOfCopy(copy: BoatThreadCopy | null, listedOthers: number): ThreadLosses {
  if (copy === null) return { work: null, otherThreads: listedOthers, isUncertain: true };
  const { disk, freshness, missing, work } = copy;
  if (disk !== "kept") {
    // The rest went with the VM. What came home goes now.
    return work === null || work.savedAt === null
      ? NO_LOSSES
      : { ...NO_LOSSES, work: { ...work, leftOut: [] } };
  }
  const hasOthers = missing.includes("other-threads");
  return {
    work,
    otherThreads: listedOthers > 0 ? listedOthers : hasOthers ? null : 0,
    isUncertain: freshness !== "current" || work === null || work.state === "unreadable",
  };
}

/** What a VM that runs says itself. Null when it gave no answer. */
export function lossesOfVm(answer: BoatThreadLosses | null, listedOthers: number): ThreadLosses {
  if (answer === null) return lossesOfCopy(null, listedOthers);
  const { otherThreads, threadId, work } = answer;
  return {
    work,
    otherThreads,
    isUncertain: threadId === null || work === null || work.state === "unreadable",
  };
}

/** Whether the user has to hear of something before the delete. */
export const hasLosses = ({ isUncertain, otherThreads, work }: ThreadLosses) =>
  isUncertain ||
  otherThreads !== 0 ||
  (work !== null && (work.state !== "none" || threadWorkAmount(work) !== null));

/** What a branch cannot save, one line for each kind. */
export function otherLossTexts(
  { otherThreads, work }: ThreadLosses,
  resolve: M = mSource,
): ReadonlyArray<string> {
  return [
    ...(work === null ? [] : namedLeftOut(work).map((entry) => leftOutText(entry, resolve))),
    ...(otherThreads === null
      ? [resolve(msg("Other threads"))]
      : otherThreads === 0
        ? []
        : [
            resolve(
              msg`${plural(
                { count: otherThreads },
                {
                  one: part`${{ count: otherThreads }} other thread`,
                  other: part`${{ count: otherThreads }} other threads`,
                },
              )}`,
            ),
          ]),
  ];
}

/** The commits and changes. Null when there are none. */
export function workLossText({ work }: ThreadLosses, resolve: M = mSource): string | null {
  if (work === null || work.state === "none" || work.state === "unreadable") return null;
  return branchAmount(work, resolve) ?? resolve(msg("Work that is not on GitHub"));
}

type Answer =
  | { readonly _tag: "Success"; readonly value: BoatDeleteThreadResult }
  | { readonly _tag: "Failure"; readonly error: unknown };

type VmDelete =
  | {
      readonly _tag: "Deleted";
      readonly result: BoatDeleteThreadResult;
      /** The machines that dropped the thread with it. */
      readonly doneOn: ReadonlyArray<EnvironmentId>;
    }
  | { readonly _tag: "Failed"; readonly error: unknown };

const boatProblemOf = (error: unknown): BoatProblem | null =>
  isDeleteError(error) && error.failure.reason === "boat" ? error.failure.problem : null;

/** Whether another machine, with its own key and network, could do better. */
function liesWithHost(error: unknown): boolean {
  const problem = boatProblemOf(error);
  return problem === null ? !isDeleteError(error) : HOST_PROBLEMS.has(problem.reason);
}

/**
 * Asks one machine after the other until one has deleted the VM. A machine with another Boat account
 * says that there is no such VM, and a key deletes only what it made, so both leave it to the next.
 */
export async function deleteThroughHosts(
  hosts: ReadonlyArray<EnvironmentId>,
  deleteOn: (hostId: EnvironmentId) => Promise<Answer>,
): Promise<VmDelete | null> {
  const doneOn: Array<EnvironmentId> = [];
  let result: BoatDeleteThreadResult | null = null;
  let failed: VmDelete | null = null;
  let lacksKey: VmDelete | null = null;
  for (const hostId of hosts) {
    const answer = await deleteOn(hostId);
    if (answer._tag === "Failure") {
      const next = { _tag: "Failed", error: answer.error } as const;
      if (!liesWithHost(answer.error)) return next;
      if (boatProblemOf(answer.error)?.reason === "key-missing") lacksKey ??= next;
      else failed ??= next;
      continue;
    }
    doneOn.push(hostId);
    if (result === null || answer.value.vm !== "not-found") result = answer.value;
    if (answer.value.vm === "deleted" || answer.value.keptBecause === "not-certain") {
      return { _tag: "Deleted", result, doneOn };
    }
  }
  // The VM can be in the account of a machine that could not ask.
  if (result !== null && (failed === null || result.vm === "kept")) {
    return { _tag: "Deleted", result, doneOn };
  }
  return failed ?? lacksKey;
}

/** Whether the user would first have to give a machine another key. */
export function needsOtherKey(error: unknown): boolean {
  const reason = boatProblemOf(error)?.reason;
  return (
    reason === "key-missing" ||
    reason === "key-unreadable" ||
    reason === "key-refused" ||
    reason === "key-not-allowed"
  );
}

/** Whether the same call can work later without the user doing something. */
export function canPassLater(error: unknown): boolean {
  const reason = boatProblemOf(error)?.reason;
  return (
    !isDeleteError(error) ||
    reason === "unreachable" ||
    reason === "unexpected-answer" ||
    reason === "limit-reached"
  );
}

export function threadDeleteErrorText(error: unknown, resolve: M = mSource): string {
  if (!isDeleteError(error)) {
    return thrownErrorMessage(error, resolve) ?? resolve(msg("Your machine did not answer."));
  }
  const { failure } = error;
  switch (failure.reason) {
    case "boat":
      return boatProblemText(failure.problem, resolve);
    case "other-thread":
      return resolve(
        msg(
          "Your machine still has the cloud machine down for another thread. Try again once it has slept.",
        ),
      );
    case "not-saved":
      return resolve(msg("Your machine could not write to its disk."));
    case "unknown":
      return resolve(msg("The thread could not be deleted."));
  }
}

/** Why the VM is still in the user's Boat account. */
export const keptVmText = ({ keptBecause }: BoatDeleteThreadResult, resolve: M = mSource): string =>
  keptBecause === "key-not-allowed"
    ? resolve(msg("Another Boat API key made it, so T3 Code cannot delete it."))
    : resolve(msg("T3 Code is not certain that it belongs to this thread."));
