import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVm } from "@t3tools/contracts/boat";
import { describe, expect, it } from "vite-plus/test";

import {
  cloudDraftAfterChange,
  cloudDraftEnvironmentId,
  cloudDraftStep,
  needsNewVm,
  threadVmOf,
  withNextAttempt,
  type CloudDraft,
  type CloudDraftInput,
} from "./cloudDraft.ts";

const laptop = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const host = { environmentId: laptop, projectId };
const cloud: CloudDraft = {
  environmentId: cloudDraftEnvironmentId(ThreadId.make("thread"), projectId),
  host,
};

const base: CloudDraftInput = {
  hasContent: true,
  hasSecuredKey: false,
  hostConnected: true,
  vm: null,
  started: false,
  connecting: false,
  machineConnected: false,
  projectReady: false,
  known: false,
  held: false,
  moved: false,
  failure: null,
};

const inPhase = (phase: "starting" | "booting" | "cloning" | "ready"): BoatThreadVm => ({
  environmentId: cloud.environmentId,
  projectId,
  state: { phase },
});

describe("the VM of a cloud draft", () => {
  it("starts once and is found again after a reload", () => {
    expect(cloudDraftStep({ ...base, hasContent: false })).toEqual({ step: "idle" });
    // The machine's list may still hold the VM of the page before the reload, so wait for it.
    expect(cloudDraftStep({ ...base, vm: undefined })).toEqual({
      step: "waiting",
      for: "starting",
    });
    expect(cloudDraftStep(base)).toEqual({ step: "start" });
    expect(cloudDraftStep({ ...base, started: true })).toEqual({
      step: "waiting",
      for: "starting",
    });
    for (const phase of ["starting", "booting", "cloning"] as const) {
      expect(cloudDraftStep({ ...base, vm: inPhase(phase) })).toEqual({
        step: "waiting",
        for: phase,
      });
    }
    expect(cloudDraftStep({ ...base, vm: inPhase("ready") })).toEqual({ step: "connect" });
    expect(cloudDraftStep({ ...base, vm: inPhase("ready"), connecting: true }).step).toBe(
      "waiting",
    );
  });

  it("lets a send go only from the VM", () => {
    const connected = { ...base, vm: inPhase("ready"), machineConnected: true };
    expect(cloudDraftStep(connected).step).toBe("waiting");
    expect(cloudDraftStep({ ...connected, projectReady: true }).step).toBe("move");
    expect(cloudDraftStep({ ...connected, projectReady: true, hasSecuredKey: true })).toEqual({
      step: "failed",
      failure: { reason: "secured-key" },
    });
    expect(cloudDraftStep({ ...connected, moved: true }).step).toBe("ready");
  });

  it("leaves a VM that fell asleep alone until a send needs it", () => {
    const asleep = { ...base, vm: inPhase("ready"), known: true, moved: true };
    expect(cloudDraftStep(asleep).step).toBe("waiting");
    expect(cloudDraftStep({ ...asleep, vm: null }).step).toBe("waiting");
    expect(cloudDraftStep({ ...asleep, held: true }).step).toBe("connect");
    expect(cloudDraftStep({ ...asleep, held: true, vm: null }).step).toBe("start");
  });

  it("tries a refused start again under the same id, and a broken VM under a new one", () => {
    const refused: BoatThreadVm = {
      ...inPhase("starting"),
      state: { phase: "failed", failure: { reason: "template-outdated" } },
    };
    const state = {
      template: { status: "ready" as const, version: "1", outdated: false },
      sends: [],
      threadVms: [refused],
    };
    expect(cloudDraftStep({ ...base, vm: threadVmOf(state, cloud, null) }).step).toBe("failed");
    expect(cloudDraftStep({ ...base, vm: threadVmOf(state, cloud, refused) }).step).toBe("start");
    expect(needsNewVm({ reason: "template-outdated" })).toBe(false);

    expect(needsNewVm({ reason: "vm-failed" })).toBe(true);
    const second = withNextAttempt(cloud);
    // The branch may be what broke it, so the new VM takes the one that is picked now.
    expect(withNextAttempt({ ...cloud, ref: "gone" })).toEqual(second);
    expect(new Set([cloud, second, withNextAttempt(second)].map((c) => c.environmentId)).size).toBe(
      3,
    );
  });

  it("belongs to the draft until the draft goes to another machine", () => {
    const draft = { ...host, cloud };
    const vmProject = { environmentId: cloud.environmentId, projectId };
    const desktop = { environmentId: EnvironmentId.make("desktop"), projectId };
    expect(cloudDraftAfterChange(draft, { projectRef: host })).toBe(cloud);
    expect(cloudDraftAfterChange(draft, { projectRef: vmProject })).toBe(cloud);
    expect(cloudDraftAfterChange(draft, { projectRef: desktop })).toBeUndefined();
    expect(cloudDraftAfterChange({ ...vmProject, cloud }, { projectRef: host })).toBeUndefined();
    expect(cloudDraftAfterChange(draft, { environmentSelection: "auto" })).toBeUndefined();
  });
});
