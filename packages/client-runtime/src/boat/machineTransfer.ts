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
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  TerminalAttachInput,
  TerminalCloseInput,
  TerminalOpenInput,
  TerminalWriteInput,
} from "@t3tools/contracts/terminal";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request, subscribe } from "../rpc/client.ts";
import {
  runAtomCommand,
  runEnvironmentCommand,
  runEnvironmentRpcCommand,
} from "../state/runtime.ts";
import { type createVcsEnvironmentAtoms, readRefExists } from "../state/vcs.ts";
import {
  commitOf,
  githubRemote,
  projectBase,
  projectRefQuery,
  projectLocalWork,
} from "./localWork.ts";
import { type MachineTransfer, runSendTerminal, runTransferTerminal } from "./transferTerminal.ts";

const terminal = {
  open: (args: TerminalOpenInput) => request(WS_METHODS.terminalOpen, args),
  write: (args: TerminalWriteInput) => request(WS_METHODS.terminalWrite, args),
  close: (args: TerminalCloseInput) => request(WS_METHODS.terminalClose, args),
  attach: (args: TerminalAttachInput) => subscribe(WS_METHODS.terminalAttach, args),
};

/** @public */
export const runMachineTransfer = (environmentId: EnvironmentId, input: MachineTransfer) =>
  runEnvironmentCommand(environmentId, runTransferTerminal(terminal, input));

/** Left alone, the connection can wait minutes until its next attempt, longer than a transfer does. */
const keepReconnecting = Effect.gen(function* () {
  const { retryNow, state } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if ((yield* SubscriptionRef.get(state)).phase === "backoff") yield* retryNow;
}).pipe(Effect.andThen(Effect.sleep("15 seconds")), Effect.forever);

const awaitConnection = Effect.fn("Boat.awaitConnection")(function* (connected: boolean) {
  const { session } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const change = SubscriptionRef.changes(session).pipe(
    Stream.filter((current) => Option.isSome(current) === connected),
    Stream.runHead,
  );
  yield* connected ? Effect.raceFirst(change, keepReconnecting) : change;
});

type ProjectMachine = Pick<
  Extract<MachineTransfer, { cwd: string }>,
  "cwd" | "os" | "serverVersion"
> & { readonly remoteName: string; readonly folder?: string | null };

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
  folder?: string | null,
): ProjectMachine | "permission" | "disconnected" {
  if (!project || !config || !session) return "disconnected";
  if (
    !sessionGrantsScope(session, AuthTerminalOperateScope) ||
    !sessionGrantsScope(session, AuthTerminalReadScope)
  )
    return "permission";
  return {
    cwd: project.workspaceRoot,
    ...(folder !== undefined && { folder }),
    os: config.platform.os,
    serverVersion: config.serverVersion,
    remoteName: githubRemote(project.repositoryIdentity),
  };
}

/** An unborn HEAD has no entry in the local ref list, even after a refresh. */
export async function readLocalBranch(
  registry: AtomRegistry.AtomRegistry,
  vcs: {
    readonly [K in "readRefs" | "refreshLocalStatusForPicker"]: Pick<
      ReturnType<typeof createVcsEnvironmentAtoms>[K],
      "label" | "run"
    >;
  },
  target: { readonly environmentId: EnvironmentId; readonly cwd: string; readonly name: string },
) {
  const signal = AbortSignal.timeout(5_000);
  const listed = await readRefExists(registry, vcs.readRefs, { ...target, localOnly: true });
  if (listed !== false) return listed;
  const status = await runAtomCommand(
    registry,
    vcs.refreshLocalStatusForPicker,
    { environmentId: target.environmentId, input: { cwd: target.cwd, omitResult: false } },
    { signal, reportFailure: false },
  );
  if (status._tag !== "Success" || "omitted" in status.value || !status.value.isRepo) return null;
  return status.value.refName === target.name;
}

/** By checkout, how many commits the last full status counted, and for what. */
const counts = new Map<
  string,
  { readonly of: string; readonly count: Pick<VcsStatusResult, "hasUpstream" | "aheadCount"> }
>();

