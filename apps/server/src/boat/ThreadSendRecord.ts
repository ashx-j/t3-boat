import { AttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import {
  BoatKeptLaunch,
  BoatLocalWorkInput,
  BoatStartThreadVmInput,
  BoatThreadSend,
  BoatThreadSendFailure,
} from "@t3tools/contracts/boat";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";

import { LocalWorkStart } from "./ThreadVmLocalWork.ts";

const { state: _state, ...ListedFields } = BoatThreadSend.fields;

/** Holds a folder for each send, in the server's state folder. */
export const SENDS_FOLDER = "boat-sends";
/** Of a folder in it that is still being filled. The next start removes one that a crash left. */
export const UNFINISHED_PREFIX = "new-";

/**
 * `send.json` in a send's folder. Next to it, `attachments/<n>` has the bytes of the launch's
 * attachment `n`, and `attachments/local-work.bundle` the local work if `start` has a bundle.
 */
export const ThreadSendRecord = Schema.Struct({
  version: Schema.Literal(1),
  ...ListedFields,
  /** A hash of the first call, which tells a repeated one from another message. */
  fingerprint: Schema.String,
  /**
   * The VMs that never got the message, because the user had it sent to a new one. This server deletes
   * them once the message is sent, taken back or deleted.
   */
  replacedVms: Schema.optionalKey(Schema.Array(EnvironmentId)),
  state: Schema.Union([
    Schema.Struct({ phase: Schema.Literal("pending") }),
    Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadSendFailure }),
    Schema.Struct({ phase: Schema.Literal("sent"), at: Schema.Number }),
    Schema.Struct({
      phase: Schema.Literal("discarded"),
      at: Schema.Number,
      mayHaveArrived: Schema.Boolean,
      /**
       * Only when the user deleted the thread. The rest is a note then, which keeps a repeated call
       * from starting it again. With `isVmDeleted`, a VM of it that still turns up goes too.
       */
      deletion: Schema.optionalKey(Schema.Struct({ isVmDeleted: Schema.Boolean })),
    }),
  ]),
  /** Null once the VM has the thread, after its deletion, and a day after a discard. */
  payload: Schema.NullOr(
    Schema.Struct({
      ref: BoatStartThreadVmInput.fields.ref,
      launch: BoatKeptLaunch,
      /** The kind of agent behind the launch's model on this server, or null when it is unknown. */
      driver: Schema.NullOr(Schema.String),
      /** Whether the launch has left for the VM, which may have it since. */
      launched: Schema.Boolean,
      localWork: Schema.optionalKey(
        Schema.Struct({
          ...BoatLocalWorkInput.fields,
          /** The local branch that is the base, or null for a base without one. */
          branch: Schema.NullOr(Schema.String),
          /** Null when GitHub has everything of it. */
          start: Schema.NullOr(LocalWorkStart),
        }),
      ),
      /**
       * The thread's VM can still have the local work of a message that was taken back, and these
       * branches as they were on this machine then.
       */
      followsDiscarded: Schema.optionalKey(
        Schema.Struct({ branches: Schema.Array(Schema.String) }),
      ),
    }),
  ),
});
export type ThreadSendRecord = typeof ThreadSendRecord.Type;

const RecordJson = Schema.fromJsonString(ThreadSendRecord);
export const decodeThreadSendRecord = Schema.decodeUnknownEffect(RecordJson);
export const encodeThreadSendRecord = Schema.encodeEffect(RecordJson);
export const encodeKeptLaunch = Schema.encodeEffect(Schema.fromJsonString(BoatKeptLaunch));

const decodeUpload = Schema.decodeUnknownOption(AttachmentCreateUploadUrlInput);
/** What a VM needs to know before it takes the file, or none for a file that it does not take. */
export const uploadOf = ({ type, name, mimeType, sizeBytes }: ChatAttachment) =>
  decodeUpload({
    type,
    name,
    mimeType: type === "image" ? mimeType.toLowerCase() : mimeType,
    sizeBytes,
  });
