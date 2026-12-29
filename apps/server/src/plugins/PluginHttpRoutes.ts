// oxlint-disable-next-line effecttsgo/node-builtin-import -- Validate plugin headers with the same rules Node applies when writing the response.
import * as NodeHttp from "node:http";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { PluginId } from "@t3tools/contracts/plugins";
import type { PluginHttpRequest, PluginHttpResponse } from "@t3tools/plugin-sdk/server";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { API_MAX_BODY_BYTES, authenticateRawRouteWithScope } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import type { PluginCodeError, PluginCodeTimeoutError, PluginStoppedError } from "./api/facade.ts";

const ROUTE_PREFIX = "/api/plugins";
const MAX_PATH_CHARS = 1024;
const METHODS = ["GET", "POST", "PUT", "DELETE"] as const;
type PluginHttpMethod = (typeof METHODS)[number];
const WITHHELD_HEADERS = new Set(["authorization", "cookie", "dpop"]);

const FRAMING_HEADERS = new Set(["content-length", "transfer-encoding", "trailer"]);

const isMethod = Schema.is(Schema.Literals(METHODS));
// Plugins are untyped JavaScript, so their responses are checked before they reach the socket.
const decodePluginResponse = Schema.decodeUnknownSync(
  Schema.Struct({
    status: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 599 }))),
    headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    body: Schema.optional(Schema.Union([Schema.String, Schema.Uint8Array])),
  }),
);

class PluginHttpRouteInvalidError extends Schema.TaggedError<PluginHttpRouteInvalidError>()(
  "PluginHttpRouteInvalidError",
  { pluginId: PluginId },
) {
  override get message(): string {
    return `Routes need method GET, POST, PUT or DELETE and a path that starts with "/" and has no "?", "#" or spaces.`;
  }
}
export const isPluginHttpRouteInvalidError = Schema.is(PluginHttpRouteInvalidError);

class PluginHttpRouteNotFoundError extends Schema.TaggedError<PluginHttpRouteNotFoundError>()(
  "PluginHttpRouteNotFoundError",
  { pluginId: Schema.String },
) {
  override get message(): string {
    return `Plugin ${this.pluginId} has no route for this request.`;
  }
}

