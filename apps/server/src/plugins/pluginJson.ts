import * as Schema from "effect/Schema";

export const isJson = Schema.is(Schema.Json);
export const isJsonObject = Schema.is(Schema.JsonObject);
export const asJsonObject = (value: unknown): Schema.JsonObject =>
  isJsonObject(value) ? value : {};
