import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoatThreadVmError } from "@t3tools/contracts/boat";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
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

const lacksKey = (error: unknown) =>
  isThreadVmError(error) &&
  error.failure.reason === "boat" &&
  error.failure.problem.reason === "key-missing";

const failed = (error: unknown) =>
  new MachineSleepError({
    text: (resolve: M = mSource) =>
      isThreadVmError(error)
        ? cloudDraftFailureText(error.failure, resolve)
        : (thrownErrorMessage(error, resolve) ?? resolve(msg("Boat did not answer. Try again."))),
  });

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
          Effect.map(Option.getOrElse(() => false)),
          Effect.orElseSucceed(() => false),
          Effect.map((able) => (able ? [environmentId] : [])),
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
              .pipe(Effect.timeout(READ_TIMEOUT), Effect.result);
            if (result._tag === "Failure") {
              if (!lacksKey(result.failure)) failure = failed(result.failure);
              continue;
            }
            answered = true;
            for (const vm of result.success) {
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
          for (const host of yield* hosts) {
            const result = yield* runEnvironmentRpcCommand(host, WS_METHODS.boatWakeThreadVm, {
              environmentId,
            }).pipe(
              Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
              Effect.provideService(EnvironmentSessions.EnvironmentSessions, sessions),
              Effect.result,
            );
            if (result._tag === "Success") return;
            if (!lacksKey(result.failure)) return yield* failed(result.failure);
          }
          return yield* noHost;
        }),
      });
    }),
  );
