import { useAtomValue } from "@effect/atom-react";
import {
  cloudDraftFailureText,
  cloudDraftStep,
  cloudModelSelection,
  cloudRef,
  needsNewVm,
  runsInCloud,
  threadVmOf,
  withNextAttempt,
  type CloudDraft,
  type CloudDraftFailure,
  type CloudDraftStep,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { translatableError } from "@t3tools/client-runtime/errors";
import { projectHasReadyProvider } from "@t3tools/client-runtime/state/new-thread-project";
import {
  type AtomCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadVmError, type BoatThreadVm } from "@t3tools/contracts/boat";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { CloudAlertIcon } from "lucide-react";
import { msg, useMessages } from "gt-react";
import { useEffect, useEffectEvent } from "react";
import { flushSync } from "react-dom";

import type { EnvironmentOption } from "../components/BranchToolbar.logic";
import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import {
  cancelHeldComposerSend,
  type HeldComposerSendResult,
  holdComposerSend,
  joinPreparedImagesToDraft,
  releaseHeldComposerSend,
  useComposerSendHeld,
  usePreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import {
  composerDraftHasUserContent,
  type DraftId,
  type DraftSessionState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { useStableCallback } from "../hooks/useStableCallback";
import type { MessageResolver } from "../i18n/messages";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { readProject, useProject } from "../state/entities";
import {
  readEnvironment,
  readEnvironmentProviders,
  useEnvironmentConnectedWithConfig,
} from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { vcsEnvironment } from "../state/vcs";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { pairWithThreadVm } from "./connectThreadVms";
import { cloudStateOf } from "./useCloudMachine";

const CONNECT_TIMEOUT_MS = 60_000;
/** How long a saved connection may take before the host has to wake the VM. */
const RECONNECT_TIMEOUT_MS = 5_000;
/** A new VM reports an agent as ready a moment before it has the whole list of its models. */
const MODELS_TIMEOUT_MS = 15_000;

interface CloudDraftProgress {
  /** The host's connection on which this client asked for the VM. */
  readonly startedOn: number | null;
  /** When this client began to pair, until the VM is connected. */
  readonly connectingSince: number | null;
  readonly failure: CloudDraftFailure | null;
  /** The failed entry that a retry left behind in the host's list. */
  readonly replaced: BoatThreadVm | null;
}

const NO_PROGRESS: CloudDraftProgress = {
  startedOn: null,
  connectingSince: null,
  failure: null,
  replaced: null,
};

// Kept outside the view, so leaving a draft and coming back does not start or pair again.
const progressAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(NO_PROGRESS).pipe(Atom.keepAlive),
);
const NO_PROGRESS_ATOM = Atom.make(NO_PROGRESS);
const NO_GENERATION_ATOM = Atom.make(0);

function setProgress(environmentId: EnvironmentId, change: Partial<CloudDraftProgress>) {
  const atom = progressAtom(environmentId);
  appAtomRegistry.set(atom, { ...appAtomRegistry.get(atom), ...change });
}

/** In dev also the Replay agent, which stands in for both without a sign-in. */
const canRunInCloud = (driver: string) =>
  runsInCloud(driver) || (import.meta.env.DEV && driver === "acpRegistry");

const draftsWaitingForVm = new Set<DraftId>();

async function holdUntilOnVm(draftId: DraftId): Promise<HeldComposerSendResult> {
  const hold = holdComposerSend(draftId, { untilReleased: true });
  if (hold === null || draftsWaitingForVm.has(draftId)) return { status: "cancelled" };
  draftsWaitingForVm.add(draftId);
  return hold.finally(() => draftsWaitingForVm.delete(draftId));
}

const isThreadVmError = Schema.is(BoatThreadVmError);

function run<W, A, E>(command: AtomCommand<W, A, E>, input: W) {
  return runAtomCommand(appAtomRegistry, command, input, {
    reportFailure: false,
    reportDefect: false,
  });
}

function failureOf(result: Parameters<typeof squashAtomCommandFailure>[0]): CloudDraftFailure {
  const error = squashAtomCommandFailure(result);
  return isThreadVmError(error) ? error.failure : { reason: "request-failed", error };
}

async function startVm(input: {
  readonly draftId: DraftId;
  readonly draft: DraftSessionState;
  readonly cloud: CloudDraft;
  readonly connection: number;
}) {
  const { cloud, connection, draft, draftId } = input;
  const ref = cloud.ref === undefined ? cloudRef(draft) : cloud.ref;
  if (cloud.ref === undefined) {
    useComposerDraftStore.getState().setDraftThreadContext(draftId, { cloud: { ...cloud, ref } });
  }
  setProgress(cloud.environmentId, { startedOn: connection });
  const result = await run(boatEnvironment.startThreadVm, {
    environmentId: cloud.host.environmentId,
    input: { environmentId: cloud.environmentId, projectId: cloud.host.projectId, ref },
  });
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    setProgress(cloud.environmentId, { failure: failureOf(result) });
  }
}

const vmConnection = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId));

