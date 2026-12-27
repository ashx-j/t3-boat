import { describe, expect, it } from "@effect/vitest";
import { MessageId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVmPower } from "@t3tools/contracts/boat";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadVmSleep from "../src/boat/threadVmSleep.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../src/connection/catalog.ts";
import * as MachineSleeping from "../src/connection/machineSleep.ts";
import { BearerConnectionTarget, type MachineSleep } from "../src/connection/model.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import { respondToThreadUserInput, startThreadTurn } from "../src/operations/commands.ts";
import {
  dropSocketsSafe,
  type StoryRuntimeServices,
  type StoryStep,
} from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const laptop = Story.Host.define("env-laptop", {
  label: "Laptop",
  httpBaseUrl: "http://127.0.0.1:3773",
  capabilities: { repositoryIdentity: true, boat: true },
});
const vm = Story.Host.define("env-vm", {
  label: "Cloud",
  httpBaseUrl: "https://vm.example.test",
});
const threadId = ThreadId.make("thread-1");

/** A cloud VM behind the user's laptop, which asks for its state and wakes it. */
function cloud(name: string, options: { readonly hasKey?: boolean } = {}) {
  let power: BoatThreadVmPower["power"] = "awake";
  let holds = false;
  let wakeFails = false;
  let sent: Fiber.Fiber<boolean> | undefined;
  const counts = { reads: 0, wakes: 0 };
  /** The command ids that reached the VM's server, and those that it carried out. */
  const received: Array<unknown> = [];
  const done = new Set<unknown>();

  const setUp = Story.do("start the client with a cloud VM", (state) =>
    Effect.gen(function* () {
      const keyMissing = {
        _tag: "BoatThreadVmError",
        failure: { reason: "boat", problem: { reason: "key-missing" } },
      };
      const host = state.host(laptop);
      host.setRpcHandler(WS_METHODS.boatReadThreadVms, ({ request, socket }) =>
        Effect.sync(() => {
          if (options.hasKey === false) return socket.sendExitFail(request.id, keyMissing);
          counts.reads += 1;
          socket.sendExitSuccess(request.id, [
            { environmentId: vm.environmentId, power, wakesAt: null },
          ]);
        }),
      );
      host.setRpcHandler(WS_METHODS.boatWakeThreadVm, ({ request, socket }) =>
        Effect.sync(() => {
          counts.wakes += 1;
          if (wakeFails) {
            socket.sendExitFail(request.id, {
              _tag: "BoatThreadVmError",
              failure: { reason: "vm-failed" },
            });
            return;
          }
          power = "awake";
          holds = false;
          Object.assign(state.host(vm).endpointBehavior(), {
            httpSilent: false,
            socketSilent: false,
          });
          socket.sendExitSuccess(request.id, null);
        }),
      );
      const machine = state.host(vm);
      machine.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, ({ request, socket }) =>
        Effect.sync(() => {
          const { commandId } = request.payload as { readonly commandId: unknown };
          received.push(commandId);
          if (holds) return;
          done.add(commandId);
          socket.sendExitSuccess(request.id, { sequence: done.size });
        }),
      );
      const connectionId = "vm";
      yield* state.registry().register(
        new BearerConnectionRegistration({
          target: new BearerConnectionTarget({
            environmentId: vm.environmentId,
            label: "Cloud",
            connectionId,
          }),
          profile: new BearerConnectionProfile({
            connectionId,
            environmentId: vm.environmentId,
            label: "Cloud",
            httpBaseUrl: machine.httpBaseUrl,
            wsBaseUrl: machine.wsBaseUrl,
            threadMachine: true,
          }),
          credential: new BearerConnectionCredential({ token: "token" }),
        }),
      );
      yield* Layer.build(
        MachineSleeping.layer.pipe(
          Layer.provide(ThreadVmSleep.layer(Stream.concat(Stream.succeed(true), Stream.never))),
          Layer.provide(state.runtimeLayer()),
        ),
      );
    }),
  );

  const send = <E>(
    command: Effect.Effect<
      unknown,
      E,
      EnvironmentSupervisor.EnvironmentSupervisor | StoryRuntimeServices
    >,
  ) =>
    Story.do("send a command", (state) =>
      Effect.gen(function* () {
        sent = yield* state
          .registry()
          .run(vm.environmentId, command)
          .pipe(Effect.isSuccess, Effect.provideContext(state.runtimeContext()), Effect.forkScoped);
      }),
    );

  return {
    run: Story.make({ name, hosts: [laptop, vm] }),
    ready: [
      setUp,
      Story.Client.setPlatformPrimary(laptop),
      Story.Client.awaitConnected(laptop),
      Story.Client.awaitConnected(vm),
      Story.advance("2 seconds"),
    ] satisfies ReadonlyArray<StoryStep>,
    holdsCommands: Story.do("the VM is about to stop", () => {
      holds = true;
      power = "stopping";
    }),
    sleeps: Story.do("the VM sleeps", (state) =>
      Effect.gen(function* () {
        power = "asleep";
        Object.assign(state.host(vm).endpointBehavior(), { httpSilent: true, socketSilent: true });
        yield* dropSocketsSafe(state.host(vm));
      }),
    ),
    wakesFail: (next: boolean) =>
      Story.do(`wakes ${next ? "fail" : "work"}`, () => {
        wakeFails = next;
      }),
    userAsks: Story.do("the user opens the thread", (state) =>
      state
        .registry()
        .run(
          vm.environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.flatMap((supervisor) => supervisor.wake ?? Effect.void),
          ),
        ),
    ),
    sendsMessage: send(
      startThreadTurn({
        threadId,
        message: {
          messageId: MessageId.make("message-1"),
          role: "user",
          text: "Hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        waitForSession: true,
      }),
    ),
    answers: send(
      respondToThreadUserInput({
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: {},
      }),
    ),
    expectSleep: (expected: Partial<MachineSleep> & { readonly why?: string }) =>
      Story.do(`expect the VM to be ${expected.power}`, (state) =>
        Effect.gen(function* () {
          const { sleep } = yield* state.registry().state(vm.environmentId);
          expect(sleep?.power).toBe(expected.power);
          expect(sleep?.problem?.() ?? undefined).toBe(expected.why);
        }),
      ),
    expectCounts: (expected: Partial<typeof counts>) =>
      Story.do("expect what the laptop was asked", () => {
        expect(counts).toMatchObject(expected);
      }),
    expectNoAttempt: Story.do("expect no attempt while time passes", (state) => {
      const before = state.host(vm).httpRequests.length;
      return Story.advance("10 minutes")
        .run(state)
        .pipe(
          Effect.andThen(
            Effect.sync(() => expect(state.host(vm).httpRequests.length).toBe(before)),
          ),
        );
    }),
    expectSent: (expected: { readonly arrivals: number; readonly ok: boolean | "waiting" }) =>
      Story.do("expect the command", () =>
        Effect.gen(function* () {
          expect(received).toHaveLength(expected.arrivals);
          expect(new Set(received).size).toBe(Math.min(expected.arrivals, 1));
          const exit = sent!.pollUnsafe();
          if (expected.ok === "waiting") expect(exit).toBeUndefined();
          else expect(yield* Fiber.join(sent!)).toBe(expected.ok);
          expect(done.size).toBe(expected.ok === true ? 1 : 0);
        }),
      ),
  };
}

