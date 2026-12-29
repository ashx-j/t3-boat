import {
  CommandId,
  EventId,
  TurnItemId,
  type AuthSessionId,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BoatImportThreadError,
  type BoatImportThreadInput,
} from "@t3tools/contracts/boat/threadMove";
import { threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import * as ThreadVm from "./ThreadVm.ts";
import * as ThreadVmLocalWork from "./ThreadVmLocalWork.ts";

export const DELIVERY_SESSION_FILE = "boat-move-session";
const LEFT_BEHIND = "Attachments, tool outputs and subagent reports stayed in the original thread.";
const refused = (message: string) => new BoatImportThreadError({ message });
const failed = ({ message }: { readonly message: string }) => refused(message);

export class ThreadVmImport extends Context.Service<
  ThreadVmImport,
  {
    readonly importThread: (
      input: BoatImportThreadInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<MessageId | null, BoatImportThreadError>;
  }
>()("t3/boat/ThreadVmImport") {}

const make = Effect.gen(function* () {
  const request = yield* ThreadVm.ThreadVm;
  const { stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const imports = yield* ThreadImportService.ThreadImportService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const { restore } = yield* ThreadVmLocalWork.make;
  const { execute, read, find, readWorktrees } = yield* CheckoutWork.make;

  const workspace = Effect.fn("ThreadVmImport.workspace")(
    function* (
      { projectId, conversation, baseRef, branch }: BoatImportThreadInput,
      threadId: ThreadId,
    ) {
      if (request?.project.source === "empty") {
        const worktreePath = yield* folders
          .folderForThread({ projectId, threadId, text: conversation.title })
          .pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.mapError(() => refused("Could not create the No project folder.")),
          );
        return {
          worktreePath,
          branch: null,
          undo: fs.remove(worktreePath, { recursive: true }).pipe(Effect.ignore),
        };
      }
      const { workspaceRoot: cwd } = yield* projects.getById(projectId).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => refused("The cloud project was not found.")),
      );
      const start = ThreadVmLocalWork.startRef(threadId);
      const tip = (yield* read(cwd, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${baseRef ?? start}^{commit}`,
      ])).trim();
      if (baseRef !== null) yield* execute(cwd, ["update-ref", start, tip]);

      const taken = (name: string) =>
        readWorktrees(cwd).pipe(Effect.map((trees) => trees.some((tree) => tree.branch === name)));
      let name = branch;
      let undoBranch = Effect.void;
      if (name !== null && (yield* taken(name))) name = null;
      if (name !== null) {
        yield* execute(cwd, ["check-ref-format", "--branch", name]);
        let previous = yield* find(cwd, [
          "show-ref",
          "--hash",
          "--verify",
          "--",
          `refs/heads/${name}`,
        ]);
        if (
          previous !== null &&
          previous !== tip &&
          (yield* execute(cwd, ["merge-base", "--is-ancestor", previous, tip], {
            allowNonZeroExit: true,
          })).exitCode !== 0
        ) {
          name = `cloud-${threadId.slice(-12)}`;
          previous = null;
        }
        if (previous !== tip) {
          const ref = `refs/heads/${name}`;
          yield* execute(cwd, ["update-ref", ref, tip, previous ?? ""]);
          const rollback = previous === null ? ["-d", ref, tip] : [ref, previous, tip];
          undoBranch = execute(cwd, ["update-ref", ...rollback]).pipe(
            Effect.when(Effect.map(taken(name), (inUse) => !inUse)),
            Effect.ignore,
          );
        }
      }
      const worktreePath = path.join(
        worktreesDir,
        path.basename(cwd),
        `cloud-${threadId.slice(-12)}`,
      );
      const undo = execute(cwd, ["worktree", "remove", "--force", worktreePath]).pipe(
        Effect.ignore,
        Effect.andThen(undoBranch),
      );
      yield* execute(
        cwd,
        [
          "worktree",
          "add",
          "--quiet",
          ...(name === null ? ["--detach"] : []),
          worktreePath,
          name ?? tip,
        ],
        { env: { GIT_LFS_SKIP_SMUDGE: "1" } },
      ).pipe(Effect.onError(() => undoBranch));
      yield* Effect.gen(function* () {
        const head = (yield* read(worktreePath, ["rev-parse", "HEAD"])).trim();
        if (head !== tip)
          return yield* refused("The branch changed while the checkout was being prepared.");
        yield* restore({ threadId, worktreePath });
      }).pipe(Effect.onError(() => undo));
      const actual = yield* find(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]).pipe(
        Effect.onError(() => undo),
      );
      return { worktreePath, branch: actual, undo };
    },
    Effect.mapError(failed),
    Effect.uninterruptible,
  );

  const importThread = Effect.fn("ThreadVmImport.importThread")(function* (
    input: BoatImportThreadInput,
    sessionId: AuthSessionId,
  ) {
    if (
      !request ||
      request.project.id !== input.projectId ||
      (yield* fs
        .readFileString(path.join(stateDir, DELIVERY_SESSION_FILE))
        .pipe(Effect.orElseSucceed(() => ""))) !== sessionId
    ) {
      return yield* refused("Only the starter's delivery session can move a thread to this VM.");
    }
    const { conversation, projectId } = input;
    const prompt = conversation.continuationPrompt ?? "Continue where it left off.";
    const { threadId } = yield* imports
      .importThread({
        ...conversation,
        projectId,
        linkOrigin: undefined,
        continuationPrompt:
          `This thread was moved here with its conversation. You are now running on a cloud VM. ${LEFT_BEHIND} ${prompt}`.slice(
            0,
            120_000,
          ),
        workspace: (id) => workspace(input, id),
      })
      .pipe(Effect.mapError(failed));

    // The move divider hides the continuation text, so the thread needs its own visible notice.
    const messageId = threadMoveMessageId(threadId);
    const turnItemId = TurnItemId.make(`boat:move:${threadId}`);
    const { messages, turnItems } = yield* threads
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageIds: [messageId],
        turnItemId,
      })
      .pipe(Effect.mapError(failed));
    if (turnItems.length === 0) {
      const at = yield* DateTime.now;
      yield* sink
        .write({
          events: [
            {
              id: EventId.make(turnItemId),
              threadId,
              type: "turn-item.updated",
              occurredAt: at,
              payload: {
                id: turnItemId,
                threadId,
                type: "system_notice",
                message: LEFT_BEHIND,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: null,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              },
            },
          ],
        })
        .pipe(Effect.mapError(failed));
    }
    if (messages.some((message) => message.id === messageId)) return messageId;
    const receipt = yield* receipts
      .getByCommandId(CommandId.make(`command:thread-import:${threadId}:continue`))
      .pipe(Effect.mapError(failed));
    if (Option.isSome(receipt) && receipt.value.status === "rejected") {
      return yield* refused(receipt.value.error || "T3 Code refused to continue the moved thread.");
    }
    return null;
  });
  return ThreadVmImport.of({ importThread });
});

export const layer = Layer.effect(ThreadVmImport, make);
