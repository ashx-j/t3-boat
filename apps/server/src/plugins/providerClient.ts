import { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderDriverMetadata } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";

import { isJson } from "./pluginJson.ts";

type ProviderClient = NonNullable<ProviderDriverMetadata["client"]>;

export class InvalidProviderClientError extends Schema.TaggedError<InvalidProviderClientError>()(
  "InvalidProviderClientError",
  { reason: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const fitsIconField = Schema.is(ServerProvider.fields.iconUrl);
const isIconUrl = (value: unknown): value is string =>
  typeof value === "string" &&
  fitsIconField(value) &&
  value.trim() === value &&
  ((value.startsWith("https://") && URL.canParse(value)) ||
    /^data:image\/[\w.+-]+(?:;[^,]*)?,.+$/s.test(value));

const isSettingsSchema = (value: unknown): value is Schema.JsonObject =>
  Predicate.isObject(value) && isJson(value);

const hasSecretField = (value: Schema.Json): boolean =>
  typeof value === "object" &&
  value !== null &&
  (("format" in value && value.format === "t3-secret") ||
    Object.values(value).some(hasSecretField));

export const checkProviderClient = Effect.fn("PluginProvider.checkClient")(function* (
  client: unknown = {},
): Effect.fn.Return<ProviderClient, InvalidProviderClientError> {
  if (!Predicate.isObject(client)) {
    return yield* new InvalidProviderClientError({ reason: "client must be an object." });
  }
  const reason = "client.settingsSchema must be a JSON Schema object.";
  const settingsSchema = yield* Effect.try({
    try: () => structuredClone(client.settingsSchema),
    catch: (cause) => new InvalidProviderClientError({ reason, cause }),
  });
  if (settingsSchema !== undefined && !isSettingsSchema(settingsSchema)) {
    return yield* new InvalidProviderClientError({ reason });
  }
  // Every connected client receives the instance config saved by this form.
  if (settingsSchema !== undefined && hasSecretField(settingsSchema)) {
    return yield* new InvalidProviderClientError({
      reason:
        "client.settingsSchema cannot have t3-secret fields. Use instance environment variables for secrets.",
    });
  }
  const { iconUrl } = client;
  if (iconUrl !== undefined && !isIconUrl(iconUrl)) {
    return yield* new InvalidProviderClientError({
      reason: "client.iconUrl must be an https or data:image URL of at most 2,048 characters.",
    });
  }
  return {
    ...(settingsSchema === undefined ? {} : { settingsSchema }),
    ...(iconUrl === undefined ? {} : { iconUrl }),
  };
});

export function withProviderClient<S extends ServerProvider>(
  snapshot: S,
  client: ProviderDriverMetadata["client"],
): S {
  if (!client) return snapshot;
  const next: Types.Mutable<S> = { ...snapshot };
  // Only the registered schema passed the secret check. A probe may supply its own icon.
  if (client.settingsSchema === undefined) delete next.settingsSchema;
  else next.settingsSchema = client.settingsSchema;
  if (!isIconUrl(snapshot.iconUrl)) {
    if (client.iconUrl === undefined) delete next.iconUrl;
    else next.iconUrl = client.iconUrl;
  }
  return next;
}
