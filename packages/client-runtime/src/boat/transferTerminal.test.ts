import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import type { BoatConversationNow, BoatOriginal } from "@t3tools/contracts/boat/threadMove";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadBoundedSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type TerminalAttachStreamEvent,
  type TerminalCloseInput,
  TerminalOpenInput,
  TerminalSessionLookupError,
  type TerminalSessionSnapshot,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { expect, it } from "@effect/vitest";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as EnvironmentSessions from "../state/environmentSessions.ts";
import { v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import { sendProjectFiles } from "./machineTransfer.ts";
import {
  runSendTerminal,
  runTransferTerminal,
  transferEnvironment,
  type MachineTransfer,
} from "./transferTerminal.ts";

const isOpen = Schema.is(TerminalOpenInput);
const THREAD_NOW = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot))({
  snapshotSequence: 1,
  projection: v2Projection,
  historyCursor: null,
  hasMoreHistory: false,
  latestLocalTurnOrdinal: null,
});
const remote = { url: "https://example.com/transfer", token: "fixture" };
const input: MachineTransfer = {
  threadId: "thread",
  tryId: "first",
  os: "windows",
  serverVersion: "0.1.11",
  cwd: "C:\\work",
  action: { ...remote, mode: "send", base: "main", includeUncommitted: true },
};

it("fits both scripts into the terminal RPC and refuses an oversized variable before opening", () => {
  const folder = { ...remote, mode: "folder", name: "result", bytes: 1 } as const;
  for (const action of [input.action, folder]) {
    const env = transferEnvironment(action, true);
    expect(env).not.toBeNull();
    // Of 8,192, so that a change to a script does not end at the limit.
    expect(Math.max(...Object.values(env ?? {}).map((value) => value.length))).toBeLessThan(7_500);
    expect(
      isOpen({
        threadId: input.threadId,
        terminalId: "send",
        cwd: input.cwd,
        env,
      }),
    ).toBe(true);
  }
  expect(transferEnvironment({ ...folder, name: "a".repeat(8192) }, true)).not.toBeNull();
  expect(transferEnvironment({ ...folder, name: "a".repeat(8193) }, true)).toBeNull();
});

it.effect(
  "refuses a long Windows path without touching the terminal and follows a try without typing again",
  () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const terminal = {
        onStarted: Effect.sync(() => {
          calls.push("started");
        }),
        open: () => Effect.die("unexpected open"),
        write: () => Effect.die("unexpected write"),
        attach: () =>
          Stream.make(
            {
              type: "output",
              data: "git version 2.45.0\r\nT3B:started!\r\nT3B:co",
              threadId: "thread",
              terminalId: "count",
            } as const,
            {
              type: "output",
              data: "unt:21:\x1b[0m123!\r\nT3B:end:0!",
              threadId: "thread",
              terminalId: "count",
            } as const,
            // As on Windows, where the shell can miss the `exit` that waits as input.
          ).pipe(Stream.concat(Stream.never)),
        close: ({ threadId, deleteHistory }: TerminalCloseInput) =>
          Effect.sync(() => {
            if (deleteHistory) calls.push(threadId);
          }),
      };
      expect(
        yield* runTransferTerminal(terminal, { ...input, cwd: "C:\\" + "a".repeat(238) }),
      ).toEqual({ status: "path-too-long" });
      expect(
        yield* runTransferTerminal(terminal, { ...input, follow: true, action: { mode: "count" } }),
      ).toEqual({ status: "count", files: 21, bytes: 123 });
      expect(calls).toEqual(["started", "cloud-transfer-thread-first"]);
    }),
);

