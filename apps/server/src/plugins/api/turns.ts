import { NonNegativeInt, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { PluginApi, PluginBeforeDispatchResult } from "@t3tools/plugin-sdk/server";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { isTerminalRunStatus } from "../../orchestration-v2/ThreadManagementService.ts";
import { whenStarted } from "../PluginApi.ts";
import type * as PluginHooks from "../PluginHooks.ts";
import type * as PluginStorage from "../PluginStorage.ts";
import { isJsonObject } from "../pluginJson.ts";
import { T3_STORAGE_PREFIX } from "./core.ts";
import { storedEvents } from "./events.ts";
import { abortEffect, type FacadeContext, runPluginCode } from "./facade.ts";
import type { RuntimeRequestHooks } from "./runtimeRequests.ts";

const BEFORE_DISPATCH_DEADLINE = Duration.seconds(2);
const MAX_APPENDED_CHARS = 20_000;
const MAX_BLOCK_REASON_CHARS = 500;
const RUN_HANDLER_DEADLINE = Duration.seconds(60);
const RESUME_DELAY = Duration.seconds(1);
const REMEMBERED_RUNS = 256;

const dispatchOutcome = (text: string, result: PluginBeforeDispatchResult, pluginName: string) => {
  if (typeof result !== "object" || result === null) return undefined;
  if ("block" in result && typeof result.block === "string") {
    return {
      block: result.block.trim().slice(0, MAX_BLOCK_REASON_CHARS) || "Blocked this message.",
      pluginName,
    };
  }
  if ("text" in result && typeof result.text === "string" && result.text.trim().length > 0) {
    return { text: result.text };
  }
  if (
    "appendText" in result &&
    typeof result.appendText === "string" &&
    result.appendText.trim().length > 0
  ) {
    return { text: `${text}\n\n${result.appendText.slice(0, MAX_APPENDED_CHARS)}` };
  }
  return undefined;
};

const isRun = Schema.is(
  Schema.Struct({ id: RunId, threadId: ThreadId, status: OrchestrationV2RunStatus }),
);
const isSequence = Schema.is(NonNegativeInt);
const isCursor = Schema.is(
  Schema.Struct({
    sequence: NonNegativeInt,
    runs: Schema.optional(Schema.Array(Schema.Tuple([Schema.String, OrchestrationV2RunStatus]))),
    // Earlier T3 plugins saved only the ids of runs already delivered.
    runIds: Schema.optional(Schema.Array(Schema.String)),
  }),
);

type TurnServices = Parameters<typeof storedEvents>[1] & {
  readonly hooks: typeof PluginHooks.PluginHooks.Service;
  readonly runtimeRequests: RuntimeRequestHooks;
  readonly orchestrator: Pick<Orchestrator.OrchestratorV2["Service"], "getThreadRecords">;
  readonly storage: Pick<PluginStorage.PluginStorage["Service"], "get" | "set">;
};

export const makeTurnsApi = (
  facade: FacadeContext,
  services: TurnServices,
  pluginName: string,
): PluginApi["turns"] => {
  const { activation, pluginId } = facade;
  const stopped = activation.controller.signal;
  let runHandlers = 0;
  return {
    afterRunCompleted: (handler) => {
      facade.assertActive();
      const cursorKey = `${T3_STORAGE_PREFIX}turns.afterRunCompleted.${++runHandlers}`;
      let firstSequence: number | undefined;
      const deliver = Effect.gen(function* () {
        // A failed storage read or write must not move the subscription past runs that ended meanwhile.
        firstSequence ??= yield* services.eventStore.latestAgentSequence();
        const saved = Option.getOrUndefined(yield* services.storage.get(pluginId, cursorKey));
        const cursor = isSequence(saved)
          ? { sequence: saved }
          : isCursor(saved)
            ? saved
            : undefined;
        const handled = new Map<string, OrchestrationV2RunStatus>(
          cursor?.runs ?? cursor?.runIds?.map((id) => [id, "completed"] as const),
        );
        const save = (sequence: number) =>
          services.storage.set(pluginId, cursorKey, { sequence, runs: [...handled] });
        // Persist the starting position even if the plugin stops before the first run ends.
        const afterSequence = cursor?.sequence ?? firstSequence;
        if (!cursor) yield* save(afterSequence);
        const events = storedEvents(
          facade,
          services,
          { types: ["run.updated"], afterSequence },
          "suspend",
        );
        yield* Stream.runForEach(
          Stream.fromAsyncIterable(events, (cause) => new Cause.UnknownError(cause)),
          (stored) =>
            Effect.gen(function* () {
              const run = stored.event.payload;
              if (!isJsonObject(run) || !isRun(run)) return;
              const { id: runId, threadId, status } = run;
              if (!isTerminalRunStatus(status)) {
                // Retrying a failed run reuses its id.
                handled.delete(runId);
                return;
              }
              // Checkpoints update ended runs. Only a rollback is another completion.
              const previous = handled.get(runId);
              if (previous !== undefined && (status !== "rolled_back" || previous === status))
                return;
              const projectId = yield* services.orchestrator.getThreadRecords(threadId, []).pipe(
                Effect.map(({ thread }) => thread.projectId),
                Effect.orElseSucceed(() => null),
              );
              const completed = { runId, threadId, projectId, status, run };
              yield* runPluginCode(facade, (signal) => handler(completed, { signal }), {
                deadline: RUN_HANDLER_DEADLINE,
              }).pipe(
                Effect.catchTags({
                  PluginCodeError: (error) => Effect.sync(() => facade.reportFailure(error)),
                  PluginCodeTimeoutError: ({ seconds }) =>
                    Effect.sync(() =>
                      facade.reportFailure(
                        new Error(
                          `afterRunCompleted did not finish within ${seconds} seconds for run ${runId}.`,
                        ),
                      ),
                    ),
                  PluginStoppedError: () => Effect.void,
                }),
              );
              if (stopped.aborted) return;
              handled.delete(runId);
              handled.set(runId, status);
              const [oldest] = handled.keys();
              if (handled.size > REMEMBERED_RUNS && oldest !== undefined) handled.delete(oldest);
              yield* save(stored.sequence);
            }),
        );
      });
      facade.fork(
        deliver.pipe(
          Effect.tapError((error) =>
            Effect.logWarning("plugin afterRunCompleted stream failed; resuming", {
              pluginId,
              reason: error._tag,
            }),
          ),
          Effect.retry(Schedule.spaced(RESUME_DELAY).pipe(Schedule.while(() => !stopped.aborted))),
          Effect.raceFirst(abortEffect(stopped)),
        ),
      );
    },
    onRuntimeRequest: (handler) => {
      facade.assertActive();
      whenStarted(activation, () => {
        const remove = services.runtimeRequests.add({
          pluginId,
          answer: (request, signal) =>
            Effect.runPromiseWith(facade.context)(
              facade.runOrSkip((cancel) => handler(request, { signal: cancel })),
              { signal },
            ),
        });
        facade.onStop(remove);
      });
    },
    beforeDispatch: (hook) => {
      facade.assertActive();
      whenStarted(activation, () => {
        const remove = Effect.runSyncWith(facade.context)(
          services.hooks.addBeforeDispatch(pluginId, (message) =>
            facade.runOrSkip(async () => {
              const result = await hook({
                threadId: message.threadId,
                projectId: message.projectId,
                messageId: message.messageId,
                text: message.text,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                attachments: message.attachments.map((attachment) => ({ ...attachment })),
                ...(message.model === undefined ? {} : { model: { ...message.model } }),
              });
              return dispatchOutcome(message.text, result, pluginName);
            }, BEFORE_DISPATCH_DEADLINE),
          ),
        );
        facade.onStop(() => facade.fork(remove));
      });
    },
  };
};
