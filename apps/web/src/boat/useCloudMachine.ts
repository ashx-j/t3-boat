import { useAtomValue } from "@effect/atom-react";
import {
  cloudDraftEnvironmentId,
  isOnGitHub,
  selectCloudHost,
} from "@t3tools/client-runtime/boat/cloud-draft";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import { type DraftId, type DraftSessionState, useComposerDraftStore } from "../composerDraftStore";
import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";

const NO_CLOUD_ATOM = Atom.make<BoatCloudState | null>(null);

/** What the machine reports about its template and VMs. Null when it cannot start VMs for this user. */
export const cloudStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BoatCloudState | null => {
    const machine = get(environmentPresentations.presentationAtom(environmentId));
    if (
      machine?.connection.phase !== "connected" ||
      machine.serverConfig?.environment.capabilities.boat !== true ||
      !get(boatEnvironment.startThreadVm.permissionAtom(environmentId)) ||
      !get(boatEnvironment.pairThreadVm.permissionAtom(environmentId))
    ) {
      return null;
    }
    return Option.getOrNull(
      AsyncResult.value(get(boatEnvironment.cloud({ environmentId, input: {} }))),
    );
  }),
);

export const cloudStateOf = (environmentId: EnvironmentId | null) =>
  environmentId === null ? NO_CLOUD_ATOM : cloudStateAtom(environmentId);

const templatesAtom = Atom.family((key: string) =>
  Atom.make((get) =>
    (JSON.parse(key) as ReadonlyArray<EnvironmentId>).map(
      (environmentId) => get(cloudStateAtom(environmentId))?.template ?? null,
    ),
  ),
);

/**
 * Adds Cloud to the machines a draft can run on, or that a started thread runs on. `host` is the
 * project on the machine that would start the VM, null while Cloud cannot be picked.
 */
export function useCloudMachine(input: {
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject | null;
  readonly isScratch: boolean;
  readonly draftId: DraftId | null;
  readonly draft: DraftSessionState | null;
}): {
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly host: ScopedProjectRef | null;
} {
  const { draft, draftId, environmentId, machines, project } = input;
  const gt = useGT();
  const canOffer = draft !== null && !input.isScratch && isOnGitHub(project?.repositoryIdentity);
  const templates = useAtomValue(
    templatesAtom(JSON.stringify(canOffer ? machines.map((machine) => machine.environmentId) : [])),
  );
  const isSetUp = templates.some((template) => template?.status === "ready");
  const offered = useComposerDraftStore(
    (store) =>
      isSetUp &&
      (draftId === null || !isTriagePrompt(store.getComposerDraft(draftId)?.prompt ?? "")),
  );
  if (project === null) return { machines, host: null };
  const host =
    offered && draft !== null
      ? selectCloudHost(
          machines.flatMap((machine, index) => {
            const template = templates[index] ?? null;
            // The machine's first project of a repository is not always the one the draft is in.
            const projectId =
              machine.environmentId === project.environmentId ? project.id : machine.projectId;
            return projectId === null
              ? []
              : [
                  {
                    environmentId: machine.environmentId,
                    projectId,
                    isPrimary: machine.isPrimary,
                    template: template?.status ?? null,
                    outdated: template?.status === "ready" && template.outdated,
                  },
                ];
          }),
          draft.environmentId,
        )
      : null;
  const vmId =
    draft?.cloud?.environmentId ??
    (project.threadMachine ? environmentId : null) ??
    (host && draft ? cloudDraftEnvironmentId(draft.threadId, host.projectId) : null);
  if (vmId === null) return { machines, host };
  return {
    machines: [
      ...machines,
      {
        environmentId: vmId,
        projectId: draft?.cloud?.host.projectId ?? host?.projectId ?? project.id,
        label: gt`Cloud`,
        isPrimary: false,
        machine: "cloud",
        cloud: true,
        ...(draft?.cloud ? { picked: true } : {}),
      },
    ],
    host,
  };
}
