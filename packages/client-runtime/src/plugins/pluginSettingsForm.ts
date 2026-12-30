import type { SecretReference } from "@t3tools/contracts/secretReference";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import {
  nextProviderConfigWithFieldValue,
  readProviderConfigString,
  type ProviderSettingsFieldModel,
} from "../providerSettingsForm.ts";

export type PluginSettingsFieldModel = Omit<ProviderSettingsFieldModel, "control"> &
  (
    | { readonly control: "text" | "password" | "switch" }
    | { readonly control: "number" }
    | { readonly control: "list" }
    | { readonly control: "select"; readonly jsonOptionValues: true }
  );

export type PluginSettingsForm =
  | { readonly kind: "none" }
  | { readonly kind: "fields"; readonly fields: ReadonlyArray<PluginSettingsFieldModel> }
  | { readonly kind: "json" };

const isRecord = (value: Schema.Json | undefined): value is Schema.JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOrUndefined = (value: unknown) => (typeof value === "string" ? value : undefined);
const numberOrUndefined = (value: unknown) => (typeof value === "number" ? value : undefined);
const isOption = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";
const isJson = Schema.is(Schema.Json);

const defaultPlaceholder = (value: unknown, resolve: M) =>
  isOption(value) ? resolve(msg`Default: ${{ value: String(value) }}`) : undefined;

function acceptsNumber(property: Schema.JsonObject) {
  const minimum = numberOrUndefined(property.minimum);
  const maximum = numberOrUndefined(property.maximum);
  return (text: string) => {
    const value = Number(text);
    return (
      text.trim() !== "" &&
      Number.isFinite(value) &&
      (property.type !== "integer" || Number.isInteger(value)) &&
      (minimum === undefined || value >= minimum) &&
      (maximum === undefined || value <= maximum)
    );
  };
}

function toField(
  key: string,
  property: Schema.Json,
  resolve: M,
): PluginSettingsFieldModel | undefined {
  if (!isRecord(property)) return undefined;
  const base = {
    key,
    label: stringOrUndefined(property.title) ?? key,
    description: stringOrUndefined(property.description),
    clearWhenEmpty: "omit" as const,
  };
  // Match PluginSettingsStore even when a secret also declares an enum.
  if (property.type === "string" && property.format === "t3-secret") {
    return { ...base, control: "password", secret: true, acceptsSecretReference: true };
  }
  if (Array.isArray(property.enum)) {
    const values = property.enum.filter(isOption);
    if (values.length === 0 || values.length !== property.enum.length) return undefined;
    const fallback = isOption(property.default) ? property.default : undefined;
    // The first option represents an unset field, with or without a schema default.
    const first =
      fallback !== undefined && values.includes(fallback)
        ? {
            value: JSON.stringify(fallback),
            label: resolve(msg`${{ value: String(fallback) }} (default)`),
          }
        : { value: "", label: resolve(msg("Not set")) };
    return {
      ...base,
      control: "select",
      jsonOptionValues: true,
      options: [
        first,
        ...values
          .filter((value) => value !== fallback)
          .map((value) => ({ value: JSON.stringify(value), label: String(value) })),
      ],
    };
  }
  switch (property.type) {
    case "string": {
      const maxLength = numberOrUndefined(property.maxLength);
      return {
        ...base,
        control: "text",
        placeholder: defaultPlaceholder(property.default, resolve),
        accepts: (text) => maxLength === undefined || text.length <= maxLength,
      };
    }
    case "number":
    case "integer":
      return {
        ...base,
        control: "number",
        placeholder: defaultPlaceholder(property.default, resolve),
        accepts: acceptsNumber(property),
      };
    case "boolean":
      return {
        ...base,
        control: "switch",
        defaultBooleanValue: typeof property.default === "boolean" ? property.default : false,
      };
    case "array": {
      const items = property.items;
      if (!isRecord(items) || items.type !== "string" || items.enum !== undefined) return undefined;
      const fallback = Array.isArray(property.default)
        ? property.default.filter((value) => typeof value === "string")
        : [];
      return {
        ...base,
        control: "list",
        placeholder:
          fallback.length === 0
            ? resolve(msg("One value per line"))
            : resolve(msg`One value per line. Default: ${{ values: fallback.join(", ") }}`),
      };
    }
    default:
      return undefined;
  }
}

export function pluginSettingsForm(
  schema: Schema.JsonObject | undefined,
  resolve: M = mSource,
): PluginSettingsForm {
  if (schema === undefined) return { kind: "none" };
  if (schema.type !== "object" || !isRecord(schema.properties)) return { kind: "json" };
  const fields: Array<PluginSettingsFieldModel> = [];
  for (const [key, property] of Object.entries(schema.properties)) {
    const field = toField(key, property, resolve);
    if (field === undefined) return { kind: "json" };
    fields.push(field);
  }
  return fields.length === 0 ? { kind: "none" } : { kind: "fields", fields };
}

type PluginConfig = Readonly<Record<string, unknown>>;

export function readPluginFieldText(
  config: PluginConfig | undefined,
  field: PluginSettingsFieldModel,
): string {
  const value = config?.[field.key];
  if (field.control === "select") {
    return isOption(value) ? JSON.stringify(value) : (field.options?.[0]?.value ?? "");
  }
  if (field.control === "number" && typeof value === "number") return String(value);
  if (field.control === "list" && Array.isArray(value)) {
    return value.filter((entry) => typeof entry === "string").join("\n");
  }
  return readProviderConfigString(config, field.key);
}

export function nextPluginConfigWithFieldValue(
  config: PluginConfig | undefined,
  field: PluginSettingsFieldModel,
  value: string | boolean | SecretReference,
): PluginConfig | undefined {
  if (field.control !== "number" && field.control !== "list" && field.control !== "select") {
    return nextProviderConfigWithFieldValue(config, field, value);
  }
  if (typeof value !== "string") return config;

  const next = { ...config };
  if (value.trim() === "" || (field.control === "select" && value === field.options?.[0]?.value)) {
    delete next[field.key];
  } else if (field.control === "number") {
    if (field.accepts?.(value) === false) return config;
    next[field.key] = Number(value);
  } else if (field.control === "list") {
    next[field.key] = value
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } else {
    if (!field.options?.some((option) => option.value === value)) return config;
    next[field.key] = JSON.parse(value);
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function pluginSettingsPatch(
  previous: PluginConfig,
  next: PluginConfig | undefined,
): Schema.JsonObject {
  const after = next ?? {};
  const patch: Record<string, Schema.Json> = {};
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(after, key)) patch[key] = null;
  }
  for (const [key, value] of Object.entries(after)) {
    if (isJson(value) && !Equal.equals(previous[key], value)) patch[key] = value;
  }
  return patch;
}
