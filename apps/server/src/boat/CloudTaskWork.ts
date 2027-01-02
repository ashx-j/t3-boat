// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous hash names each request.
import * as NodeCrypto from "node:crypto";

import { NodeId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadBranchError } from "@t3tools/contracts/boat/threadBranch";
import { BoatThreadWork } from "@t3tools/contracts/boat/threadCopy";
import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import type { BoatDelegateParent } from "@t3tools/contracts/boat/delegate";
import type {
  OrchestrationV2RemoteCheckout,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { branchNameFromTitle } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { MAX_WAIT_TIMEOUT_MS } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BoatThreadBranches from "./BoatThreadBranches.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import * as BoatThreadResults from "./BoatThreadResults.ts";
import * as BoatThreadSends from "./BoatThreadSends.ts";
import { gitHubRepository } from "./BoatThreadVms.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { assertMayUseCloud } from "./CloudDelegation.ts";
import * as CloudTaskResults from "./CloudTaskResults.ts";
import * as CloudTaskThreads from "./CloudTaskThreads.ts";
import { checkoutOf, isLeftBehind } from "./ThreadCopyRecord.ts";
import { readBundleHeader } from "./threadBundle.ts";

/** In the state folder, with one file for each finished import. */
const IMPORTS_FOLDER = "boat-task-work";
/** A stored bundle does not say what it unpacks to. */
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

const Details = {
  base: Schema.NullOr(Schema.String),
  partial: Schema.Boolean,
  omitted: BoatThreadWork.fields.leftOut,
  inherited: BoatThreadWork.fields.inherited,
};
/** Written once it is there. Has no path, because the project tells where a folder is. */
const Import = Schema.Struct({
  name: Schema.String,
  /** The commit of the branch, or `identityOf` the folder. A later one of the same name is another. */
  made: Schema.String,
  ...Details,
});
type Import = typeof Import.Type;
const ImportJson = Schema.fromJsonString(Import);
const encodeImport = Schema.encodeEffect(ImportJson);
const decodeImport = Schema.decodeUnknownEffect(ImportJson);

export const CloudTaskWorkResult = Schema.Struct({
  taskId: NodeId,
  status: Schema.Literals([
    "ready",
    /** The same call later tells how it ended. */
    "working",
    "nothing",
    /** The checkout on the VM has other work than the task left. */
    "changed",
    "unavailable",
  ]),
  branch: Schema.optionalKey(Schema.String),
  folder: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Details.base),
  partial: Schema.optionalKey(Details.partial),
  omitted: Schema.optionalKey(Details.omitted),
  inherited: Details.inherited,
  next: Schema.String,
});
export type CloudTaskWorkResult = typeof CloudTaskWorkResult.Type;

interface CloudTaskWorkInput {
  readonly taskId: NodeId;
  readonly as: "branch" | "folder";
  readonly clientRequestId?: string | undefined;
}

/**
 * Brings the files of a finished cloud task to the machine of its parent, as a new branch or folder.
 * Everything else comes from the task, so a caller reaches no other VM and no other project.
 */
export class CloudTaskWork extends Context.Service<
  CloudTaskWork,
  {
    /** The same request gives the same branch or folder, for as long as that is there. */
    readonly get: (
      scope: McpInvocationContext.McpInvocationScope,
      input: CloudTaskWorkInput,
    ) => Effect.Effect<CloudTaskWorkResult, OrchestratorMcpFailure>;
  }
>()("t3/boat/CloudTaskWork") {}

const decodeOmitted = Schema.decodeUnknownOption(BoatThreadWork.fields.leftOut.value);
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const isBranchError = Schema.is(BoatThreadBranchError);
const isVmError = Schema.is(BoatThreadVmError);