const readProjectWork = Effect.fn("Boat.readProjectWork")(function* (input: {
  readonly source: EnvironmentId;
  readonly cwd: string;
  readonly base: string | null;
  readonly remote: string;
}) {
  const { source, cwd, base, remote } = input;
  const query = projectRefQuery(base, remote);
  const [local, refs] = yield* Effect.all(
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
  if ("omitted" in local) return null;
  const branch = projectBase(base ?? local.refName, remote, local.refName, refs);
  if (branch === undefined) return null;
  const upstream = `refs/remotes/${remote}/${branch}`;
  const isCounted = refs.refs.some(
    (ref) => ref.name === branch && !ref.isRemote && ref.current && ref.upstreamRef === upstream,
  );
  if (!isCounted) return projectLocalWork(local, base, cwd, refs, remote);
  const commit = commitOf(local);
  if (!commit) return null;
  const checkout = `${source} ${cwd}`;
  // A fetch can move the upstream under the same commit.
  const countedFor = ({ refsDigest = "" }: { readonly refsDigest?: string | undefined }) =>
    `${commit} ${refsDigest} ${upstream}`;
  const known = counts.get(checkout);
  if (known?.of === countedFor(local))
    return projectLocalWork({ ...local, ...known.count }, base, cwd, refs, remote);
  // Only this one counts again. The live and the quick status can have the count of an older commit.
  const full = yield* runEnvironmentRpcCommand(source, WS_METHODS.vcsRefreshStatus, { cwd });
  if ("omitted" in full || commitOf(full) !== commit) return null;
  const count = { hasUpstream: full.hasUpstream, aheadCount: full.aheadCount };
  counts.set(checkout, { of: countedFor(full), count });
  return projectLocalWork({ ...local, ...count }, base, cwd, refs, remote);
});

/** For the send. Null when it cannot tell in time what GitHub lacks. */
export const refreshProjectWork = (input: Parameters<typeof readProjectWork>[0]) =>
  readProjectWork(input).pipe(
    Effect.timeout("2500 millis"),
    Effect.orElseSucceed(() => null),
  );

/** While the user writes, so that a slow fetch is over by the time of the send. */
export const prepareProjectWork = (input: Parameters<typeof readProjectWork>[0]) =>
  readProjectWork(input).pipe(Effect.timeout("1 minute"), Effect.ignore);

type SendMachine =
  | ProjectMachine
  | "disconnected"
  | "permission"
  | "other-repository"
  | "missing-checkout";

/** How long a transfer waits for a machine that is away when it begins, or when a window takes over. */
const AWAY_LIMIT = { begins: "20 seconds", recovers: "3 minutes" } as const;

export const sendProjectFiles = Effect.fn("Boat.sendProjectFiles")(function* (input: {
  readonly starter: EnvironmentId;
  readonly source: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  /** What this client knows of the machine by now. */
  readonly readMachine: () => SendMachine;
  /** The try that another window began, or nobody yet. */
  readonly recoverTryId?: string;
}) {
  const { starter, source, threadId, recoverTryId, readMachine } = input;
  let machine = readMachine();
  // A retry first checks the previous VM copy, even when the project machine is offline.
  const ticket = yield* runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.readTransfer, {
    threadId,
    claim: true,
    source: { environmentId: source, projectId: input.projectId },
    acceptsGitHubBranch: true,
    acceptsFolder: typeof machine === "string" || machine.folder !== undefined,
    ...(recoverTryId && { recoverTryId }),
  });
  if (!ticket) return;
  const { tryId, claimId, url, token, baseRef, includeUncommitted, canUseGitHub } = ticket;
  if (!claimId) return;
  const fail = (problem: string) =>
    runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.failTransfer, { threadId, claimId, problem });
  /** Also keeps other windows from taking over. A starter that does not answer may still want it. */
  const isWanted = runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.readTransfer, {
    threadId,
    claimId,
    acceptsFolder: true,
  }).pipe(
    Effect.map((current) => current?.tryId === tryId),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => true),
  );
  yield* isWanted.pipe(
    Effect.delay("20 seconds"),
    Effect.repeat({ while: (wanted) => wanted }),
    Effect.forkScoped,
  );
  if (machine === "disconnected" || (recoverTryId && typeof machine === "string")) {
    yield* Effect.sync(() => {
      machine = readMachine();
      return typeof machine === "object";
    }).pipe(
      Effect.repeat({
        until: (isBack) => isBack,
        schedule: Schedule.spaced("1 second").pipe(
          Schedule.upTo({ duration: AWAY_LIMIT[recoverTryId ? "recovers" : "begins"] }),
        ),
      }),
      Effect.raceFirst(
        runEnvironmentCommand(source, keepReconnecting).pipe(Effect.catch(() => Effect.never)),
      ),
    );
  }
  if (typeof machine === "string") return yield* fail(machine);
  const { cwd, os, serverVersion, folder, remoteName } = machine;
  const context = yield* Effect.context<Effect.Services<typeof isWanted>>();
  const started = runEnvironmentRpcCommand(starter, BOAT_WS_METHODS.readTransfer, {
    threadId,
    startedTryId: tryId,
  }).pipe(Effect.timeout("5 seconds"), Effect.ignore, Effect.provideContext(context));
  let recovers = recoverTryId !== undefined;
  do {
    const result = yield* runEnvironmentCommand(
      source,
      runSendTerminal(
        {
          ...terminal,
          awaitConnection,
          isWanted: isWanted.pipe(Effect.provideContext(context)),
          onStarted: started,
        },
        {
          cwd,
          os,
          serverVersion,
          threadId,
          tryId,
          action: {
            mode: "send",
            ...(folder !== undefined && { folder }),
            url,
            token,
            base: baseRef ?? null,
            remoteName,
            includeUncommitted: includeUncommitted === true,
            ...(canUseGitHub && { canUseGitHub }),
            ...(ticket.githubBranchOnly && { githubBranchOnly: true }),
            ...(ticket.repositoryUrl && { repositoryUrl: ticket.repositoryUrl }),
          },
        },
        recovers,
      ),
    ).pipe(Effect.orElseSucceed(() => ({ status: "disconnected" }) as const));
    if (result.status === "await-answer") return;
    // The VM has the authoritative refusal, including both byte counts.
    if (result.status === "refused" && result.reason !== "no-space") return;
    yield* fail(result.status === "refused" ? result.reason : result.status);
    // The starter keeps a transfer whose files still arrive, although this window lost the machine.
    if (result.status !== "disconnected") return;
    recovers = true;
  } while (yield* isWanted);
}, Effect.scoped);