it.effect("closes a shell that never starts the transfer after 60 seconds", () =>
  Effect.gen(function* () {
    const closed: TerminalCloseInput[] = [];
    const running = yield* runTransferTerminal(
      {
        open: () => Effect.die("unexpected open"),
        write: () => Effect.die("unexpected write"),
        attach: () => Stream.fromEffect(Effect.never),
        close: (session) => Effect.sync(() => closed.push(session)),
      },
      { ...input, follow: true },
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("60 seconds");
    expect(yield* Fiber.join(running)).toEqual({ status: "unavailable" });
    expect(closed).toEqual([
      { threadId: "cloud-transfer-thread-first", terminalId: "send", deleteHistory: true },
    ]);
  }),
);

it.effect(
  "closes failed or interrupted downloads but leaves a disconnected send for recovery",
  () =>
    Effect.gen(function* () {
      const closed: string[] = [];
      const result = { ...input, follow: true, action: { mode: "branch" } } as const;
      const terminal = {
        open: () => Effect.die("unexpected open"),
        write: () => Effect.die("unexpected write"),
        attach: () => Stream.fail(new Error("disconnected")),
        close: ({ terminalId }: TerminalCloseInput) =>
          Effect.sync(() => closed.push(terminalId ?? "")),
      };
      yield* runTransferTerminal(terminal, { ...input, follow: true });
      yield* runTransferTerminal(terminal, result);
      expect(closed).toEqual(["branch"]);

      const started = yield* Deferred.make<void>();
      const output = (data: string) =>
        ({ type: "output", threadId: input.threadId, terminalId: "branch", data }) as const;
      const downloading = {
        ...terminal,
        onStarted: Deferred.succeed(started, undefined).pipe(Effect.asVoid),
        attach: () =>
          Stream.make(output("T3B:started!")).pipe(
            Stream.concat(Stream.fromEffect(Effect.as(Effect.sleep("10 minutes"), output(".")))),
            Stream.concat(Stream.never),
          ),
      };
      const interrupted = yield* runTransferTerminal(downloading, result).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(interrupted);
      expect(closed).toEqual(["branch", "branch"]);

      const silent = yield* runTransferTerminal(downloading, result).pipe(Effect.forkChild);
      yield* TestClock.adjust("20 minutes");
      expect(closed).toHaveLength(2);
      yield* TestClock.adjust("5 minutes");
      expect(yield* Fiber.join(silent)).toEqual({ status: "failed" });
      expect(closed).toHaveLength(3);
    }),
);

it.effect(
  "runs the script again after its machine restarted, and gives up once it stays away",
  () =>
    Effect.gen(function* () {
      const connected = yield* SubscriptionRef.make(true);
      const typed = yield* Queue.unbounded<string>();
      const session = { threadId: "cloud-transfer-thread-first", terminalId: "send" };
      const snapshot = (history: string): TerminalSessionSnapshot => ({
        ...session,
        cwd: input.cwd,
        worktreePath: null,
        status: "running",
        pid: 1,
        history,
        exitCode: null,
        exitSignal: null,
        label: "send",
        updatedAt: "2026-01-01T00:00:00Z",
      });
      let history: string | null = null;
      const terminal = {
        awaitConnection: (wanted: boolean) =>
          SubscriptionRef.changes(connected).pipe(
            Stream.filter((current) => current === wanted),
            Stream.runHead,
          ),
        isWanted: Effect.succeed(true),
        // A server that restarted still has what the earlier terminal wrote.
        open: () => Effect.sync(() => snapshot((history ??= "$"))),
        write: ({ data }: { readonly data: string }) =>
          Effect.suspend(() => {
            history = "git version 2.45.0 T3B:started!";
            return Queue.offer(typed, data);
          }),
        attach: () =>
          Stream.suspend(() =>
            history === null
              ? Stream.fail(new TerminalSessionLookupError(session))
              : Stream.make({ type: "snapshot", snapshot: snapshot(history) } as const).pipe(
                  Stream.concat(Stream.never),
                ),
          ),
        close: () => Effect.sync(() => void (history = null)),
      };
      const running = yield* runSendTerminal(terminal, input, false).pipe(Effect.forkChild);
      yield* Queue.take(typed);

      yield* SubscriptionRef.set(connected, false);
      yield* TestClock.adjust("2 minutes");
      history = null;
      yield* SubscriptionRef.set(connected, true);
      yield* TestClock.adjust("1 second");
      expect(yield* Queue.take(typed)).toContain("git t3b");

      yield* SubscriptionRef.set(connected, false);
      yield* TestClock.adjust("4 minutes");
      expect(yield* Fiber.join(running)).toEqual({ status: "disconnected" });
    }),
);

/** Has the project's machine send its files, with these methods on both machines. */
const sendingFiles = Effect.fnUntraced(function* (
  { starter, laptop }: { readonly starter: object; readonly laptop: object },
  original?: BoatOriginal,
) {
  const supervise = Effect.fnUntraced(function* (name: string, client: object) {
    const target = new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make(name),
      label: name,
      httpBaseUrl: "https://machine.test",
      wsBaseUrl: "wss://machine.test",
    });
    return {
      target,
      session: yield* SubscriptionRef.make(Option.some({ client })),
      state: yield* SubscriptionRef.make({ phase: "connected" }),
      prepared: yield* SubscriptionRef.make(
        Option.some({
          environmentId: target.environmentId,
          label: name,
          httpBaseUrl: target.httpBaseUrl,
          socketUrl: target.wsBaseUrl,
          httpAuthorization: null,
          target,
        }),
      ),
    } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  });
  const machines = new Map([
    ["starter", yield* supervise("starter", starter)],
    ["laptop", yield* supervise("laptop", laptop)],
  ]);
  const registry = {
    run: (id, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, machines.get(id)!),
  } as Partial<EnvironmentRegistry.EnvironmentRegistry["Service"]>;
  yield* sendProjectFiles({
    starter: EnvironmentId.make("starter"),
    source: EnvironmentId.make("laptop"),
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread"),
    ...(original && { original }),
    readMachine: () => ({
      cwd: "/work",
      os: "linux",
      serverVersion: "0.1.11",
      remoteName: "origin",
    }),
  }).pipe(
    Effect.provideService(
      EnvironmentRegistry.EnvironmentRegistry,
      registry as EnvironmentRegistry.EnvironmentRegistry["Service"],
    ),
    Effect.provideService(EnvironmentSessions.EnvironmentSessions, {
      authorize: () => Effect.void,
    } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() =>
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify(THREAD_NOW))),
        ),
      ),
    ),
  );
});

