import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { BUNDLE_REF } from "./ThreadVmLocalWork.ts";

/** The commits that a bundle builds on come before its data, and there are only a few. */
const MAX_HEADER_BYTES = 64 * 1024;
const OID = "[a-f0-9]{40}(?:[a-f0-9]{24})?";
const HEADER = new RegExp(
  `^# v(?:2 git bundle|3 git bundle\\n@object-format=(?:sha1|sha256))\\n((?:-${OID} ?[^\\n]*\\n)+)(${OID}) ${BUNDLE_REF.replaceAll(".", "\\.")}\\n\\n`,
);

export interface ThreadBundle {
  /** Where the pack starts in the file. */
  readonly packStart: number;
  /** The commit that a branch gets. */
  readonly head: string;
  /** The commits that a repository must have before it can take the bundle. */
  readonly bases: ReadonlyArray<string>;
}

/**
 * Null unless the file is a Git bundle with exactly the one ref that a VM writes, on top of commits
 * that GitHub had. Git itself would take any number of refs under any name.
 */
export const readBundleHeader = Effect.fn("threadBundle.readHeader")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const start = yield* fs.stream(file, { bytesToRead: MAX_HEADER_BYTES }).pipe(
    Stream.runFold(
      () => "",
      (text, chunk) => text + Buffer.from(chunk).toString("latin1"),
    ),
  );
  const [header, bases, head] = HEADER.exec(start) ?? [];
  if (header === undefined || bases === undefined || head === undefined) return null;
  return {
    // Each byte is one character of latin1.
    packStart: header.length,
    head,
    bases: [...bases.matchAll(new RegExp(`^-(${OID})`, "gm"))].map(([, oid]) => oid!),
  } satisfies ThreadBundle;
});
