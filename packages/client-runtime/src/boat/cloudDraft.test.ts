import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import { projectLocalWork } from "./localWork.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { v2Project } from "../state/orchestrationV2TestFixtures.ts";
import { describe, expect, it } from "vite-plus/test";
import { cloudConversationMessages } from "./threadMove.ts";

import {
  askedLocalWork,
  cloudDraftAfterChange,
  cloudDraftEnvironmentId,
  cloudThreadSend,
  cloudSetupStep,
  describeCloudProject,
  selectCloudHost,
  restoreCloudDraft,
  type CloudHost,
  unusedVmId,
  withLocalWork,
  type CloudDraft,
} from "./cloudDraft.ts";

const projectId = ProjectId.make("project");
const host = { environmentId: EnvironmentId.make("laptop"), projectId };
const cloud: CloudDraft = {
  environmentId: cloudDraftEnvironmentId(ThreadId.make("thread"), projectId),
  source: host,
  starterId: host.environmentId,
};

describe("the VM of a cloud draft", () => {
  it("keeps the VM and first message when loading an older draft", () => {
    const saved = {
      environmentId: cloud.environmentId,
      host,
      isStarted: true,
      handedOver: ["first"],
    };
    expect(restoreCloudDraft(saved)).toEqual({ ...cloud, isStarted: true, handedOver: ["first"] });
  });

  it("waits for one setup step, lets a ready machine take over and pins the first fork", () => {
    const ready: CloudHost = {
      environmentId: EnvironmentId.make("desktop"),
      isPrimary: false,
      supportsProjects: true,
      hasAgent: true,
      loadFailed: false,
      canSend: true,
      canSaveKey: true,
      canSetUp: true,
      template: { status: "ready", outdated: false, version: "1" },
    };
    const local: CloudHost = {
      ...ready,
      isPrimary: true,
      environmentId: host.environmentId,
      template: { status: "building", phase: "starting" },
    };
    const draft = { ...cloud, project: { source: "empty" as const, title: "Scratch" } };
    expect(selectCloudHost([local, ready], host.environmentId, draft)).toBe(ready);
    expect(selectCloudHost([local, ready], host.environmentId, { ...draft, isStarted: true })).toBe(
      local,
    );
    expect(
      selectCloudHost([ready], host.environmentId, { ...draft, handedOver: ["text"] }),
    ).toBeNull();
    expect(selectCloudHost([{ ...ready, supportsProjects: false }], host.environmentId)).toBeNull();
    const upload = {
      file: null,
      uploadedAttachmentId: "file",
      uploadEnvironmentId: host.environmentId,
    };
    expect(selectCloudHost([local, ready], host.environmentId, draft, [upload])).toBe(local);
    expect(selectCloudHost([ready], host.environmentId, draft, [upload])).toBeNull();
    expect(
      selectCloudHost([local, ready], host.environmentId, draft, [{ ...upload, file: {} }]),
    ).toBe(ready);
    expect(cloudSetupStep({ ...ready, template: null, loadFailed: true })).toBe("unavailable");
    expect(cloudSetupStep({ ...ready, hasAgent: false })).toBe("agent");
    expect(cloudSetupStep({ ...ready, supportsProjects: false })).toBe("update-server");
    expect(cloudSetupStep({ ...ready, canSend: false })).toBe("permission");
    expect(
      cloudSetupStep({
        ...ready,
        template: { status: "unavailable", problem: { reason: "key-refused" } },
      }),
    ).toBe("key");
    expect(
      cloudSetupStep({ ...ready, template: { status: "ready", version: "0", outdated: true } }),
    ).toBe("update");
  });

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
    const { launch, localWork, project } = cloudThreadSend({
      cloud,
      draft,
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
    return {
      ...(project && { project }),
      ...(launch.workspaceStrategy.type === "root" && { root: true }),
      localWork,
      baseRef:
        launch.workspaceStrategy.type === "worktree" ? launch.workspaceStrategy.baseRef : undefined,
    };
  };

  it("excludes env changes from the current checkout and leaves other branches unknown", () => {
    const status = {
      isRepo: true,
      isDefaultRef: true,
      refName: "main",
      hasPrimaryRemote: true,
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 0,
      pr: null,
      hasWorkingTreeChanges: true,
      workingTree: {
        insertions: 1,
        deletions: 0,
        files: ["app/.ENV.local", ".env/keys", ".envrc"].map((path) => ({
          path,
          insertions: 1,
          deletions: 0,
        })),
      },
    };
    expect(projectLocalWork(status, "origin/main", "/app")).toMatchObject({
      commits: 2,
      changedFiles: 1,
      leftBehind: { ignoredPaths: ["app/.ENV.local", ".env/keys"] },
    });
    expect(projectLocalWork(status, "other", "/app")).toBeNull();
    expect(
      projectLocalWork({ ...status, hasUpstream: false }, null, "/app")?.githubBranch,
    ).toBeNull();
  });

  it("sends local work from the project machine only when GitHub may lack something", () => {
    const project = describeCloudProject({
      ...v2Project,
      environmentId: host.environmentId,
      workspaceRoot: "C:\\repo\\app",
      repositoryIdentity: {
        rootPath: "C:\\repo",
        canonicalKey: "github.com/upstream/repo",
        origin: { canonicalKey: "github.com/fork/repo" },
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:fork/repo.git",
        },
      },
    });
    const remote = { ...cloud, starterId: EnvironmentId.make("desktop"), project };
    expect(send({ cloud: remote, draft: { ...draft, envMode: "local" } })).toMatchObject({
      baseRef: "main",
      localWork: { transferFrom: host.environmentId, includeUncommitted: true },
      project: {
        environmentId: host.environmentId,
        repositoryUrl: "https://github.com/fork/repo",
        subdirectory: "app",
      },
    });
    const clean = { ...work, commits: 0, changedFiles: 0 };
    expect(send({ cloud: remote, work: clean }).localWork).toBeUndefined();
    expect(
      send({ cloud: remote, work: { ...clean, githubBranch: null } }).localWork?.transferFrom,
    ).toBe(host.environmentId);
    expect(send({ cloud: remote, work: { ...clean, commits: 1 } }).localWork?.transferFrom).toBe(
      host.environmentId,
    );
    expect(
      send({ cloud: { ...remote, localWork: "commits" }, work: { ...clean, changedFiles: 1 } })
        .localWork,
    ).toBeUndefined();
    const empty = { source: "empty" as const, title: "Scratch", environmentId: host.environmentId };
    expect(send({ cloud: { ...remote, project: empty } })).toEqual({ project: empty, root: true });
    expect(send({ cloud: { ...cloud, project: empty } })).toEqual({ root: true });
  });

  it("is sent with the base as the user sees it, and without what the user leaves here", () => {
    const all = { localWork: { includeUncommitted: true }, baseRef: "origin/main" };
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
      localWork: undefined,
      baseRef: "main",
    });
    expect(send({ cloud: withLocalWork(none, "all") })).toEqual(all);
  });
});

it("keeps the newest conversation within the import limits, counting escaped UTF-8 bytes", () => {
  const message = { role: "user" as const, text: "old", createdAt: "2026-01-01T00:00:00Z" };
  const last = { ...message, text: "latest" };
  const small = cloudConversationMessages([...Array.from({ length: 2000 }, () => message), last]);
  expect(small).toHaveLength(2000);
  expect(small.at(-1)).toEqual(last);
  const large = { ...message, text: '界"'.repeat(100_001) };
  const recent = cloudConversationMessages([...Array.from({ length: 10 }, () => large), last]);
  expect(recent).toHaveLength(9);
  expect(recent[0]?.text).toHaveLength(200_000);
  expect(recent.at(-1)).toEqual(last);
});