/** Of a copy that lacks the work or cannot be used. Anything else would fail with the VM's too. */
const NEEDS_VM: ReadonlySet<BoatThreadBranchError["failure"]["reason"]> = new Set([
  "no-work",
  "not-here-yet",
  "only-on-vm",
  "not-accepted",
  "base-missing",
  "github-unreachable",
]);
const MAX_FOLDERS_OF_A_NAME = 100;

/** A folder that somebody put in the place of this one has another. */
const identityOf = ({ birthtime, dev, ino }: FileSystem.File.Info) =>
  [dev, Option.getOrNull(ino), Option.getOrNull(birthtime)?.getTime()].join(":");

const detailsOf = (
  { base, inherited, leftOut }: BoatThreadWork,
  skipped?: { readonly count: number; readonly paths: ReadonlyArray<string> },
) => {
  const omitted = [
    ...leftOut.filter(({ reason }) => reason !== "files"),
    ...(skipped ? [{ reason: "other" as const, ...skipped }] : []),
  ];
  return {
    base: base ?? null,
    omitted,
    partial: omitted.some(isLeftBehind),
    ...(inherited && { inherited }),
  } satisfies Omit<Import, "name" | "made">;
};

const NOTHING = "The task left no files that are not here already.";
const ONLY_THERE =
  "What `omitted` lists is only on the cloud VM, and no branch can bring it here. The user can open the child and get it there.";
const UNKNOWN_VERSION =
  "Nothing proves that what the cloud VM has now is the work of this task, so it was not brought here. The user can open the child and bring back what is there.";
const CHANGED =
  "The child's files changed after this task ended, so the cloud VM no longer has this task's work, and nothing was brought here. If a later task of the same child made the changes, call this for that one. Otherwise the user can open the child and bring back what is there.";
const NO_SOURCE =
  "This server does not know how the project got to the cloud VM, so it cannot fetch the work. The user can open the child and bring it back there.";
const TRY_AGAIN = "task_status still has the answer of the task. The same call tries again.";

type Refusal = Pick<CloudTaskWorkResult, "status" | "omitted" | "next">;
const refused = (status: Refusal["status"], next: string): Refusal => ({ status, next });
const nothing = (omitted: BoatThreadWork["leftOut"]): Refusal =>
  omitted.length === 0
    ? refused("nothing", NOTHING)
    : { ...refused("nothing", ONLY_THERE), omitted };

/** The log has the reasons as plain texts, which this version may not know. */
const omittedIn = ({ omitted = [] }: OrchestrationV2RemoteCheckout) =>
  omitted.flatMap((entry) => Option.toArray(decodeOmitted(entry)));

const reasonOf = (error: unknown) => {
  if (isBranchError(error)) {
    return error.failure.reason === "no-work"
      ? "The cloud VM no longer has the thread of this task."
      : error.message;
  }
  return isVmError(error) ? error.message : "T3 Code could not write the work on this machine.";
};

const readyAnswer = (
  taskId: NodeId,
  as: CloudTaskWorkInput["as"],
  folder: string,
  { made, name, ...details }: Import,
): CloudTaskWorkResult => {
  const next = [
    as === "folder"
      ? "The folder has a copy of all files of the child. Your own folder did not change."
      : "Your checkout did not change.",
  ];
  if (as === "branch" && details.base)
    next.push(`See it with \`git diff ${details.base} ${made}\`.`);
  if (details.inherited?.count) {
    next.push(
      "`inherited` are uncommitted edits that went along from here, so they are not the child's work. It changed the ones in `inherited.edited` further.",
    );
  }
  if (details.partial) next.push("What `omitted` lists is only on the cloud VM.");
  return {
    taskId,
    status: "ready",
    ...(as === "branch" ? { branch: name } : { folder }),
    ...details,
    next: next.join(" "),
  };
};

interface FinishedTask {
  readonly parent: BoatDelegateParent;
  readonly projectId: ProjectId;
  readonly task: OrchestrationV2Subagent;
  readonly child: OrchestrationV2RemoteTaskChild;
}

