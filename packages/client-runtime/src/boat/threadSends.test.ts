import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { BoatSendThreadInput, BoatThreadSend } from "@t3tools/contracts/boat";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import { describe } from "vite-plus/test";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type MachineSleep,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { sendCloudThread } from "../state/boat.ts";
import type { EnvironmentCatalogState } from "../state/connections.ts";
import type { EnvironmentShellState } from "../state/shell.ts";
import { createSentThreadAtoms, createThreadSendAtoms } from "./threadSends.ts";
import { isThreadMachine } from "./threadMachines.ts";

const hostId = EnvironmentId.make("laptop");
const vmId = EnvironmentId.make("cloud-thread");
const threadId = ThreadId.make("thread");
const projectId = ProjectId.make("project");
const modelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "opus" };

const target = new PrimaryConnectionTarget({
  environmentId: hostId,
  label: "Laptop",
  httpBaseUrl: "http://laptop.test",
  wsBaseUrl: "ws://laptop.test",
});
const entryOf = (environmentId: EnvironmentId): ConnectionCatalogEntry => ({
  target: new PrimaryConnectionTarget({ ...target, environmentId }),
  profile: Option.none(),
  enabled: true,
});

const send = (state: BoatThreadSend["state"]): BoatThreadSend => ({
  environmentId: vmId,
  projectId,
  threadId,
  title: "Fix the build",
  textStart: state.phase === "sent" ? null : "Fix the build",
  attachments: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  modelSelection,
  state,
});
const sent = send({ phase: "sent", sentAt: "2026-01-01T00:01:00.000Z" });
const delivering = send({ phase: "delivering" });

const listOf = (...threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>) =>
  ({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [],
    threads,
    archivedThreads: [],
  }) as unknown as OrchestrationV2ShellSnapshot;

function setUp() {
  const registry = AtomRegistry.make();
  const catalogAtom = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([[hostId, entryOf(hostId)]]),
  });
  const sendsAtom = Atom.make<ReadonlyArray<BoatThreadSend>>([]);
  const listAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(null);
  const statusAtom = Atom.make<EnvironmentShellState["status"]>("empty");
  const familyAtom = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily>>(
    AsyncResult.initial(true),
  );
  const arrivedAtom = Atom.make<ReadonlyArray<ThreadId>>([]);
  const sleepAtom = Atom.make<MachineSleep>({
    power: "unknown",
    problem: null,
    wakeProblem: null,
    wakeRequest: null,
  });
  const emptyAtom = Atom.make<OrchestrationV2ShellSnapshot | null>(null);
  const connectionAtom = Atom.make(
    AsyncResult.success<SupervisorConnectionState>(AVAILABLE_CONNECTION_STATE),
  );
  const snapshotAtom = (id: EnvironmentId) => (id === vmId ? listAtom : emptyAtom);
  const sends = createThreadSendAtoms({
    catalogValueAtom: catalogAtom,
    sendsAtom: () => sendsAtom,
    snapshotAtom,
    connectionStateAtom: () => connectionAtom,
    sleepAtom: () => sleepAtom,
  });
  const threads = createSentThreadAtoms({
    sends,
    snapshotAtom,
    shellStatusAtom: () => statusAtom,
    threadFamilyAtom: () => familyAtom,
    arrivedAtom,
  });
  registry.mount(threads.snapshotAtom(vmId));
  registry.mount(threads.arrivedIdsAtom);
  return {
    registry,
    sends,
    set: registry.set.bind(registry),
    atoms: { catalogAtom, sendsAtom, listAtom, statusAtom, familyAtom, arrivedAtom, sleepAtom },
    rows: () =>
      (registry.get(threads.snapshotAtom(vmId))?.threads ?? []).map(({ id, title }) => ({
        id,
        // Only the real one has no title here.
        standsIn: title !== undefined,
      })),
    arrived: () => registry.get(threads.arrivedIdsAtom),
    pair: () =>
      registry.set(catalogAtom, {
        ...registry.get(catalogAtom),
        entries: new Map([
          [hostId, entryOf(hostId)],
          [vmId, entryOf(vmId)],
        ]),
      }),
  };
}

