import {
  isKnownOrchestrationV2EventType,
  OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginApi, PluginStoredEvent } from "@t3tools/plugin-sdk/server";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { projectStoredEventForWire } from "../../orchestration-v2/WireProjection.ts";
import type * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import { asJsonObject } from "../pluginJson.ts";
import type { FacadeContext } from "./facade.ts";

const PLUGIN_EVENT_BUFFER = 1024;
const encodeEvent = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2DomainEvent));

// Subscribers share the wire projection, but a plugin can mutate even a nested JSON value.
const encodedEvents = new WeakMap<OrchestrationV2StoredEvent, PluginStoredEvent["event"]>();
const toPluginEvent = (stored: OrchestrationV2StoredEvent): PluginStoredEvent => {
  let event = encodedEvents.get(stored);
  if (event === undefined) {
    event = asJsonObject(encodeEvent(stored.event));
    encodedEvents.set(stored, event);
  }
  return { sequence: stored.sequence, type: stored.event.type, event: structuredClone(event) };
};

interface EventServices {
  readonly orchestrator: Pick<Orchestrator.OrchestratorV2["Service"], "streamStoredEventsFrom">;
  readonly eventStore: Pick<
    OrchestrationEventStore.OrchestrationEventStore["Service"],
    "latestAgentSequence" | "readAgentEvents"
  >;
}

const overflowed = (error: unknown) =>
  Predicate.isTagged(error, "OrchestratorDomainEventStreamError") &&
  Predicate.hasProperty(error, "cause") &&
  Predicate.isTagged(error.cause, "EventSinkStreamError") &&
  Predicate.hasProperty(error.cause, "cause") &&
  Predicate.isTagged(error.cause.cause, "LiveStreamBufferError");

export const storedEvents = (
  facade: FacadeContext,
  { orchestrator, eventStore }: EventServices,
  { types, afterSequence, signal }: Parameters<PluginApi["events"]["stored"]>[0],
  strategy: "sliding" | "suspend",
): AsyncIterable<PluginStoredEvent> => {
  if (afterSequence !== undefined && (!Number.isSafeInteger(afterSequence) || afterSequence < 0)) {
    throw new RangeError("afterSequence must be a whole number of 0 or more.");
  }
  const requested = new Set(
    types.filter((type): type is OrchestrationV2DomainEvent["type"] =>
      isKnownOrchestrationV2EventType(type),
    ),
  );
  if (requested.size === 0 || signal?.aborted || facade.activation.controller.signal.aborted) {
    return facade.iterate(Stream.never, signal);
  }
  const [onlyType] = requested;
  const filter = requested.size === 1 && onlyType !== undefined ? { eventType: onlyType } : {};
  const matches = (stored: OrchestrationV2StoredEvent) => requested.has(stored.event.type);

  const from = (start: number) => {
    let cursor = start;
    // Finish each database range before checking for events stored while the plugin read it.
    const replay = Stream.fromEffectRepeat(
      Effect.suspend(() => eventStore.latestAgentSequence()),
    ).pipe(
      Stream.takeWhile((newest) => newest > cursor),
      Stream.flatMap((throughSequence) => {
        const range = eventStore.readAgentEvents({
          afterSequence: cursor,
          throughSequence,
          ...filter,
        });
        cursor = throughSequence;
        return range.pipe(Stream.filter(matches), Stream.map(projectStoredEventForWire));
      }),
    );
    const live = Stream.suspend(() =>
      orchestrator.streamStoredEventsFrom({ afterSequence: cursor, ...filter }),
    ).pipe(
      Stream.filter(matches),
      Stream.buffer({ capacity: PLUGIN_EVENT_BUFFER, strategy }),
      Stream.map((stored) => {
        cursor = stored.sequence;
        return stored;
      }),
    );
    return Stream.concat(replay, live).pipe(
      // The orchestrator has its own live budget. Resume from the store if it disconnects us.
      Stream.retry(Schedule.forever.pipe(Schedule.while(({ input }) => overflowed(input)))),
      Stream.map(toPluginEvent),
    );
  };

  if (afterSequence !== undefined) {
    return facade.iterate(
      Stream.suspend(() => from(afterSequence)),
      signal,
    );
  }
  // Capture "now" at subscription time even if the first pull comes later.
  const start = facade.call(eventStore.latestAgentSequence());
  return facade.iterate(
    Stream.unwrap(
      Effect.map(
        Effect.promise(() => start),
        from,
      ),
    ),
    signal,
  );
};

export const makeEventsApi = (
  facade: FacadeContext,
  services: EventServices,
): PluginApi["events"] => ({
  stored: (options) => storedEvents(facade, services, options, "sliding"),
});