type Taken =
  | { readonly branch: string }
  | {
      readonly folder: string;
      readonly skipped?: { readonly count: number; readonly paths: ReadonlyArray<string> };
    };

/** Reads only the named file, and lets Git check every object of it. */
const SAFE_FETCH = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "fetch.fsckObjects=true",
  "-c",
  "fetch.unpackLimit=1",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.file.allow=always",
  "fetch",
  "--quiet",
  "--no-tags",
  "--no-auto-maintenance",
  "--no-write-fetch-head",
];

/** What this asks of Boat and the VM. */
interface Cloud {
  readonly sends: Pick<BoatThreadSends.BoatThreadSends["Service"], "sourceOf">;
  readonly copies: Pick<BoatThreadCopies.BoatThreadCopies["Service"], "takeWork">;
  readonly results: Pick<BoatThreadResults.BoatThreadResults["Service"], "get" | "take" | "drop">;
  readonly taskResults: Pick<CloudTaskResults.CloudTaskResults["Service"], "find">;
  readonly taskThreads: Pick<CloudTaskThreads.CloudTaskThreads["Service"], "wait">;
}

export const make = Effect.fn("CloudTaskWork.make")(function* ({
  copies,
  results,
  sends,
  taskResults,
  taskThreads,
}: Cloud) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const branches = yield* BoatThreadBranches.BoatThreadBranches;
  const takeWork = yield* BoatThreadResults.makeTakeWork;
  const { execute, find } = yield* CheckoutWork.make;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const serviceScope = yield* Effect.scope;
  const locks = yield* KeyedLock.make<string>();
  /** By request. An import goes on without its caller, and stays here until a call got its answer. */
  const imports = new Map<string, Fiber.Fiber<CloudTaskWorkResult>>();

  const placeOf = Effect.fn("CloudTaskWork.placeOf")(function* (
    { child, projectId, task }: FinishedTask,
    as: CloudTaskWorkInput["as"],
    key: string,
  ) {
    const source = yield* sends.sourceOf(child.environmentId, child.threadId);
    const project = Option.getOrUndefined(yield* projects.getById(projectId));
    if (!project)
      return yield* new BoatThreadBranchError({ failure: { reason: "project-not-found" } });
    const cwd = project.workspaceRoot;
    const slug = branchNameFromTitle(task.title ?? "") || "task";
    const parent = source?.folder === "home" ? home : path.dirname(cwd);
    let folderName = `t3code-${slug}-${key.slice(0, 12)}`;
    // Nothing tells what is in one that is there already, such as after a crash right after the move.
    for (let n = 2; n <= MAX_FOLDERS_OF_A_NAME; n++) {
      if (as === "branch" || !(yield* fs.exists(path.join(parent, folderName)))) break;
      folderName = `t3code-${slug}-${key.slice(0, 12)}-${n}`;
    }
    return {
      cwd,
      source,
      parent,
      folderName,
      as,
      recordPath: path.join(stateDir, IMPORTS_FOLDER, `${key}.json`),
    };
  });
  type Place = Effect.Success<ReturnType<typeof placeOf>>;

  const remember = Effect.fn("CloudTaskWork.remember")(function* (
    { recordPath }: Place,
    made: Import,
  ) {
    yield* fs.makeDirectory(path.dirname(recordPath), { recursive: true, mode: 0o700 });
    const contents = yield* encodeImport(made);
    yield* writeFileStringAtomically({ filePath: recordPath, contents });
    return made;
  }, Effect.provideContext(services));

  const identifyFolder = ({ parent }: Place, name: string) =>
    Effect.map(fs.stat(path.join(parent, name)), identityOf);
  const readTip = ({ cwd }: Place, branch: string) =>
    find(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).pipe(
      Effect.map((tip) => tip?.trim() ?? null),
    );

  /**
   * What an earlier call with the same request made, unless the user removed it since. A branch may
   * have more commits by now, and a folder other files.
   */
  const findEarlier = Effect.fn("CloudTaskWork.findEarlier")(function* (place: Place) {
    const earlier = yield* fs.readFileString(place.recordPath).pipe(
      Effect.flatMap(decodeImport),
      Effect.orElseSucceed(() => null),
    );
    if (earlier === null) return null;
    const { made, name } = earlier;
    if (place.as === "folder") {
      const found = yield* identifyFolder(place, name).pipe(Effect.orElseSucceed(() => null));
      return found === made ? earlier : null;
    }
    if ((yield* readTip(place, name)) === null) return null;
    const { exitCode } = yield* execute(
      place.cwd,
      ["merge-base", "--is-ancestor", made, `refs/heads/${name}`],
      { allowNonZeroExit: true },
    );
    return exitCode === 0 ? earlier : null;
  });

  const keep = Effect.fn("CloudTaskWork.keep")(function* <E, R>(
    place: Place,
    work: BoatThreadWork,
    take: Effect.Effect<Taken, E, R>,
  ) {
    const taken = yield* take;
    if (!("branch" in taken)) {
      const made = yield* identifyFolder(place, place.folderName);
      return yield* remember(place, {
        name: place.folderName,
        made,
        ...detailsOf(work, taken.skipped),
      });
    }
    const made = yield* readTip(place, taken.branch);
    if (made === null) return yield* new BoatThreadBranchError({ failure: { reason: "unknown" } });
    return yield* remember(place, { name: taken.branch, made, ...detailsOf(work) });
  });

  /** The bundle of a project that was sent as files builds on nothing, so Git can fetch it as it is. */
  const takeBundle = Effect.fn("CloudTaskWork.takeBundle")(
    function* ({ as, cwd, folderName, source }: Place, held: BoatThreadCopies.HeldThreadWork) {
      const notAccepted = () => new BoatThreadBranchError({ failure: { reason: "not-accepted" } });
      const header = yield* readBundleHeader(held.bundlePath, true).pipe(
        Effect.mapError(notAccepted),
      );
      if (!header) return yield* notAccepted();
      const store = path.join(held.folder, "result.git");
      const env = {
        GIT_ALLOC_LIMIT: "256m",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      };
      yield* execute(held.folder, ["init", "--quiet", "--bare", "--template=", store], { env });
      const fetch = [`--git-dir=${store}`, ...SAFE_FETCH, held.bundlePath];
      yield* execute(store, [...fetch, `${header.ref}:refs/t3b/result`], {
        env,
        raisesOomScore: true,
      });
      const { href } = yield* path.toFileUrl(store).pipe(Effect.mapError(notAccepted));
      return yield* takeWork(
        cwd,
        {
          tryId: "result-held",
          token: "none",
          bytes: MAX_UNPACKED_BYTES,
          url: href,
          name:
            as === "folder"
              ? folderName
              : BoatThreadBranches.BRANCH_PREFIX + (branchNameFromTitle(held.title) || "thread"),
          ...(source?.baseCommit && { baseCommit: source.baseCommit }),
          ...(source?.unbornFolder && { unbornFolder: source.unbornFolder }),
        },
        as,
        { inHome: source?.folder === "home", isLocal: true, isNew: true },
      );
    },
    Effect.catchTags({
      CheckoutWorkError: ({ message }) =>
        Effect.fail(new BoatThreadBranchError({ failure: { reason: "git-failed", message } })),
    }),
    Effect.provideContext(services),
  );

  /** Wakes the VM and takes what it has now, if that is what the task left. */
  const takeLive = Effect.fn("CloudTaskWork.takeLive")(function* (
    { child, parent, projectId }: FinishedTask,
    place: Place,
    known: OrchestrationV2RemoteCheckout | undefined,
  ) {
    const { as, cwd, folderName, source } = place;
    if (!source) return refused("unavailable", NO_SOURCE);
    const isOnGitHub = !source.folder && !source.baseCommit;
    const identity = isOnGitHub ? yield* enrichment.readRepositoryIdentity(cwd) : null;
    const { environmentId, threadId } = child;
    const fetched = yield* results.get(
      {
        environmentId,
        threadId,
        mode: as,
        repository: gitHubRepository(identity) ?? "",
        ...(source.folder === "home"
          ? { destinationHome: true }
          : { destinationProjectId: projectId }),
      },
      true,
    );
    // The VM is on now. It names its checkout only while nobody asked the thread for anything else.
    const wanted =
      known ??
      (yield* taskThreads
        .wait(environmentId, {
          parent,
          ...(child.cloud && { messageId: child.cloud.messageId }),
          input: {
            threadId,
            ...(child.runId && { runId: child.runId }),
            timeoutMs: 1,
            untilDelegatedWorkSettled: true,
          },
        })
        .pipe(
          Effect.map(({ checkout }) => checkout),
          Effect.orElseSucceed(() => undefined),
        ));
    const { ticket, work } = fetched;
    const refusal = !wanted
      ? refused("unavailable", UNKNOWN_VERSION)
      : wanted.version === null
        ? nothing(omittedIn(wanted))
        : checkoutOf(work)?.version !== wanted.version
          ? refused("changed", CHANGED)
          : ticket === null
            ? nothing(work.leftOut.filter(isLeftBehind))
            : null;
    if (ticket === null || refusal !== null) {
      if (ticket) yield* results.drop({ tryId: ticket.tryId });
      return refusal ?? refused("nothing", NOTHING);
    }
    const take = results.take({ tryId: ticket.tryId }, true, { folderName, isNew: true });
    return yield* keep(place, work, take);
  });

  const importWork = Effect.fn("CloudTaskWork.importWork")(function* (
    finished: FinishedTask,
    as: CloudTaskWorkInput["as"],
    key: string,
  ) {
    const { child, projectId, task } = finished;
    const place = yield* placeOf(finished, as, key);
    const { source } = place;
    const answer = (made: Import | Refusal): CloudTaskWorkResult =>
      "status" in made
        ? { taskId: task.id, ...made }
        : readyAnswer(task.id, as, path.join(place.parent, made.name), made);
    const earlier = yield* findEarlier(place);
    if (earlier !== null) return answer(earlier);

    const saved = yield* taskResults.find(child);
    const known =
      task.remoteCheckout ?? (saved.state === "verified" ? saved.result.checkout : undefined);
    if (known?.version === null) return answer(nothing(omittedIn(known)));

    const held = known ? yield* Effect.option(copies.takeWork(child)) : Option.none();
    const copy = Option.getOrUndefined(held);
    const isOfTask = copy?.work !== undefined && checkoutOf(copy.work)?.version === known?.version;
    // Without the source, only a repository on GitHub says which project the copy belongs to.
    const fromCopy =
      copy?.work && isOfTask && (source || as === "branch")
        ? keep(
            place,
            copy.work,
            source?.folder || source?.baseCommit
              ? takeBundle(place, copy)
              : branches.createFrom(projectId, copy, true),
          )
        : undefined;
    const isWhole = copy?.fingerprint !== undefined;
    const copied = fromCopy && isWhole ? yield* Effect.result(fromCopy) : undefined;
    if (copied && Result.isSuccess(copied)) return answer(copied.success);
    const problem = copied?.failure;
    if (problem && !(isBranchError(problem) && NEEDS_VM.has(problem.failure.reason))) {
      yield* Effect.logWarning("Could not write the saved work of a cloud task", {
        cause: problem,
      });
      return answer(refused("unavailable", `${reasonOf(problem)} ${TRY_AGAIN}`));
    }

    return yield* takeLive(finished, place, known).pipe(
      // The VM can be gone. What the copy lacks is then lost, and the rest is still of use.
      Effect.catch((error) => (fromCopy && !isWhole ? fromCopy : Effect.fail(error))),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not bring back the work of a cloud task", { cause }),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          refused(
            "unavailable",
            [...(problem ? [problem.message] : []), reasonOf(error), TRY_AGAIN].join(" "),
          ),
        ),
      ),
      Effect.map(answer),
    );
  }, Effect.scoped);

  const get: CloudTaskWork["Service"]["get"] = Effect.fn("CloudTaskWork.get")(function* (
    scope,
    { as, clientRequestId, taskId },
  ) {
    yield* assertMayUseCloud(scope).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );
    const unreadable = () =>
      new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Unable to read the delegated tasks of this thread.",
      });
    if (scope.thread === undefined) {
      return yield* invalid("Only the thread that delegated the task can bring back its work.");
    }
    const { threadId } = scope.thread;
    const {
      thread: { projectId },
      subagents: [task],
    } = yield* threads
      .getThreadRecords(threadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.mapError(unreadable));
    if (!task) {
      return yield* new OrchestratorMcpFailure({
        code: "task_not_found",
        message: `This thread has no delegated task ${taskId}. Only the thread that delegated a task can bring back its work.`,
      });
    }
    const child = task.remoteChild;
    if (child?.cloud === undefined) {
      return yield* invalid("This task did not run on Cloud, so there is nothing to bring back.");
    }
    if (task.result === null) {
      return yield* invalid("This task is not finished. Its completion wakes this thread.");
    }
    const source = yield* sends.sourceOf(child.environmentId, child.threadId);
    if (source && source.projectId !== projectId) {
      return yield* invalid("This thread moved to another project since it delegated the task.");
    }
    const fits = source?.folder ? "folder" : "branch";
    if (source && as !== fits) {
      return yield* invalid(
        fits === "folder"
          ? 'This task ran in a plain folder, so its work comes back as a new folder. Use as: "folder".'
          : 'This task ran in a Git repository, so its work comes back as a new branch. Use as: "branch".',
      );
    }
    const key = NodeCrypto.hash(
      "sha256",
      [threadId, taskId, clientRequestId ?? ""].join("\0"),
      "hex",
    );
    const parent = { environmentId: scope.environmentId, threadId };
    const start = importWork({ parent, projectId, task, child }, as, key).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Could not bring back the work of a cloud task", { cause }).pipe(
          Effect.as({
            taskId,
            status: "unavailable" as const,
            next: "T3 Code could not bring the work here. The same call tries again.",
          }),
        ),
      ),
      Effect.forkIn(serviceScope),
      Effect.tap((fiber) => Effect.sync(() => imports.set(key, fiber))),
    );
    const fiber = yield* locks.withLock(
      key,
      Effect.suspend(() => {
        const running = imports.get(key);
        // What a finished one made can be gone by now, and the next one finds it if it is not.
        const ended = running?.pollUnsafe();
        const isMade = ended && Exit.isSuccess(ended) && ended.value.status === "ready";
        return running && !isMade ? Effect.succeed(running) : Effect.uninterruptible(start);
      }),
    );
    const answer = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(MAX_WAIT_TIMEOUT_MS));
    if (Option.isNone(answer)) {
      return {
        taskId,
        status: "working",
        next: "The files are still on their way. Do other work, then repeat the same call.",
      };
    }
    if (imports.get(key) === fiber) imports.delete(key);
    return answer.value;
  });

  return CloudTaskWork.of({ get });
});

export const layer = Layer.effect(
  CloudTaskWork,
  Effect.all({
    sends: BoatThreadSends.BoatThreadSends,
    copies: BoatThreadCopies.BoatThreadCopies,
    results: BoatThreadResults.BoatThreadResults,
    taskResults: CloudTaskResults.CloudTaskResults,
    taskThreads: CloudTaskThreads.CloudTaskThreads,
  }).pipe(Effect.flatMap(make)),
).pipe(Layer.provide(ProcessRunner.layer));