async function reconnectVm(environmentId: EnvironmentId) {
  const known = vmConnection(environmentId);
  if (known === undefined || known === "error") return false;
  await run(environmentCatalog.retryNow, environmentId);
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentPresentations.connectionPhaseAtom(environmentId),
    predicate: (phase) => phase === "connected",
    timeoutMs: RECONNECT_TIMEOUT_MS,
  });
}

async function connectVm({ environmentId, host }: CloudDraft) {
  const since = Date.now();
  const isCurrent = () =>
    appAtomRegistry.get(progressAtom(environmentId)).connectingSince === since;
  setProgress(environmentId, { connectingSince: since });
  if (await reconnectVm(environmentId)) return;
  // The host wakes the VM first and puts its own limit on that.
  const result = await pairWithThreadVm({ environmentId, hostId: host.environmentId });
  if (!isCurrent()) return;
  if (result._tag === "Failure") {
    setProgress(environmentId, {
      connectingSince: null,
      failure: isAtomCommandInterrupted(result) ? null : failureOf(result),
    });
    return;
  }
  setTimeout(() => {
    if (!isCurrent()) return;
    setProgress(environmentId, {
      connectingSince: null,
      ...(vmConnection(environmentId) === "connected" ? {} : { failure: { reason: "timed-out" } }),
    });
  }, CONNECT_TIMEOUT_MS);
}

/** The base on the VM. Undefined when the VM has no such branch, `failed` when it did not answer. */
async function readBaseBranch({ environmentId, projectId }: ScopedProjectRef, ref: string | null) {
  const cwd = readProject({ environmentId, projectId })?.workspaceRoot;
  if (cwd === undefined) return { failed: true } as const;
  for (const name of ref === null ? [] : [ref, `origin/${ref}`]) {
    const target = { environmentId, cwd, name };
    const exists = await readRefExists(appAtomRegistry, vcsEnvironment.readRefs, target);
    if (exists === null) return { failed: true } as const;
    if (exists) return { name };
  }
  if (ref !== null) return { name: undefined };
  const result = await run(vcsEnvironment.readRefs, { environmentId, input: { cwd, limit: 2 } });
  return result._tag === "Success"
    ? { name: result.value.refs.find((branch) => branch.current)?.name ?? null }
    : ({ failed: true } as const);
}

