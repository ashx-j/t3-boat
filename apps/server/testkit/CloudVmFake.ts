import {
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  OrchestrationV2RemoteCheckout,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpPendingApproval,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { OpenFollowUp } from "../src/boat/BoatThreadSends.ts";
import { requestNamespaceOf } from "../src/boat/CloudFollowUps.ts";
import type * as BoatThreadCopies from "../src/boat/BoatThreadCopies.ts";
import * as CloudTaskResults from "../src/boat/CloudTaskResults.ts";
import * as CloudTasks from "../src/boat/CloudTasks.ts";
import * as CloudTaskThreads from "../src/boat/CloudTaskThreads.ts";
import { stableOperationMessageId } from "../src/mcp/OrchestratorMcpService.ts";

type CallName =
  | "stage"
  | "release"
  | "withdraw"
  | "confirm"
  | "reconcile"
  | "read"
  | "wait"
  | "send"
  | "wake"
  | "answer"
  | "interrupt"
  | "awaitAwake"
  | "look";

interface FakeRun {
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly status: OrchestrationV2RunStatus;
  readonly reply: string | null;
  /** Messages that only steered it. */
  readonly joined?: ReadonlyArray<MessageId>;
}
type Delegate = CloudTaskThreads.CloudTaskThreads["Service"];

interface VmState {
  readonly away: CloudTaskThreads.CloudVmAway["state"] | null;
  readonly delivery: CloudTasks.CloudTaskDelivery | null;
  readonly runs: ReadonlyArray<FakeRun>;
  readonly pendingQuestions: ReadonlyArray<RuntimeRequestId>;
  readonly pendingApproval: OrchestratorMcpPendingApproval | null;
  /** What a wait for an ended run says that it left. */
  readonly checkout?: OrchestrationV2RemoteCheckout;
}

const EPOCH = "1970-01-01T00:00:00.000Z";
const ended = ({ status }: FakeRun) => status === "completed" || status === "failed";

/**
 * Boat with one VM and both services of `boat/` over it, which a test drives through `vm`. It
 * outlives a server that restarts. Like the real one, it serves only the thread's own parent.
 */
export const make = Effect.fn("CloudVmFake.make")(function* (options?: {
  readonly hasKey?: boolean;
}) {
  const calls = yield* SubscriptionRef.make<ReadonlyArray<CallName>>([]);
  const vm = yield* SubscriptionRef.make<VmState>({
    away: null,
    delivery: null,
    runs: [],
    pendingQuestions: [],
    pendingApproval: null,
  });
  const knownApproval = yield* SubscriptionRef.make<RuntimeRequestId | null>(null);
  const staged = yield* Ref.make<ReadonlyMap<ThreadId, CloudTasks.CloudTaskRequest>>(new Map());
  const reconciled = yield* Ref.make<ReadonlyArray<ReadonlySet<ThreadId>>>([]);
  /** Runs inside the call, on the server's fiber. */
  const during = yield* Ref.make<Partial<Record<CallName, Effect.Effect<unknown>>>>({});
  const interrupts = yield* Ref.make<ReadonlyArray<Parameters<Delegate["interrupt"]>[1]["input"]>>(
    [],
  );
  /** By `clientRequestId`, which a repeated send gets the same answer for. */
  const sends = yield* Ref.make<
    ReadonlyMap<string | undefined, Effect.Success<ReturnType<Delegate["send"]>>>
  >(new Map());
  const refusesRelease = yield* Ref.make(false);
  const followUps = yield* SubscriptionRef.make<ReadonlyMap<MessageId, OpenFollowUp>>(new Map());
  const followUpLocks = yield* KeyedLock.make<MessageId>();
  const withdraws = yield* Ref.make<"withdrawn" | "mayRun">("withdrawn");

  const called = Effect.fnUntraced(function* (name: CallName) {
    yield* SubscriptionRef.update(calls, (seen) => [...seen, name]);
    yield* (yield* Ref.get(during))[name] ?? Effect.void;
  });
  const until = <A>(ref: SubscriptionRef.SubscriptionRef<A>, done: (value: A) => boolean) =>
    SubscriptionRef.changes(ref).pipe(
      Stream.filter(done),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

  const onVm = Effect.fnUntraced(function* (
    name: CallName,
    input: {
      readonly parent: { readonly threadId: ThreadId };
      readonly input: { readonly threadId: ThreadId };
    },
  ) {
    yield* called(name);
    const { away } = yield* SubscriptionRef.get(vm);
    if (away !== null) return yield* new CloudTaskThreads.CloudVmAway({ state: away });
    const request = (yield* Ref.get(staged)).get(input.input.threadId);
    if (request?.parent.threadId !== input.parent.threadId) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_found",
        message: "The thread was not found.",
      });
    }
    return request;
  });

  /** What this server brought from the disk of the VM. */
  const left = yield* SubscriptionRef.make<BoatThreadCopies.DelegatedResults>({
    results: [],
    missing: "not-read",
    copy: null,
  });

  const layer = Layer.mergeAll(
    Layer.succeed(
      CloudTaskResults.CloudTaskResults,
      CloudTaskResults.make({
        delegatedResults: () => SubscriptionRef.changes(left),
        look: () => called("look"),
      }),
    ),
    Layer.succeed(CloudTasks.CloudTasks, {
      capability: Effect.succeed(
        options?.hasKey === false
          ? null
          : { sizes: ["small" as const, "default" as const], defaultSize: "default" as const },
      ),
      stage: Effect.fnUntraced(function* (request) {
        yield* called("stage");
        yield* Ref.update(staged, (seen) => new Map(seen).set(request.ids.threadId, request));
        return {
          environmentId: request.ids.environmentId,
          threadId: request.ids.threadId,
          label: "Cloud",
          title: request.title,
          cloud: {
            messageId: request.ids.messageId,
            size: request.size ?? "default",
            isolation: request.isolation,
            fingerprint: request.fingerprint,
          },
        };
      }),
      release: Effect.fnUntraced(function* () {
        yield* called("release");
        if (!(yield* Ref.get(refusesRelease))) return;
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The disk is full.",
        });
      }),
      delivery: () =>
        until(vm, ({ delivery }) => delivery !== null).pipe(
          Effect.flatMap(({ delivery }) => Effect.fromNullishOr(delivery)),
          Effect.orDie,
        ),
      withdraw: () => called("withdraw").pipe(Effect.andThen(Ref.get(withdraws))),
      confirm: () => called("confirm"),
      reconcile: (open) =>
        Ref.update(reconciled, (seen) => [...seen, open]).pipe(Effect.andThen(called("reconcile"))),
      followUps: {
        save: (open) =>
          SubscriptionRef.update(followUps, (all) =>
            new Map(all).set(open.followUp.messageId, open),
          ),
        end: (_child, messageId) =>
          SubscriptionRef.update(
            followUps,
            (all) => new Map([...all].filter(([ended]) => ended !== messageId)),
          ),
        open: Effect.map(SubscriptionRef.get(followUps), (all) => [...all.values()]),
        withLock: followUpLocks.withLock,
      },
    }),
    Layer.succeed(CloudTaskThreads.CloudTaskThreads, {
      read: Effect.fnUntraced(function* (_environmentId, input) {
        const request = yield* onVm("read", input);
        const { runs, pendingQuestions, pendingApproval } = yield* SubscriptionRef.get(vm);
        const active = runs.find((run) => !ended(run));
        return {
          thread: {
            threadId: request.ids.threadId,
            projectId: ProjectId.make("project:vm"),
            title: request.title,
            createdBy: "agent",
            creationSource: "mcp",
            status: active?.status ?? "idle",
            latestRunId: runs.at(-1)?.runId ?? null,
            lastErrorClass: null,
            usageLimitResetAt: null,
            activeRunId: active?.runId ?? null,
            providerInstanceId: request.modelSelection.instanceId,
            model: request.modelSelection.model,
            runtimeMode: request.runtimeMode,
            interactionMode: request.interactionMode,
            linkedPullRequest: null,
            titleRegeneration: null,
            branch: null,
            worktreePath: null,
            parentThreadId: null,
            relationshipToParent: null,
            runCount: runs.length,
            itemCount: runs.length,
            pendingRequestCount: pendingQuestions.length + (pendingApproval === null ? 0 : 1),
            pendingQuestionRequestIds: pendingQuestions,
            archived: false,
            settled: false,
            settledAt: null,
            snoozed: false,
            snoozedUntil: null,
            createdAt: EPOCH,
            updatedAt: EPOCH,
          },
          recentRuns: runs.map(({ runId, status }, index) => ({
            runId,
            ordinal: index + 1,
            status,
            providerInstanceId: request.modelSelection.instanceId,
            model: request.modelSelection.model,
            requestedAt: EPOCH,
            startedAt: EPOCH,
            completedAt: null,
          })),
          items: runs.flatMap(({ runId, reply }, index) =>
            reply === null
              ? []
              : [
                  {
                    position: index + 1,
                    visibility: "local" as const,
                    sourceThreadId: request.ids.threadId,
                    itemId: TurnItemId.make(`item:${runId}`),
                    runId,
                    messageId: null,
                    createdBy: "agent" as const,
                    creationSource: "provider" as const,
                    type: "assistant_message",
                    status: "completed" as const,
                    title: null,
                    text: reply,
                    textTruncated: false,
                    updatedAt: EPOCH,
                  },
                ],
          ),
          nextPosition: null,
          hasMore: false,
          earlierPosition: null,
        } satisfies OrchestratorMcpThreadReadResult;
      }),
      wait: Effect.fnUntraced(function* (_environmentId, input) {
        yield* onVm("wait", input);
        yield* SubscriptionRef.set(knownApproval, input.approvalCursor ?? null);
        const { runId, threadId, timeoutMs } = input.input;
        const isJoined = ({ joined = [] }: FakeRun) =>
          input.messageId !== undefined && joined.includes(input.messageId);
        const waitedOn = (state: VmState) =>
          state.runs.find((run) =>
            runId === undefined
              ? run.messageId === input.messageId || isJoined(run)
              : run.runId === runId,
          );
        if (runId === undefined && !waitedOn(yield* SubscriptionRef.get(vm))) {
          return yield* new OrchestratorMcpFailure({
            code: "run_not_found",
            message: "The thread on the cloud VM has no such message.",
          });
        }
        const asksAnew = ({ pendingQuestions }: VmState) =>
          input.questionCursor !== undefined &&
          canonicalJsonDigest(pendingQuestions) !== input.questionCursor;
        const needsOtherApproval = ({ pendingApproval }: VmState) =>
          input.approvalCursor !== undefined &&
          (pendingApproval?.requestId ?? null) !== input.approvalCursor;
        const isOver = (state: VmState) => {
          const run = waitedOn(state);
          return (
            state.away !== null ||
            asksAnew(state) ||
            needsOtherApproval(state) ||
            (run !== undefined && ended(run))
          );
        };
        // No test moves the clock for a wait that only looks.
        const waited =
          timeoutMs === 1
            ? Option.liftPredicate(isOver)(yield* SubscriptionRef.get(vm))
            : yield* until(vm, isOver).pipe(Effect.timeoutOption(timeoutMs ?? 30_000));
        const state = Option.isSome(waited) ? waited.value : yield* SubscriptionRef.get(vm);
        if (state.away !== null) {
          return yield* new CloudTaskThreads.CloudVmAway({ state: state.away });
        }
        const run = waitedOn(state);
        return {
          threadId,
          runId: run?.runId ?? null,
          status: run?.status ?? ("idle" as const),
          timedOut: Option.isNone(waited),
          ...(run &&
            runId === undefined && {
              message: { runId: run.runId, status: run.status, joined: isJoined(run) },
            }),
          ...(asksAnew(state) ? { pendingQuestionRequestIds: state.pendingQuestions } : {}),
          ...(needsOtherApproval(state) ? { pendingApproval: state.pendingApproval } : {}),
          ...(run && ended(run) && state.checkout ? { checkout: state.checkout } : {}),
        };
      }),
      interrupt: Effect.fnUntraced(function* (_environmentId, input) {
        yield* onVm("interrupt", input);
        // A repeated id stops nothing more.
        yield* Ref.update(interrupts, (seen) =>
          seen.some(({ clientRequestId }) => clientRequestId === input.input.clientRequestId)
            ? seen
            : [...seen, input.input],
        );
        return {
          threadId: input.input.threadId,
          runId: null,
          status: "interrupt_requested" as const,
        };
      }),
      send: Effect.fnUntraced(function* (
        _environmentId,
        input,
        checks?: Parameters<Delegate["send"]>[2],
      ) {
        yield* onVm("send", input).pipe(
          Effect.catchIf(
            (error) => error._tag === "CloudVmAway" && error.state === "asleep",
            Effect.fnUntraced(function* () {
              yield* checks?.beforeWake ?? Effect.void;
              yield* called("wake");
              yield* SubscriptionRef.update(vm, (state) => ({ ...state, away: null }));
            }),
          ),
        );
        yield* checks?.beforeContact ?? Effect.void;
        const { clientRequestId, threadId } = input.input;
        const earlier = (yield* Ref.get(sends)).get(clientRequestId);
        if (earlier !== undefined) return earlier;
        const { runs } = yield* SubscriptionRef.get(vm);
        const isBusy = runs.some((run) => !ended(run));
        const status = isBusy ? ("queued" as const) : ("running" as const);
        const messageId = stableOperationMessageId({
          scope: { requestNamespace: requestNamespaceOf(input.parent, threadId) },
          requestKey: clientRequestId ?? "none",
          operation: "thread-send",
        });
        const runId = RunId.make(`run:vm-${runs.length + 1}`);
        yield* SubscriptionRef.update(vm, (state) => ({
          ...state,
          runs: [...runs, { runId, messageId, status, reply: null }],
        }));
        const sent = {
          threadId,
          messageId,
          runId,
          status,
          delivery: isBusy ? ("queued" as const) : ("started" as const),
        };
        yield* Ref.update(sends, (seen) => new Map(seen).set(clientRequestId, sent));
        yield* called("answer");
        return sent;
      }),
      awaitAwake: () =>
        called("awaitAwake").pipe(
          Effect.andThen(until(vm, ({ away }) => away !== "asleep")),
          Effect.map(({ away }) => (away === "gone" ? "gone" : "awake")),
        ),
    }),
  );

  return {
    layer,
    vm,
    left,
    calls,
    staged,
    reconciled,
    during,
    interrupts,
    refusesRelease,
    sends,
    withdraws,
    /** Returns once the parent's log has every message, or the laptop knows that none is needed. */
    followUpsSettled: until(followUps, ({ size }) => size === 0),
    /** Returns once a wait names `requestId` as the approval that its caller knows. */
    awaitKnownApproval: (requestId: RuntimeRequestId | null) =>
      until(knownApproval, (known) => known === requestId),
    /** Returns once `name` was called that often. */
    awaitCall: (name: CallName, times = 1) =>
      until(calls, (seen) => seen.filter((call) => call === name).length >= times),
  };
});

/** The same without a Boat key, so nothing may ask for a VM. */
export const layerWithoutKey = Layer.unwrap(
  make({ hasKey: false }).pipe(Effect.map(({ layer }) => layer)),
);
