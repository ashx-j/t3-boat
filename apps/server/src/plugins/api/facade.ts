import * as NodeAsyncHooks from "node:async_hooks";

import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { PluginId } from "@t3tools/contracts/plugins";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { PluginActivation } from "../PluginApi.ts";
import * as PluginHooks from "../PluginHooks.ts";

interface PluginCodeOwner {
  readonly pluginId: PluginId;
  readonly activation?: Pick<PluginActivation, "ended">;
}

export const pluginCodeScope = new NodeAsyncHooks.AsyncLocalStorage<PluginCodeOwner>();

// oxlint-disable-next-line effecttsgo/extends-native-error -- Plugins receive native JavaScript errors.
export class PluginApiCallError extends Error {
  readonly code: string;
  readonly pluginId: PluginId;
  constructor(pluginId: PluginId, code: string, message: string) {
    super(message);
    this.name = "PluginApiError";
    this.code = code;
    this.pluginId = pluginId;
  }
}

export const errorText = (cause: unknown) => {
  try {
    const message = cause instanceof Error ? cause.message : cause;
    return String(message).slice(0, 500);
  } catch {
    // Plugins can throw values that throw again on conversion.
    return "Unknown error";
  }
};

export class PluginCodeError extends Schema.TaggedError<PluginCodeError>()("PluginCodeError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return errorText(this.cause);
  }
}

export class PluginCodeTimeoutError extends Schema.TaggedError<PluginCodeTimeoutError>()(
  "PluginCodeTimeoutError",
  { seconds: Schema.Number },
) {
  override get message(): string {
    return `It did not answer within ${this.seconds} seconds.`;
  }
}

export class PluginStoppedError extends Schema.TaggedError<PluginStoppedError>()(
  "PluginStoppedError",
  {},
) {}

// Observe rejections even when a plugin ignores the promise. Awaiting it still sees the error.
const forPlugin = <A>(promise: Promise<A>) => {
  promise.catch(() => undefined);
  return promise;
};

export const refused = (error: Error) => forPlugin(Promise.reject(error));

export const abortEffect = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

export const stopOnAbort =
  (activation: PluginActivation, signal?: AbortSignal) =>
  <A, E>(effect: Effect.Effect<A, E>) => {
    const stopped = activation.controller.signal;
    const cancel = signal ? AbortSignal.any([stopped, signal]) : stopped;
    if (cancel.aborted) return Effect.interrupt;
    return Effect.raceFirst(effect, abortEffect(cancel).pipe(Effect.andThen(Effect.interrupt)));
  };

type PluginCallback<A> = (signal: AbortSignal) => A | PromiseLike<A>;

// Each hook runs inside the caller's span, including on the per-message dispatch path.
export const runPluginCode = Effect.fnUntraced(function* <A>(
  owner: { readonly pluginId: PluginId; readonly activation: PluginActivation },
  run: PluginCallback<A>,
  options: {
    readonly deadline?: Duration.Duration | undefined;
    readonly afterStop?: boolean;
  } = {},
) {
  const { pluginId, activation } = owner;
  const { deadline, afterStop = false } = options;
  const stopped = activation.controller.signal;
  if (!afterStop && stopped.aborted) return yield* new PluginStoppedError();
  const clock = yield* Clock.Clock;
  const expiresAt =
    deadline !== undefined && Duration.isFinite(deadline)
      ? clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(deadline)
      : undefined;
  const called = Effect.callback<A, PluginCodeError>((resume, signal) => {
    const cancel = afterStop ? signal : AbortSignal.any([signal, stopped]);
    // Microtasks can beat an overdue timer. Leave late answers to the timeout so it also aborts the signal.
    const active = () =>
      !cancel.aborted && (expiresAt === undefined || clock.monotonicTimeNanosUnsafe() < expiresAt);
    const invoke = async () => {
      if (!active()) return;
      try {
        const value = await pluginCodeScope.run({ pluginId, activation }, () =>
          Promise.resolve(run(cancel)),
        );
        if (active()) resume(Effect.succeed(value));
      } catch (cause) {
        if (active()) resume(Effect.fail(new PluginCodeError({ cause })));
      }
    };
    queueMicrotask(() => void invoke());
  });
  const bounded =
    deadline === undefined
      ? called
      : called.pipe(
          Effect.timeoutOrElse({
            duration: deadline,
            orElse: () =>
              Effect.fail(new PluginCodeTimeoutError({ seconds: Duration.toSeconds(deadline) })),
          }),
        );
  if (afterStop) return yield* bounded;
  // A handler may ignore its signal or resolve in response to abort.
  const answer = yield* Effect.raceFirst(
    bounded,
    abortEffect(stopped).pipe(Effect.andThen(Effect.fail(new PluginStoppedError()))),
  );
  if (stopped.aborted) return yield* new PluginStoppedError();
  return answer;
});

