import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "../state/shell.ts";
import { projectOfCopy } from "./threadCopies.ts";
import { branchOfWork, shownWorkCopy, threadWorkAction, threadWorkTargets } from "./threadWork.ts";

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
const ignored = { reason: "ignored", count: 1, paths: ["node_modules/"] } as const;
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
      given: "only what Git ignores",
      change: { state: "none", savedAt: null, leftOut: [ignored] },
      action: null,
      gone: null,
    },
    {
      given: "only what stays there",
      change: { state: "none", savedAt: null, leftOut: [stash] },
      action: "wake",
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

  it("tells what another machine has when the page's own one has less", () => {
    const less = { ...copy, disk: "expired", work: { ...work, savedAt: null } } as const;
    const more = { ...copy, disk: "expired" } as const;
    const input = { copy: less, isConnected: false, isOutdated: false };
    expect(shownWorkCopy({ ...input, kept: [{ hostId: laptop, copy: less }] })).toBe(less);
    expect(
      shownWorkCopy({
        ...input,
        kept: [
          { hostId: laptop, copy: less },
          { hostId: server, copy: more },
        ],
      }),
    ).toBe(more);

    // What this client saw later is lost with the VM, and the copy is all there is.
    expect(shownWorkCopy({ ...input, copy, isOutdated: true, kept: [] })).toBeNull();
    expect(shownWorkCopy({ ...input, copy: more, isOutdated: true, kept: [] })).toBe(more);
  });

  it("names the branch until newer work arrives", () => {
    const { savedAt, threadId } = copy;
    const branch = {
      threadId,
      place: "App",
      branch: "t3code/cloud/fix",
      created: true,
      savedAt,
      isNewest: true,
    };
    const later = "2026-01-01T03:00:00.000Z";
    expect(branchOfWork([branch], threadId, work)).toBe(branch);
    expect(branchOfWork([{ ...branch, savedAt: later }], threadId, work)).not.toBeNull();
    expect(branchOfWork([branch], threadId, { ...work, savedAt: later })).toBeNull();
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
    const older = { ...copy, copyId: "copy-1" };
    const targets = threadWorkTargets(
      [
        { hostId: server, copy },
        { hostId: laptop, copy: older },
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
      ["server", "project-there"],
      ["laptop", "second-checkout"],
    ]);
  });
});
