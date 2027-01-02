import { RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2RemoteCheckout,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { MAX_WAIT_TIMEOUT_MS } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { checkoutOf } from "./ThreadCopyRecord.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";
import { askedRuns } from "./ThreadVmResults.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";

/** In the state folder of a VM. */
const CHECKOUTS_FILE = "boat-task-checkouts.json";
/** For a checkout that is so large that reading it takes minutes. */
const READ_LIMIT = "5 minutes";
/** How long the parent waits for that, next to the answer of its task. */
const ANSWER_LIMIT = Duration.seconds(10);

const CheckoutsJson = Schema.fromJsonString(
  Schema.Record(Schema.String, OrchestrationV2RemoteCheckout),
);
const encodeCheckouts = Schema.encodeEffect(CheckoutsJson);
const decodeCheckouts = Schema.decodeUnknownEffect(CheckoutsJson);

/** What each delegated message left when its work settled, by the run that it started. */
export const readCheckouts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return yield* fs.readFileString(path.join(stateDir, CHECKOUTS_FILE)).pipe(
    Effect.flatMap(decodeCheckouts),
    Effect.orElseSucceed((): typeof CheckoutsJson.Type => ({})),
  );
});

/**
 * Names the checkout of a delegated task once, right when its work settles. A later look could find
 * what a terminal or a background process changed since, and nothing would tell the two apart.
 */
export const make = Effect.fn("ThreadVmCheckouts.make")(function* (request: ThreadVmRequest) {
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { listThreads, readWork } = yield* makeThreadVmThreads(request);
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();
  const watching = yield* FiberMap.make<RunId, void>();
  const writing = yield* Semaphore.make(1);

  const save = Effect.fn("ThreadVmCheckouts.save")(
    function* (runId: RunId, checkout: OrchestrationV2RemoteCheckout) {
      const contents = yield* encodeCheckouts({ [runId]: checkout, ...(yield* readCheckouts) });
      yield* writeFileStringAtomically({
        filePath: path.join(stateDir, CHECKOUTS_FILE),
        contents,
      });
    },
    writing.withPermit,
    Effect.provideContext(context),
  );

  const readAsked = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["messages", "runs", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_message"],
      })
      .pipe(
        Effect.map(({ messages, runs, turnItems }) => ({
          asked: askedRuns(messages, runs, turnItems),
          runs,
        })),
      );

  /** By the rule of `ThreadVmResults`: a run that a usage limit ended goes on by itself. */
  const isSettled = Effect.fn("ThreadVmCheckouts.isSettled")(function* (
    threadId: ThreadId,
    runId: RunId,
    timeoutMs: number,
  ) {
    const thread = yield* threads.getThreadShell(threadId);
    if (!thread) return false;
    const { resultRun } = yield* threads.waitForThread({
      projectId: thread.projectId,
      threadId,
      runId,
      timeoutMs,
      untilDelegatedWorkSettled: true,
    });
    if (!resultRun) return false;
    const limit = (yield* threads.getThreadShell(threadId))?.limitRecovery;
    return !(limit?.autoResume && limit.runId === resultRun.id);
  });

  const keep = Effect.fn("ThreadVmCheckouts.keep")(
    function* (threadId: ThreadId, runId: RunId) {
      for (;;) {
        const afterSequence = yield* threads.getThreadEventSequence(threadId);
        if (yield* isSettled(threadId, runId, MAX_WAIT_TIMEOUT_MS)) break;
        // Nothing happens before the next event, and a look right away would repeat without an end.
        yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(Stream.runHead);
      }
      const isNewest = Effect.map(
        readAsked(threadId),
        ({ asked }) => asked.at(-1)?.launchRunId === runId,
      );
      const thread = yield* threads.getThreadShell(threadId);
      if (!thread || !(yield* isNewest)) return;
      const { work } = yield* readWork(thread, null, null).pipe(Effect.timeout(READ_LIMIT));
      const checkout = checkoutOf(work);
      if (checkout && (yield* isNewest)) yield* save(runId, checkout);
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not name the work of a delegated task", { cause }),
    ),
  );

  const watch = (threadId: ThreadId, runId: RunId) =>
    FiberMap.run(watching, runId, keep(threadId, runId), { onlyIfMissing: true }).pipe(
      Effect.asVoid,
    );
  /** Not for one that settled before: what its checkout had then is unknown. */
  const watchOpen = (threadId: ThreadId, runId: RunId) =>
    isSettled(threadId, runId, 1).pipe(
      Effect.flatMap((settled) => (settled ? Effect.void : watch(threadId, runId))),
      Effect.ignore({ log: true }),
    );

  const watchThread = Effect.fnUntraced(function* ({
    delegatedFrom,
    id,
  }: OrchestrationV2ThreadShell) {
    if (!delegatedFrom) return;
    const { asked, runs } = yield* readAsked(id);
    const open = new Set(runs.flatMap((run) => (run.completedAt === null ? [run.id] : [])));
    for (const [index, { launchRunId }] of asked.entries()) {
      if (index === asked.length - 1 || open.has(launchRunId)) yield* watchOpen(id, launchRunId);
    }
  });

  return {
    /** Right after a launch or a send. One that settled before stays unnamed. */
    watch,
    /** Once per start, for the tasks that an earlier server on this VM did not see settle. */
    watchAll: listThreads.pipe(
      Effect.flatMap(Effect.forEach(watchThread, { discard: true })),
      Effect.ignore({ log: true }),
    ),
    /** Undefined when nobody named it in time, or when the thread was asked for more by then. */
    of: Effect.fn("ThreadVmCheckouts.of")(function* (runId: RunId) {
      const naming = yield* FiberMap.get(watching, runId);
      if (Option.isSome(naming)) {
        yield* Fiber.await(naming.value).pipe(Effect.timeoutOption(ANSWER_LIMIT));
      }
      return (yield* readCheckouts)[runId];
    }, Effect.provideContext(context)),
  };
});
