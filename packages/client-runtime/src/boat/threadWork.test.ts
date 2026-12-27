import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "../state/shell.ts";
import { projectOfCopy } from "./threadCopies.ts";
import { threadWorkAction, threadWorkAmount, threadWorkTargets } from "./threadWork.ts";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");

const work: BoatThreadWork = {
  state: "saved",
  savedAt: "2026-01-01T02:10:00.000Z",
  branch: "main",
  commits: 3,
  uncommittedFiles: 1,
  changedFiles: 6,
  additions: 40,
  deletions: 2,
  leftOut: [],
};
const stash = { reason: "stash", count: 2, paths: [] } as const;
const copy: BoatThreadCopy = {
  environmentId: EnvironmentId.make("cloud-thread"),
  threadId: ThreadId.make("thread"),
  copyId: "copy-2",
  title: "Fix the build",
  projectId: ProjectId.make("project"),
  projectTitle: "App",
  repository: "me/app",
  outcome: "completed",
  needsAnswer: false,
  endedAt: "2026-01-01T02:00:00.000Z",
  savedAt: "2026-01-01T02:10:00.000Z",
  missing: [],
  freshness: "current",
  unknownBecause: null,
  disk: "kept",
  diskKeptUntil: null,
  work,
};

describe("the work of a cloud thread that GitHub lacks", () => {
  it.each([
    { given: "no work", change: { state: "none", savedAt: null }, action: null, gone: null },
    {
      given: "only what stays there",
      change: { state: "none", savedAt: null, leftOut: [stash] },
      action: "none",
      gone: "lost",
    },
    { given: "all of it here", change: {}, action: "branch", gone: "branch" },
    {
      given: "it on its way",
      change: { state: "coming", savedAt: null },
      action: "branch",
      gone: "lost",
    },
    {
      given: "too much of it",
      change: { state: "too-large", savedAt: null },
      action: "wake",
      gone: "lost",
    },
    {
      given: "too much of it, and an earlier version here",
      change: { state: "too-large" },
      action: "branch",
      gone: "branch",
    },
  ] as const)("can be had when there is $given", ({ action, change, gone }) => {
    const changed = { ...copy, work: { ...work, ...change } };
    expect(threadWorkAction(changed)).toBe(action);
    expect(threadWorkAction({ ...changed, disk: "expired" })).toBe(gone);
  });

  it("says how much there is", () => {
    expect(threadWorkAmount(work)).toBe("3 commits, 1 change");
    expect(threadWorkAmount({ ...work, commits: 0, uncommittedFiles: 0, leftOut: [stash] })).toBe(
      "2 stashes",
    );
  });

  it("goes to a checkout of its repository, first to the project it was sent from", () => {
    const projectOn = (
      environmentId: EnvironmentId,
      id: string,
      repository = "Me/App",
    ): EnvironmentProject => ({
      ...projectOfCopy({ ...copy, projectId: ProjectId.make(id), repository }),
      environmentId,
    });
    const older = { ...copy, copyId: "copy-1", projectId: ProjectId.make("project-there") };
    const targets = threadWorkTargets(
      [
        { hostId: server, copy: older },
        { hostId: laptop, copy },
      ],
      [
        projectOn(server, "project-there"),
        projectOn(laptop, "second-checkout"),
        projectOn(laptop, "project"),
        projectOn(laptop, "fork", "you/app"),
        projectOn(laptop, "similar", "some-me/app"),
      ],
      copy,
    );
    expect(targets.map(({ hostId, project }) => [hostId, project.id])).toEqual([
      ["laptop", "project"],
      ["laptop", "second-checkout"],
      ["server", "project-there"],
    ]);
  });
});
