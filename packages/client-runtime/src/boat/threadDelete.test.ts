import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadResult,
  type BoatProblem,
  type BoatThreadCopy,
  type BoatThreadWork,
} from "@t3tools/contracts/boat";
import { describe, expect, it } from "vite-plus/test";

import {
  deleteThroughHosts,
  hasLosses,
  lossesOfCopy,
  lossesOfVm,
  otherLossTexts,
} from "./threadDelete.ts";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

const deleted: BoatDeleteThreadResult = { vm: "deleted", keptBecause: null };
const notFound: BoatDeleteThreadResult = { vm: "not-found", keptBecause: null };
const otherKey: BoatDeleteThreadResult = { vm: "kept", keptBecause: "key-not-allowed" };
const boatSays = (reason: "key-missing" | "unreachable" | "payment-required") =>
  new BoatDeleteThreadError({ failure: { reason: "boat", problem: { reason } as BoatProblem } });

describe("deleting the VM of a cloud thread through the user's machines", () => {
  it.each([
    { says: "the first one did it", answers: [deleted], asks: 1, result: deleted },
    {
      says: "the first has another account",
      answers: [notFound, deleted],
      asks: 2,
      result: deleted,
    },
    { says: "the first has another key", answers: [otherKey, deleted], asks: 2, result: deleted },
    { says: "no key made it", answers: [otherKey, notFound], asks: 2, result: otherKey },
    {
      says: "one has no key",
      answers: [boatSays("key-missing"), notFound],
      asks: 2,
      result: notFound,
    },
    // The first one's account can still have it, so the thread has to stay.
    { says: "one is offline", answers: [boatSays("unreachable"), notFound], asks: 2, result: null },
    {
      says: "Boat refuses",
      answers: [boatSays("payment-required"), deleted],
      asks: 1,
      result: null,
    },
  ])("goes on until it is certain when $says", async ({ answers, asks, result }) => {
    let asked = 0;
    const deletion = await deleteThroughHosts([laptop, server], async () => {
      const answer = answers[asked++]!;
      return "vm" in answer
        ? { _tag: "Success", value: answer }
        : { _tag: "Failure", error: answer };
    });
    expect(asked).toBe(asks);
    expect(deletion?._tag === "Deleted" ? deletion.result : null).toEqual(result);
  });
});

const clean: BoatThreadWork = {
  state: "none",
  savedAt: null,
  branch: "main",
  commits: 0,
  uncommittedFiles: 0,
  changedFiles: 0,
  additions: 0,
  deletions: 0,
  leftOut: [{ reason: "ignored", count: 1, paths: ["node_modules/"] }],
};
const saved: BoatThreadWork = {
  ...clean,
  state: "saved",
  savedAt: "2026-01-01T02:10:00.000Z",
  commits: 3,
  leftOut: [{ reason: "stash", count: 2, paths: [] }],
};
const copy: BoatThreadCopy = {
  environmentId: EnvironmentId.make("cloud-thread"),
  threadId: ThreadId.make("thread"),
  copyId: "copy",
  title: "Fix the build",
  projectId: ProjectId.make("project"),
  projectTitle: "App",
  repository: "me/app",
  outcome: "completed",
  needsAnswer: false,
  endedAt: "2026-01-01T02:00:00.000Z",
  savedAt: "2026-01-01T02:10:00.000Z",
  missing: ["tool-output", "diffs"],
  freshness: "current",
  unknownBecause: null,
  disk: "kept",
  diskKeptUntil: null,
  work: clean,
};

describe("what goes with a cloud thread", () => {
  it.each([
    { given: "a finished thread with clean work", change: {}, asks: false },
    { given: "unpushed work", change: { work: saved }, asks: true },
    { given: "another thread", change: { missing: ["other-threads"] }, asks: true },
    { given: "a VM that ran on", change: { freshness: "older" }, asks: true },
    { given: "a VM that could not look", change: { work: null }, asks: true },
    { given: "a lost VM without work", change: { disk: "expired", work: null }, asks: false },
    {
      given: "a lost VM whose work came home",
      change: { disk: "expired", work: saved },
      asks: true,
    },
  ] as const)("needs a question with $given: $asks", ({ asks, change }) => {
    expect(hasLosses(lossesOfCopy({ ...copy, ...change }, 0))).toBe(asks);
  });

  it("names what no branch can save", () => {
    const threadId = copy.threadId;
    expect(otherLossTexts(lossesOfVm({ threadId, otherThreads: 1, work: saved }, 0))).toEqual([
      "2 stashes",
      "1 other thread",
    ]);
    expect(otherLossTexts(lossesOfCopy({ ...copy, missing: ["other-threads"] }, 0))).toEqual([
      "Other threads",
    ]);
  });
});