const standIn = [{ id: threadId, standsIn: true }];
const real = [{ id: threadId, standsIn: false }];

describe("a thread that its machine still sends", () => {
  it("has one row at every moment, whichever list is first", () => {
    for (const listFirst of [true, false]) {
      const { atoms, pair, rows, set } = setUp();
      set(atoms.sendsAtom, [delivering]);
      expect(rows()).toEqual(standIn);
      pair();
      set(atoms.statusAtom, "live");
      set(atoms.listAtom, listOf());
      expect(rows()).toEqual(standIn);
      const steps = [
        () => set(atoms.sendsAtom, [sent]),
        () => set(atoms.listAtom, listOf({ id: threadId })),
      ];
      for (const step of listFirst ? steps.toReversed() : steps) {
        step();
        expect(rows()).toHaveLength(1);
      }
      expect(rows()).toEqual(real);
    }
  });

  it("shows on a client that never paired, where its VM can sleep and be woken", () => {
    const { atoms, registry, rows, sends, set } = setUp();
    set(atoms.sendsAtom, [sent]);
    set(atoms.sleepAtom, { ...registry.get(atoms.sleepAtom), power: "asleep" });
    expect(rows()).toEqual(standIn);
    expect(isThreadMachine(registry.get(sends.catalogValueAtom).entries.get(vmId))).toBe(true);
    const state = registry.get(sends.connectionStateAtom(vmId));
    expect(AsyncResult.isSuccess(state) && state.value.sleep?.power).toBe("asleep");
  });

  it("does not come back once the user archived the real one", () => {
    const { arrived, atoms, pair, rows, set } = setUp();
    set(atoms.sendsAtom, [sent]);
    pair();
    set(atoms.listAtom, listOf({ id: threadId }));
    expect(arrived()).toEqual([threadId]);
    set(atoms.arrivedAtom, arrived());
    set(atoms.listAtom, listOf());
    expect(rows()).toEqual([]);

    // Another client archived it before this one ever saw it, so only the VM can tell.
    set(atoms.arrivedAtom, []);
    set(atoms.statusAtom, "live");
    expect(rows()).toEqual(standIn);
    set(atoms.familyAtom, AsyncResult.success({ snapshotSequence: 2, threads: [] }));
    expect(rows()).toEqual([]);
  });
});

it.effect("repeats a send without an answer with the same input", () =>
  Effect.gen(function* () {
    const calls: BoatSendThreadInput[] = [];
    const input: BoatSendThreadInput = {
      environmentId: vmId,
      projectId,
      ref: null,
      launch: {
        commandId: CommandId.make("command"),
        creationSource: "web",
        threadId,
        title: "Fix the build",
        generateTitle: true,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree" },
        initialMessage: {
          messageId: MessageId.make("message"),
          text: "Fix the build",
          attachments: [],
        },
      },
    };
    const sessionOf = (answer: Effect.Effect<void, RpcClientError.RpcClientError>) =>
      Option.some({
        client: {
          [WS_METHODS.boatSendThread]: (call: BoatSendThreadInput) =>
            Effect.sync(() => calls.push(call)).pipe(Effect.andThen(answer)),
        } as unknown as WsRpcProtocolClient,
      } as RpcSession.RpcSession);
    const session = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
    const lost = new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({
        message: "socket closed",
        cause: new Error("socket closed"),
      }),
    });
    yield* SubscriptionRef.set(
      session,
      sessionOf(
        SubscriptionRef.set(session, sessionOf(Effect.void)).pipe(
          Effect.andThen(Effect.fail(lost)),
        ),
      ),
    );
    yield* sendCloudThread(input).pipe(
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      Effect.provideService(
        EnvironmentSupervisor.EnvironmentSupervisor,
        EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session,
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        }),
      ),
    );
    expect(calls).toEqual([input, input]);
  }),
);
