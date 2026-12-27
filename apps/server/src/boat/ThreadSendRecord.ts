import { AttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import {
  BoatStartThreadVmInput,
  BoatThreadLaunch,
  BoatThreadSend,
  BoatThreadSendFailure,
} from "@t3tools/contracts/boat";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as Schema from "effect/Schema";

/** Null leaves the choice to the VM, for an agent that named none. */
const StoredLaunch = BoatThreadLaunch.mapFields((fields) => ({
  ...fields,
  modelSelection: Schema.NullOr(fields.modelSelection),
  runtimeMode: Schema.NullOr(fields.runtimeMode),
}));
export type StoredLaunch = typeof StoredLaunch.Type;

const { state: _state, ...ListedFields } = BoatThreadSend.fields;

/**
 * `send.json` in a send's folder. Next to it, `attachments/<n>` has the bytes of the launch's
 * attachment `n`.
 */
export const ThreadSendRecord = Schema.Struct({
  version: Schema.Literal(1),
  ...ListedFields,
  /** A hash of the first call, which tells a repeated one from another message. */
  fingerprint: Schema.String,
  state: Schema.Union([
    Schema.Struct({ phase: Schema.Literal("pending") }),
    Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadSendFailure }),
    Schema.Struct({ phase: Schema.Literal("sent"), at: Schema.Number }),
  ]),
  /** Null once the VM has the thread. */
  payload: Schema.NullOr(
    Schema.Struct({
      ref: BoatStartThreadVmInput.fields.ref,
      launch: StoredLaunch,
      /** The kind of agent behind the launch's model on this server, or null when it is unknown. */
      driver: Schema.NullOr(Schema.String),
      /** Whether the launch has left for the VM, which may have it since. */
      launched: Schema.Boolean,
    }),
  ),
});
export type ThreadSendRecord = typeof ThreadSendRecord.Type;

const RecordJson = Schema.fromJsonString(ThreadSendRecord);
export const decodeThreadSendRecord = Schema.decodeUnknownEffect(RecordJson);
export const encodeThreadSendRecord = Schema.encodeEffect(RecordJson);
export const encodeStoredLaunch = Schema.encodeEffect(Schema.fromJsonString(StoredLaunch));

const decodeUpload = Schema.decodeUnknownOption(AttachmentCreateUploadUrlInput);
/** What a VM needs to know before it takes the file, or none for a file that it does not take. */
export const uploadOf = ({ type, name, mimeType, sizeBytes }: ChatAttachment) =>
  decodeUpload({
    type,
    name,
    mimeType: type === "image" ? mimeType.toLowerCase() : mimeType,
    sizeBytes,
  });
