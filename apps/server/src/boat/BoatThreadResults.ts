import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import {
  BoatThreadBranchError,
  type BoatGetThreadWorkInput,
  type BoatGetThreadWorkResult,
  type BoatServedThreadWork,
  type BoatServeThreadWorkInput,
  type BoatThreadWorkTicket,
} from "@t3tools/contracts/boat/threadBranch";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import { branchResult, terminalResult, transferEnvironment } from "@t3tools/shared/boat/transfer";
import { branchNameFromTitle } from "@t3tools/shared/git";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { BRANCH_PREFIX } from "./BoatThreadBranches.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import { BoatThreadVms, gitHubRepository } from "./BoatThreadVms.ts";
import { describeWork } from "./ThreadCopyRecord.ts";
import { ThreadVm } from "./ThreadVm.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";
import { registerResult } from "./threadVmTransfers.ts";
import { TRANSFER_PATH } from "./transfer.ts";
import { connect, readVmConfig } from "./VmClient.ts";

const failed = (reason: Exclude<BoatThreadBranchError["failure"]["reason"], "git-failed">) =>
  new BoatThreadBranchError({ failure: { reason } });
const isBranchError = Schema.is(BoatThreadBranchError);
const isVmError = Schema.is(BoatThreadVmError);

/** Fetches a thread's work straight from its VM, which wakes for that. */
export class BoatThreadResults extends Context.Service<
  BoatThreadResults,
  {
    /** On the starter. It makes the branch itself in `destinationProjectId`. */
    readonly get: (
      input: BoatGetThreadWorkInput,
      canWrite: boolean,
    ) => Effect.Effect<BoatGetThreadWorkResult, BoatThreadBranchError | BoatThreadVmError>;
    /** On the VM. */
    readonly serve: (
      input: BoatServeThreadWorkInput,
    ) => Effect.Effect<BoatServedThreadWork, BoatThreadBranchError>;
  }
>()("t3/boat/BoatThreadResults") {}

/** Runs the script that other machines run in a terminal, so its limits hold here as well. */
export const takeBranch = Effect.fn("BoatThreadResults.takeBranch")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  cwd: string,
  ticket: BoatThreadWorkTicket,
) {
  const env = transferEnvironment({ ...ticket, mode: "branch" }, false);
  if (!env) return yield* failed("not-accepted");
  const { stdout } = yield* runner
    .run({ command: "git", args: ["t3b"], cwd, env, timeout: "30 minutes" })
    .pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not fetch a cloud branch", { cause })),
      Effect.mapError(() => failed("unknown")),
    );
  const result = branchResult(ticket, terminalResult(stdout, "branch"));
  if (isBranchError(result)) return yield* result;
  return result;
});

const make = Effect.gen(function* () {
  const request = yield* ThreadVm;
  const vm = request && (yield* makeThreadVmThreads(request));
  const register = yield* registerResult;
  const sends = yield* BoatThreadSends.BoatThreadSends;
  const vms = yield* BoatThreadVms;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const runner = yield* ProcessRunner.ProcessRunner;

  const serve = Effect.fn("BoatThreadResults.serve")(
    function* ({ threadId }: BoatServeThreadWorkInput) {
      if (!vm || !request || request.project.source === "empty")
        return yield* failed("project-not-found");
      const thread = (yield* vm.listThreads).find(
        ({ id, projectId }) => id === threadId && projectId === request.project.id,
      );
      if (!thread) return yield* failed("no-work");
      const { prepared, ...registration } = yield* register((folder, result) =>
        Effect.gen(function* () {
          const { work } = yield* vm.readWork(thread, folder, null, result);
          if (work.state === "saved") return work;
          return yield* failed(
            work.state === "none"
              ? "no-work"
              : work.state === "too-large"
                ? "too-large"
                : "unreadable",
          );
        }),
      );
      return {
        ...registration,
        title: thread.title,
        repository: request.project.repositoryUrl
          .slice("https://github.com/".length)
          .replace(/\.git$/, ""),
        savedAt: DateTime.formatIso(yield* DateTime.now),
        endedAt: thread.latestRunCompletedAt
          ? DateTime.formatIso(thread.latestRunCompletedAt)
          : null,
        work: describeWork({ summary: prepared, wanted: null, held: null }),
      };
    },
    Effect.catchIf(
      (error) => !isBranchError(error),
      (cause) =>
        Effect.logWarning("Could not prepare the work of the cloud thread", { cause }).pipe(
          Effect.andThen(failed("unreadable")),
        ),
    ),
  );

  const prepare = Effect.fn("BoatThreadResults.prepare")(
    function* ({ environmentId, threadId, mode, repository }: BoatGetThreadWorkInput) {
      const source = yield* sends.sourceOf(environmentId, threadId);
      if (!source) return yield* failed("project-not-found");
      const session = yield* vms.signIn({
        ...source,
        branch: null,
        repairs: false,
        ttlMinutes: 2,
      });
      const client = yield* connect(session);
      const { environment } = yield* readVmConfig(client);
      if (!environment.capabilities.boatThreadResults) return yield* failed("route-missing");
      const served = yield* client[BOAT_WS_METHODS.serveThreadWork]({ threadId, mode }).pipe(
        Effect.timeout("60 seconds"),
      );
      if (served.repository.toLowerCase() !== repository.toLowerCase())
        return yield* failed("other-repository");
      const { tryId, token, title, savedAt, endedAt, work } = served;
      return {
        savedAt,
        endedAt,
        work,
        result: {
          tryId,
          token,
          url: `${session.address}${TRANSFER_PATH}/${tryId}`,
          name: BRANCH_PREFIX + (branchNameFromTitle(title) || "thread"),
        },
      };
    },
    Effect.scoped,
    Effect.mapError((error) =>
      isBranchError(error) || isVmError(error) ? error : failed("network"),
    ),
    Effect.catchDefect(() => Effect.fail(failed("network"))),
  );

  const get = Effect.fn("BoatThreadResults.get")(function* (
    input: BoatGetThreadWorkInput,
    canWrite: boolean,
  ) {
    if (!input.destinationProjectId) return yield* prepare(input);
    if (!canWrite) return yield* failed("write-denied");
    const { workspaceRoot } = yield* projects.getById(input.destinationProjectId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed("project-not-found")),
    );
    const repository = gitHubRepository(yield* enrichment.readRepositoryIdentity(workspaceRoot));
    if (repository?.toLowerCase() !== input.repository.toLowerCase())
      return yield* failed("other-repository");
    const { result, ...fetched } = yield* prepare(input);
    return { ...fetched, result: yield* takeBranch(runner, workspaceRoot, result) };
  });
  return BoatThreadResults.of({ get, serve });
});

export const layer = Layer.effect(BoatThreadResults, make).pipe(Layer.provide(ProcessRunner.layer));
