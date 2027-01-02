import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BoatInterruptDelegateInput,
  BoatReadDelegateInput,
  BoatSendDelegateInput,
  BoatWaitDelegateInput,
} from "@t3tools/contracts/boat/delegate";
import { BOAT_WS_METHODS } from "@t3tools/contracts/boat/rpc";
import type { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as RpcClientError from "effect/rpc/RpcClientError";

import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS } from "../mcp/threadAccess.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import { CALL_TIMEOUT, connect, noAnswer, type VmClient } from "./VmClient.ts";

/** A follower waits again at once, and an agent often reads right after. */
const IDLE = "1 minute";
/** Longer than any single call, so none outlives its sign-in. */
const RENEW_BEFORE_MS = Duration.toMillis("3 minutes");

/** The VM cannot be asked right now. Says nothing about whether the task there ended. */
export class CloudVmAway extends Schema.TaggedError<CloudVmAway>()("CloudVmAway", {
  state: Schema.Literals(["asleep", "gone", "unreachable"]),
}) {
  override get message(): string {
    switch (this.state) {
      case "asleep":
        return "The cloud VM is asleep.";
      case "gone":
        return "The cloud VM no longer exists.";
      case "unreachable":
        return "The cloud VM did not answer.";
    }
  }
}

type Call<Input, Result> = (
  environmentId: EnvironmentId,
  input: Input,
) => Effect.Effect<Result, OrchestratorMcpFailure | CloudVmAway>;

/**
 * The thread of a delegated task on a VM that this server started. Only `send` wakes the VM: a look
 * at a task must not keep a VM running, or start one again.
 */
export class CloudTaskThreads extends Context.Service<
  CloudTaskThreads,
  {
    readonly read: Call<BoatReadDelegateInput, OrchestratorMcpThreadReadResult>;
    readonly wait: Call<BoatWaitDelegateInput, OrchestratorMcpThreadWaitResult>;
    readonly interrupt: Call<BoatInterruptDelegateInput, OrchestratorMcpThreadInterruptResult>;
    readonly send: (
      environmentId: EnvironmentId,
      input: BoatSendDelegateInput,
      /** Each runs every time right before its step, and a failure prevents that step. */
      checks?: {
        readonly beforeWake: Effect.Effect<void, OrchestratorMcpFailure>;
        readonly beforeContact: Effect.Effect<void, OrchestratorMcpFailure>;
      },
    ) => ReturnType<Call<BoatSendDelegateInput, OrchestratorMcpThreadSendResult>>;
    /** The answer to a message that the VM has, as it was at first. Never wakes the VM. */
    readonly sendAgain: Call<BoatSendDelegateInput, OrchestratorMcpThreadSendResult>;
    /** Returns once Boat reports the VM as running, or as gone. Asks Boat no more than others do. */
    readonly awaitAwake: (environmentId: EnvironmentId) => Effect.Effect<"awake" | "gone">;
  }
>()("t3/boat/CloudTaskThreads") {}

/** `noAnswer` logged why, without what could hold the sign-in. */
const unreachable = () => Effect.fail(new CloudVmAway({ state: "unreachable" }));

interface Connection {
  readonly client: VmClient;
  readonly renewAt: number;
  isReplaced: boolean;
}

