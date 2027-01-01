import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { BUNDLE_REF, UNBORN_BUNDLE_REF } from "./ThreadVmLocalWork.ts";

/** The commits that a bundle builds on come before its data. Each merge of GitHub's work adds one. */
const MAX_BASES = 100;
const MAX_HEADER_BYTES = 64 * 1024;
const OID = "[a-f0-9]{40}(?:[a-f0-9]{24})?";
/** Each part can match in one way only. Otherwise a few bad lines keep the server busy for days. */
const HEADER = new RegExp(
  `^# v(?:2 git bundle|3 git bundle\\n@object-format=(?:sha1|sha256))\\n((?:-${OID}(?: [^\\n]*)?\\n){0,${MAX_BASES}})(${OID}) (${BUNDLE_REF}|${UNBORN_BUNDLE_REF})\\n\\n`,
);

export interface ThreadBundle {
  /** Where the pack starts in the file. */
  readonly packStart: number;
  /** The commit that a branch gets. */
  readonly head: string;
  /** The commits that a repository must have before it can take the bundle. */
  readonly bases: ReadonlyArray<string>;
}

/** Only the ref for a project sent before its first commit can carry the entire history. */
export const readBundleHeader = Effect.fn("threadBundle.readHeader")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const start = yield* fs.stream(file, { bytesToRead: MAX_HEADER_BYTES }).pipe(
    Stream.runFold(
      () => "",
      (text, chunk) => text + Buffer.from(chunk).toString("latin1"),
    ),
  );
  const [header, bases, head, ref] = HEADER.exec(start) ?? [];
  if (header === undefined || bases === undefined || head === undefined) return null;
  if ((ref === UNBORN_BUNDLE_REF) !== (bases.length === 0)) return null;
  return {
    // Each byte is one character of latin1.
    packStart: header.length,
    head,
    bases: [...bases.matchAll(new RegExp(`^-(${OID})`, "gm"))].map(([, oid]) => oid!),
  } satisfies ThreadBundle;
});
