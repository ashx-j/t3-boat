import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVmFailure } from "@t3tools/contracts/boat";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as BoatTemplateVm from "../../../boat/BoatTemplateVm.ts";
import * as BoatThreadVms from "../../../boat/BoatThreadVms.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  assertFullAccess,
  launchCommandId,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  resolveProjectId,
} from "../../threadAccess.ts";
import { CloudThreadToolkit } from "./tools.ts";

const RUNS_ON =
  "A new VM in the user's Boat account, not this machine. It has its own checkout from GitHub and its own T3 Code server.";

function failureText(failure: BoatThreadVmFailure): string {
  switch (failure.reason) {
    case "project-failed":
      return failure.message;
    case "project-not-found":
      return "The project was not found.";
    case "project-not-on-github":
      return "The project's `origin` remote is not on GitHub, so a cloud VM cannot clone it.";
    case "template-missing":
      return "Cloud threads are not set up. The user sets them up in Settings > Connections > Cloud.";
    case "template-outdated":
      return "Cloud threads were set up by another T3 Code version. The user updates them in Settings > Connections > Cloud.";
    case "vm-failed":
      return "The cloud VM or its T3 Code server did not start.";
    case "timed-out":
      return "The cloud VM did not get ready in time.";
    case "boat":
      switch (failure.problem.reason) {
        case "key-missing":
          return "No Boat API key is saved. The user adds one in Settings > Connections > Cloud.";
        case "too-many-running":
          return "Too many of the user's Boat VMs run at once. The user stops one on Boat.";
        default:
          return `Boat refused or did not answer (${failure.problem.reason}). Settings > Connections > Cloud shows the account.`;
      }
  }
}

const handlers = {
  t3_cloud_thread_start: McpToolAccess.writesOwnerWork("start a cloud thread", (input) =>
    Effect.gen(function* () {
      const vms = yield* BoatThreadVms.BoatThreadVms;
      const caller = yield* readCaller();
      // The VM's server does not have this server's ceiling, so a caller at a lower one is refused.
      yield* assertFullAccess(
        caller,
        "Only a caller with full-access/default access can start a cloud thread, because the VM has no limits from here.",
      );
      const projectId = yield* resolveProjectId(caller, input.projectId);
      const clientRequestId =
        input.clientRequestId ?? (yield* (yield* SecureRandom.SecureRandom).uuidV4());
      const launch = yield* launchCommandId(
        caller.scope.requestNamespace,
        [clientRequestId, projectId, input.branch ?? ""].join("\n"),
      );
      const environmentId = EnvironmentId.make(launch.replace("mcp:launch:", "cloud-"));
      const started = yield* vms
        .startThread({
          environmentId,
          projectId,
          ref: input.branch ?? null,
          message: input.message,
          title: input.title,
          modelSelection: input.modelSelection,
        })
        .pipe(
          Effect.timeoutOption(MAX_WAIT_TIMEOUT_MS),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `${error._tag === "BoatThreadVmError" ? failureText(error.failure) : error.message} Retry with clientRequestId "${clientRequestId}" to continue with the same VM. Another branch or project gets a new one.`,
              }),
          ),
        );
      const result = { environmentId, clientRequestId, runsOn: RUNS_ON };
      return Option.match(started, {
        onNone: () => ({
          ...result,
          status: "starting" as const,
          next: "The VM still starts, and the thread starts on it without you. Repeat this call with the same clientRequestId to get the thread.",
        }),
        onSome: ({ threadId }) => ({
          ...result,
          status: "started" as const,
          threadId,
          link: formatThreadLink({ environmentId, threadId }, input.title),
          next: "Tell the user it runs in the cloud. The T3 tools here cannot read, message or stop it.",
        }),
      });
    }),
  ),
  t3_cloud_set_up: McpToolAccess.either(
    ({ start }) => start !== undefined,
    McpToolAccess.writesEnvironment(({ start }, check) =>
      Effect.gen(function* () {
        yield* check;
        const template = yield* BoatTemplateVm.BoatTemplateVm;
        yield* template.setUp({ again: start === "again" });
        return yield* template.read;
      }),
    ),
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        yield* readCaller();
        return yield* (yield* BoatTemplateVm.BoatTemplateVm).read;
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof CloudThreadToolkit.tools>;

export const layer = McpToolAccess.toLayer(CloudThreadToolkit, handlers);