/** Puts the draft on its VM with everything in it. A model that the VM lacks is not swapped for a held send. */
async function moveToVm(input: {
  readonly draftId: DraftId;
  readonly cloud: CloudDraft;
  readonly composerRef: { readonly current: ChatComposerHandle | null };
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly m: MessageResolver;
}): Promise<void> {
  const { cloud, draftId, m } = input;
  const store = useComposerDraftStore.getState();
  const project = scopeProjectRef(cloud.environmentId, cloud.host.projectId);
  const onVm = (selection: ModelSelection) => {
    const driver = input.providers.find(
      ({ instanceId }) => instanceId === selection.instanceId,
    )?.driver;
    const vmProviders = readEnvironmentProviders(cloud.environmentId) ?? [];
    return driver === undefined ? null : cloudModelSelection(selection, driver, vmProviders);
  };
  await waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentPresentations.providersByEnvironmentAtom,
    predicate: () => {
      const chosen = input.composerRef.current?.getSendContext();
      return (
        chosen === undefined ||
        [chosen.selectedModelSelection, ...(chosen.multipleModelSelections ?? [])].every(
          (selection) => onVm(selection) !== null,
        )
      );
    },
    timeoutMs: MODELS_TIMEOUT_MS,
  });
  const before = store.getDraftSession(draftId);
  if (!before) return;
  const ref = cloudRef(before);
  const base = await readBaseBranch(project, ref);
  const draft = useComposerDraftStore.getState().getDraftSession(draftId);
  if (
    !draft ||
    draft.promotedTo ||
    draft.cloud?.environmentId !== cloud.environmentId ||
    draft.environmentId === cloud.environmentId
  ) {
    return;
  }
  if (cloudRef(draft) !== ref) return moveToVm(input);
  if ("failed" in base) {
    setProgress(cloud.environmentId, {
      failure: {
        reason: "request-failed",
        error: translatableError(msg("The branches in Cloud could not be read.")),
      },
    });
    return;
  }
  const branch = base.name;
  if (branch === undefined && ref !== cloud.ref) {
    store.setDraftThreadContext(draftId, { cloud: withNextAttempt(cloud) });
    return;
  }
  const context = input.composerRef.current?.getSendContext();
  const selection = context ? onVm(context.selectedModelSelection) : null;
  const several = context?.multipleModelSelections ?? null;
  const severalOnVm = several?.flatMap((one) => onVm(one) ?? []) ?? null;
  const settings = readEnvironment(cloud.environmentId)?.serverConfig?.settings;
  const fallback =
    selection === null && settings
      ? resolveProjectDefaultProviderModelSelection(
          readEnvironmentProviders(cloud.environmentId) ?? [],
          settings,
          project.projectId,
        )
      : null;
  const missesModel =
    context !== undefined && (selection === null || severalOnVm?.length !== several?.length);
  if (missesModel) {
    cancelHeldComposerSend(draftId);
    toastManager.add({
      type: "warning",
      title: m(msg`${{ model: context.selectedModel }} is not available in Cloud`),
    });
  }
  // The move is not an edit by the user, so it leaves a waiting send in place.
  joinPreparedImagesToDraft(() =>
    flushSync(() => {
      appAtomRegistry.set(
        draftFanoutSelectionsAtom(
          scopedThreadKey(scopeThreadRef(cloud.environmentId, draft.threadId)),
        ),
        severalOnVm !== null && severalOnVm.length > 1 ? severalOnVm : null,
      );
      store.setDraftThreadContext(draftId, {
        projectRef: project,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
        envMode: "worktree",
        worktreePath: null,
        branch: branch ?? null,
      });
      const next = selection ?? fallback;
      if (next) store.setModelSelection(draftId, next, { explicit: true, replaceOptions: true });
    }),
  );
}

const WAITING_TEXT = {
  host: msg("Waiting for your machine"),
  starting: msg("Starting"),
  booting: msg("Starting"),
  cloning: msg("Cloning the repository"),
  connecting: msg("Connecting"),
} as const;

function cloudBannerItem(
  input: {
    readonly step: CloudDraftStep;
    readonly held: boolean;
    readonly onCancel: () => void;
    readonly onRetry: () => void;
  },
  m: MessageResolver,
): ComposerBannerStackItem | null {
  const { held, step } = input;
  const cancel = held ? (
    <Button
      size="xs"
      variant="ghost"
      onPointerDown={(event) => event.preventDefault()}
      onClick={input.onCancel}
    >
      {m(msg("Cancel"))}
    </Button>
  ) : null;
  if (step.step === "failed") {
    return {
      id: "cloud-draft",
      variant: "error",
      icon: <CloudAlertIcon />,
      title: m(msg("Cloud is not available")),
      description: cloudDraftFailureText(step.failure, m),
      actions: (
        <>
          {cancel}
          {step.failure.reason === "secured-key" ? null : (
            <Button size="xs" variant="outline" onClick={input.onRetry}>
              {m(msg("Try again"))}
            </Button>
          )}
        </>
      ),
    };
  }
  if (!held) return null;
  return {
    id: "cloud-draft",
    variant: "info",
    icon: <Spinner size="xs" aria-hidden="true" />,
    title: <span aria-live="polite">{m(msg("Sending once Cloud is ready"))}</span>,
    description: step.step === "waiting" ? m(WAITING_TEXT[step.for]) : m(WAITING_TEXT.connecting),
    actions: cancel,
  };
}

