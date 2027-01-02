import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import type { DelegatedResult } from "./ThreadCopyFormat.ts";

export type CloudTaskResult =
  | { readonly state: "verified"; readonly result: DelegatedResult }
  | {
      readonly state: "none";
      /** None of them says that the task did not finish. */
      readonly reason: BoatThreadCopies.DelegatedResults["missing"];
      /** What this server has of the child all the same. */
      readonly copy: BoatThreadCopies.DelegatedResults["copy"];
    };

/**
 * How a delegated task on a cloud VM ended, from what the VM left on its disk. Only a result for the
 * task's own message counts. It asks the VM and Boat for nothing.
 */
export class CloudTaskResults extends Context.Service<
  CloudTaskResults,
  {
    readonly find: (child: OrchestrationV2RemoteTaskChild) => Effect.Effect<CloudTaskResult>;
    /** Returns once there is a verified result. */
    readonly await: (child: OrchestrationV2RemoteTaskChild) => Effect.Effect<DelegatedResult>;
  }
>()("t3/boat/CloudTaskResults") {}

export const make = (
  copies: Pick<BoatThreadCopies.BoatThreadCopies["Service"], "delegatedResults">,
) => {
  const follow = (child: OrchestrationV2RemoteTaskChild) =>
    copies.delegatedResults(child).pipe(
      Stream.map(({ copy, missing, results }): CloudTaskResult => {
        const result = results.find(
          ({ launchRunId, messageId, threadId }) =>
            threadId === child.threadId &&
            messageId === child.cloud?.messageId &&
            (child.runId === undefined || launchRunId === child.runId),
        );
        return result ? { state: "verified", result } : { state: "none", reason: missing, copy };
      }),
    );
  /** The copies stay open for as long as this service. */
  const first = <A>(stream: Stream.Stream<A>) =>
    Stream.runHead(stream).pipe(
      Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
    );

  return CloudTaskResults.of({
    find: Effect.fn("CloudTaskResults.find")((child) => first(follow(child))),
    await: Effect.fn("CloudTaskResults.await")((child) =>
      first(
        follow(child).pipe(
          Stream.filter((found) => found.state === "verified"),
          Stream.map(({ result }) => result),
        ),
      ),
    ),
  });
};

export const layer = Layer.effect(
  CloudTaskResults,
  Effect.map(BoatThreadCopies.BoatThreadCopies, make),
);
