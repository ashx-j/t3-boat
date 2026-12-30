import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginId } from "@t3tools/contracts/plugins";
import { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type {
  PluginApprovalDecision,
  PluginRuntimeRequest,
  PluginRuntimeRequestAnswer,
} from "@t3tools/plugin-sdk/server";
import { parseElicitationNumber } from "@t3tools/provider-core/server/elicitationNumber";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { inPluginOrder } from "../PluginHooks.ts";
import { newCommandId, PluginCodeError, pluginCodeScope } from "./facade.ts";

const RUNTIME_REQUEST_DEADLINE = Duration.seconds(10);
// Keep completed attempts until resolution so duplicate events do not ask again.
const MAX_TRACKED_REQUESTS = 1024;
const CANDIDATE_BUFFER = 1024;
const RESTART_DELAY = Duration.seconds(1);

// Match the client fallback. Only a provider can offer acceptAlways.
const DEFAULT_DECISIONS: ReadonlyArray<PluginApprovalDecision> = [
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
];

const isDecision = Schema.is(ProviderApprovalDecision);
const isAnswers = Schema.is(
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
);

type RequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" | "user_input_request" }
>;

interface RuntimeRequestHook {
  readonly pluginId: PluginId;
  readonly answer: (
    request: PluginRuntimeRequest,
    signal: AbortSignal,
  ) => Promise<PluginRuntimeRequestAnswer>;
}

export interface RuntimeRequestHooks {
  readonly add: (hook: RuntimeRequestHook) => () => void;
}

const toPluginRuntimeRequest = (
  request: OrchestrationV2RuntimeRequest,
  item: RequestItem,
): PluginRuntimeRequest =>
  item.type === "approval_request"
    ? {
        threadId: item.threadId,
        requestId: request.id,
        runId: item.runId,
        kind: item.requestKind,
        ...(item.prompt === undefined ? {} : { prompt: item.prompt }),
        ...(item.reason === undefined ? {} : { reason: item.reason }),
        ...(item.appName === undefined ? {} : { appName: item.appName }),
        decisions: item.options?.map((option) => option.decision) ?? DEFAULT_DECISIONS,
        canDeclineWithFeedback:
          request.responseCapability.type === "live" &&
          request.responseCapability.supportsFeedback === true,
        questions: [],
      }
    : {
        threadId: item.threadId,
        requestId: request.id,
        runId: item.runId,
        kind: "user_input",
        decisions: [],
        canDeclineWithFeedback: false,
        questions: item.questions.map((question) => ({
          id: question.id,
          header: question.header,
          question: question.question,
          options: question.options.map((option) => ({
            label: option.label,
            description: option.description,
          })),
          multiSelect: question.multiSelect === true,
          allowCustomAnswer: question.allowCustomAnswer !== false,
        })),
      };

// A live provider can close the entire form even if the answer omits a required question.
const questionResponse = (
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: Readonly<Record<string, string | ReadonlyArray<string>>>,
) => {
  const pending = new Map(Object.entries(answers));
  const entries: Array<[string, string | ReadonlyArray<string>]> = [];
  for (const question of questions) {
    const answer = pending.get(question.id);
    pending.delete(question.id);
    if (answer === undefined || answer === "") {
      if (question.required === false) continue;
      return undefined;
    }
    // The SDK accepts labels. Providers expect exact values, including whitespace.
    const labels = typeof answer === "string" ? [answer] : answer;
    const options = new Map<string, string>();
    for (const { label, value = label } of question.options) {
      const previous = options.get(label);
      if (previous !== undefined && previous !== value && labels.includes(label)) return undefined;
      options.set(label, value);
    }
    const limits = question.answerLimits;
    if (typeof answer === "string" && !options.has(answer)) {
      // Providers can interpret custom text matching a hidden value as a selection.
      if (question.options.some((option) => option.value === answer)) return undefined;
      if (limits?.requiresSelection) return undefined;
      if (limits?.maxTextLength !== undefined && answer.length > limits.maxTextLength)
        return undefined;
      if (
        limits?.numeric &&
        parseElicitationNumber(answer, limits.numeric === "integer") === undefined
      )
        return undefined;
      if (question.allowCustomAnswer === false || answer.trim().length === 0) return undefined;
      if (question.multiSelect && question.required && question.minSelections) return undefined;
      entries.push([question.id, answer]);
      continue;
    }
    if (limits?.requiresText) return undefined;
    if (!question.multiSelect && typeof answer !== "string") return undefined;
    const selected = new Set<string>();
    for (const label of labels) {
      const value = options.get(label);
      if (
        value === undefined &&
        (limits !== undefined ||
          options.size > 0 ||
          question.allowCustomAnswer === false ||
          !label.trim())
      ) {
        return undefined;
      }
      selected.add(value ?? label);
    }
    if (selected.size === 0 ? question.required : selected.size < (question.minSelections ?? 1)) {
      return undefined;
    }
    if (
      limits &&
      (selected.size < (limits.minSelections ?? 0) ||
        selected.size > (limits.maxSelections ?? Infinity))
    ) {
      return undefined;
    }
    if (typeof answer === "string" && !question.multiSelect) {
      entries.push([question.id, options.get(answer) ?? answer]);
    } else {
      entries.push([question.id, [...selected]]);
    }
  }
  if (pending.size > 0 || entries.length === 0) return undefined;
  return { answers: Object.fromEntries(entries) };
};

const responseFor = (
  request: PluginRuntimeRequest,
  item: RequestItem,
  answer: PluginRuntimeRequestAnswer,
):
  | { readonly decision: PluginApprovalDecision; readonly feedback?: string }
  | { readonly answers: Readonly<Record<string, string | ReadonlyArray<string>>> }
  | undefined => {
  if (typeof answer !== "object" || answer === null) return undefined;
  if (item.type === "user_input_request") {
    return "answers" in answer && isAnswers(answer.answers)
      ? questionResponse(item.questions, answer.answers)
      : undefined;
  }
  if (!("decision" in answer) || !isDecision(answer.decision)) return undefined;
  if (!request.decisions.includes(answer.decision)) return undefined;
  const feedback =
    answer.decision === "decline" &&
    request.canDeclineWithFeedback &&
    typeof answer.feedback === "string" &&
    answer.feedback.trim().length > 0
      ? answer.feedback
      : undefined;
  return feedback === undefined
    ? { decision: answer.decision }
    : { decision: answer.decision, feedback };
};

interface RequestTarget {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

interface PendingRequest {
  readonly request: OrchestrationV2RuntimeRequest;
  readonly item: RequestItem;
}

// A provider may refresh timestamps or reorder an item without changing the question.
const sameRequest = (previous: PendingRequest, current: PendingRequest | undefined) =>
  current !== undefined &&
  Equal.equals(previous.request, current.request) &&
  Equal.equals(previous.item, {
    ...current.item,
    ordinal: previous.item.ordinal,
    startedAt: previous.item.startedAt,
    updatedAt: previous.item.updatedAt,
  });

const candidateOf = (
  event: OrchestrationV2DomainEvent,
): (RequestTarget & { readonly open: boolean }) | undefined => {
  if (event.type === "runtime-request.updated") {
    return {
      threadId: event.threadId,
      requestId: event.payload.id,
      open: event.payload.status === "pending",
    };
  }
  if (
    event.type === "turn-item.updated" &&
    (event.payload.type === "approval_request" || event.payload.type === "user_input_request")
  ) {
    return {
      threadId: event.threadId,
      requestId: event.payload.requestId,
      open: event.payload.status === "waiting",
    };
  }
  return undefined;
};

export const makeRuntimeRequestHooks = (input: {
  readonly context: Context.Context<never>;
  readonly orchestrator: Pick<
    Orchestrator.OrchestratorV2["Service"],
    "streamDomainEvents" | "listActiveShellIndex" | "getThreadRecords"
  >;
  readonly threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "dispatch">;
  readonly crypto: SecureRandom.SecureRandom["Service"];
}): RuntimeRequestHooks => {
  const { context, orchestrator, threads } = input;
  let hooks: ReadonlyArray<RuntimeRequestHook> = [];
  let reactor: Fiber.Fiber<void> | undefined;
  // Interrupting the fiber aborts the signal held by the plugin.
  const tracked = new Map<
    RuntimeRequestId,
    { readonly pending: PendingRequest; readonly fiber: Fiber.Fiber<void> }
  >();

  const forget = (requestId: RuntimeRequestId) => {
    const asking = tracked.get(requestId);
    tracked.delete(requestId);
    return asking === undefined ? Effect.void : Fiber.interrupt(asking.fiber);
  };

  const readPending = Effect.fnUntraced(function* ({ threadId, requestId }: RequestTarget) {
    const records = yield* orchestrator.getThreadRecords(
      threadId,
      ["runtimeRequests", "turnItems"],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemRequestIds: [requestId],
        turnItemTypes: ["approval_request", "user_input_request"],
      },
    );
    const request = records.runtimeRequests.find((candidate) => candidate.id === requestId);
    const item = records.turnItems.find(
      (candidate): candidate is RequestItem =>
        (candidate.type === "approval_request" || candidate.type === "user_input_request") &&
        candidate.requestId === requestId &&
        candidate.status === "waiting",
    );
    if (
      request?.status !== "pending" ||
      request.responseCapability.type === "not_resumable" ||
      item === undefined ||
      request.kind !== (item.type === "approval_request" ? item.requestKind : "user_input")
    ) {
      return undefined;
    }
    return { request, item };
  });

  const stillPending = (target: RequestTarget, pending: PendingRequest) =>
    readPending(target).pipe(
      Effect.map((current) => sameRequest(pending, current)),
      Effect.orElseSucceed(() => false),
    );

  const ask = Effect.fn("PluginRuntimeRequests.ask")(function* (
    target: RequestTarget,
    pending: PendingRequest,
  ) {
    const { item } = pending;
    const request = toPluginRuntimeRequest(pending.request, item);
    const clock = yield* Clock.Clock;
    for (const hook of hooks) {
      if (!hooks.includes(hook)) continue;
      const expiresAt =
        clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(RUNTIME_REQUEST_DEADLINE);
      const answer = yield* Effect.tryPromise({
        // A plugin must not change the decisions used for validation or the next hook's input.
        try: (signal) => hook.answer(structuredClone(request), signal),
        catch: (cause) => new PluginCodeError({ cause }),
      }).pipe(
        Effect.timeoutOption(RUNTIME_REQUEST_DEADLINE),
        Effect.map(Option.getOrUndefined),
        Effect.catchCause(() =>
          Effect.logWarning("plugin runtime request hook failed", {
            pluginId: hook.pluginId,
            requestId: target.requestId,
          }).pipe(Effect.as(undefined)),
        ),
      );
      // A synchronous hook can block the timer and resolve before the timeout runs.
      if (
        answer === undefined ||
        clock.monotonicTimeNanosUnsafe() >= expiresAt ||
        !hooks.includes(hook)
      )
        continue;
      const response = responseFor(request, item, answer);
      if (response === undefined) {
        yield* Effect.logWarning("plugin answered a runtime request with an unusable answer", {
          pluginId: hook.pluginId,
          requestId: request.requestId,
        });
        continue;
      }
      const commandId = yield* newCommandId(hook.pluginId, input.crypto);
      // A replacement may already be in the projection while its event is still queued.
      if (!(yield* stillPending(target, pending))) return;
      if (!hooks.includes(hook)) continue;
      const accepted = yield* threads
        .dispatch({
          type: "runtime-request.respond",
          commandId,
          ...target,
          ...response,
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        );
      if (accepted) {
        yield* Effect.logInfo("plugin answered a runtime request", {
          pluginId: hook.pluginId,
          requestId: request.requestId,
          kind: request.kind,
        });
        return;
      }
      // A user may have answered before the resolution event reached this subscriber.
      if (!(yield* stillPending(target, pending))) return;
      yield* Effect.logWarning("the server refused a plugin's answer to a runtime request", {
        pluginId: hook.pluginId,
        requestId: request.requestId,
      });
    }
  });

  // Providers can publish the request and its turn item in either order.
  const consider = Effect.fnUntraced(function* (threadId: ThreadId, requestId: RuntimeRequestId) {
    const target = { threadId, requestId };
    const pending = yield* readPending(target);
    const previous = tracked.get(requestId);
    if (previous !== undefined) {
      // Muse can change an approval under the same request id.
      if (sameRequest(previous.pending, pending)) return;
      yield* forget(requestId);
    }
    if (pending === undefined) return;
    const [oldest] = tracked.keys();
    if (tracked.size >= MAX_TRACKED_REQUESTS && oldest !== undefined) yield* forget(oldest);
    tracked.set(requestId, {
      pending,
      fiber: yield* ask(target, pending).pipe(Effect.forkDetach),
    });
  });

  const considerLogged = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    consider(threadId, requestId).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("reading a runtime request for plugins failed", { requestId }),
      ),
    );

  // Drop old candidates if projection reads fall behind the live event stream.
  const followEvents = orchestrator.streamDomainEvents.pipe(
    Stream.map(candidateOf),
    Stream.filter((candidate) => candidate !== undefined),
    Stream.buffer({ capacity: CANDIDATE_BUFFER, strategy: "sliding" }),
    Stream.runForEach((candidate) =>
      candidate.open
        ? considerLogged(candidate.threadId, candidate.requestId)
        : forget(candidate.requestId),
    ),
  );

  // No new event arrives for a request raised while the last plugin was reloading.
  const considerWaiting = Effect.gen(function* () {
    for (const shell of yield* orchestrator.listActiveShellIndex()) {
      if (!shell.mayBeLive) continue;
      const records = yield* orchestrator
        .getThreadRecords(shell.id, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("reading pending plugin requests for a thread failed", {
              threadId: shell.id,
            }).pipe(Effect.as(undefined)),
          ),
        );
      for (const request of records?.runtimeRequests ?? []) {
        yield* considerLogged(shell.id, request.id);
      }
    }
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("reading pending runtime requests for plugins failed"),
    ),
  );

  // Subscribe while scanning so requests raised during the scan are seen too.
  const react = Effect.all([followEvents, considerWaiting], {
    concurrency: "unbounded",
    discard: true,
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("plugin runtime request reactor stopped, restarting"),
    ),
    Effect.andThen(Effect.sleep(RESTART_DELAY)),
    Effect.forever,
  );

  return {
    add: (hook) => {
      hooks = inPluginOrder(hooks, hook);
      // The shared subscription outlives the plugin that starts it.
      reactor ??= pluginCodeScope.exit(() => Effect.runForkWith(context)(react));
      return () => {
        hooks = hooks.filter((other) => other !== hook);
        if (hooks.length > 0 || reactor === undefined) return;
        const stopping = reactor;
        reactor = undefined;
        const asking = Array.from(tracked.values(), ({ fiber }) => fiber);
        tracked.clear();
        Effect.runForkWith(context)(Fiber.interruptAll([stopping, ...asking]));
      };
    },
  };
};
