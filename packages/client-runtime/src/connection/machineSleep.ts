import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { M } from "gt-i18n";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { type MachineSleep, type SupervisorConnectionState } from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

/** An awake machine connects within this time, so most page loads never ask. */
const SETTLE_MS = 1_000;
const FIRST_REPEAT_MS = 5_000;
const REPEAT_MS = 60_000;
/** A request that finds its machine awake counts this long, for a stop that shows a moment later. */
const REQUEST_MS = 60_000;

export class MachineSleepError extends Schema.TaggedError<MachineSleepError>()(
  "MachineSleepError",
  {
    text: Schema.declare((value): value is (resolve?: M) => string => typeof value === "function"),
  },
) {
  override get message(): string {
    return this.text();
  }
}

export type MachinePower = Exclude<MachineSleep["power"], "unknown" | "waking">;

/** Knows which saved machines can sleep, how to ask for their state, and how to wake them. */
export class SleepingMachines extends Context.Service<
  SleepingMachines,
  {
    readonly canSleep: (entry: ConnectionCatalogEntry) => boolean;
    /** One question for all of them, which must not wake any. Leaves out what it cannot tell. */
    readonly read: (
      environmentIds: ReadonlyArray<EnvironmentId>,
    ) => Effect.Effect<ReadonlyMap<EnvironmentId, MachinePower>, MachineSleepError>;
    /** Returns once the machine can be reached. */
    readonly wake: (environmentId: EnvironmentId) => Effect.Effect<void, MachineSleepError>;
    /** Whether the user can see the app. Emits the current value first. */
    readonly visible: Stream.Stream<boolean>;
  }
>()("@t3tools/client-runtime/connection/machineSleep/SleepingMachines") {}

const initialSleep = (current: MachineSleep | undefined): MachineSleep =>
  current ?? { power: "unknown", problem: null, wakeRequestedAt: null };