describe("A machine that can sleep", () => {
  it.effect("rests without attempts until the user needs it, once per request", () => {
    const t = cloud("rest-and-wake");
    return t.run(
      ...t.ready,
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ reads: 0 }),
      t.sleeps,
      Story.advance("20 seconds"),
      t.expectSleep({ power: "asleep" }),
      t.expectNoAttempt,
      t.expectCounts({ wakes: 0 }),

      t.userAsks,
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSleep({ power: "awake" }),
      t.expectCounts({ wakes: 1 }),

      Story.advance("2 minutes"),
      t.sleeps,
      Story.advance("5 minutes"),
      t.expectSleep({ power: "asleep" }),
      t.expectCounts({ wakes: 1 }),
    );
  });

  it.effect.each(["sendsMessage", "answers"] as const)(
    "%s once when the machine stops before it confirms",
    (sends) => {
      const t = cloud(`held-command-${sends}`);
      return t.run(
        ...t.ready,
        t.holdsCommands,
        t[sends],
        Story.advance("3 minutes"),
        t.expectSent({ arrivals: 1, ok: "waiting" }),
        t.wakesFail(true),
        t.sleeps,
        Story.advance("20 seconds"),
        t.expectSleep({ power: "asleep", why: "The cloud machine did not start." }),
        t.expectSent({ arrivals: 1, ok: "waiting" }),

        t.wakesFail(false),
        t.userAsks,
        Story.Client.awaitConnected(vm, { minGeneration: 2 }),
        Story.settle(),
        t.expectSent({ arrivals: 2, ok: true }),
      );
    },
  );

  it.effect("wakes for a message and returns it when the wake fails", () => {
    const t = cloud("unsent-message");
    return t.run(
      ...t.ready,
      t.sleeps,
      Story.advance("20 seconds"),
      t.wakesFail(true),
      t.sendsMessage,
      Story.advance("20 seconds"),
      t.expectSent({ arrivals: 0, ok: false }),

      t.wakesFail(false),
      t.sendsMessage,
      Story.Client.awaitConnected(vm, { minGeneration: 2 }),
      Story.settle(),
      t.expectSent({ arrivals: 1, ok: true }),
    );
  });

  it.effect("says why nothing here can wake it", () => {
    const t = cloud("no-key", { hasKey: false });
    return t.run(
      ...t.ready,
      t.sleeps,
      Story.advance("20 seconds"),
      t.expectSleep({
        power: "unknown",
        why: "It cannot be woken from here, because no machine with a Boat API key is connected.",
      }),
    );
  });
});
