import type { BoatThreadLosses } from "@t3tools/contracts/boat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProcessRunner from "../processRunner.ts";
import { ThreadVm } from "./ThreadVm.ts";
import { describeWork } from "./ThreadCopyRecord.ts";
import { makeThreadVmThreads } from "./ThreadVmThreads.ts";
import * as ThreadWorkPack from "./ThreadWorkPack.ts";

const WORK_LIMIT = "15 seconds";
/** Clients of several devices ask at once. */
const ANSWER_AGE = "3 seconds";
const UNKNOWN: BoatThreadLosses = { threadId: null, otherThreads: 0, work: null };

/** What a running cloud VM has that would go with it, for a user who deletes its thread. */
export class ThreadVmLosses extends Context.Service<
  ThreadVmLosses,
  { readonly read: Effect.Effect<BoatThreadLosses> }
>()("t3/boat/ThreadVmLosses") {}

const make = Effect.gen(function* () {
  if ((yield* ThreadVm) === undefined) {
    return ThreadVmLosses.of({ read: Effect.succeed(UNKNOWN) });
  }
  const { findCheckout, findThread } = yield* makeThreadVmThreads;
  const pack = yield* ThreadWorkPack.make;

  const read = Effect.gen(function* () {
    const { thread, others } = yield* findThread;
    if (thread === undefined) return UNKNOWN;
    const { work } = yield* findCheckout(thread).pipe(
      Effect.flatMap((cwd) =>
        cwd === undefined
          ? Effect.succeed(ThreadWorkPack.unreadableWork("no-checkout"))
          : pack({ cwd, threadId: thread.id, folder: null, previous: null }),
      ),
      Effect.timeout(WORK_LIMIT),
      Effect.catch((cause) =>
        Effect.logWarning("Could not look at the work of the cloud thread", { cause }).pipe(
          Effect.as(ThreadWorkPack.unreadableWork("failed")),
        ),
      ),
    );
    return {
      threadId: thread.id,
      otherThreads: others,
      work: describeWork({ summary: work, wanted: null, held: null }),
    };
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not read the threads of the cloud VM", { cause }).pipe(
        Effect.as(UNKNOWN),
      ),
    ),
    Effect.withSpan("ThreadVmLosses.read"),
  );
  return ThreadVmLosses.of({ read: yield* Effect.cachedWithTTL(read, ANSWER_AGE) });
});

export const layer = Layer.effect(ThreadVmLosses, make).pipe(Layer.provide(ProcessRunner.layer));