/** Asks about machines whose connection is gone, tells their supervisors, and wakes on request. */
export const watch = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const machines = yield* SleepingMachines;
  const changed = yield* Queue.sliding<void>(1);
  const states = new Map<EnvironmentId, SupervisorConnectionState>();
  const sleepers = new Set<EnvironmentId>();
  /** The machines that were asked about since their connection went. */
  const asked = new Set<EnvironmentId>();
  const waking = new Set<EnvironmentId>();
  /** The request that each machine's last question already covered. */
  const covered = new Map<EnvironmentId, number | null>();
  let visible = false;
  let readAt = Number.POSITIVE_INFINITY;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let repeatMs = FIRST_REPEAT_MS;

  const update = (environmentId: EnvironmentId, change: (current: MachineSleep) => MachineSleep) =>
    registry
      .run(
        environmentId,
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.flatMap(
            (supervisor) =>
              supervisor.updateSleep?.((current) => change(initialSleep(current))) ?? Effect.void,
          ),
        ),
      )
      .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));

  const requestedAt = (environmentId: EnvironmentId) =>
    states.get(environmentId)?.sleep?.wakeRequestedAt ?? null;
  const isRequested = (environmentId: EnvironmentId, now: number) => {
    const at = requestedAt(environmentId);
    return at !== null && now - at < REQUEST_MS;
  };

  const wake = Effect.fn("MachineSleep.wake")(
    function* (environmentId: EnvironmentId) {
      const problem = yield* machines
        .wake(environmentId)
        .pipe(
          Effect.as(null),
          Effect.catchTags({ MachineSleepError: ({ text }) => Effect.succeed(text) }),
        );
      yield* update(environmentId, (current) => ({
        ...current,
        power: problem === null ? "awake" : "asleep",
        problem,
      }));
      // It can still be out of reach for this client, or already asleep again.
      readAt = (yield* Clock.currentTimeMillis) + (problem === null ? FIRST_REPEAT_MS : REPEAT_MS);
    },
    (effect, environmentId) =>
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            waking.delete(environmentId);
            Queue.offerUnsafe(changed, undefined);
          }),
        ),
      ),
  );

  /** Whether every machine is known to be off, so there is no hurry to ask again. */
  const read = Effect.fn("MachineSleep.read")(function* (
    environmentIds: ReadonlyArray<EnvironmentId>,
  ) {
    for (const environmentId of environmentIds) {
      covered.set(environmentId, requestedAt(environmentId));
    }
    const answer = yield* machines.read(environmentIds).pipe(
      Effect.map((power) => ({ power, problem: null })),
      Effect.catchTags({
        MachineSleepError: ({ text }) =>
          Effect.succeed({ power: new Map<EnvironmentId, MachinePower>(), problem: text }),
      }),
    );
    const now = yield* Clock.currentTimeMillis;
    let allResting = true;
    for (const environmentId of environmentIds) {
      if (states.get(environmentId)?.phase === "connected") continue;
      asked.add(environmentId);
      const power = answer.power.get(environmentId);
      const requested = isRequested(environmentId, now);
      if (power === undefined || power === "awake") allResting = false;
      if (requested && (power === "asleep" || power === "stopping")) {
        waking.add(environmentId);
        yield* update(environmentId, () => ({
          power: "waking",
          problem: null,
          wakeRequestedAt: null,
        }));
        yield* Effect.forkScoped(wake(environmentId));
        continue;
      }
      yield* update(environmentId, (current) => ({
        power: power ?? current.power,
        wakeRequestedAt: requested ? current.wakeRequestedAt : null,
        // A wake that failed stays the news while the machine sleeps on.
        problem: answer.problem ?? (power === "asleep" ? current.problem : null),
      }));
      // Without an answer the machine may still be up, so the user's request is worth one attempt.
      if (requested) yield* registry.retryNow(environmentId);
    }
    return allResting;
  });

  /** Brings every machine in line with its connection and returns those to ask about. */
  const reconcile = Effect.fnUntraced(function* (now: number) {
    const away: Array<EnvironmentId> = [];
    for (const environmentId of sleepers) {
      const state = states.get(environmentId);
      if (state === undefined || !state.desired || waking.has(environmentId)) continue;
      if (state.phase === "connected") {
        asked.delete(environmentId);
        if (state.sleep?.power !== "awake" || state.sleep.problem !== null) {
          yield* update(environmentId, (current) => ({
            ...current,
            power: "awake",
            problem: null,
          }));
        }
        continue;
      }
      if (!asked.has(environmentId)) {
        if (state.sleep?.power !== "unknown") {
          yield* update(environmentId, (current) => ({ ...current, power: "unknown" }));
        }
        readAt = Math.min(readAt, now + SETTLE_MS);
        repeatMs = FIRST_REPEAT_MS;
      } else if (
        isRequested(environmentId, now) &&
        covered.get(environmentId) !== requestedAt(environmentId)
      ) {
        readAt = Math.min(readAt, now);
      } else if (state.sleep?.power === "gone") {
        continue;
      }
      away.push(environmentId);
    }
    return away;
  });

  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.switchMap((entries) => {
      const enabled = [...entries.values()].filter((entry) => entry.enabled);
      sleepers.clear();
      for (const entry of enabled) {
        if (machines.canSleep(entry)) sleepers.add(entry.target.environmentId);
      }
      for (const environmentId of states.keys()) {
        if (entries.get(environmentId)?.enabled !== true) states.delete(environmentId);
      }
      if (sleepers.size === 0) return Stream.empty;
      return Stream.mergeAll(
        enabled.map(({ target: { environmentId } }) =>
          registry.stateChanges(environmentId).pipe(
            Stream.map((state) => {
              const connected =
                state.phase === "connected" && states.get(environmentId)?.phase !== "connected";
              states.set(environmentId, state);
              // The new connection may lead to a machine that can be asked.
              return connected && !sleepers.has(environmentId);
            }),
            Stream.catchTags({ EnvironmentNotRegisteredError: () => Stream.empty }),
          ),
        ),
        { concurrency: "unbounded" },
      );
    }),
    Stream.runForEach((canAsk) =>
      Effect.gen(function* () {
        if (canAsk && asked.size > 0) {
          readAt = Math.min(readAt, (yield* Clock.currentTimeMillis) + SETTLE_MS);
        }
        yield* Queue.offer(changed, undefined);
      }),
    ),
    Effect.forkScoped,
  );
  yield* machines.visible.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        if (next && !visible) readAt = Math.min(readAt, lastReadAt + FIRST_REPEAT_MS);
        visible = next;
        Queue.offerUnsafe(changed, undefined);
      }),
    ),
    Effect.forkScoped,
  );

  for (;;) {
    const now = yield* Clock.currentTimeMillis;
    const away = yield* reconcile(now);
    if (away.length === 0) readAt = Number.POSITIVE_INFINITY;
    else if (readAt === Number.POSITIVE_INFINITY) readAt = now + REPEAT_MS;
    const canAsk = away.length > 0 && (visible || away.some((id) => isRequested(id, now)));
    if (!canAsk) {
      yield* Queue.take(changed);
      continue;
    }
    if (readAt > now) {
      yield* Queue.take(changed).pipe(Effect.timeoutOption(Duration.millis(readAt - now)));
      continue;
    }
    readAt = Number.POSITIVE_INFINITY;
    const allResting = yield* read(away);
    lastReadAt = yield* Clock.currentTimeMillis;
    readAt = Math.min(readAt, lastReadAt + (allResting ? REPEAT_MS : repeatMs));
    repeatMs = Math.min(repeatMs * 2, REPEAT_MS);
  }
});

export const layer = Layer.effectDiscard(Effect.forkScoped(watch));
