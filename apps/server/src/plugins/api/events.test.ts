import { assert, it } from "@effect/vitest";
import { EventId, ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { PluginId } from "@t3tools/contracts/plugins";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { EventSinkStreamError } from "../../orchestration-v2/EventSink.ts";
import { LiveStreamBufferError } from "../../orchestration-v2/LiveStreamBudget.ts";
import { OrchestratorDomainEventStreamError } from "../../orchestration-v2/Orchestrator.ts";
import { makePluginActivation, type PluginPublication } from "../PluginApi.ts";
import { makeEventsApi, storedEvents } from "./events.ts";
import { makeFacadeContext } from "./facade.ts";

const setup = Effect.gen(function* () {
  return makeFacadeContext({
    pluginId: PluginId.make("events"),
    activation: makePluginActivation(yield* PubSub.sliding<PluginPublication>(1)),
    context: yield* Effect.context<never>(),
  });
});

const base = {
  id: EventId.make("event:cancelled"),
  threadId: ThreadId.make("thread:events"),
  occurredAt: DateTime.makeUnsafe(0),
};
const cancelled = {
  ...base,
  type: "run.background-work-cancelled",
  payload: { runId: RunId.make("run:events"), restartCancelledBackgroundWork: [] },
} as const;
const visited = {
  ...base,
  type: "thread.visit-recorded",
  payload: { lastVisitedAt: null },
} as const;
const detached = {
  ...base,
  type: "provider-session.detached",
  payload: { providerSessionId: ProviderSessionId.make("session"), detachedAt: base.occurredAt },
} as const;
const stored = (sequence: number, event: OrchestrationV2StoredEvent["event"] = cancelled) => ({
  sequence,
  event,
  commandId: null,
});
const emptyStore = {
  latestAgentSequence: () => Effect.succeed(0),
  readAgentEvents: () => Stream.empty,
};

it.effect(
  "replays an old backlog and writes during replay in order before switching to live events",
  () =>
    Effect.gen(function* () {
      const facade = yield* setup;
      const history = Array.from({ length: 3000 }, (_, index) =>
        stored(index + 1, index % 3 === 0 ? visited : index % 3 === 1 ? cancelled : detached),
      );
      let newest = 2998;
      const api = makeEventsApi(facade, {
        eventStore: {
          latestAgentSequence: () => Effect.succeed(newest),
          readAgentEvents: ({ afterSequence = 0, throughSequence = Infinity } = {}) => {
            newest = history.length;
            return Stream.fromIterable(history.slice(afterSequence, throughSequence));
          },
        },
        orchestrator: {
          streamStoredEventsFrom: (input) => {
            assert.strictEqual(input?.afterSequence, history.length);
            return Stream.make(stored(3001, visited), stored(3002, detached));
          },
        },
      });

      const events = api.stored({ types: [cancelled.type, detached.type], afterSequence: 2 });
      const sequences = yield* Effect.promise(() =>
        Array.fromAsync(events, (event) => event.sequence),
      );
      assert.deepStrictEqual(sequences, [
        ...history
          .slice(2)
          .filter(({ event }) => event !== visited)
          .map(({ sequence }) => sequence),
        3002,
      ]);
    }),
);

it.effect("slides only the public live buffer and keeps every event for run handlers", () =>
  Effect.gen(function* () {
    const facade = yield* setup;
    const burst = Array.from({ length: 1500 }, (_, index) => stored(index + 1));
    const services = {
      eventStore: emptyStore,
      orchestrator: { streamStoredEventsFrom: () => Stream.fromIterable(burst) },
    };
    const options = { types: [cancelled.type], afterSequence: 0 };
    const api = makeEventsApi(facade, services);
    const all = burst.map(({ sequence }) => sequence);
    yield* Effect.promise(async () => {
      assert.deepStrictEqual(
        await Array.fromAsync(api.stored(options), (event) => event.sequence),
        all.slice(-1024),
      );
      const lossless = storedEvents(facade, services, options, "suspend");
      assert.deepStrictEqual(await Array.fromAsync(lossless, (event) => event.sequence), all);
    });
  }),
);

it.effect("resumes a run subscription from the last delivered sequence after a live overflow", () =>
  Effect.gen(function* () {
    const facade = yield* setup;
    let newest = 0;
    const events = storedEvents(
      facade,
      {
        eventStore: {
          latestAgentSequence: () => Effect.succeed(newest),
          readAgentEvents: (input) => {
            assert.strictEqual(input?.eventType, cancelled.type);
            assert.strictEqual(input?.afterSequence, 1);
            return Stream.make(stored(2));
          },
        },
        orchestrator: {
          streamStoredEventsFrom: (input) => {
            assert.strictEqual(input?.eventType, cancelled.type);
            if (input?.afterSequence === 2) return Stream.make(stored(3));
            newest = 2;
            const cause = new LiveStreamBufferError({ message: "full" });
            return Stream.make(stored(1)).pipe(
              Stream.concat(
                Stream.fail(
                  new OrchestratorDomainEventStreamError({
                    cause: new EventSinkStreamError({ cause }),
                  }),
                ),
              ),
            );
          },
        },
      },
      { types: [cancelled.type], afterSequence: 0 },
      "suspend",
    );
    assert.deepStrictEqual(
      yield* Effect.promise(() => Array.fromAsync(events, (event) => event.sequence)),
      [1, 2, 3],
    );
  }),
);

it.effect(
  "isolates shared live payloads and closes a pending read when the activation stops",
  () => {
    const cancel = new AbortController();
    return Effect.gen(function* () {
      const first = yield* setup;
      const second = yield* setup;
      const shared = stored(1);
      const closed = yield* Deferred.make<void>();
      const services = {
        eventStore: emptyStore,
        orchestrator: {
          streamStoredEventsFrom: () =>
            Stream.make(shared).pipe(
              Stream.concat(Stream.never),
              Stream.ensuring(Deferred.succeed(closed, undefined)),
            ),
        },
      };
      const read = (facade: typeof first) => {
        const api = makeEventsApi(facade, services);
        const events = api.stored({ types: [cancelled.type], signal: cancel.signal });
        return events[Symbol.asyncIterator]();
      };
      const a = read(first);
      const b = read(second);
      yield* Effect.promise(async () => {
        const left = await a.next();
        const right = await b.next();
        assert.isFalse(left.done);
        assert.isFalse(right.done);
        if (left.done || right.done) return;
        assert.notStrictEqual(left.value.event.payload, right.value.event.payload);
        assert.notStrictEqual(left.value.event.payload, cancelled.payload);
        assert.strictEqual(left.value.event.occurredAt, "1970-01-01T00:00:00.000Z");
        const pending = a.next();
        first.activation.controller.abort();
        assert.isTrue((await pending).done);
      });
      yield* Deferred.await(closed);
      cancel.abort();
      assert.isTrue((yield* Effect.promise(() => b.next())).done);
    });
  },
);