it.effect.each(["keeps its claim", "sees the script end", "only renews its claim"] as const)(
  "leaves the terminal to the window that took over, when the earlier one %s",
  (wakes) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const typed = yield* Deferred.make<void>();
      const events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const ticket = { ...remote, tryId: "first", claimId: "a", ready: true, maxBytes: 500 };
      let isTaken = false;
      const starter = {
        [BOAT_WS_METHODS.readTransfer]: () =>
          Effect.sync(() => (isTaken ? { ...ticket, url: "", token: "", isTaken } : ticket)),
        [BOAT_WS_METHODS.failTransfer]: () => Effect.sync(() => void calls.push("fail")),
      };
      const session = { threadId: "cloud-transfer-thread-first", terminalId: "send" };
      const laptop = {
        [WS_METHODS.terminalOpen]: () => Effect.succeed({ history: "$" }),
        [WS_METHODS.terminalWrite]: () => Deferred.succeed(typed, undefined),
        [WS_METHODS.terminalAttach]: () => Stream.fromQueue(events),
        [WS_METHODS.terminalClose]: () => Effect.sync(() => void calls.push("close")),
      };
      const running = yield* sendingFiles({ starter, laptop }).pipe(Effect.forkChild);
      yield* Deferred.await(typed);
      isTaken = wakes !== "keeps its claim";
      if (wakes === "only renews its claim") yield* TestClock.adjust("20 seconds");
      else
        yield* Queue.offer(events, { type: "exited", ...session, exitCode: 1, exitSignal: null });
      yield* Fiber.join(running);
      expect(calls).toEqual(isTaken ? [] : ["close", "fail"]);
    }),
);

it.effect.each([
  ["has nothing new", 1, "completed", 1, ["pack 1", "type"]],
  ["went on", 2, "completed", 2, ["pack 2 with messages", "type"]],
  ["is at work", 2, "running", 2, ["close", "fail working"]],
  ["goes on meanwhile", 2, "completed", 3, ["pack 2 with messages", "close", "fail working"]],
  ["cannot be saved", 2, "completed", null, ["pack 2 with messages", "close", "fail not-saved"]],
] as const)(
  "sends the files of a moved thread with its latest messages when the original %s",
  ([, ordinal, status, ordinalAfter, expected]) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const done = yield* Deferred.make<void>();
      const call = (name: string, ends = false) =>
        Effect.sync(() => void calls.push(name)).pipe(
          Effect.andThen(ends ? Deferred.succeed(done, undefined) : Effect.void),
        );
      const ticket = { ...remote, tryId: "first", claimId: "a", ready: true, maxBytes: 500 };
      let saved = false;
      const running = yield* sendingFiles(
        {
          starter: {
            [BOAT_WS_METHODS.readTransfer]: ({
              packing,
              conversation,
            }: {
              packing?: number;
              conversation?: BoatConversationNow;
            }) => {
              if (packing === undefined) return Effect.succeed(ticket);
              saved = true;
              return Effect.as(
                call(`pack ${packing}${conversation ? " with messages" : ""}`),
                ordinalAfter && ticket,
              );
            },
            [BOAT_WS_METHODS.failTransfer]: ({ problem }: { problem: string }) =>
              call(`fail ${problem}`, true),
          },
          laptop: {
            [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: () =>
              Effect.succeed({
                runs: [{ id: "run", ordinal: saved ? ordinalAfter : ordinal, status }],
                thread: { unsettledAt: null },
              }),
            [WS_METHODS.terminalOpen]: () => Effect.succeed({ history: "$" }),
            [WS_METHODS.terminalWrite]: () => call("type", true),
            [WS_METHODS.terminalAttach]: () => Stream.never,
            [WS_METHODS.terminalClose]: () => call("close"),
          },
        },
        {
          environmentId: EnvironmentId.make("laptop"),
          threadId: v2ThreadId,
          handoffId: "move",
          lastPosition: 1,
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(done);
      expect(calls).toEqual(expected);
      yield* Fiber.interrupt(running);
    }),
);
