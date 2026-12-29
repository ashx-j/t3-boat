import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy, BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "../state/shell.ts";
import { projectOfCopy } from "./threadCopies.ts";
import {
  canFetchWork,
  hasAllWork,
  liveThreadWork,
  shownWorkCopy,
  resultTargets,
  threadWorkAction,
  threadWorkTargets,
  workKey,
} from "./threadWork.ts";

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
    {
      given: "nothing new on its branch, and an earlier one here",
      change: { state: "none", leftOut: [stash] },
      action: "branch",
      gone: "branch",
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

  it.each([
    { given: "the same work", change: {}, has: true },
    {
      given: "newer work",
      change: { commits: 4, savedAt: "2026-01-01T03:00:00.000Z" },
      has: false,
    },
    { given: "newer work on its way", change: { state: "coming" }, has: false },
    { given: "newer work that is too large", change: { state: "too-large" }, has: false },
    {
      given: "the same work after another stop",
      change: { savedAt: "2026-01-01T03:00:00.000Z" },
      has: true,
    },
  ] as const)("is all in the user's branch with $given: $has", ({ change, has }) => {
    const { endedAt, savedAt, threadId } = copy;
    const branch = {
      threadId,
      place: "App",
      workKey: workKey(endedAt, work),
      branch: "t3code/cloud/fix",
      created: true,
      savedAt,
    };
    const later = {
      ...copy,
      savedAt: "savedAt" in change || "state" in change ? "2026-01-01T03:00:00.000Z" : savedAt,
      work: { ...work, ...change },
    };
    expect(hasAllWork(branch, later)).toBe(has);
  });

  it("comes from the VM when it runs, or when it sleeps without a copy that tells", () => {
    const source = { ...copy, source: "github", starterId: server } as const;
    const running = { source, copy, isOutdated: false, isConnected: true, isAsleep: false };
    const answer = { endedAt: copy.endedAt, work: { ...work, savedAt: null } };
    const live = liveThreadWork({ ...running, answer });
    expect(live).toMatchObject({ savedAt: null, work: { commits: 3 } });
    const nothing = { ...answer, work: { ...answer.work, state: "none" } } as const;
    expect(liveThreadWork({ ...running, answer: nothing })).toBeNull();
    expect(liveThreadWork({ ...running, answer: null })).toBeNull();

    const branch = {
      threadId: copy.threadId,
      place: "App",
      branch: "t3code/cloud/fix",
      created: true,
      savedAt: copy.savedAt,
    };
    const has = (key: string) => live && hasAllWork({ ...branch, workKey: key }, live);
    expect(has(workKey(copy.endedAt, work))).toBe(true);
    expect(has(workKey(copy.endedAt, { ...work, commits: 2 }))).toBe(false);

    const asleep = { ...running, isConnected: false, isAsleep: true, answer: null };
    expect(liveThreadWork(asleep)).toBeNull();
    expect(liveThreadWork({ ...asleep, isAsleep: false, copy: null })).toBeNull();
    for (const change of [{ copy: null }, { isOutdated: true }]) {
      const unknown = liveThreadWork({ ...asleep, ...change });
      expect(unknown?.work).toBeNull();
      expect(unknown && canFetchWork(unknown, "asleep")).toBe(true);
      // Waking it can lose the work.
      expect(unknown && canFetchWork(unknown, "failed")).toBe(false);
    }
    const onlyThere = { ...copy, work: { ...work, state: "too-large", savedAt: null } } as const;
    expect(threadWorkAction(onlyThere, true)).toBe("branch");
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
    const source = {
      ...copy,
      source: "github" as const,
      starterId: server,
      projectEnvironmentId: laptop,
    };
    const projects = [
      projectOn(server, "elsewhere"),
      projectOn(laptop, "project"),
      projectOn(laptop, "fork", "you/app"),
      projectOn(copy.environmentId, "project"),
    ];
    expect(
      resultTargets(source, projects, new Set([server, laptop, copy.environmentId])).map(
        ({ hostId }) => hostId,
      ),
    ).toEqual([laptop, server]);
    expect(resultTargets(source, projects, new Set([server])).map(({ hostId }) => hostId)).toEqual([
      server,
    ]);
    const older = {
      ...copy,
      copyId: "copy-1",
      work: { ...work, savedAt: "2026-01-01T01:10:00.000Z" },
    };
    const input = [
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
    ] as const;
    const targetsOf = (shown: BoatThreadCopy) =>
      threadWorkTargets(...input, shown).map(({ hostId, project }) => [hostId, project.id]);
    expect(targetsOf(copy)).toEqual([
      ["laptop", "project"],
      ["server", "project-there"],
      ["laptop", "second-checkout"],
    ]);
    // No machine can get newer work than it has any more.
    expect(targetsOf({ ...copy, disk: "expired" })[0]).toEqual(["server", "project-there"]);
  });
});
