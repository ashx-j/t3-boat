import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  askedLocalWork,
  cloudDraftAfterChange,
  cloudDraftEnvironmentId,
  cloudThreadSend,
  unusedVmId,
  withLocalWork,
  type CloudDraft,
} from "./cloudDraft.ts";

const projectId = ProjectId.make("project");
const host = { environmentId: EnvironmentId.make("laptop"), projectId };
const cloud: CloudDraft = {
  environmentId: cloudDraftEnvironmentId(ThreadId.make("thread"), projectId),
  host,
};

describe("the VM of a cloud draft", () => {
  it("never has the id of one that was deleted", () => {
    const second = unusedVmId(cloud.environmentId, [cloud.environmentId]);
    const third = unusedVmId(cloud.environmentId, [cloud.environmentId, second]);
    expect(new Set([cloud.environmentId, second, third]).size).toBe(3);
    expect(unusedVmId(cloud.environmentId, [])).toBe(cloud.environmentId);
  });

  it("belongs to the draft until the draft goes to another machine", () => {
    const draft = { ...host, cloud };
    const desktop = { environmentId: EnvironmentId.make("desktop"), projectId };
    expect(cloudDraftAfterChange(draft, { projectRef: host })).toBe(cloud);
    expect(cloudDraftAfterChange(draft, { projectRef: desktop })).toBeUndefined();
    expect(cloudDraftAfterChange(draft, { environmentSelection: "auto" })).toBeUndefined();
  });
});

describe("the local work of a cloud draft", () => {
  const draft = { envMode: "worktree", branch: "origin/main", worktreePath: null } as const;
  const work: BoatLocalWork = {
    commits: 1,
    checkout: "/app",
    changedFiles: 1,
    untrackedFiles: 0,
    untrackedPaths: [],
    conflictedFiles: 0,
    hasUnfinishedMerge: false,
    githubBranch: "main",
    leftBehind: { ignoredFiles: 0, ignoredPaths: [], lfsPaths: [], submodulePaths: [] },
  };
  const send = (input: Partial<Parameters<typeof cloudThreadSend>[0]>) => {
    const { launch, localWork, ref } = cloudThreadSend({
      cloud,
      draft,
      takesLocalWork: true,
      work: null,
      pullRequestUrl: null,
      commandId: CommandId.make("command"),
      turn: {
        threadId: ThreadId.make("thread"),
        message: {
          messageId: MessageId.make("message"),
          role: "user",
          text: "Hi",
          attachments: [],
        },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      ...input,
    });
    return { ref, localWork, baseRef: launch.workspaceStrategy.baseRef };
  };

  it("is sent with the base as the user sees it, and never to a VM of a named branch", () => {
    const all = { ref: null, localWork: { includeUncommitted: true }, baseRef: "origin/main" };
    expect(send({})).toEqual(all);
    const commits = { ...all, localWork: { includeUncommitted: false } };
    const heldBack = { includeUncommitted: false, wantsUncommitted: true };
    for (const merge of [{ conflictedFiles: 1 }, { hasUnfinishedMerge: true }]) {
      expect(send({ work: { ...work, ...merge } })).toEqual({ ...all, localWork: heldBack });
    }
    expect([heldBack, commits.localWork, undefined].map(askedLocalWork)).toEqual([
      "all",
      "commits",
      "none",
    ]);
    expect(send({ cloud: withLocalWork(cloud, "commits") })).toEqual(commits);
    const none = withLocalWork(cloud, "none");
    expect(send({ cloud: none, work: { ...work, githubBranch: null } })).toEqual(commits);
    expect(send({ cloud: none, work })).toEqual({
      ref: null,
      localWork: undefined,
      baseRef: "main",
    });
    const without = { ref: "main", localWork: undefined, baseRef: "main" };
    expect(send({ takesLocalWork: false })).toEqual(without);
    const started = { ...cloud, ref: "main" };
    expect(send({ cloud: started })).toEqual(without);
    const moved = withLocalWork(started, "all");
    expect(moved.environmentId).not.toBe(cloud.environmentId);
    expect(send({ cloud: moved })).toEqual(all);
  });
});
