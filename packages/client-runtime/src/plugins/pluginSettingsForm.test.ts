import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { describe, expect, it } from "vite-plus/test";

import {
  nextPluginConfigWithFieldValue,
  pluginSettingsForm,
  pluginSettingsPatch,
  readPluginFieldText,
} from "./pluginSettingsForm.ts";

const SCHEMA = {
  type: "object",
  properties: {
    token: { type: "string", format: "t3-secret", enum: ["a"] },
    mode: { type: "string", enum: ["fast", "slow"], default: "slow" },
    level: { enum: [1, "1", 2] },
    retries: { type: "integer", minimum: 0, maximum: 5, default: 2 },
    delay: { type: "number", minimum: 0 },
    hosts: { type: "array", items: { type: "string" } },
    verbose: { type: "boolean", default: true },
    name: { type: "string", title: "Name", maxLength: 3 },
  },
};

const settingsFields = () => {
  const form = pluginSettingsForm(SCHEMA);
  if (form.kind !== "fields") throw new Error(`expected fields, got ${form.kind}`);
  return new Map(form.fields.map((field) => [field.key, field]));
};

describe("pluginSettingsForm", () => {
  it("maps each property onto a field, a secret before its enum", () => {
    const fields = settingsFields();
    expect(
      [...fields.values()].map(({ key, control, label, secret, acceptsSecretReference }) => [
        key,
        control,
        label,
        secret === true,
        acceptsSecretReference === true,
      ]),
    ).toEqual([
      ["token", "password", "token", true, true],
      ["mode", "select", "mode", false, false],
      ["level", "select", "level", false, false],
      ["retries", "number", "retries", false, false],
      ["delay", "number", "delay", false, false],
      ["hosts", "list", "hosts", false, false],
      ["verbose", "switch", "verbose", false, false],
      ["name", "text", "Name", false, false],
    ]);
    expect(fields.get("mode")?.options?.map((option) => option.value)).toEqual([
      '"slow"',
      '"fast"',
    ]);
    expect(fields.get("verbose")?.defaultBooleanValue).toBe(true);
  });

  it("falls back to JSON for a schema the rows cannot draw", () => {
    expect(pluginSettingsForm(undefined).kind).toBe("none");
    expect(pluginSettingsForm({ type: "object", properties: {} }).kind).toBe("none");
    expect(pluginSettingsForm({ type: "array" }).kind).toBe("json");
    expect(
      pluginSettingsForm({ type: "object", properties: { nested: { type: "object" } } }).kind,
    ).toBe("json");
  });

  it("round-trips numeric and string options with the same label", () => {
    const level = settingsFields().get("level")!;
    expect(readPluginFieldText({ level: 1 }, level)).toBe("1");
    expect(readPluginFieldText({ level: "1" }, level)).toBe('"1"');
    expect(nextPluginConfigWithFieldValue({}, level, "1")).toEqual({ level: 1 });
    expect(nextPluginConfigWithFieldValue({}, level, '"1"')).toEqual({ level: "1" });
    expect(nextPluginConfigWithFieldValue({ level: 2 }, level, "")).toBeUndefined();
  });

  it("converts numbers and lists while preserving the saved value on invalid input", () => {
    const fields = settingsFields();
    const retries = fields.get("retries")!;
    const delay = fields.get("delay")!;
    const hosts = fields.get("hosts")!;
    expect(readPluginFieldText({ retries: 0 }, retries)).toBe("0");
    expect(readPluginFieldText({ hosts: ["a", "b"] }, hosts)).toBe("a\nb");
    expect(nextPluginConfigWithFieldValue({}, retries, "3")).toEqual({ retries: 3 });
    expect(nextPluginConfigWithFieldValue({}, delay, "1.5")).toEqual({ delay: 1.5 });
    expect(nextPluginConfigWithFieldValue({ delay: 1 }, delay, "Infinity")).toEqual({ delay: 1 });
    expect(nextPluginConfigWithFieldValue({ retries: 1 }, retries, "9")).toEqual({ retries: 1 });
    expect(nextPluginConfigWithFieldValue({ retries: 1 }, retries, "1.5")).toEqual({
      retries: 1,
    });
    expect(nextPluginConfigWithFieldValue({}, hosts, " a \n\nb ")).toEqual({
      hosts: ["a", "b"],
    });
  });

  it("removes overrides when a select or switch returns to its default or a field clears", () => {
    const fields = settingsFields();
    const mode = fields.get("mode")!;
    const fallback = readPluginFieldText({}, mode);
    expect(fallback).toBe('"slow"');
    const saved = { mode: "fast", verbose: false, retries: 1, token: "••••••" };
    const selected = nextPluginConfigWithFieldValue(saved, mode, fallback);
    const toggled = nextPluginConfigWithFieldValue(selected, fields.get("verbose")!, true);
    const cleared = nextPluginConfigWithFieldValue(toggled, fields.get("retries")!, " ");
    expect(pluginSettingsPatch(saved, cleared)).toEqual({
      mode: null,
      verbose: null,
      retries: null,
    });
  });

  it("keeps a secret reference as the field's value", () => {
    const token = settingsFields().get("token")!;
    const reference = {
      provider: SecretProviderId.make("op"),
      reference: "vault/item/field",
    };
    const saved = { token: "••••••" };
    const next = nextPluginConfigWithFieldValue(saved, token, reference);
    expect(pluginSettingsPatch(saved, next)).toEqual({ token: reference });
  });
});

describe("pluginSettingsPatch", () => {
  const saved = { token: "••••••", mode: "fast", hosts: ["a"] };

  it("sends only the changed keys, never the redaction marker", () => {
    expect(pluginSettingsPatch(saved, { ...saved, mode: "slow" })).toEqual({ mode: "slow" });
    expect(pluginSettingsPatch(saved, { ...saved, hosts: ["a"] })).toEqual({});
  });

  it("sends null for each removed key, so a reset goes back to the default", () => {
    expect(pluginSettingsPatch(saved, { token: "••••••", hosts: ["a"] })).toEqual({
      mode: null,
    });
    expect(pluginSettingsPatch(saved, undefined)).toEqual({ token: null, mode: null, hosts: null });
  });
});
