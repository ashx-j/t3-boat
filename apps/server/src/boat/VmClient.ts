import * as NodeWS from "@effect/platform-node/NodeWS";
import { BoatThreadSendFailure } from "@t3tools/contracts/boat";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import type { SettingsHandOver } from "./AgentFiles.ts";
import type { BoatVmSession } from "./BoatThreadVms.ts";

export const CALL_TIMEOUT = "30 seconds";

/** Has no cause, because the errors of these calls can hold the sign-in or an upload address. */
export class ThreadDeliveryError extends Schema.TaggedError<ThreadDeliveryError>()(
  "ThreadDeliveryError",
  {
    failure: BoatThreadSendFailure,
    /** For a `refused` that can end without the user, so the delivery tries again. */
    canPass: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return `The cloud VM did not take the message (${this.failure.reason}).`;
  }
}

/** Says what broke and no more, because the error itself can hold the sign-in. */
export const noAnswer = Effect.fnUntraced(function* (error: unknown) {
  const names: Array<string> = [];
  let current = error;
  while (Predicate.isObject(current) && names.length < 4) {
    names.push(
      Predicate.hasProperty(current, "_tag") ? String(current._tag) : current.constructor.name,
    );
    current = Predicate.hasProperty(current, "reason") ? current.reason : undefined;
  }
  yield* Effect.logWarning("A call to a cloud VM got no answer", { error: names.join(" > ") });
  return yield* new ThreadDeliveryError({ failure: { reason: "no-answer" } });
});
/** Connects once. A lost connection fails every call on it, and the caller starts over. */
const layerVmProtocol = ({ address, token }: Pick<BoatVmSession, "address" | "token">) => {
  const url = new URL("/ws", address);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  return RpcClient.layerProtocolSocket({
    retryPolicy: Schedule.recurs(0),
    pingTimeout: "15 seconds",
  }).pipe(
    Layer.provide(
      Socket.layerWebSocket(url.toString(), {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
};

export const connect = Effect.fnUntraced(function* (
  session: Pick<BoatVmSession, "address" | "token">,
) {
  const context = yield* Layer.build(layerVmProtocol(session));
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(context));
});
export type VmClient = Effect.Success<ReturnType<typeof connect>>;

/** Changes the settings of the VM's T3 Code. False when the VM refused or could not note them. */
export const handOverSettings = Effect.fn("VmClient.handOverSettings")(function* (
  client: VmClient,
  sandboxId: string,
  settings: SettingsHandOver,
) {
  const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
    Effect.timeout(CALL_TIMEOUT),
    Effect.catch(noAnswer),
  );
  return yield* Effect.gen(function* () {
    const { patch, finish } = yield* settings.begin(sandboxId, config);
    yield* client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(
      Effect.timeout(CALL_TIMEOUT),
      Effect.catchTags({ RpcClientError: noAnswer, TimeoutError: noAnswer }),
    );
    yield* finish;
    return true;
  }).pipe(
    Effect.catchIf(
      (error) => error._tag !== "ThreadDeliveryError",
      ({ _tag }) =>
        Effect.logWarning("A cloud VM did not take the user's settings", { error: _tag }).pipe(
          Effect.as(false),
        ),
    ),
  );
});