const make = Effect.gen(function* () {
  const vms = yield* BoatThreadVms.BoatThreadVms;
  const random = yield* SecureRandom.SecureRandom;

  /** One sign-in and connection for each VM. It ends when idle, and when this server stops. */
  const connections = yield* RcMap.make({
    lookup: Effect.fn("CloudTaskThreads.connect")(function* (environmentId: EnvironmentId) {
      const signedInAt = yield* Clock.currentTimeMillis;
      const session = yield* vms.signInIfAwake(environmentId).pipe(
        Effect.catchTags({
          BoatThreadVmError: ({ failure }) =>
            Effect.logWarning("Could not sign in on a running cloud VM", {
              environmentId,
              reason: failure.reason,
            }).pipe(Effect.andThen(unreachable())),
        }),
      );
      if (typeof session === "string") return yield* new CloudVmAway({ state: session });
      const ttl = Duration.toMillis(Duration.minutes(BoatThreadVms.TASK_SESSION_MINUTES));
      return {
        client: yield* connect(session).pipe(
          Effect.catchDefect(noAnswer),
          Effect.catchTags({ ThreadDeliveryError: unreachable }),
        ),
        renewAt: signedInAt + ttl - RENEW_BEFORE_MS,
        isReplaced: false,
      } satisfies Connection as Connection;
    }),
    idleTimeToLive: IDLE,
  });
  // A failed sign-in would stay for as long as an idle one.
  const open = (environmentId: EnvironmentId) =>
    RcMap.get(connections, environmentId).pipe(
      Effect.tapError(() => RcMap.invalidate(connections, environmentId)),
    );
  /** The calls that still use it keep it. */
  const replace = (environmentId: EnvironmentId, connection: Connection) =>
    Effect.suspend(() => {
      if (connection.isReplaced) return Effect.void;
      connection.isReplaced = true;
      return RcMap.invalidate(connections, environmentId);
    });

  /** Fails once this server deletes the thread. Until Boat deleted the VM too, it can come back. */
  const whileKept = <A, E>(environmentId: EnvironmentId, effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(
      vms.forgotten.pipe(
        Stream.map((ids) => ids.get(environmentId)),
        Stream.filter((state) => state !== undefined),
        Stream.runHead,
        Effect.flatMap((state) =>
          Option.contains(state, "gone")
            ? Effect.fail(new CloudVmAway({ state: "gone" }))
            : unreachable(),
        ),
      ),
      effect,
    );
  yield* vms.forgotten.pipe(
    Stream.runForEach((ids) =>
      Effect.forEach(ids.keys(), (id) => RcMap.invalidate(connections, id), {
        concurrency: "unbounded",
        discard: true,
      }),
    ),
    Effect.forkScoped,
  );

  const ask = Effect.fn("CloudTaskThreads.ask")(function* <A>(
    environmentId: EnvironmentId,
    call: (
      client: VmClient,
    ) => Effect.Effect<
      A,
      | OrchestratorMcpFailure
      | EnvironmentAuthorizationError
      | RpcClientError.RpcClientError
      | Cause.TimeoutError
    >,
  ) {
    const once = Effect.gen(function* () {
      let connection = yield* open(environmentId);
      if ((yield* Clock.currentTimeMillis) >= connection.renewAt) {
        yield* replace(environmentId, connection);
        connection = yield* open(environmentId);
      }
      return yield* call(connection.client).pipe(
        Effect.catchTags({
          EnvironmentAuthorizationError: noAnswer,
          RpcClientError: noAnswer,
          TimeoutError: noAnswer,
        }),
        // A lost connection reaches some calls as a defect.
        Effect.catchDefect(noAnswer),
        Effect.tapErrorTag("ThreadDeliveryError", () => replace(environmentId, connection)),
      );
    }).pipe(Effect.scoped);
    // The new sign-in also finds out whether the VM went to sleep.
    return yield* whileKept(
      environmentId,
      once.pipe(
        Effect.catchTags({ ThreadDeliveryError: () => once }),
        Effect.catchTags({ ThreadDeliveryError: unreachable }),
      ),
    );
  });

  /** So that the VM knows a call that is sent again. */
  const withRequestId = <I extends { readonly clientRequestId?: string | undefined }>(input: I) =>
    input.clientRequestId === undefined
      ? random.uuidV4().pipe(
          Effect.orDie,
          Effect.map((clientRequestId) => ({ ...input, clientRequestId })),
        )
      : Effect.succeed(input);

  const sendIfAwake = (
    environmentId: EnvironmentId,
    request: BoatSendDelegateInput,
    beforeContact: Effect.Effect<void, OrchestratorMcpFailure> = Effect.void,
  ) =>
    ask(environmentId, (client) =>
      Effect.andThen(
        beforeContact,
        client[BOAT_WS_METHODS.sendDelegate](request).pipe(Effect.timeout(CALL_TIMEOUT)),
      ),
    );

  return CloudTaskThreads.of({
    read: Effect.fn("CloudTaskThreads.read")((environmentId, input) =>
      ask(environmentId, (client) =>
        client[BOAT_WS_METHODS.readDelegate](input).pipe(Effect.timeout(CALL_TIMEOUT)),
      ),
    ),
    wait: Effect.fn("CloudTaskThreads.wait")(function* (environmentId, request) {
      const { timeoutMs = DEFAULT_WAIT_TIMEOUT_MS } = request.input;
      const until = (yield* Clock.currentTimeMillis) + timeoutMs;
      while (true) {
        const result = yield* ask(
          environmentId,
          // Again for each attempt, because a new sign-in takes time too.
          Effect.fnUntraced(function* (client: VmClient) {
            const left = until - (yield* Clock.currentTimeMillis);
            const piece = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1, left));
            return yield* client[BOAT_WS_METHODS.waitDelegate]({
              ...request,
              input: { ...request.input, timeoutMs: piece },
            }).pipe(
              Effect.timeout(
                Duration.sum(Duration.millis(piece), Duration.fromInputUnsafe(CALL_TIMEOUT)),
              ),
            );
          }),
        );
        if (!result.timedOut || (yield* Clock.currentTimeMillis) >= until) return result;
      }
    }),
    interrupt: Effect.fn("CloudTaskThreads.interrupt")(function* (environmentId, request) {
      const input = yield* withRequestId(request.input);
      return yield* ask(environmentId, (client) =>
        client[BOAT_WS_METHODS.interruptDelegate]({ ...request, input }).pipe(
          Effect.timeout(CALL_TIMEOUT),
        ),
      );
    }),
    sendAgain: Effect.fn("CloudTaskThreads.sendAgain")((environmentId, request) =>
      sendIfAwake(environmentId, request),
    ),
    send: Effect.fn("CloudTaskThreads.send")(function* (
      environmentId,
      request,
      { beforeWake, beforeContact } = { beforeWake: Effect.void, beforeContact: Effect.void },
    ) {
      const input = yield* withRequestId(request.input);
      let mayHaveArrived = false;
      const notConfirmed = () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The cloud VM stopped answering during the send, so it may have got the message. If it did, this thread still gets a task for it. To repeat it without sending it twice, use clientRequestId "${input.clientRequestId}".`,
        });
      const send = sendIfAwake(
        environmentId,
        { ...request, input },
        beforeContact.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              mayHaveArrived = true;
            }),
          ),
        ),
      );
      return yield* send.pipe(
        Effect.catchIf(
          (error) => error._tag === "CloudVmAway" && error.state === "asleep",
          () =>
            beforeWake.pipe(
              Effect.andThen(
                vms.wake({ environmentId, repairs: false }).pipe(
                  Effect.mapError(({ failure }) =>
                    mayHaveArrived
                      ? notConfirmed()
                      : new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: `The cloud VM did not wake (${failure.reason}), so it did not get the message.`,
                        }),
                  ),
                ),
              ),
              Effect.andThen(send),
            ),
        ),
        Effect.mapError((error) =>
          error._tag === "CloudVmAway" && error.state !== "gone" && mayHaveArrived
            ? notConfirmed()
            : error,
        ),
      );
    }),
    awaitAwake: Effect.fn("CloudTaskThreads.awaitAwake")(function* (environmentId) {
      // An older list can still have the VM as running.
      const since = yield* Clock.currentTimeMillis;
      return yield* vms.onBoat.pipe(
        Stream.filter((list) => list !== null && list.at >= since),
        Stream.mapEffect((list) => {
          const sandbox = list?.sandboxes.get(environmentId);
          if (sandbox !== undefined) {
            const power = BoatThreadVms.powerOf(sandbox);
            return Effect.succeed(
              power === "awake" ? power : power === "lost" ? ("gone" as const) : null,
            );
          }
          if (!list?.environmentIds.has(environmentId)) return Effect.succeed("gone" as const);
          // Its thread is deleted here, or another VM claims its id.
          return vms.exists(environmentId).pipe(
            Effect.map((exists) => (exists ? null : ("gone" as const))),
            Effect.orElseSucceed(() => null),
          );
        }),
        Stream.filter((state) => state !== null),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
        // The list is open for as long as this service.
        Effect.catch(() => Effect.never),
        Effect.raceFirst(
          vms.forgotten.pipe(
            Stream.filter((ids) => ids.get(environmentId) === "gone"),
            Stream.runHead,
            Effect.as("gone" as const),
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(CloudTaskThreads, make);
