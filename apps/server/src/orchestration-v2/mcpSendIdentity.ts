// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous digest only for rewritten MCP sends and their retries.
import * as NodeCrypto from "node:crypto";
import type { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";

// The original text may contain secrets the rewrite removed.
export const McpSendIdentity = Context.Reference<
  | { readonly commandId: CommandId; readonly messageId: MessageId; readonly digest: string }
  | undefined
>("t3/orchestration/McpSendIdentity", { defaultValue: () => undefined });

export const mcpSendDigest = (text: string) =>
  NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
