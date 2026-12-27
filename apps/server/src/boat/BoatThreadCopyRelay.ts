import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import {
  PeerLinkThreadReadError,
  type PeerLinkSubscribeThreadInput,
  type PeerLinkThreadHistoryInput,
  type PeerLinkThreadInput,
} from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { linkedSnapshotHash } from "../peer/linkedSnapshotHash.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import { conversationLines } from "./ThreadCopyConversation.ts";
import { decodePageLine, decodeSnapshotLine, pageLineStart } from "./ThreadCopyFormat.ts";

const failed = (reason: PeerLinkThreadReadError["reason"], message: string, cause?: unknown) =>
  new PeerLinkThreadReadError({ reason, label: null, message, ...(cause ? { cause } : {}) });

/** A client asks again by itself after `unreachable` only. */
function fromMissing(error: BoatThreadCopies.ThreadCopyMissingError) {
  switch (error.reason) {
    case "deleted":
      return failed("thread_not_found", "This cloud thread was deleted.");
    case "vm-gone":
      return failed(
        "thread_not_found",
        "The cloud VM is gone, and no copy of its thread was saved before.",
      );
    case "vm-awake":
      return failed("unreachable", "The cloud VM is on. It saves a copy when it stops.");
    case "vm-broken":
      return failed(
        "not_in_copy",
        "The cloud VM did not start, and no copy of its thread was saved before.",
      );
    case "several-vms":
      return failed(
        "not_in_copy",
        "Several cloud VMs claim to have this thread, so no copy of it was saved.",
      );
    case "unavailable":
      return failed(
        "unreachable",
        "Boat did not give the copy of this thread. Asking again within a few minutes.",
      );
    case "key-not-allowed":
      return failed(
        "rejected",
        "The Boat API key lacks the action snapshot.read, which reads threads of sleeping VMs.",
      );
    case "other-thread":
      return failed(
        "not_in_copy",
        "Only the cloud VM has this thread. Wake it to read the thread.",
      );
    case "vm-failed":
      return failed(
        "not_in_copy",
        "The cloud VM could not save a copy. Wake it to read the thread.",
      );
    case "not-readable":
      return failed(
        "not_in_copy",
        "Boat cannot give single files of this VM's disk. Wake it to read the thread.",
      );
    case "damaged":
      return failed(
        "incompatible",
        "This version of T3 Code cannot read what the cloud VM saved. Update it, or wake the VM.",
      );
    case "record-unreadable":
      return failed(
        "incompatible",
        "A newer version of T3 Code saved the copy of this thread. Update this one to read it.",
      );
    case "no-copy":
    case "no-thread":
      return failed(
        "not_in_copy",
        "The cloud VM stopped without a copy. Wake it to read the thread.",
      );
  }
}

const unreadable = (cause: unknown) =>
  failed("incompatible", "This version of T3 Code cannot read the saved copy.", cause);

/** The link gave no answer that counts, so a copy may stand in for it. */
const isWithoutLink = ({ reason }: PeerLinkThreadReadError) =>
  reason === "unknown_link" ||
  reason === "disabled" ||
  reason === "unreachable" ||
  reason === "expired";

/**
 * Answers the reads of a linked environment's thread from this server's copies when no link reaches
 * the environment and it is a cloud VM. The VM itself knows more, so a link always goes first.
 */
