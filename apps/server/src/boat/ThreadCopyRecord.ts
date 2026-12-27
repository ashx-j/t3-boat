import { IsoDateTime, NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadCopy } from "@t3tools/contracts/boat";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import type { BoatSandbox, BoatSnapshot } from "./BoatApi.ts";
import { powerOf, type ThreadVmsOnBoat } from "./BoatThreadVms.ts";
import type { ThreadCopyManifest } from "./ThreadCopyFormat.ts";

type Freshness = BoatThreadCopy["freshness"];
const { environmentId, freshness, disk, diskKeptUntil, ...CopyFields } = BoatThreadCopy.fields;

/** Holds a folder for each cloud thread, in the server's state folder. */
export const COPIES_FOLDER = "boat-thread-copies";
/** Of a folder of files in it that is still being filled. */
export const UNFINISHED_PREFIX = "new-";
/** Of the folder that has the files of a copy, as they came. */
export const FILES_PREFIX = "copy-";

/** `record.json` in a cloud thread's folder. There is one for each VM that this server looked at. */
export const ThreadCopyRecord = Schema.Struct({
  version: Schema.Literal(1),
  environmentId,
  /** The VM that the rest is about. Another one that claims the same environment is ignored. */
  sandboxId: Schema.String,
  /** The thread that the user deleted here, which must not come back. */
  deleted: Schema.NullOr(Schema.Struct({ threadId: ThreadId, at: IsoDateTime })),
  copy: Schema.NullOr(
    Schema.Struct({
      ...CopyFields,
      copyId: Schema.String,
      /** In `copy-<copyId>`. */
      conversationFile: Schema.String,
      bytes: NonNegativeInt,
    }),
  ),
  /** The last look at the VM's disk, which is not repeated until the VM stops again. */
  look: Schema.NullOr(
    Schema.Struct({
      stoppedAt: Schema.NullOr(Schema.String),
      stopId: Schema.NullOr(Schema.String),
      snapshotId: Schema.NullOr(Schema.String),
      result: Schema.Literals([
        "copied",
        /** The disk has none, as with an older T3 Code on the VM or no snapshot. */
        "no-copy",
        "no-thread",
        /** The VM wrote that it could not make one. */
        "vm-failed",
        /** Boat gives no single files of this snapshot. */
        "not-readable",
      ]),
      freshness,
    }),
  ),
  /** From Boat's last list. Kept, so that a restart changes nothing for clients. */
  seen: Schema.Struct({ freshness, disk, diskKeptUntil }),
});
export type ThreadCopyRecord = typeof ThreadCopyRecord.Type;

const RecordJson = Schema.fromJsonString(ThreadCopyRecord);
export const decodeThreadCopyRecord = Schema.decodeUnknownEffect(RecordJson);
export const encodeThreadCopyRecord = Schema.encodeEffect(RecordJson);

/**
 * How long before the end of a stop its copy can have been written. After 10 minutes the VM gives up
 * and marks the copy.
 */
const LONGEST_STOP_MS = Duration.toMillis("15 minutes");
/** The two times come from two clocks. */
const CLOCK_DIFFERENCE_MS = Duration.toMillis("2 minutes");

/** Whether the VM ran on after a copy that this snapshot has. */
export function freshnessOf(input: {
  readonly manifest: Pick<ThreadCopyManifest, "isLast" | "writtenAt">;
  readonly snapshot: BoatSnapshot;
  readonly sandbox: Pick<BoatSandbox, "stoppedAt" | "stop">;
  readonly lastLook: ThreadCopyRecord["look"];
}): Freshness {
  const { manifest, snapshot, sandbox, lastLook } = input;
  if (!manifest.isLast) return "older";
  const { stop, stoppedAt } = sandbox;
  if (stoppedAt === null) return "unknown";
  // Boat then restores a disk from before the VM ran on, on which the copy is still the last one.
  if (stop?.forced === true) return "unknown";
  // The VM's own stop did not end it, so something else did.
  if (stop?.status === "superseded" || stop?.status === "failed") return "unknown";
  if (lastLook?.snapshotId === snapshot.id && lastLook.stoppedAt !== stoppedAt) return "unknown";
  const age = Date.parse(stoppedAt) - Date.parse(manifest.writtenAt);
  if (age > LONGEST_STOP_MS) return "older";
  return age >= -CLOCK_DIFFERENCE_MS ? "current" : "unknown";
}

/** Boat keeps a stopped disk for at least this long. */
const RETENTION = Duration.days(14);

export function diskKeptUntilOf({ dataExpiresAt, stoppedAt }: BoatSandbox): string | null {
  if (dataExpiresAt != null) return dataExpiresAt;
  if (stoppedAt === null) return null;
  return DateTime.formatIso(DateTime.addDuration(DateTime.makeUnsafe(stoppedAt), RETENTION));
}

/** What Boat's list says about the VM of a copy. */
export function seenOnBoat(
  {
    environmentId,
    look,
    sandboxId,
  }: Pick<ThreadCopyRecord, "environmentId" | "look" | "sandboxId">,
  { sandboxes }: ThreadVmsOnBoat,
): ThreadCopyRecord["seen"] {
  const sandbox = sandboxes.get(environmentId);
  if (sandbox?.id !== sandboxId) {
    return { freshness: "unknown", disk: "not-found", diskKeptUntil: null };
  }
  const power = powerOf(sandbox);
  // Boat can keep the time of the last stop while the VM is on again.
  const isSameStop =
    (power === "asleep" || power === "lost") &&
    look !== null &&
    look.stoppedAt !== null &&
    look.stoppedAt === sandbox.stoppedAt;
  return {
    freshness: isSameStop ? look.freshness : "unknown",
    disk: power === "lost" ? "expired" : "kept",
    diskKeptUntil: power === "asleep" ? diskKeptUntilOf(sandbox) : null,
  };
}
