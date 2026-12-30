import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpRequestSecretInput } from "@t3tools/contracts/orchestratorMcp";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as SecretRequests from "../../secrets/SecretRequests.ts";
import { abortEffect, type FacadeContext, newCommandId } from "./facade.ts";

const decodeRequest = Schema.decodeUnknownEffect(
  Schema.Struct({
    threadId: ThreadId,
    label: OrchestratorMcpRequestSecretInput.fields.label,
    reason: OrchestratorMcpRequestSecretInput.fields.reason,
    placeholder: OrchestratorMcpRequestSecretInput.fields.placeholder,
    timeoutMs: OrchestratorMcpRequestSecretInput.fields.timeoutMs,
  }),
);

class PluginSecretRequestNoRunError extends Schema.TaggedError<PluginSecretRequestNoRunError>()(
  "PluginSecretRequestNoRunError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} has no turn in progress to ask in.`;
  }
}

export const makeSecretsApi = (
  facade: FacadeContext,
  {
    threads,
    secretRequests,
    crypto,
  }: {
    readonly threads: ThreadManagementService.ThreadManagementService["Service"];
    readonly secretRequests: SecretRequests.SecretRequests["Service"];
    readonly crypto: SecureRandom.SecureRandom["Service"];
  },
): PluginApi["secrets"] => ({
  request: ({ signal, ...input }) =>
    facade.call(
      Effect.gen(function* () {
        const stopped = facade.activation.controller.signal;
        const cancel = signal ? AbortSignal.any([stopped, signal]) : stopped;
        if (cancel.aborted) return { status: "cancelled" as const };
        const { threadId, label, reason, placeholder, timeoutMs } = yield* decodeRequest(input);
        const projection = yield* threads.getThreadRecords(threadId, ["runs"], {
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        });
        const run = ThreadManagementService.latestActiveRun(projection);
        if (projection.thread.deletedAt !== null || !run || run.rootNodeId === null) {
          return yield* new PluginSecretRequestNoRunError({ threadId });
        }
        const { projectId } = projection.thread;
        const { id: runId, rootNodeId: nodeId } = run;
        const id = `plugin:${facade.pluginId}:${yield* crypto.uuidV4().pipe(Effect.orDie)}`;
        const turnItemId = TurnItemId.make(`turn-item:secret-request:${id}`);
        const record = (secretStatus: "pending" | "cancelled") =>
          newCommandId(facade.pluginId, crypto).pipe(
            Effect.flatMap((commandId) =>
              threads.dispatch({
                type: "secret_request.record",
                commandId,
                threadId,
                runId,
                nodeId,
                turnItemId,
                label: `Plugin ${facade.pluginId} · ${label}`,
                reason: `The ${facade.pluginId} plugin will receive this secret.\n${reason}`,
                ...(placeholder === undefined ? {} : { placeholder }),
                secretStatus,
              }),
            ),
          );
        // A rejected command ID replays its rejection, so each retry gets a new ID.
        const close = record("cancelled").pipe(Effect.retry({ times: 2 }));

        const read = threads
          .getProjectThreadRecords({ threadId, projectId }, ["runs", "turnItems"], {
            runIds: [runId],
            turnItemId,
            turnItemTypes: ["secret_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.map(({ runs, turnItems }) => {
              const current = runs.find((candidate) => candidate.id === runId);
              const card = turnItems.find((item) => item.id === turnItemId);
              // A save or decline may have committed just before the run ended.
              if (card?.type === "secret_request" && card.secretStatus !== "pending") {
                return card.secretStatus;
              }
              return current?.rootNodeId === nodeId && ThreadManagementService.isActiveRun(current)
                ? ("pending" as const)
                : ("stopped" as const);
            }),
            Effect.catchTags({
              ThreadManagementThreadNotFoundError: () => Effect.succeed("unavailable" as const),
            }),
          );
        const wait = Effect.gen(function* () {
          while (true) {
            const status = yield* read;
            if (status !== "pending") return status;
            yield* Effect.sleep(Duration.millis(500));
          }
        });
        if (cancel.aborted) return { status: "cancelled" as const };
        const takeSaved = Effect.gen(function* () {
          const ref = yield* secretRequests.savedRef({ threadId, turnItemId });
          // A temporary store read failure also returns None.
          if (Option.isNone(ref)) return yield* new SecretRequestError({ reason: "read_failed" });
          return yield* secretRequests.consume({ ref: ref.value, projectId });
        }).pipe(Effect.retry({ times: 1 }));
        const status = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            yield* record("pending");
            const outcome = yield* restore(
              wait.pipe(
                Effect.timeoutOrElse({
                  duration:
                    timeoutMs === undefined ? Duration.minutes(10) : Duration.millis(timeoutMs),
                  orElse: () => Effect.succeed("timed_out" as const),
                }),
                Effect.raceFirst(abortEffect(cancel).pipe(Effect.as("stopped" as const))),
              ),
            ).pipe(Effect.onError(() => close.pipe(Effect.ignore)));
            if (outcome !== "stopped" && outcome !== "timed_out" && outcome !== "unavailable") {
              return outcome;
            }
            yield* close;
            if (outcome === "unavailable") return outcome;
            // An answer can commit between the last read and closing the card.
            const closed = yield* read;
            return closed === "saved" || closed === "declined" || closed === "unavailable"
              ? closed
              : outcome;
          }),
        ).pipe(
          // Cancellation preserves committed saves, even when the last card read failed.
          Effect.onError(() => takeSaved.pipe(Effect.ignore)),
        );
        if (status !== "saved" && status !== "unavailable") {
          if (status === "stopped" || cancel.aborted) return { status: "cancelled" as const };
          return { status };
        }

        // A deleted thread can still have an unconsumed answer in its original project.
        if (status === "unavailable" || cancel.aborted) {
          yield* takeSaved.pipe(Effect.ignore);
          return { status: "cancelled" as const };
        }
        const value = yield* takeSaved;
        return cancel.aborted ? { status: "cancelled" as const } : { status, value };
      }),
    ),
});
