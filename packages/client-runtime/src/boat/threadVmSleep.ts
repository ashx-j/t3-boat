import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type BoatProblem, BoatThreadVmError } from "@t3tools/contracts/boat";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { mSource, msg, type M } from "gt-i18n";

import {
  type MachinePower,
  MachineSleepError,
  SleepingMachines,
} from "../connection/machineSleep.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { thrownErrorMessage } from "../errors/index.ts";
import { getInitialServerConfig, request } from "../rpc/client.ts";
import * as EnvironmentSessions from "../state/environmentSessions.ts";
import { runEnvironmentRpcCommand } from "../state/runtime.ts";
import { cloudDraftFailureText } from "./cloudDraft.ts";
import { isThreadMachine } from "./threadMachines.ts";

/** How long a page that just opened gives the user's own machines to connect. */
const HOSTS_TIMEOUT = "5 seconds";
const READ_TIMEOUT = "20 seconds";

const isThreadVmError = Schema.is(BoatThreadVmError);

/** These lie with the machine that asks Boat, so one with another key or network may do better. */
const HOST_PROBLEMS: ReadonlySet<BoatProblem["reason"]> = new Set([
  "key-missing",
  "key-unreadable",
  "key-refused",
  "key-not-allowed",
  "unreachable",
]);

/** What one machine said. A connection that closes interrupts the request instead of failing it. */
const problemOf = (cause: Cause.Cause<unknown>) => {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  const failure = isThreadVmError(error) ? error.failure : null;
  const problem = failure?.reason === "boat" ? failure.problem.reason : null;
  return {
    lacksKey: problem === "key-missing",
    /** Whether another machine would get the same answer about the VM. */
    isFinal: failure !== null && (problem === null || !HOST_PROBLEMS.has(problem)),
    error: new MachineSleepError({
      text: (resolve: M = mSource) =>
        failure !== null
          ? cloudDraftFailureText(failure, resolve)
          : (thrownErrorMessage(error, resolve) ?? resolve(msg("Boat did not answer. Try again."))),
    }),
  };
};

const noHost = new MachineSleepError({
  text: (resolve: M = mSource) =>
    resolve(
      msg("It cannot be woken from here, because no machine with a Boat API key is connected."),
    ),
});

/** Asks Boat about cloud VMs, and wakes them, through any connected machine that has a key. */
export const layer = (visible: Stream.Stream<boolean>) =>
  Layer.effect(
    SleepingMachines,
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const sessions = yield* EnvironmentSessions.EnvironmentSessions;

      const connectedHost = (environmentId: EnvironmentId) =>
        registry.stateChanges(environmentId).pipe(
          Stream.filter(({ phase, attempt }) => phase !== "connecting" || attempt > 1),
          Stream.runHead,
          Effect.map(Option.exists(({ phase }) => phase === "connected")),
          Effect.andThen((connected) =>
            connected
              ? registry
                  .run(environmentId, getInitialServerConfig())
                  .pipe(Effect.map(({ environment }) => environment.capabilities.boat === true))
              : Effect.succeed(false),
          ),
          Effect.timeoutOption(HOSTS_TIMEOUT),
          Effect.exit,
          Effect.map((able) =>
            Exit.isSuccess(able) && Option.getOrElse(able.value, () => false)
              ? [environmentId]
              : [],
          ),
        );

      const hosts = Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(registry.entries);
        const own = [...entries.values()].filter(
          (entry) => entry.enabled && !isThreadMachine(entry),
        );
        const able = yield* Effect.forEach(
          own,
          ({ target }) => connectedHost(target.environmentId),
          { concurrency: "unbounded" },
        );
        return able.flat();
      });

      return SleepingMachines.of({
        canSleep: isThreadMachine,
        visible,
        read: Effect.fn("ThreadVmSleep.read")(function* (environmentIds) {
          const power = new Map<EnvironmentId, MachinePower>();
          let answered = false;
          let failure: MachineSleepError | null = null;
          for (const host of yield* hosts) {
            const result = yield* registry
              .run(host, request(WS_METHODS.boatReadThreadVms, {}))
              .pipe(Effect.timeout(READ_TIMEOUT), Effect.exit);
            if (Exit.isFailure(result)) {
              const { lacksKey, error } = problemOf(result.cause);
              if (!lacksKey) failure = error;
              continue;
            }
            answered = true;
            for (const vm of result.value) {
              power.set(vm.environmentId, vm.power === "lost" ? "gone" : vm.power);
            }
            if (environmentIds.every((environmentId) => power.has(environmentId))) return power;
          }
          if (!answered) return yield* failure ?? noHost;
          // Another machine's account may still have the VM.
          if (failure !== null) return power;
          for (const environmentId of environmentIds) {
            if (!power.has(environmentId)) power.set(environmentId, "gone");
          }
          return power;
        }),
        wake: Effect.fn("ThreadVmSleep.wake")(function* (environmentId) {
          let failure: MachineSleepError | null = null;
          for (const host of yield* hosts) {
            const result = yield* runEnvironmentRpcCommand(host, WS_METHODS.boatWakeThreadVm, {
              environmentId,
            }).pipe(
              Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
              Effect.provideService(EnvironmentSessions.EnvironmentSessions, sessions),
              Effect.exit,
            );
            if (Exit.isSuccess(result)) return;
            const { lacksKey, isFinal, error } = problemOf(result.cause);
            if (isFinal) return yield* error;
            if (!lacksKey) failure = error;
          }
          return yield* failure ?? noHost;
        }),
      });
    }),
  );
