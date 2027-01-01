import { useAtomValue } from "@effect/atom-react";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadCopy } from "@t3tools/contracts/boat/threadCopy";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useState } from "react";

import { InlineButton } from "../components/ui/button";
import { base64Bytes } from "../lib/base64";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { boatEnvironment } from "../state/boat";
import { serverEnvironment } from "../state/server";
import { threadKeptByAtom, threadSends } from "./threadSends";

async function download(host: EnvironmentId, { environmentId, threadId, work }: BoatThreadCopy) {
  const savedAt = work.savedAt;
  if (!savedAt) return false;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const hash = sha256.create();
  let checksum: string | undefined;
  let length: number | undefined;
  let offset = 0;
  do {
    const read = await runAtomCommand(
      appAtomRegistry,
      boatEnvironment.readWorkChunk,
      {
        environmentId: host,
        input: { environmentId, threadId, savedAt, offset, ...(checksum && { sha256: checksum }) },
      },
      { reportFailure: false },
    );
    if (read._tag === "Failure") return false;
    const { bytes, sha256: expected, data } = read.value;
    length ??= bytes;
    checksum ??= expected;
    if (bytes !== length || bytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES || expected !== checksum)
      return false;
    const chunk = base64Bytes(data);
    if (!chunk.length || offset + chunk.length > bytes) return false;
    chunks.push(chunk);
    hash.update(chunk);
    offset += chunk.length;
  } while (offset < length);
  if (bytesToHex(hash.digest()) !== checksum) return false;
  const url = URL.createObjectURL(new Blob(chunks, { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "cloud-work.bundle";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
  return true;
}

const downloadHostsAtom = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const preferred = get(threadSends.copyAtom(id))?.hostId;
    return get(threadKeptByAtom(id))
      .filter(
        ({ hostId }) =>
          get(serverEnvironment.configValueAtom(hostId))?.environment.capabilities
            .boatThreadStorage && get(boatEnvironment.readWorkChunk.permissionAtom(hostId)),
      )
      .sort((a, b) => Number(b.hostId === preferred) - Number(a.hostId === preferred));
  }),
);

export function SavedWork({ copy }: { readonly copy: BoatThreadCopy }) {
  const gt = useGT();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const candidates = useAtomValue(downloadHostsAtom(copy.environmentId));
  const host = candidates.find(
    ({ copy: other }) =>
      other.threadId === copy.threadId && other.work.savedAt === copy.work.savedAt,
  )?.hostId;
  const save = async () => {
    if (!host) return;
    setState("busy");
    const ok = await download(host, copy).catch(() => false);
    setState(ok ? "idle" : "failed");
  };
  return (
    <InlineButton disabled={!host || state === "busy"} onClick={() => void save()}>
      {state === "busy"
        ? gt`Downloading…`
        : state === "failed"
          ? gt`Retry`
          : gt`Download Git bundle`}
    </InlineButton>
  );
}
