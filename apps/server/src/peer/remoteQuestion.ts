import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

export const REMOTE_QUESTION_MESSAGE_PREFIX = "message:remote-question:";

export function remoteQuestionPrefix(taskId: string) {
  return `remote-question:${encodeURIComponent(taskId)}:`;
}

export function remoteQuestionMessagePrefix(taskId: string) {
  return `message:${remoteQuestionPrefix(taskId)}`;
}

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
) {
  return `Delegated task ${taskId} is blocked on a question. Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise ask the user first.`;
}

/** No tool here answers a question on a cloud VM, so this one goes to the user. */
export function cloudQuestionNotice(taskId: string, remote: OrchestrationV2RemoteTaskChild) {
  return `Delegated task ${taskId} is blocked on a question. Only the user can answer it. Tell them to open ${formatThreadLink(remote, remote.title)}.`;
}
