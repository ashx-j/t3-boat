import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import type { BoatThreadPresence } from "@t3tools/contracts/boat/threadDelete";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ThreadVmRequest } from "./ThreadVmRequest.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";

const isThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);

export const readThreadPresence = Effect.fn("ThreadVmThreads.readThreadPresence")(function* (
  {
    getThreadRecords,
  }: Pick<ThreadManagement.ThreadManagementService["Service"], "getThreadRecords">,
  threadId: ThreadId,
  checkMove = false,
) {
  const messageId = checkMove ? threadMoveMessageId(threadId) : undefined;
  return yield* getThreadRecords(
    threadId,
    messageId ? ["messages"] : [],
    messageId ? { messageIds: [messageId] } : undefined,
  ).pipe(
    Effect.map(({ thread, messages }): BoatThreadPresence => ({
      state: thread.deletedAt === null ? "here" : "deleted",
      ...(messageId && {
        continuation: messages?.find((message) => message.id === messageId)?.id ?? null,
      }),
    })),
    Effect.catchTags({
      OrchestratorProjectionError: (error) =>
        isThreadNotFound(error.cause)
          ? Effect.succeed<BoatThreadPresence>({ state: "missing" })
          : Effect.fail(error),
    }),
  );
});

/** What a cloud VM knows of its threads. */
export const makeThreadVmThreads = Effect.fn("ThreadVmThreads.make")(function* (
  request: ThreadVmRequest,
) {
  const path = yield* Path.Path;
  const root = scratchFolderRoot((yield* ServerConfig.ServerConfig).baseDir, path);
  const pack = yield* ThreadWorkPack.make;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  return {
    /**
     * The first is the thread the VM was made for, unless somebody deleted that one here. A user can
     * start others, which come later.
     */
    listThreads: Effect.gen(function* () {
      const [active, archive] = yield* Effect.all([
        threads.getShellSnapshot({ location: "active" }),
        threads.getShellSnapshot({ location: "archive" }),
      ]);
      return [...active.threads, ...archive.archivedThreads]
        .filter(({ deletedAt, lineage }) => deletedAt === null && isListedThreadLineage(lineage))
        .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds);
    }),
    readWork: Effect.fn("ThreadVmThreads.readWork")(function* (
      { id, projectId, worktreePath }: OrchestrationV2ThreadShell,
      folder: string | null,
      previous: ThreadWorkPack.PackedWork | null,
      result?: string,
    ) {
      const plain = request.project.source === "empty" && projectId === request.project.id;
      if (plain && (worktreePath === null || path.dirname(path.resolve(worktreePath)) !== root)) {
        return ThreadWorkPack.unreadableWork("no-scratch-folder");
      }
      const cwd =
        worktreePath ?? Option.getOrUndefined(yield* projects.getById(projectId))?.workspaceRoot;
      if (cwd === undefined) return ThreadWorkPack.unreadableWork("no-checkout");
      return yield* pack({
        cwd,
        plain,
        threadId: id,
        folder: request.project.source === "files" && !result ? null : folder,
        previous,
        ...(result && { result }),
      });
    }),
  };
});