class PluginHttpHandlerError extends Schema.TaggedError<PluginHttpHandlerError>()(
  "PluginHttpHandlerError",
  { pluginId: Schema.String, reason: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Plugin ${this.pluginId} failed to handle the request.`;
  }
}

/** Fails with `PluginStoppedError`, answered with a 404, once the plugin turns off. */
type PluginHttpRouteHandler = (
  request: PluginHttpRequest,
) => Effect.Effect<
  PluginHttpResponse,
  PluginCodeError | PluginCodeTimeoutError | PluginStoppedError
>;

export class PluginHttpRoutes extends Context.Service<
  PluginHttpRoutes,
  {
    readonly register: (input: {
      readonly pluginId: PluginId;
      readonly method: PluginHttpMethod;
      readonly path: string;
      readonly handler: PluginHttpRouteHandler;
    }) => Effect.Effect<void, PluginHttpRouteInvalidError>;
    readonly unregisterPlugin: (pluginId: PluginId) => Effect.Effect<void>;
    /** Whether `handle` finds a route, so a request for none is refused before its body is read. */
    readonly hasRoute: (pluginId: string, method: string, path: string) => boolean;
    readonly handle: (input: {
      readonly pluginId: string;
      readonly request: PluginHttpRequest;
    }) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      PluginHttpRouteNotFoundError | PluginHttpHandlerError
    >;
  }
>()("t3/plugins/PluginHttpRoutes") {}

const isValidPath = (path: unknown) =>
  typeof path === "string" &&
  path.startsWith("/") &&
  path.length <= MAX_PATH_CHARS &&
  !/[?#\s]/.test(path);

const findRoute = (
  pluginRoutes: ReadonlyMap<string, PluginHttpRouteHandler> | undefined,
  method: string,
  path: string,
) => {
  if (pluginRoutes === undefined) return undefined;
  const exact = pluginRoutes.get(`${method} ${path}`);
  if (exact !== undefined) return exact;
  // Paths start with "/", so the walk ends at index 0 with the `/*` catch-all.
  for (let end = path.lastIndexOf("/"); end >= 0; end = path.lastIndexOf("/", end - 1)) {
    const prefixed = pluginRoutes.get(`${method} ${path.slice(0, end)}/*`);
    if (prefixed !== undefined) return prefixed;
    if (end === 0) break;
  }
  return undefined;
};

const make = () => {
  const routes = new Map<string, Map<string, PluginHttpRouteHandler>>();
  return PluginHttpRoutes.of({
    register: Effect.fn("PluginHttpRoutes.register")(function* ({
      pluginId,
      method,
      path,
      handler,
    }) {
      if (!isMethod(method) || !isValidPath(path)) {
        return yield* new PluginHttpRouteInvalidError({ pluginId });
      }
      const pluginRoutes = routes.get(pluginId) ?? new Map<string, PluginHttpRouteHandler>();
      routes.set(pluginId, pluginRoutes.set(`${method} ${path}`, handler));
    }),
    unregisterPlugin: Effect.fn("PluginHttpRoutes.unregisterPlugin")((pluginId) =>
      Effect.sync(() => {
        routes.delete(pluginId);
      }),
    ),
    hasRoute: (pluginId, method, path) =>
      findRoute(routes.get(pluginId), method, path) !== undefined,
    // The HTTP span already covers this handler. A failed inner span would record private plugin errors.
    handle: Effect.fnUntraced(function* ({ pluginId, request }) {
      const handler = findRoute(routes.get(pluginId), request.method, request.path);
      if (handler === undefined) {
        return yield* new PluginHttpRouteNotFoundError({ pluginId });
      }
      const response = yield* handler(request).pipe(
        Effect.mapError((error) =>
          error._tag === "PluginStoppedError"
            ? new PluginHttpRouteNotFoundError({ pluginId })
            : new PluginHttpHandlerError({ pluginId, reason: error._tag, cause: error }),
        ),
      );
      const {
        body,
        status = 200,
        headers,
      } = yield* Effect.try({
        try: () => {
          const decoded = decodePluginResponse(response);
          const headers = Object.entries(decoded.headers ?? {}).filter(
            ([name]) => !FRAMING_HEADERS.has(name.toLowerCase()),
          );
          for (const [name, value] of headers) {
            NodeHttp.validateHeaderName(name);
            NodeHttp.validateHeaderValue(name, value);
          }
          return { ...decoded, headers: Object.fromEntries(headers) };
        },
        catch: (cause) =>
          new PluginHttpHandlerError({
            pluginId,
            reason: "The handler returned an invalid response.",
            cause,
          }),
      });
      const options = { status, headers };
      return body === undefined
        ? HttpServerResponse.empty(options)
        : typeof body === "string"
          ? HttpServerResponse.text(body, options)
          : HttpServerResponse.uint8Array(body, options);
    }),
  });
};

export const layer = Layer.sync(PluginHttpRoutes, make);

const tooLarge = HttpServerResponse.text("The request body is over 1 MiB.", { status: 413 });

/** `/api/plugins/<pluginId>/<path>`, answered by the route the plugin registered. */
export const layerRoute = HttpRouter.add(
  "*",
  `${ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* authenticateRawRouteWithScope(
      request.method === "GET" ? AuthOrchestrationReadScope : AuthOrchestrationOperateScope,
    );
    const url = requestUrl(request);
    if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
    const rest = url.value.pathname.slice(`${ROUTE_PREFIX}/`.length);
    const slash = rest.indexOf("/");
    const pluginId = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? "/" : rest.slice(slash);
    const routes = yield* PluginHttpRoutes;
    if (!routes.hasRoute(pluginId, request.method, path)) {
      return yield* new PluginHttpRouteNotFoundError({ pluginId });
    }
    if (Number(request.headers["content-length"] ?? "0") > API_MAX_BODY_BYTES) return tooLarge;
    const body = yield* request.text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(body)) return tooLarge;
    return yield* routes.handle({
      pluginId,
      request: {
        method: request.method,
        path,
        query: Object.fromEntries(url.value.searchParams),
        headers: Object.fromEntries(
          Object.entries(request.headers).filter(([name]) => !WITHHELD_HEADERS.has(name)),
        ),
        body: body.value,
      },
    });
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      PluginHttpRouteNotFoundError: () =>
        Effect.succeed(HttpServerResponse.text("Not Found", { status: 404 })),
      PluginHttpHandlerError: (error) =>
        Effect.logWarning("plugin http handler failed", {
          pluginId: error.pluginId,
          reason: error.reason,
        }).pipe(Effect.as(HttpServerResponse.text(error.message, { status: 500 }))),
    }),
  ),
);
