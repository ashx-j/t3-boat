import type * as CodexClient from "effect-codex-app-server/client";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export function codexPluginContext(instructions: ReadonlyArray<string> | undefined) {
  if (!instructions?.length) return undefined;
  return Object.fromEntries(
    instructions.map((value, index) => [
      `t3_code_plugin_${String(index + 1).padStart(2, "0")}`,
      { kind: "application" as const, value },
    ]),
  );
}

export const makeCodexPluginSkillRoots = Effect.fn("makeCodexPluginSkillRoots")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const lock = yield* Semaphore.make(1);
  // Matching starts can overlap, but changing the shared roots must wait for their acknowledgments.
  const starting = new Set<Deferred.Deferred<void>>();
  const holdRoots = Effect.acquireRelease(Deferred.make<void>(), (done) => {
    starting.delete(done);
    return Deferred.succeed(done, undefined);
  });
  let knownRoots: ReadonlyArray<string> | undefined = [];
  return Effect.fn("CodexPluginSkillRoots.reserve")(function* (
    folders: ReadonlyArray<{ readonly skills: string }>,
  ) {
    if (
      knownRoots?.length !== folders.length ||
      knownRoots.some((root, i) => root !== folders[i]?.skills)
    ) {
      for (const done of starting) yield* Deferred.await(done);
      const extraRoots = folders.map((folder) => folder.skills);
      // Interrupting the wait cannot retract a request already queued for Codex.
      knownRoots = undefined;
      knownRoots = yield* client.request("skills/extraRoots/set", { extraRoots }).pipe(
        Effect.timeout("5 seconds"),
        Effect.as(extraRoots),
        // Only a missing method is permanent. A timed-out update may or may not have applied.
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning("Codex did not accept plugin skill folders."),
            error._tag === "CodexAppServerRequestError" &&
              (error.code === -32601 ||
                (error.code === -32600 &&
                  error.errorMessage.startsWith("Invalid request: unknown variant")))
              ? extraRoots
              : undefined,
          ),
        ),
      );
    }
    starting.add(yield* holdRoots);
  }, lock.withPermit);
});
