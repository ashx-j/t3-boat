import { BOAT_CONVERSATION_BYTES, boatMessageBytes } from "@t3tools/contracts/boat/threadMove";
import type { OrchestratorMcpImportedMessage } from "@t3tools/contracts/orchestratorMcp";

/** Pass the visible conversation in chronological order. The most recent exchange takes priority. */
export function cloudConversationMessages(history: readonly OrchestratorMcpImportedMessage[]) {
  const messages: OrchestratorMcpImportedMessage[] = [];
  let bytes = 0;
  for (let i = history.length - 1; i >= 0 && messages.length < 2_000; i--) {
    const { role, text, createdAt } = history[i]!;
    if (!text.trim()) continue;
    const message = { role, text: text.slice(0, 200_000), createdAt };
    bytes += boatMessageBytes(message);
    if (bytes > BOAT_CONVERSATION_BYTES) break;
    messages.push(message);
  }
  return messages.reverse();
}
