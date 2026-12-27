import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BoatDeleteThreadError,
  type BoatDeleteThreadResult,
  type BoatProblem,
  type BoatThreadCopy,
  type BoatThreadWork,
} from "@t3tools/contracts/boat";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  deleteThroughHosts,
  hasLosses,
  lossesOfCopy,
  lossesOfVm,
  otherLossTexts,
  type SeenOfVm,
} from "./threadDelete.ts";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

const deleted: BoatDeleteThreadResult = { vm: "deleted", keptBecause: null };
const notFound: BoatDeleteThreadResult = { vm: "not-found", keptBecause: null };
const otherKey: BoatDeleteThreadResult = { vm: "kept", keptBecause: "key-not-allowed" };
const boatSays = (reason: "key-missing" | "unreachable" | "payment-required") =>
  new BoatDeleteThreadError({ failure: { reason: "boat", problem: { reason } as BoatProblem } });

const isDeleteError = Schema.is(BoatDeleteThreadError);
const away = { hostId: EnvironmentId.make("away"), error: null };

describe("deleting the VM of a cloud thread through the user's machines", () => {
  it.each([
    {
      says: "the second one has it",
      finds: [false, true],
      answers: { server: deleted },
      result: deleted,
    },
    {
      says: "the first has another key",
      finds: [true, true],
      answers: { laptop: otherKey, server: deleted },
      result: deleted,
    },
    {
      says: "no key made it",
      finds: [true, false],
      answers: { laptop: otherKey },
      result: otherKey,
    },
    {
      says: "nobody has it any more",
      finds: [false, false],
      answers: { laptop: notFound, server: notFound },
      result: notFound,
    },
    {
      says: "one is away, and another one has it",
      finds: [true],
      blocked: [away],
      answers: { laptop: deleted },
      result: deleted,
    },
    // The account of the one that nobody can ask can still have it, so the thread has to stay.
    { says: "one is away", finds: [false], blocked: [away], answers: {}, isBlocked: true },
    {
      says: "one has no key",
      finds: [boatSays("key-missing"), false],
      answers: {},
      isBlocked: true,
    },
    {
      says: "one is offline",
      finds: [boatSays("unreachable"), false],
      answers: {},
      isBlocked: false,
    },
    {
      says: "Boat refuses",
      finds: [true, true],
      answers: { laptop: boatSays("payment-required") },
      isBlocked: false,
    },
  ])("asks only who can have it when $says", async ({ answers, blocked = [], finds, ...ends }) => {
    const hosts = [laptop, server].slice(0, finds.length);
    const asked: Array<EnvironmentId> = [];
    const answerOf = <A>(answer: A | BoatDeleteThreadError) =>
      isDeleteError(answer)
        ? ({ _tag: "Failure", error: answer } as const)
        : ({ _tag: "Success", value: answer } as const);
    const deletion = await deleteThroughHosts({
      hosts,
      blocked,
      findOn: async (hostId) => answerOf(finds[hosts.indexOf(hostId)]!),
      deleteOn: async (hostId) => {
        asked.push(hostId);
        return answerOf(
          new Map<string, BoatDeleteThreadResult | BoatDeleteThreadError>(
            Object.entries(answers),
          ).get(hostId)!,
        );
      },
    });
    expect(asked).toEqual(Object.keys(answers));
    expect(deletion).toMatchObject(
      deletion._tag === "Deleted" ? { result: ends.result } : { isBlocked: ends.isBlocked },
    );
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

const unseen: SeenOfVm = {
  otherThreads: 0,
  row: null,
  isAwake: false,
  askedAt: "2026-01-01T03:00:00.000Z",
};
const now = Date.parse("2026-01-01T03:05:00.000Z");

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
    { given: "a VM that runs", change: {}, seen: { isAwake: true }, asks: true },
    { given: "a VM that nobody asked about", change: {}, seen: { askedAt: null }, asks: true },
    {
      given: "a VM that nobody asked about lately",
      change: {},
      seen: { askedAt: "2026-01-01T02:30:00.000Z" },
      asks: true,
    },
  ] as const)("needs a question with $given: $asks", ({ asks, change, ...given }) => {
    const seen = "seen" in given ? { ...unseen, ...given.seen } : unseen;
    expect(hasLosses(lossesOfCopy({ ...copy, ...change }, seen, now))).toBe(asks);
  });

  it("names what no branch can save", () => {
    const threadId = copy.threadId;
    expect(otherLossTexts(lossesOfVm({ threadId, otherThreads: 1, work: saved }, 0))).toEqual([
      "2 stashes",
      "1 other thread",
    ]);
    expect(
      otherLossTexts(lossesOfCopy({ ...copy, missing: ["other-threads"] }, unseen, now)),
    ).toEqual(["Other threads"]);
  });
});
