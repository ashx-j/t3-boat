import type { OrchestrationV2ThreadStreamItem } from "@t3tools/contracts/orchestrationV2";
import {
  PeerLinkThreadReadError,
  type PeerLinkSubscribeThreadInput,
  type PeerLinkThreadHistoryInput,
} from "@t3tools/contracts/peerLink";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { linkedSnapshotHash } from "../peer/linkedSnapshotHash.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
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
    case "unavailable":
      return failed("unreachable", "Boat did not give the copy of this thread. Trying again.");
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

/**
 * Answers the reads of a linked environment's thread from this server's copies when the environment
 * is a cloud VM. Everything else goes to the link.
 */
export const layer = Layer.effect(
  PeerThreadRelay.PeerThreadRelay,
  Effect.gen(function* () {
    const links = yield* PeerThreadRelay.PeerThreadRelay;
    const copies = yield* BoatThreadCopies.BoatThreadCopies;
    const fs = yield* FileSystem.FileSystem;

    const lines = ({ conversationPath }: BoatThreadCopies.ThreadCopyFile) =>
      fs.stream(conversationPath).pipe(Stream.decodeText, Stream.splitLines);

    const readSnapshot = Effect.fn("BoatThreadCopyRelay.readSnapshot")(function* (
      copy: BoatThreadCopies.ThreadCopyFile,
      ifSnapshotMatches: string | null | undefined,
    ): Effect.fn.Return<
      OrchestrationV2ThreadStreamItem,
      Cause.NoSuchElementError | PlatformError.PlatformError | Schema.SchemaError
    > {
      const line = yield* lines(copy).pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      const snapshotHash = linkedSnapshotHash(line);
      if (snapshotHash === ifSnapshotMatches) return { kind: "synchronized" };
      const item = yield* decodeSnapshotLine(line);
      return ifSnapshotMatches === undefined || item.kind !== "snapshot"
        ? item
        : { ...item, snapshotHash };
    });

    // It never ends by itself. A newer copy arrives as another snapshot.
    const fromCopy = (input: PeerLinkSubscribeThreadInput) =>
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

    /** A link that this server lacks can still be a VM that it has not heard of. */
    const isUnknownVm = (error: PeerLinkThreadReadError, input: PeerLinkSubscribeThreadInput) =>
      error.reason === "unknown_link" || error.reason === "disabled"
        ? copies.isVm(input.environmentId, true)
        : Effect.succeed(false);

    return PeerThreadRelay.PeerThreadRelay.of({
      subscribe: (input) =>
        Stream.unwrap(
          Effect.map(copies.isVm(input.environmentId, false), (isVm) =>
            isVm
              ? fromCopy(input)
              : links
                  .subscribe(input)
                  .pipe(
                    Stream.catch((error) =>
                      Stream.unwrap(
                        Effect.map(isUnknownVm(error, input), (isVm) =>
                          isVm ? fromCopy(input) : Stream.fail(error),
                        ),
                      ),
                    ),
                  ),
          ),
        ),
      historyPage: Effect.fn("BoatThreadCopyRelay.historyPage")(function* (input) {
        const isVm = yield* copies.isVm(input.environmentId, false);
        return yield* isVm ? pageFromCopy(input) : links.historyPage(input);
      }),
      item: Effect.fn("BoatThreadCopyRelay.item")(function* (input) {
        if (!(yield* copies.isVm(input.environmentId, false))) return yield* links.item(input);
        return yield* failed(
          "not_in_copy",
          "The copy leaves out the output of tools. It is on the cloud VM.",
        );
      }),
    });
  }),
);