export const layer = Layer.effect(
  PeerThreadRelay.PeerThreadRelay,
  Effect.gen(function* () {
    const links = yield* PeerThreadRelay.PeerThreadRelay;
    const copies = yield* BoatThreadCopies.BoatThreadCopies;
    const context = yield* Effect.context<FileSystem.FileSystem>();

    const lines = ({ conversationPath }: BoatThreadCopies.HeldThreadCopy) =>
      conversationLines(conversationPath).pipe(Stream.provideContext(context));

    const readSnapshot = Effect.fn("BoatThreadCopyRelay.readSnapshot")(function* (
      copy: BoatThreadCopies.HeldThreadCopy,
      ifSnapshotMatches: string | null | undefined,
    ) {
      const { copyId } = copy;
      const line = yield* lines(copy).pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      const snapshotHash = linkedSnapshotHash(line);
      if (snapshotHash === ifSnapshotMatches) return { kind: "synchronized" as const, copyId };
      const item = yield* decodeSnapshotLine(line);
      if (item.kind !== "snapshot") return item;
      return { ...item, copyId, ...(ifSnapshotMatches === undefined ? {} : { snapshotHash }) };
    });

    // It never ends by itself. A newer copy arrives as another snapshot.
    const fromCopy = (
      input: PeerLinkSubscribeThreadInput,
    ): Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError> =>
      copies.follow(input).pipe(
        Stream.mapError(fromMissing),
        Stream.mapEffect((copy) =>
          readSnapshot(copy, input.ifSnapshotMatches).pipe(
            Effect.asSome,
            Effect.catch((cause) =>
              copies.get(input).pipe(
                Effect.mapError(fromMissing),
                // A newer one has taken its place meanwhile, and comes next.
                Effect.flatMap((current) =>
                  current.copyId === copy.copyId
                    ? Effect.fail(unreadable(cause))
                    : Effect.succeedNone,
                ),
              ),
            ),
          ),
        ),
        Stream.filter(Option.isSome),
        Stream.map(({ value }) => value),
        Stream.withSpan("BoatThreadCopyRelay.subscribe"),
      );

    const pageFromCopy = Effect.fn("BoatThreadCopyRelay.pageFromCopy")(function* (
      input: PeerLinkThreadHistoryInput,
    ) {
      const copy = yield* copies.get(input).pipe(Effect.mapError(fromMissing));
      const start = pageLineStart(input.cursor);
      const line = yield* lines(copy).pipe(
        Stream.filter((text) => text.startsWith(start)),
        Stream.runHead,
        Effect.mapError(unreadable),
      );
      if (Option.isNone(line)) {
        return yield* failed(
          "not_in_copy",
          "The copy has no earlier turns. Wake the cloud VM to read them.",
        );
      }
      const { page } = yield* decodePageLine(line.value).pipe(Effect.mapError(unreadable));
      return page;
    });

    const mayStandIn = (error: PeerLinkThreadReadError, { environmentId }: PeerLinkThreadInput) =>
      isWithoutLink(error) ? copies.answersFor(environmentId) : Effect.succeed(false);

    return PeerThreadRelay.PeerThreadRelay.of({
      subscribe: (input) =>
        Stream.suspend(() => {
          let hasStarted = false;
          return links.subscribe(input).pipe(
            Stream.tap(() =>
              Effect.sync(() => {
                hasStarted = true;
              }),
            ),
            Stream.catch((error) =>
              // What the link sent has moved the client on from the snapshot it named, so it has to
              // ask anew.
              hasStarted
                ? Stream.fail(error)
                : Stream.unwrap(
                    Effect.map(mayStandIn(error, input), (isCopy) => {
                      if (!isCopy) return Stream.fail(error);
                      if (error.reason !== "unreachable") return fromCopy(input);
                      // The client asks again, and then the link answers.
                      return fromCopy(input).pipe(
                        Stream.interruptWhen(copies.awaitWake(input.environmentId)),
                        Stream.concat(Stream.fail(error)),
                      );
                    }),
                  ),
            ),
          );
        }),
      historyPage: Effect.fn("BoatThreadCopyRelay.historyPage")((input) =>
        links
          .historyPage(input)
          .pipe(
            Effect.catch((error) =>
              Effect.flatMap(mayStandIn(error, input), (isCopy) =>
                isCopy ? pageFromCopy(input) : Effect.fail(error),
              ),
            ),
          ),
      ),
      item: Effect.fn("BoatThreadCopyRelay.item")((input) =>
        links
          .item(input)
          .pipe(
            Effect.catch((error) =>
              Effect.flatMap(mayStandIn(error, input), (isCopy) =>
                Effect.fail(
                  isCopy
                    ? failed(
                        "not_in_copy",
                        "The copy leaves out the output of tools. It is on the cloud VM.",
                      )
                    : error,
                ),
              ),
            ),
          ),
      ),
    });
  }),
);
