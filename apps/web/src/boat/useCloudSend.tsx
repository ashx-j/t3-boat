import { useAtomValue } from "@effect/atom-react";
import { cloudDraftEnvironmentId } from "@t3tools/client-runtime/boat/cloud-draft";
import {
  needsNewVm,
  nextVmId,
  threadSendFailureText,
} from "@t3tools/client-runtime/boat/thread-sends";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommand,
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { type EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadSendError, type BoatDiscardSendResult } from "@t3tools/contracts/boat";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { msg, useMessages } from "gt-react";
import { CloudAlertIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { putMessageInComposer } from "../components/chat/chatViewSend";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { assetEnvironment } from "../state/assets";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { sentThreads } from "../state/threads";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import type { ChatMessage } from "../types";
import { takingBackAtom, threadSends } from "./threadSends";

const isSendError = Schema.is(BoatThreadSendError);

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false, reportDefect: false });

function setTakingBack(environmentId: EnvironmentId, taking: boolean) {
  const others = appAtomRegistry.get(takingBackAtom).filter((id) => id !== environmentId);
  appAtomRegistry.set(takingBackAtom, taking ? [...others, environmentId] : others);
}

/** What a cloud thread shows while the user's machine still keeps its first message. */
export function useCloudSend(threadRef: ScopedThreadRef) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const handleNewThread = useNewThreadHandler();
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const [busy, setBusy] = useState(false);
  const listed = useAtomValue(threadSends.sendAtom(environmentId));
  const entry = listed?.send.threadId === threadId ? listed : null;
  const standsIn = useAtomValue(
    sentThreads.standsInAtom(environmentId),
    (shown) => shown?.send.threadId === threadId,
  );
  const start = useAtomValue(sentThreads.messageStartAtom(environmentId));
  const hasConfig = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config !== null,
  );
  const state = entry?.send.state ?? null;
  const failure = state?.phase === "failed" ? state.failure : null;
  const isUnsent = standsIn && state?.phase !== "sent";

  const showError = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? undefined,
      }),
    );
  };

  const retry = async () => {
    if (entry === null || failure === null) return;
    const retryOn = (newEnvironmentId?: EnvironmentId) =>
      run(boatEnvironment.retrySend, {
        environmentId: entry.hostId,
        input: { environmentId, ...(newEnvironmentId ? { newEnvironmentId } : {}) },
      });
    setBusy(true);
    const newVm = needsNewVm(failure) ? nextVmId(environmentId) : undefined;
    const result = await retryOn(newVm);
    if (result._tag === "Success") {
      // The thread goes on under the new VM, and with it what the user typed meanwhile.
      if (newVm !== undefined) {
        useComposerDraftStore
          .getState()
          .moveComposerContent(threadRef, { environmentId: newVm, threadId });
      }
    } else {
      const error = squashAtomCommandFailure(result);
      const reason = isSendError(error) ? error.failure.reason : null;
      const again = reason === "may-be-sent" && newVm !== undefined ? await retryOn() : result;
      if (again._tag === "Failure" && reason !== "sent") {
        showError(m(msg("The message could not be sent again")), again);
      }
    }
    setBusy(false);
  };

  const putInDraft = async (
    { hostId, send }: NonNullable<typeof entry>,
    { launch, mayHaveArrived, ref }: BoatDiscardSendResult,
  ) => {
    const { projectId } = send;
    const host = { environmentId: hostId, projectId };
    const baseRef = launch.workspaceStrategy.baseRef ?? null;
    const opened = await handleNewThread(host, {
      branch: baseRef,
      worktreePath: null,
      envMode: baseRef === null ? "local" : "worktree",
      replace: true,
    });
    if (opened === null) return;
    const { draftId } = opened;
    const store = useComposerDraftStore.getState();
    const keepsVm = !mayHaveArrived && (failure === null || !needsNewVm(failure));
    store.setDraftThreadContext(draftId, {
      cloud: keepsVm
        ? { environmentId, host, ref }
        : { environmentId: cloudDraftEnvironmentId(opened.threadId, projectId), host },
      environmentSelection: "manual",
      loadBalancedEnvironmentId: null,
      ...(launch.runtimeMode === null ? {} : { runtimeMode: launch.runtimeMode }),
    });
    if (launch.modelSelection !== null) {
      store.setModelSelection(draftId, launch.modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    store.moveComposerContent(threadRef, draftId);
    const message = launch.initialMessage;
    const { error } = await putMessageInComposer({
      message,
      environmentId: hostId,
      threadId,
      draftTarget: draftId,
      composerHasPendingAttachments: false,
      createAssetUrl,
    });
    if (error === null) return;
    const typed = store.getComposerDraft(draftId)?.prompt ?? "";
    store.setPrompt(draftId, typed === "" ? message.text : `${typed}\n\n${message.text}`);
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("The attachments of your message could not be restored")),
        description: error,
      }),
    );
  };

  const takeBack = async () => {
    if (entry === null) return;
    setBusy(true);
    setTakingBack(environmentId, true);
    const result = await run(boatEnvironment.discardSend, {
      environmentId: entry.hostId,
      input: { environmentId },
    });
    if (result._tag === "Success") await putInDraft(entry, result.value);
    else showError(m(msg("The message could not be taken back")), result);
    setTakingBack(environmentId, false);
    setBusy(false);
  };

  const message: ChatMessage | null =
    start?.threadId === threadId
      ? {
          id: MessageId.make(`boat-send:${threadId}`),
          role: "user",
          text: start.text,
          attachments: start.attachments.map(({ name, sizeBytes }, index) => ({
            type: "file",
            id: ChatAttachmentId.make(`boat-send-${threadId}-${index}`),
            name,
            mimeType: "application/octet-stream",
            sizeBytes,
          })),
          runId: null,
          streaming: false,
          createdAt: start.createdAt,
          updatedAt: start.createdAt,
        }
      : null;

  const progress =
    state?.phase === "waiting"
      ? m(msg("Starting Cloud"))
      : state?.phase === "sent"
        ? m(msg("Connecting to Cloud"))
        : m(msg("Sending"));
  const takeBackButton = (
    <Button size="xs" variant="ghost" disabled={busy} onClick={() => void takeBack()}>
      {failure === null ? m(msg("Cancel")) : m(msg("Edit message"))}
    </Button>
  );
  const bannerItem: ComposerBannerStackItem | null = !isUnsent
    ? null
    : failure === null
      ? {
          id: "cloud-send",
          variant: "info",
          icon: <Spinner size="xs" aria-hidden="true" />,
          title: <span aria-live="polite">{progress}</span>,
          actions: takeBackButton,
        }
      : {
          id: "cloud-send",
          variant: "error",
          icon: <CloudAlertIcon />,
          title: m(msg("Message not sent")),
          description: threadSendFailureText(failure, m),
          actions: (
            <>
              {takeBackButton}
              <Button size="xs" variant="outline" disabled={busy} onClick={() => void retry()}>
                {m(msg("Try again"))}
              </Button>
            </>
          ),
        };

  return {
    /** The VM does not have the thread yet, so there is nothing to load from it. */
    isUnsent,
    /** The message, for a page that did not send it itself. */
    message,
    bannerItem,
    /** Null once the VM lists the thread. Until then a second message stays in the composer. */
    sendBlockReason: !standsIn ? null : failure === null ? progress : m(msg("Message not sent")),
    /** Whose agents and settings to show, because a VM without a connection has not named its own. */
    configEnvironmentId: entry !== null && !hasConfig ? entry.hostId : environmentId,
  };
}