export const newCommandId = (pluginId: PluginId, crypto: SecureRandom.SecureRandom["Service"]) =>
  crypto.uuidV4().pipe(
    Effect.orDie,
    Effect.map((id) => CommandId.make(`command:plugin:${pluginId}:${id}`)),
  );

export type FacadeContext = ReturnType<typeof makeFacadeContext>;

export const makeFacadeContext = (input: {
  readonly pluginId: PluginId;
  readonly activation: PluginActivation;
  readonly context: Context.Context<never>;
  readonly onFailure?: (error: unknown) => void;
}) => {
  const { activation, context, pluginId } = input;
  const stopped = activation.controller.signal;

  const onStop = (stop: () => void) => {
    if (stopped.aborted) {
      stop();
      return () => undefined;
    }
    stopped.addEventListener("abort", stop, { once: true });
    return () => stopped.removeEventListener("abort", stop);
  };

  // Leave the plugin's async scope so the failure guard never attributes server work to it.
  const fork = <A, E>(effect: Effect.Effect<A, E>) => {
    pluginCodeScope.exit(() =>
      Effect.runForkWith(context)(
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("plugin background work failed", {
              pluginId,
              reason: errorText(Cause.squash(cause)),
            }),
          ),
        ),
      ),
    );
  };
  const reportFailure =
    input.onFailure ??
    ((error: unknown) =>
      fork(Effect.logWarning("plugin code failed", { pluginId, reason: errorText(error) })));

  const call = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
    if (activation.ended.signal.aborted) {
      return refused(
        new PluginApiCallError(pluginId, "PluginDeactivated", "This plugin activation has ended."),
      );
    }
    const result = pluginCodeScope.exit(() =>
      Effect.runPromiseExitWith(context)(
        effect.pipe(Effect.provideService(PluginHooks.PluginSendOrigin, pluginId)),
      ),
    );
    return forPlugin(
      result.then((exit) => {
        if (Exit.isSuccess(exit)) return exit.value;
        const error = Cause.squash(exit.cause);
        const code =
          Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
            ? error._tag
            : "PluginApiFailure";
        throw new PluginApiCallError(
          pluginId,
          code,
          error instanceof Error ? error.message : "The plugin API call failed.",
        );
      }),
    );
  };

  const iterate = <A, E>(stream: Stream.Stream<A, E>, signal?: AbortSignal): AsyncIterable<A> => {
    const cancel = signal ? AbortSignal.any([stopped, signal]) : stopped;
    const source = Stream.toAsyncIterableWith(stream, context);
    return {
      [Symbol.asyncIterator]() {
        const iterator = source[Symbol.asyncIterator]();
        const done = { done: true, value: undefined } as const;

        // A plugin can stop pulling between events. Closing the iterator releases its scope now.
        const close = () => {
          cancel.removeEventListener("abort", onAbort);
          return pluginCodeScope.exit(() => iterator.return?.() ?? Promise.resolve(done));
        };
        const onAbort = () => {
          void forPlugin(close());
        };
        if (!cancel.aborted) cancel.addEventListener("abort", onAbort, { once: true });

        return {
          async next() {
            if (cancel.aborted) return done;
            try {
              const result = await pluginCodeScope.exit(() => iterator.next());
              if (result.done) cancel.removeEventListener("abort", onAbort);
              return cancel.aborted ? done : result;
            } catch (error) {
              cancel.removeEventListener("abort", onAbort);
              throw error;
            }
          },
          return: close,
          async throw(error: unknown) {
            cancel.removeEventListener("abort", onAbort);
            const result = pluginCodeScope.exit(() => iterator.throw?.(error));
            if (result) return result;
            await close();
            throw error;
          },
        };
      },
    };
  };

  return {
    pluginId,
    activation,
    context,
    asPlugin: <A>(run: () => A) => pluginCodeScope.run({ pluginId, activation }, run),
    reportFailure,
    assertActive: () => {
      if (stopped.aborted) throw new Error("This plugin activation has ended.");
    },
    onStop,
    runOrSkip: <A>(run: PluginCallback<A>, deadline?: Duration.Duration) =>
      runPluginCode(input, run, { deadline }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (error._tag === "PluginCodeError") reportFailure(error);
            return undefined;
          }),
        ),
      ),
    addUntilStop: <E>(add: Effect.Effect<Effect.Effect<void>, E>, removed: Effect.Effect<void>) =>
      stopped.aborted
        ? refused(new Error("This plugin activation has ended."))
        : call(
            add.pipe(
              Effect.map((remove) => {
                onStop(() => fork(remove.pipe(Effect.andThen(removed))));
              }),
              stopOnAbort(activation),
            ),
          ),
    call,
    fork,
    iterate,
  };
};