/**
 * Takes a draft that runs in Cloud from its first text to the VM: starts the VM, pairs with it,
 * moves the draft there and lets a waiting send go.
 */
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
  const vmId = cloud?.environmentId ?? null;
  const hasSavedContent = useComposerDraftStore(
    (store) =>
      cloud !== null &&
      draftId !== null &&
      composerDraftHasUserContent(store.getComposerDraft(draftId)),
  );
  const hasContent = usePreparingComposerImages(draftId ?? "").length > 0 || hasSavedContent;
  const hostState = useAtomValue(cloudStateOf(cloud?.host.environmentId ?? null));
  const hostConnected = useEnvironmentConnectedWithConfig(cloud?.host.environmentId ?? null);
  const hostConnection = useAtomValue(
    cloud === null
      ? NO_GENERATION_ATOM
      : environmentCatalog.sessionGenerationAtom(cloud.host.environmentId),
  );
  const progress = useAtomValue(vmId === null ? NO_PROGRESS_ATOM : progressAtom(vmId));
  const connected = useEnvironmentConnectedWithConfig(vmId);
  // A send is dropped without a word until the VM has said what this client may do there.
  const maySend = useEnvironmentScope(vmId, AuthOrchestrationOperateScope);
  const machineConnected = connected && maySend;
  const known = useAtomValue(
    environmentCatalog.catalogValueAtom,
    ({ entries }) => vmId !== null && entries.has(vmId),
  );
  const vmProject = useProject(cloud && scopeProjectRef(cloud.environmentId, cloud.host.projectId));
  const agentsReady = useAtomValue(
    serverEnvironment.configValueAtom(vmId),
    (config) =>
      config !== null &&
      cloud !== null &&
      projectHasReadyProvider(true, config, cloud.host.projectId) !== null,
  );
  const held = useComposerSendHeld(draftId ?? "");
  const step: CloudDraftStep =
    cloud === null
      ? { step: "ready" }
      : cloudDraftStep({
          hasContent,
          hasSecuredKey: input.hasSecuredKey,
          hostConnected,
          vm: threadVmOf(hostState, cloud, progress.replaced),
          started: progress.startedOn === hostConnection,
          connecting: progress.connectingSince !== null,
          known,
          held,
          machineConnected,
          projectReady: vmProject !== null && agentsReady,
          moved: draft?.environmentId === vmId,
          failure: progress.failure,
        });

  const act = useEffectEvent((next: CloudDraftStep["step"], id: EnvironmentId | null) => {
    if (cloud?.environmentId !== id || !cloud || draftId === null || !draft) return;
    if (next === "start") void startVm({ draftId, draft, cloud, connection: hostConnection });
    if (next === "connect") void connectVm(cloud);
    if (next === "move") {
      void moveToVm({ draftId, cloud, composerRef, providers, m });
    }
    if (next === "ready") {
      if (progress.connectingSince !== null) {
        setProgress(cloud.environmentId, { connectingSince: null });
      }
      releaseHeldComposerSend(draftId);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the VM's progress on another machine drives the next request, and a held send may go only after the render on the VM
  useEffect(() => act(step.step, vmId), [step.step, vmId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a send that waits for a VM is cancelled when its draft closes, because only the open draft can send it
  useEffect(() => {
    if (draftId === null) return;
    return () => {
      if (draftsWaitingForVm.has(draftId)) cancelHeldComposerSend(draftId);
    };
  }, [draftId]);

  const pickCloud = () => {
    if (draftId === null || draft === null || host === null || draft.cloud) return;
    const machine = input.machines.find((candidate) => candidate.cloud);
    if (!machine) return;
    const store = useComposerDraftStore.getState();
    cancelHeldComposerSend(draftId);
    store.setDraftThreadContext(draftId, {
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
      cancelHeldComposerSend(draftId);
      // A draft that already moved keeps its VM until the switch below has moved it away.
      if (draft?.environmentId !== vmId) {
        useComposerDraftStore.getState().setDraftThreadContext(draftId, { cloud: null });
      }
    }
    input.onEnvironmentChange(environmentId);
  });

  const retry = () => {
    if (cloud === null || draftId === null || step.step !== "failed") return;
    if (needsNewVm(step.failure) && draft?.environmentId !== vmId) {
      useComposerDraftStore
        .getState()
        .setDraftThreadContext(draftId, { cloud: withNextAttempt(cloud) });
      return;
    }
    setProgress(cloud.environmentId, {
      ...NO_PROGRESS,
      replaced: threadVmOf(hostState, cloud, null) ?? null,
    });
  };

  return {
    /** The draft runs on a VM, which has one thread. */
    active: cloud !== null,
    onEnvironmentChange,
    /** Holds a send until the draft is on its VM. Null when it can go now. */
    holdSend: (): Promise<HeldComposerSendResult> | null => {
      if (step.step === "ready" || draftId === null) return null;
      return step.step === "idle"
        ? Promise.resolve({ status: "cancelled" })
        : holdUntilOnVm(draftId);
    },
    /** The draft has not reached its VM, so nothing may send it from where it is. */
    pending: step.step !== "ready",
    bannerItem:
      step.step === "ready" || draftId === null
        ? null
        : cloudBannerItem(
            {
              step,
              held,
              onCancel: () => cancelHeldComposerSend(draftId),
              onRetry: retry,
            },
            m,
          ),
    modelDisabledReason: (instanceId: ProviderInstanceId) => {
      const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
      return cloud !== null && driver !== undefined && !canRunInCloud(driver)
        ? m(msg("Not available in Cloud"))
        : null;
    },
  };
}
