import {
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type {
  ExecutionEnvironmentDescriptor,
  RepositoryIdentity,
} from "@t3tools/contracts/environment";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import * as Effect from "effect/Effect";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { request, subscribe } from "../rpc/client.ts";
import { runEnvironmentCommand, runEnvironmentRpcCommand } from "../state/runtime.ts";
import { freshProjectStatus, githubRemote, projectBase, projectLocalWork } from "./localWork.ts";
import { type MachineTransfer, runTransferTerminal } from "./transferTerminal.ts";

/** @public */
export const runMachineTransfer = (
  environmentId: EnvironmentId,
  input: MachineTransfer,
  onStarted = Effect.void,
) =>
  runEnvironmentCommand(
    environmentId,
    runTransferTerminal(
      {
        onStarted,
        open: (args) => request(WS_METHODS.terminalOpen, args),
        write: (args) => request(WS_METHODS.terminalWrite, args),
        close: (args) => request(WS_METHODS.terminalClose, args),
        attach: (args) => subscribe(WS_METHODS.terminalAttach, args),
      },
      input,
    ),
  );

type ProjectMachine = Pick<
  Extract<MachineTransfer, { cwd: string }>,
  "cwd" | "os" | "serverVersion"
> & { readonly remoteName: string };

export function projectMachine(
  project:
    | {
        readonly workspaceRoot: string;
        readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
      }
    | null
    | undefined,
  config: ExecutionEnvironmentDescriptor | undefined,
  session: AuthSessionState | null,
): ProjectMachine | "permission" | "disconnected" {
  if (!project || !config || !session) return "disconnected";
  if (
    !sessionGrantsScope(session, AuthTerminalOperateScope) ||
    !sessionGrantsScope(session, AuthTerminalReadScope)
  )
    return "permission";
  return {
    cwd: project.workspaceRoot,
    os: config.platform.os,
    serverVersion: config.serverVersion,
    remoteName: githubRemote(project.repositoryIdentity),
  };
}

export const refreshProjectWork = Effect.fn("Boat.refreshProjectWork")(
  function* (input: {
    readonly source: EnvironmentId;
    readonly cwd: string;
    readonly base: string | null;
    readonly remote: string;
  }) {
    const { source, cwd, base, remote } = input;
    const query = projectBase(base, remote);
    const [before, refs] = yield* Effect.all(
      [
        runEnvironmentRpcCommand(source, WS_METHODS.vcsRefreshStatus, { cwd, localOnly: true }),
        runEnvironmentRpcCommand(source, WS_METHODS.vcsListRefs, {
          cwd,
          refresh: true,
          includeMatchingRemoteRefs: true,
          ...(query && { query }),
        }),
      ],
      { concurrency: "unbounded" },
    );
    // Only a full refresh recomputes divergence. The live stream can still have the previous head's counts.
    const status = yield* runEnvironmentRpcCommand(source, WS_METHODS.vcsRefreshStatus, { cwd });
    return projectLocalWork(freshProjectStatus(before, status), base, cwd, refs, remote);
  },
  Effect.timeout("2500 millis"),
  Effect.orElseSucceed(() => null),
);

export const sendProjectFiles = Effect.fn("Boat.sendProjectFiles")(function* (input: {
  readonly starter: EnvironmentId;
  readonly source: EnvironmentId;
  readonly threadId: ThreadId;
  readonly machine: ProjectMachine | "disconnected" | "permission";
  readonly recoverTryId?: string;
}) {
  const { starter, source, threadId, machine } = input;
  if (input.recoverTryId && typeof machine === "string") return;
  // A retry first checks the previous VM copy, even when the project machine is offline.
  const ticket = yield* runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.readTransfer, {
    threadId,
    claim: true,
    ...(input.recoverTryId && { recoverTryId: input.recoverTryId }),
  });
  if (!ticket) return;
  const { tryId, url, token, baseRef, includeUncommitted } = ticket;
  const fail = (problem: string) =>
    runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.failTransfer, { threadId, tryId, problem });
  if (typeof machine === "string") return yield* fail(machine);
  const started = runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.readTransfer, {
    threadId,
    startedTryId: tryId,
  });
  const context = yield* Effect.context<Effect.Services<typeof started>>();
  const result = yield* runMachineTransfer(
    source,
    {
      cwd: machine.cwd,
      os: machine.os,
      serverVersion: machine.serverVersion,
      threadId,
      tryId,
      action: {
        mode: "send",
        url,
        token,
        base: baseRef ?? null,
        remoteName: machine.remoteName,
        includeUncommitted: includeUncommitted === true,
      },
    },
    started.pipe(Effect.provideContext(context), Effect.timeout("5 seconds"), Effect.ignore),
  ).pipe(Effect.orElseSucceed(() => ({ status: "disconnected" }) as const));
  if (result.status === "await-answer") return;
  // The VM has the authoritative refusal, including both byte counts.
  if (result.status === "refused" && result.reason !== "no-space") return;
  yield* fail(result.status === "refused" ? result.reason : result.status);
});
