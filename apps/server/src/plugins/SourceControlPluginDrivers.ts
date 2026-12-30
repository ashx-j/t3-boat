import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  SourceControlDriver,
  SourceControlDriverInstance,
  SourceControlDriverServices,
} from "@t3tools/source-control-core/server/driver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const START_DEADLINE = Duration.seconds(20);

class SourceControlDriverKindTakenError extends Schema.TaggedError<SourceControlDriverKindTakenError>()(
  "SourceControlDriverKindTakenError",
  { kind: SourceControlProviderKind },
) {
  override get message(): string {
    return `Cannot add the source control host '${this.kind}': T3 or another plugin already provides it.`;
  }
}

class SourceControlDriverStartError extends Schema.TaggedError<SourceControlDriverStartError>()(
  "SourceControlDriverStartError",
  {
    kind: SourceControlProviderKind,
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Cannot add the source control host '${this.kind}': ${this.reason}`;
  }
}

export class SourceControlPluginDrivers extends Context.Service<
  SourceControlPluginDrivers,
  {
    readonly instances: ReadonlyMap<SourceControlProviderKind, SourceControlDriverInstance>;
    readonly add: (
      driver: SourceControlDriver,
    ) => Effect.Effect<
      Effect.Effect<void>,
      SourceControlDriverKindTakenError | SourceControlDriverStartError
    >;
  }
>()("t3/plugins/SourceControlPluginDrivers") {}

const make = Effect.gen(function* () {
  const context = yield* Effect.context<SourceControlDriverServices>();
  const serverScope = yield* Effect.scope;
  const instances = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  return SourceControlPluginDrivers.of({
    instances,
    add: Effect.fn("SourceControlPluginDrivers.add")(function* ({ kind, definition, make }) {
      if (sourceControlDefinitions.find(kind)) {
        return yield* new SourceControlDriverKindTakenError({ kind });
      }

      const scope = yield* Scope.fork(serverScope);
      const start = Effect.gen(function* () {
        const instance = yield* make.pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.fail(
                new SourceControlDriverStartError({
                  kind,
                  reason: "its driver failed to start.",
                  cause: Cause.squash(cause),
                }),
              ),
          ),
          Effect.timeoutOrElse({
            duration: START_DEADLINE,
            orElse: () =>
              Effect.fail(
                new SourceControlDriverStartError({
                  kind,
                  reason: `its driver did not start within ${Duration.toSeconds(START_DEADLINE)} seconds.`,
                }),
              ),
          }),
        );
        if (
          instance.sourceControl?.kind !== kind ||
          instance.discovery?.kind !== kind ||
          (instance.pullRequests != null && instance.pullRequests.kind !== kind)
        ) {
          return yield* new SourceControlDriverStartError({
            kind,
            reason: "its providers and discovery spec must use the driver's kind.",
          });
        }

        // A second plugin can finish starting the same kind while this one is still building.
        yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              const unregister = sourceControlDefinitions.register(definition);
              instances.set(kind, instance);
              return unregister;
            },
            catch: () => new SourceControlDriverKindTakenError({ kind }),
          }),
          (unregister) =>
            Effect.sync(() => {
              instances.delete(kind);
              unregister();
            }),
        );
      });
      yield* start.pipe(
        Effect.provideContext(Context.add(context, Scope.Scope, scope)),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      );
      return Scope.close(scope, Exit.void);
    }),
  });
});

export const layer = Layer.effect(SourceControlPluginDrivers, make);
