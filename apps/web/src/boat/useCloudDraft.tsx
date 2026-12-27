import { useAtomValue } from "@effect/atom-react";
import {
  cloudRef,
  cloudThreadSend,
  runsInCloud,
  type CloudDraft,
  type CloudTurn,
} from "@t3tools/client-runtime/boat/cloud-draft";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CloudAlertIcon } from "lucide-react";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { usePreparingComposerImages } from "../components/chat/preparingComposerImages";
import { toastManager } from "../components/ui/toast";
import {
  composerDraftHasUserContent,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { randomUUID } from "../lib/utils";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { readEnvironment, useEnvironmentConnectedWithConfig } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { isRestoringAtom } from "./takeBack";

const QUIET = { reportFailure: false, reportDefect: false };

/** In dev also the Replay agent, which stands in for both without a sign-in. */
const canRunInCloud = (driver: string) =>
  runsInCloud(driver) || (import.meta.env.DEV && driver === "acpRegistry");

// Kept outside the view, so leaving a draft and coming back does not ask again.
const startedVms = new Set<EnvironmentId>();

/** Gives the VM a head start on the message. A failure shows once there is a message to keep. */
function startVm(draftId: DraftId, draft: DraftSessionState, cloud: CloudDraft) {
  const { environmentId, host } = cloud;
  startedVms.add(environmentId);
  const ref = cloud.ref === undefined ? cloudRef(draft) : cloud.ref;
  if (cloud.ref === undefined) {
    useComposerDraftStore.getState().setDraftThreadContext(draftId, { cloud: { ...cloud, ref } });
  }
  void runAtomCommand(
    appAtomRegistry,
    boatEnvironment.startThreadVm,
    { environmentId: host.environmentId, input: { environmentId, projectId: host.projectId, ref } },
    QUIET,
  );
}

/** Lets a draft run in Cloud: starts its VM while the user types, and gives the message to the user's machine. */
export function useCloudDraft(input: {
  readonly draftId: DraftId | null;
  readonly draft: DraftSessionState | null;
  /** The project on the machine that would start the VM. */
  readonly host: ScopedProjectRef | null;
  readonly machines: ReadonlyArray<EnvironmentOption>;
  readonly hasSecuredKey: boolean;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly composerRef: { readonly current: ChatComposerHandle | null };
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  const { composerRef, draft, draftId, host, providers } = input;
  const m = useMessages();
  const cloud = (draftId !== null && !draft?.promotedTo && draft?.cloud) || null;
  const hasSavedContent = useComposerDraftStore(
    (store) =>
      cloud !== null &&
      draftId !== null &&
      composerDraftHasUserContent(store.getComposerDraft(draftId)),
  );
  const hasContent = usePreparingComposerImages(draftId ?? "").length > 0 || hasSavedContent;
  const hostId = cloud?.host.environmentId ?? null;
  const hostConnected = useEnvironmentConnectedWithConfig(hostId);
  const hostTakesSends = useAtomValue(
    serverEnvironment.configValueAtom(hostId),
    (config) => config === null || config.environment.capabilities.boatSends === true,
  );
  const blockReason =
    cloud === null
      ? null
      : input.hasSecuredKey
        ? m(msg("A saved key in this message cannot leave your machine. Remove it first."))
        : hostTakesSends
          ? null
          : m(msg("This machine needs an update before it can send to Cloud."));

  const isRestoring = useAtomValue(isRestoringAtom(draftId));

  const start = useEffectEvent(() => {
    if (draftId !== null && draft !== null && cloud !== null) startVm(draftId, draft, cloud);
  });
  const vmToStart =
    cloud !== null && hasContent && blockReason === null && hostConnected
      ? cloud.environmentId
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft gets text by typing, pasting, dictation and stashes, and its host can connect after that
  useEffect(() => {
    if (vmToStart !== null && !startedVms.has(vmToStart)) start();
  }, [vmToStart]);

  const pickCloud = () => {
    if (draftId === null || draft === null || host === null || draft.cloud) return;
    const machine = input.machines.find((candidate) => candidate.cloud);
    if (!machine) return;
    const store = useComposerDraftStore.getState();
    store.setDraftThreadContext(draftId, {
      projectRef: host,
      cloud: { environmentId: machine.environmentId, host },
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
    });
    const selected = composerRef.current?.getSendContext();
    if (selected?.multipleModelSelections) {
      const { environmentId, threadId } = draft;
      appAtomRegistry.set(
        draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId))),
        null,
      );
      toastManager.add({ type: "info", title: m(msg("Cloud runs one model for each message")) });
    }
    if (!selected || canRunInCloud(selected.selectedProvider)) return;
    const settings = readEnvironment(draft.environmentId)?.serverConfig?.settings;
    const selection =
      settings &&
      resolveProjectDefaultProviderModelSelection(
        providers.filter(({ driver }) => canRunInCloud(driver)),
        settings,
        draft.projectId,
      );
    if (selection) {
      store.setModelSelection(draftId, selection, { explicit: true, replaceOptions: true });
    }
  };
  const onEnvironmentChange = useStableCallback((environmentId: EnvironmentId) => {
    if (
      input.machines.some((machine) => machine.cloud && machine.environmentId === environmentId)
    ) {
      pickCloud();
      return;
    }
    if (cloud !== null && draftId !== null) {
      useComposerDraftStore.getState().setDraftThreadContext(draftId, { cloud: null });
    }
    input.onEnvironmentChange(environmentId);
  });

  const bannerItem: ComposerBannerStackItem | null =
    blockReason === null
      ? null
      : {
          id: "cloud-draft",
          variant: "error",
          icon: <CloudAlertIcon />,
          title: m(msg("Cloud is not available")),
          description: blockReason,
        };

  return {
    active: cloud !== null,
    onEnvironmentChange,
    /** Sends the draft to its VM through the user's machine. Null when it runs elsewhere. */
    send:
      cloud === null || draftId === null
        ? null
        : {
            /** Where the thread will be. */
            environmentId: cloud.environmentId,
            start: ({ input: turn }: { readonly input: CloudTurn }) => {
              const latest = useComposerDraftStore.getState().getDraftSession(draftId) ?? draft;
              return runAtomCommand(
                appAtomRegistry,
                boatEnvironment.sendThread,
                {
                  environmentId: cloud.host.environmentId,
                  input: cloudThreadSend({
                    cloud: latest?.cloud ?? cloud,
                    baseRef: latest === null ? null : cloudRef(latest),
                    commandId: CommandId.make(randomUUID()),
                    turn,
                  }),
                },
                QUIET,
              );
            },
          },
    sendBlockReason: blockReason ?? (isRestoring ? m(msg("Restoring attachments")) : null),
    bannerItem,
    modelDisabledReason: (instanceId: ProviderInstanceId) => {
      const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
      return cloud !== null && driver !== undefined && !canRunInCloud(driver)
        ? m(msg("Not available in Cloud"))
        : null;
    },
  };
}
