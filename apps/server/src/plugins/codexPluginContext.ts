import type * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as SynchronizedRef from "effect/SynchronizedRef";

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
  // All threads on this app server share the same roots, including concurrent turn starts.
  const requested = yield* SynchronizedRef.make<ReadonlyArray<string>>([]);
  return (folders: ReadonlyArray<{ readonly skills: string }>) =>
    SynchronizedRef.updateEffect(requested, (previous) => {
      if (
        previous.length === folders.length &&
        previous.every((root, i) => root === folders[i]?.skills)
      ) {
        return Effect.succeed(previous);
      }
      const extraRoots = folders.map((folder) => folder.skills);
      return client.request("skills/extraRoots/set", { extraRoots }).pipe(
        Effect.timeout("5 seconds"),
        // Remember refusals too so older app servers aren't asked again every turn.
        Effect.catch(() => Effect.logWarning("Codex did not accept plugin skill folders.")),
        Effect.as(extraRoots),
      );
    });
});
