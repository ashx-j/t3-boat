import { CommandId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpRequestSecretInput } from "@t3tools/contracts/orchestratorMcp";
import { SecretRequestError } from "@t3tools/contracts/secretRequest";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as SecretRequests from "../../secrets/SecretRequests.ts";
import { abortEffect, type FacadeContext } from "./facade.ts";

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
          threads.dispatch({
            type: "secret_request.record",
            commandId: CommandId.make(`command:${id}:secret-${secretStatus}`),
            threadId,
            runId,
            nodeId,
            turnItemId,
            label,
            reason: `The ${facade.pluginId} plugin will receive this secret.\n${reason}`,
            ...(placeholder === undefined ? {} : { placeholder }),
            secretStatus,
          });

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
              return {
                active:
                  current?.rootNodeId === nodeId && ThreadManagementService.isActiveRun(current),
                status: card?.type === "secret_request" ? card.secretStatus : undefined,
              };
            }),
          );
        const wait = Effect.gen(function* () {
          while (true) {
            const { active, status } = yield* read;
            if (!active) return "stopped" as const;
            if (status !== undefined && status !== "pending") return status;
            yield* Effect.sleep(Duration.millis(500));
          }
        });
        if (cancel.aborted) return { status: "cancelled" as const };
        const outcome = yield* Effect.acquireUseRelease(
          record("pending"),
          () =>
            wait.pipe(
              Effect.timeoutOrElse({
                duration:
                  timeoutMs === undefined ? Duration.minutes(10) : Duration.millis(timeoutMs),
                orElse: () => Effect.succeed("timed_out" as const),
              }),
              Effect.raceFirst(abortEffect(cancel).pipe(Effect.as("stopped" as const))),
            ),
          (_, exit) =>
            Exit.isSuccess(exit) && exit.value !== "stopped" && exit.value !== "timed_out"
              ? Effect.void
              : record("cancelled").pipe(
                  Effect.catch(() =>
                    Effect.logWarning("Could not close a plugin secret request card"),
                  ),
                ),
        );

        // An answer can commit between the last read and closing the card.
        const closed = outcome === "timed_out" || outcome === "stopped" ? yield* read : undefined;
        const status =
          closed?.status === "saved" || closed?.status === "declined" ? closed.status : outcome;
        if (status !== "saved") {
          if (status === "stopped" || closed?.active === false || cancel.aborted) {
            return { status: "cancelled" as const };
          }
          return { status };
        }

        // Consume even when cancellation won so a concurrent save leaves no reusable value.
        const ref = yield* secretRequests.savedRef({ threadId, turnItemId });
        if (Option.isNone(ref)) return yield* new SecretRequestError({ reason: "read_failed" });
        const value = yield* secretRequests.consume({ ref: ref.value, projectId });
        if (outcome === "stopped" || closed?.active === false || cancel.aborted) {
          return { status: "cancelled" as const };
        }
        return { status, value };
      }),
    ),
});
