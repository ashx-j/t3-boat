import { type TerminalCloseInput, TerminalOpenInput } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "@effect/vitest";

import {
  runTransferTerminal,
  transferEnvironment,
  type MachineTransfer,
} from "./transferTerminal.ts";

const isOpen = Schema.is(TerminalOpenInput);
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
  for (const action of [input.action, { ...remote, mode: "folder", name: "result" } as const]) {
    const env = transferEnvironment(action, true);
    expect(env).not.toBeNull();
    expect(
      isOpen({
        threadId: input.threadId,
        terminalId: "send",
        cwd: input.cwd,
        env,
      }),
    ).toBe(true);
  }
  const folder = { ...remote, mode: "folder" } as const;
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
            {
              type: "exited",
              exitCode: 0,
              exitSignal: null,
              threadId: "thread",
              terminalId: "count",
            } as const,
          ),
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
