// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hashes the file that it writes.
import * as NodeCrypto from "node:crypto";

import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  decodeDelegatedResults,
  type DelegatedResult,
  encodeDelegatedResults,
  MAX_RESULTS_BYTES,
  type ThreadCopyFile,
} from "./ThreadCopyFormat.ts";

const MAX_TEXT_LENGTH = 50_000;
const CUT = "\n\n(The rest of this reply is only in the cloud thread.)";

interface WrittenResults {
  readonly file: ThreadCopyFile;
  readonly results: ReadonlyArray<DelegatedResult>;
}
type Checkout = NonNullable<DelegatedResult["checkout"]>;

const within = (text: string) =>
  text.length <= MAX_TEXT_LENGTH ? text : text.slice(0, MAX_TEXT_LENGTH) + CUT;

/** Starts a turn that goes on with earlier work: an answer to a question, or the end of a usage limit. */
const goesOn = (messageId: string) => /^(async-answer|limit-resume):/.test(messageId);

/** What a thread was asked for, oldest first. A message that joined a running turn has no run of its own. */
export const askedRuns = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
) => {
  /** A restart gives the run another message, but the one that launched it still has its item. */
  const messagesOf = (run: OrchestrationV2Run) => {
    const launched = turnItems.find(
      (item) =>
        item.type === "user_message" &&
        item.runId === run.id &&
        (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn"),
    );
    return messages.filter(
      ({ id }) =>
        id === run.userMessageId ||
        (launched?.type === "user_message" && id === launched.messageId),
    );
  };
  return runs
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .flatMap((run) =>
      messagesOf(run).flatMap((message) =>
        !message.notification && !message.delegatedCompletion && !goesOn(message.id)
          ? [{ launchRunId: run.id, messageId: message.id, sender: message.linkedSender }]
          : [],
      ),
    );
};

/** The newest ones that fit in the file. */
const fitting = (results: ReadonlyArray<DelegatedResult>) => {
  let bytes = 100;
  const first = results.findLastIndex((result) => {
    bytes += Buffer.byteLength(JSON.stringify(result)) + 1;
    return bytes > MAX_RESULTS_BYTES;
  });
  return results.slice(first + 1);
};

/**
 * Saves how the work of delegated messages ended, from what the log has. The first answer stays: a
 * later turn of the thread belongs to another message.
 */
export const make = Effect.fn("ThreadVmResults.make")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const save = Effect.fn("ThreadVmResults.save")(function* (all: ReadonlyArray<DelegatedResult>) {
    const results = fitting(all);
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const contents = yield* encodeDelegatedResults({ version: 1, results });
    const name = `results-${yield* random.uuidV4()}.json`;
    yield* writeFileStringAtomically({ filePath: path.join(folder, name), contents });
    const sha256 = NodeCrypto.hash("sha256", contents, "hex");
    const file = { kind: "results", name, bytes: Buffer.byteLength(contents), sha256 };
    return { file, results } satisfies WrittenResults;
  }, Effect.provideContext(context));

  /** Null while the work goes on or waits for an answer, by the rule of `ThreadVmDelegate.wait`. */
  const resultOf = Effect.fn("ThreadVmResults.resultOf")(function* (
    { id: threadId, projectId, limitRecovery }: OrchestrationV2ThreadShell,
    { messageId, launchRunId }: Pick<DelegatedResult, "messageId" | "launchRunId">,
  ) {
    const { resultRun: run } = yield* threads.waitForThread({
      projectId,
      threadId,
      runId: launchRunId,
      timeoutMs: 1,
      untilDelegatedWorkSettled: true,
    });
    // T3 goes on with this run by itself once the usage limit ends.
    if (!run || (limitRecovery?.autoResume && limitRecovery.runId === run.id)) return null;
    const records = yield* threads.getThreadRecords(
      threadId,
      ["messages", "turnItems", "providerTurns"],
      {
        messageRoles: ["assistant"],
        messageRunIds: [run.id],
        turnItemRunIds: [run.id],
        turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
      },
    );
    const status = runOutcome(run);
    const executedModel = latestProviderTurnForAttempt(
      records.providerTurns,
      run.activeAttemptId,
    )?.model;
    return {
      threadId,
      messageId,
      launchRunId,
      resultRunId: run.id,
      status:
        status === "completed" || status === "failed" || status === "interrupted"
          ? status
          : "cancelled",
      text: within(subagentResultForRun(records, run).text),
      ...(executedModel && { executedModel }),
    } satisfies DelegatedResult;
  });

  const readPrevious = (previous: ThreadCopyFile | undefined) =>
    previous === undefined
      ? Effect.succeed([])
      : fs.readFileString(path.join(folder, previous.name)).pipe(
          Effect.flatMap(decodeDelegatedResults),
          Effect.map(({ results }) => results),
          // The log has them all.
          Effect.orElseSucceed(() => []),
        );

  return {
    /** Null when there is nothing to save. */
    write: Effect.fn("ThreadVmResults.write")(function* (
      listed: ReadonlyArray<OrchestrationV2ThreadShell>,
      previous: ThreadCopyFile | undefined,
      /** What each launch left, by its run. See `ThreadVmCheckouts`. */
      checkouts: Readonly<Record<string, Checkout>>,
    ) {
      const known = yield* readPrevious(previous);
      const results = new Array<DelegatedResult>();
      for (const thread of listed) {
        const { delegatedFrom } = thread;
        if (!delegatedFrom) continue;
        const { messages, runs, turnItems } = yield* threads.getThreadRecords(
          thread.id,
          ["messages", "runs", "turnItems"],
          { messageRoles: ["user"], turnItemTypes: ["user_message"] },
        );
        const seen = new Set<string>();
        for (const { sender, ...launch } of askedRuns(messages, runs, turnItems)) {
          if (
            seen.has(launch.messageId) ||
            sender?.environmentId !== delegatedFrom.environmentId ||
            sender.threadId !== delegatedFrom.threadId
          ) {
            continue;
          }
          seen.add(launch.messageId);
          const result =
            known.find(
              ({ messageId, threadId }) => threadId === thread.id && messageId === launch.messageId,
            ) ??
            (yield* resultOf(thread, launch).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not read how a delegated task ended", { cause }).pipe(
                  Effect.as(null),
                ),
              ),
            ));
          if (result === null) continue;
          const checkout = checkouts[result.launchRunId];
          results.push({ ...(checkout && { checkout }), ...result });
        }
      }
      return results.length === 0 ? null : yield* save(results);
    }),
    /** Names the work in the results of the thread that left exactly that, and in no other. */
    withWork: Effect.fn("ThreadVmResults.withWork")(function* (
      { file, results }: WrittenResults,
      threadId: DelegatedResult["threadId"],
      { version }: Checkout,
      work: NonNullable<DelegatedResult["work"]>,
    ) {
      const isOfWork = (result: DelegatedResult) =>
        result.threadId === threadId && version !== null && result.checkout?.version === version;
      if (!results.some(isOfWork)) return file;
      const named = results.map((result) => (isOfWork(result) ? { ...result, work } : result));
      return (yield* save(named)).file;
    }),
  };
});
