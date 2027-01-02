import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatLocalWork } from "@t3tools/contracts/boat/localWork";
import type { BoatThreadSend, BoatThreadSendFailure } from "@t3tools/contracts/boat/threadSend";
import type { BoatThreadVm } from "@t3tools/contracts/boat/threadVm";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { sameData } from "../state/sameData.ts";
import type { LocalWorkChoice } from "./cloudDraft.ts";
import { hasLocalWork, localWorkText } from "./localWork.ts";
import { type CloudThreadSend, repositoryName } from "./threadSends.ts";

export type CloudStepId = "vm" | "pack" | "clone" | "files" | "send" | "connect";
export type CloudStepStatus = "pending" | "running" | "done" | "skipped" | "failed";
type VmPhase = BoatThreadVm["state"]["phase"];

export interface CloudStep {
  readonly id: CloudStepId;
  readonly status: CloudStepStatus;
  /** On the starter's clock. Null when this client did not see it happen. */
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/** A message that leaves the composer, or a thread that starts to move, until the starter has it. */
export interface CloudHandOver {
  /** The thread of a message, or the id of a move. */
  readonly id: string;
  readonly starterId: EnvironmentId;
  readonly startedAt: string;
  readonly isMove: boolean;
  readonly source: "github" | "empty" | "files";
  readonly repositoryUrl: string | null;
  /** Null when the starter packs nothing. The work is null when the checkout could not be read. */
  readonly packs: {
    readonly work: BoatLocalWork | null;
    readonly choice: LocalWorkChoice;
  } | null;
  /** The other machine that the files come from. */
  readonly filesFrom: EnvironmentId | null;
  /** Until the starter has it. */
  readonly isPacking: boolean;
}

/** How a cloud thread gets from the user's Send to its agent, whichever side knows it so far. */
export interface CloudStartup {
  readonly id: string;
  readonly starterId: EnvironmentId;
  readonly startedAt: string;
  readonly isMove: boolean;
  readonly steps: ReadonlyArray<CloudStep>;
  readonly packs: CloudHandOver["packs"];
  /** Where the files of the "files" step come from. */
  readonly filesFrom: EnvironmentId;
  readonly transfer: BoatThreadSend["transfer"];
  /** Null for a send whose project the caller has to look up. */
  readonly repositoryUrl: string | null;
  /** Whether T3 Code on the VM makes a worktree after these steps. */
  readonly hasWorktree: boolean;
  /** Null until the starter has the message. */
  readonly state: BoatThreadSend["state"] | null;
}

type Progress = Pick<CloudStep, "id" | "status">;

const isUp = (vm: VmPhase | null) => vm === "cloning" || vm === "ready";

/** Where a send stopped, from its failure and from the step that this client saw last. */
function failedStep(
  { source = "github", transfer }: BoatThreadSend,
  failure: BoatThreadSendFailure,
  last: CloudStepId | undefined,
): CloudStepId {
  switch (failure.reason) {
    case "project-failed":
      return source === "github" ? "clone" : transfer ? "files" : "vm";
    case "refused":
      if (failure.transferProblem !== undefined) return "files";
      return last ?? (transfer && transfer.phase !== "arrived" ? "files" : "send");
    case "model-unavailable":
    case "agent-unavailable":
    case "no-answer":
    case "unknown":
      return "send";
    default:
      return "vm";
  }
}

/** One step is always under way while the startup is. */
function withRunningStep(steps: ReadonlyArray<Progress>): ReadonlyArray<Progress> {
  if (steps.some(({ status }) => status === "running")) return steps;
  const next = steps.findIndex(({ status }) => status === "pending");
  return steps.map((step, index) => (index === next ? { ...step, status: "running" } : step));
}

function handOverSteps(from: CloudHandOver, vm: VmPhase | null): ReadonlyArray<Progress> {
  const { isMove, isPacking, packs, source, filesFrom } = from;
  const pack: ReadonlyArray<Progress> =
    packs || isMove ? [{ id: "pack", status: isPacking ? "running" : "done" }] : [];
  // A draft asks for its VM first. A move has one early only if the user's settings start it then.
  const machine: Progress = {
    id: "vm",
    status: isUp(vm) ? "done" : isMove && vm === null ? "pending" : "running",
  };
  return withRunningStep([
    ...(isMove ? [...pack, machine] : [machine, ...pack]),
    ...(source === "github"
      ? [
          {
            id: "clone",
            status: vm === "ready" ? "done" : vm === "cloning" ? "running" : "pending",
          } as const,
        ]
      : []),
    ...(filesFrom ? [{ id: "files", status: "pending" } as const] : []),
    { id: "send", status: "pending" },
    { id: "connect", status: "pending" },
  ]);
}

function sendSteps(
  send: BoatThreadSend,
  known: VmPhase | null,
  isConnected: boolean,
  previous: CloudStartup | null,
): ReadonlyArray<Progress> {
  const { localWork, original, repositoryUrl, source = "github", state, transfer } = send;
  const isOver = state.phase === "delivering" || state.phase === "sent";
  // The send itself says "starting" for a VM that is ready and has nothing to do for it yet.
  const vm = state.phase !== "waiting" ? null : known === "ready" ? known : state.vm;
  const arrives = transfer?.ready === true || (transfer?.bytes ?? 0) > 0;
  const arrived = isOver || transfer?.phase === "arrived";
  const pack = { id: "pack", status: "done" } as const;
  const machine = {
    id: "vm",
    status: isOver || arrives || isUp(vm) ? "done" : "running",
  } as const;
  const packs = original || (!transfer?.from && localWork && packedWork(localWork));
  const steps: ReadonlyArray<Progress> = [
    ...(original ? [pack, machine] : packs ? [machine, pack] : [machine]),
    ...(source === "github"
      ? [
          {
            id: "clone",
            // The address comes with a refusal, and a transfer after it replaces the clone.
            status:
              repositoryUrl && transfer
                ? "skipped"
                : isOver || arrives || vm === "ready"
                  ? "done"
                  : vm === "cloning"
                    ? "running"
                    : "pending",
          } as const,
        ]
      : []),
    ...(transfer
      ? [{ id: "files", status: arrived ? "done" : arrives ? "running" : "pending" } as const]
      : []),
    {
      id: "send",
      status:
        state.phase === "sent" ? "done" : state.phase === "delivering" ? "running" : "pending",
    },
    { id: "connect", status: state.phase === "sent" ? "done" : "pending" },
  ];
  if (state.phase === "sent") {
    return steps.map((step) =>
      step.id === "connect" && !isConnected ? { ...step, status: "running" } : step,
    );
  }
  if (state.phase !== "failed") return withRunningStep(steps);
  const last = previous?.steps.find(
    ({ id, status }) => id !== "pack" && (status === "running" || status === "failed"),
  )?.id;
  const wanted = failedStep(send, state.failure, last);
  const at = steps.findIndex(({ id }) => id === wanted);
  const failed = at < 0 ? steps.findIndex(({ id }) => id === "send") : at;
  return steps.map((step, index) => ({
    id: step.id,
    status:
      index === failed
        ? "failed"
        : step.id === "pack"
          ? "done"
          : index > failed
            ? "pending"
            : step.status === "skipped"
              ? "skipped"
              : "done",
  }));
}

const packedWork = (work: BoatLocalWork) => work.folder !== undefined || hasLocalWork(work);

const isUnderWay = ({ status }: Progress) => status === "running";
const isBehind = ({ status }: Progress) => status === "done" || status === "failed";

/** Keeps the times of the steps that this client watches, also while a try starts over. */
function withTimes(
  steps: ReadonlyArray<Progress>,
  previous: CloudStartup | null,
  startedAt: string | null,
  isNew: boolean,
  now: string,
): ReadonlyArray<CloudStep> {
  return steps.map((step): CloudStep => {
    const before = previous?.steps.find(({ id }) => id === step.id);
    if (before?.status === step.status) return { ...before };
    const none = { ...step, startedAt: null, endedAt: null };
    if (isUnderWay(step)) {
      if (previous) return { ...none, startedAt: now };
      // The first step starts with the send, so a page that opens now knows it too.
      return isNew || step.id === steps[0]?.id ? { ...none, startedAt } : none;
    }
    return isBehind(step) && before && isUnderWay(before)
      ? { ...none, startedAt: before.startedAt, endedAt: now }
      : none;
  });
}

/** The startup after a change. `previous` is what this client knew of it before. */
export function cloudStartup(input: {
  readonly handOver: CloudHandOver | null;
  readonly entry: CloudThreadSend | null;
  readonly vm: VmPhase | null;
  /** Whether this client has the thread from its VM. */
  readonly isConnected: boolean;
  readonly previous: CloudStartup | null;
  readonly now: (starterId: EnvironmentId) => string;
}): CloudStartup | null {
  const { entry, vm } = input;
  const send = entry?.send;
  const sendId = send && (send.original?.handoffId ?? send.threadId);
  const handOver = !sendId || sendId === input.handOver?.id ? input.handOver : null;
  const id = sendId ?? handOver?.id;
  const starterId = entry?.hostId ?? handOver?.starterId;
  if (id === undefined || starterId === undefined) return null;
  const startedAt = handOver?.startedAt ?? send?.createdAt ?? "";
  const previous =
    input.previous?.id === id && input.previous.startedAt === startedAt ? input.previous : null;
  const isOtherVm = send !== undefined && /-try-\d+$/.test(send.environmentId);
  const isNew = !send || (isOtherVm && handOver !== null);
  const source = (send ? send.source : handOver?.source) ?? "github";
  const isMove = send ? send.original !== undefined : handOver?.isMove === true;
  const packs = send
    ? send.localWork && packedWork(send.localWork)
      ? ({ work: send.localWork, choice: "all" } as const)
      : null
    : (handOver?.packs ?? null);
  const steps = send
    ? sendSteps(send, vm, input.isConnected, previous)
    : handOver
      ? handOverSteps(handOver, vm)
      : [];
  const next = {
    id,
    starterId,
    startedAt,
    isMove,
    steps: withTimes(
      steps,
      previous,
      // A retry on another VM starts later than the send, and after a reload nothing says when.
      isOtherVm && !isNew ? null : startedAt,
      isNew,
      input.now(starterId),
    ),
    packs,
    filesFrom: send?.transfer?.from ?? handOver?.filesFrom ?? starterId,
    transfer: send?.transfer,
    repositoryUrl: send?.repositoryUrl ?? handOver?.repositoryUrl ?? null,
    hasWorktree:
      !isMove &&
      (source === "github" || (source === "files" && !!packs?.work && !packs.work.folder)),
    state: send?.state ?? null,
  };
  return sameData(previous, next) ? previous : next;
}

/** What a step is called, and what is known about it. */
export function cloudStepText(
  startup: CloudStartup,
  step: CloudStep,
  names: { readonly filesFrom: string; readonly repositoryUrl: string | null },
  resolve: M = mSource,
): { readonly label: string; readonly detail: string | null } {
  const { isMove, packs, transfer } = startup;
  switch (step.id) {
    case "vm":
      return { label: resolve(msg("Start VM")), detail: null };
    case "pack":
      return {
        label: isMove
          ? resolve(msg("Pack conversation"))
          : packs?.work?.folder
            ? resolve(msg("Pack project files"))
            : resolve(msg("Pack local work")),
        detail: packs?.work ? packedText(packs.work, packs.choice, resolve) : null,
      };
    case "clone":
      return {
        label: names.repositoryUrl
          ? resolve(msg`Clone ${{ repository: repositoryName(names.repositoryUrl) }}`)
          : resolve(msg("Clone repository")),
        detail: step.status === "skipped" ? resolve(msg("No GitHub access")) : null,
      };
    case "files": {
      const waits = transfer?.from !== undefined && !transfer.started && transfer.bytes === 0;
      return {
        label: resolve(msg`Send files from ${{ machine: names.filesFrom }}`),
        detail:
          transfer && transfer.bytes > 0
            ? formatBytes(transfer.bytes)
            : step.status === "running"
              ? waits
                ? resolve(msg("Waiting for the machine"))
                : resolve(msg("Preparing"))
              : null,
      };
    }
    case "send":
      return {
        label: isMove ? resolve(msg("Move conversation")) : resolve(msg("Send message")),
        detail: null,
      };
    case "connect":
      return { label: resolve(msg("Connect to VM")), detail: null };
  }
}

const packedText = (work: BoatLocalWork, choice: LocalWorkChoice, resolve: M) => {
  if (!work.folder) return localWorkText(work, choice, resolve);
  const count = work.folder.files;
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`,
  );
};

export const startupTitle = (isMove: boolean, resolve: M = mSource) =>
  isMove ? resolve(msg("Moving to Cloud…")) : resolve(msg("Starting in Cloud…"));
