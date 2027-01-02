import { useAtomValue } from "@effect/atom-react";
import {
  cloudDraftEnvironmentId,
  cloudSetupStep,
  describeCloudProject,
  selectCloudHost,
} from "@t3tools/client-runtime/boat/cloud-draft";
import { BOAT_MACHINES } from "@t3tools/client-runtime/state/boat";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { flushSync } from "react-dom";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";

import { useEnvironmentLabel } from "../state/environments";
import { cloudStateAtom } from "./cloudState";
import { ownLocalWork } from "./localWorkChoice";
import { cloudHostsAtom, putDraftInCloud } from "./pickCloud";

export function useCloudMachine({
  draft,
  environmentId,
  machines,
  project,
}: {
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly draft: DraftSessionState | null;
}): ReadonlyArray<EnvironmentOption> {
  const gt = useGT();
  const cloud = draft?.promotedTo ? undefined : draft?.cloud;
  const vmPhase = useAtomValue(cloudStateAtom(cloud?.starterId ?? environmentId), (state) =>
    cloud
      ? state?.threadVms.find((vm) => vm.environmentId === cloud.environmentId)?.state.phase
      : undefined,
  );
  const isStarting = vmPhase === "starting" || vmPhase === "booting" || vmPhase === "cloning";
  const source = useEnvironmentLabel(cloud?.source.environmentId ?? null);
  const startOnPick = useAtomValue(cloudHostsAtom, (hostsFor) => {
    if (!project || !draft || draft.cloud) return null;
    const source = { environmentId: project.environmentId, projectId: project.id };
    const host = selectCloudHost(hostsFor(source), source.environmentId, {
      source,
      starterId: null,
      environmentId: cloudDraftEnvironmentId(draft.threadId, project.id),
      project: describeCloudProject(project),
    });
    return host?.vmStartup === "select" ? host.environmentId : null;
  });
  if (!project || (!draft && !project.threadMachine)) return machines;
  const cloudId = draft
    ? (draft.cloud?.environmentId ?? cloudDraftEnvironmentId(draft.threadId, project.id))
    : environmentId;
  return [
    ...machines.filter((machine) => machine.environmentId !== cloudId),
    {
      environmentId: cloudId,
      projectId: project.id,
      label: startOnPick
        ? gt`Cloud · Starts a VM`
        : isStarting
          ? gt`Cloud · Starting`
          : vmPhase === "ready"
            ? gt`Cloud · Ready`
            : gt`Cloud`,
      ...(isStarting && { busy: true }),
      ...(source &&
        cloud?.project?.source !== "empty" && {
          hint: gt`Ignored files and changes to .env files stay on ${{ machine: source }}.`,
        }),
      isPrimary: false,
      machine: "cloud",
      cloud: true,
      ...(startOnPick && { startOnPick }),
      ...(draft?.cloud ? { picked: true } : {}),
    },
  ];
}

export function useCloudLoadTarget(
  preference: ClientSettings["cloudLoadPreference"],
  draftId: DraftId | null,
  draft: DraftSessionState | null,
  project: EnvironmentProject | null,
  instanceId: ProviderInstanceId | null,
  model: string | null,
) {
  const hostsFor = useAtomValue(cloudHostsAtom, (hosts) =>
    preference && draftId && !draft?.promotedTo ? hosts : null,
  );
  if (!hostsFor || !draftId || !draft || !project || !instanceId) return;
  const source = { environmentId: project.environmentId, projectId: project.id };
  const placement = {
    source,
    starterId: null,
    environmentId: cloudDraftEnvironmentId(draft.threadId, project.id),
    project: describeCloudProject(project),
  };
  const host = selectCloudHost(hostsFor(source), source.environmentId, placement);
  if (
    !host ||
    cloudSetupStep(host, placement) !== "ready" ||
    !host.agents.some(
      (agent) =>
        agent.instanceId === instanceId &&
        (!model || agent.models.some((entry) => entry.slug === model)),
    )
  )
    return;
  return {
    preference,
    cpuCount: BOAT_MACHINES[host.machineSize].cpus,
    starterId: host.environmentId,
    place: (selection: ModelSelection, runtimeMode: RuntimeMode) => {
      if (selection.instanceId !== instanceId) return;
      const store = useComposerDraftStore.getState();
      const picked = flushSync(() => {
        const target = putDraftInCloud(
          draftId,
          project,
          ownLocalWork(draftId, source),
          host.environmentId,
        );
        if (target && host.environmentId !== source.environmentId) {
          store.setRuntimeMode(draftId, runtimeMode);
          store.setModelSelection(draftId, selection, { explicit: true, replaceOptions: true });
        }
        return target;
      });
      if (!picked) return;
      // Local commands and cancelled sends must not leave the next keystroke able to start a VM.
      return () => {
        const latest = useComposerDraftStore.getState().getDraftSession(draftId);
        if (
          latest?.cloud?.environmentId === picked.id &&
          !latest.promotedTo &&
          !latest.cloud.isStarted
        ) {
          store.setDraftThreadContext(draftId, { environmentSelection: "auto" });
        }
      };
    },
  };
}
