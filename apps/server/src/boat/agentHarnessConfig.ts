import type { BoatAgentFileLeft } from "@t3tools/contracts/boat";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { hasSecret } from "./agentFileSecrets.ts";

type Left = Pick<BoatAgentFileLeft, "kind" | "name" | "reason">;
type Fields = Readonly<Record<string, unknown>>;

const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const readJson = (text: string): Fields | undefined => Option.getOrUndefined(decodeJson(text));
const readToml = (text: string): Fields | undefined => {
  try {
    return parseToml(text);
  } catch {
    return undefined;
  }
};

/** Undefined for a file that cannot be read, so that the report can say so. */
type LeftInFile = ReadonlyArray<Left> | undefined;

const namesIn = (value: unknown) => (Predicate.isObject(value) ? Object.keys(value) : []);
const left = (
  kind: Left["kind"],
  names: ReadonlyArray<string>,
  reason: Left["reason"] = "not-supported",
) => names.map((name): Left => ({ kind, name, reason }));

const CREDENTIAL_HELPERS: ReadonlySet<string> = new Set([
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "otelHeadersHelper",
  "proxyAuthHelper",
]);

const leftClaudeSetting = ([key, value]: readonly [string, unknown]): ReadonlyArray<Left> => {
  switch (key) {
    case "$schema":
      return [];
    case "env":
      return left("environment-variable", namesIn(value), "environment-value");
    case "hooks":
      return left("hook", namesIn(value));
    case "permissions":
      return left("permission", [key]);
    case "enabledPlugins":
    case "extraKnownMarketplaces":
      return left("plugin", namesIn(value));
    case "statusLine":
    case "subagentStatusLine":
      return left("status-line", [key]);
    default:
      return left(CREDENTIAL_HELPERS.has(key) ? "credential-helper" : "setting", [key]);
  }
};

/** What a settings file of Claude Code holds, by name, if none of it travels. */
export const leftInClaudeSettings = (text: string): LeftInFile => {
  const fields = readJson(text);
  return fields && Object.entries(fields).flatMap(leftClaudeSetting);
};

/** The lists of rules that take something away from Claude, in every permission mode. */
const CLAUDE_GUARDS: ReadonlySet<string> = new Set(["deny", "ask"]);
/** The other settings that travel. A decoder drops what it does not know in an object. */
const CLAUDE_SETTINGS = new Map<string, (value: unknown) => Option.Option<unknown>>([
  ["outputStyle", Schema.decodeUnknownOption(Schema.String)],
  ["language", Schema.decodeUnknownOption(Schema.String)],
  [
    "attribution",
    Schema.decodeUnknownOption(
      Schema.Union([
        Schema.Literal(false),
        Schema.Struct({
          commit: Schema.optionalKey(Schema.String),
          pr: Schema.optionalKey(Schema.String),
          sessionUrl: Schema.optionalKey(Schema.Boolean),
        }),
      ]),
    ),
  ],
  ["includeCoAuthoredBy", Schema.decodeUnknownOption(Schema.Boolean)],
  ["autoCompactWindow", Schema.decodeUnknownOption(Schema.Number)],
  ["autoMemoryEnabled", Schema.decodeUnknownOption(Schema.Boolean)],
  ["switchModelsOnFlag", Schema.decodeUnknownOption(Schema.Boolean)],
]);
const decodeRule = Schema.decodeUnknownOption(Schema.String);

const textsIn = (value: unknown) =>
  (Predicate.isObject(value) ? Object.values(value) : [value]).filter(Predicate.isString);

/**
 * A new `settings.json` with only the settings above, and the names of those. A rule that cannot go
 * along is in `left` with its place in the list, because its text can be the secret.
 */
export function claudeSettings(
  text: string,
): (Definition & { readonly names: ReadonlyArray<string> }) | undefined {
  const fields = readJson(text);
  if (fields === undefined) return undefined;
  const settings: Record<string, unknown> = {};
  const permissions: Record<string, unknown> = {};
  const names: Array<string> = [];
  const dropped: Array<Left> = [];
  const accept = (kind: Left["kind"], name: string, value: Option.Option<unknown>) => {
    if (Option.isSome(value) && !textsIn(value.value).some(hasSecret)) return [value.value];
    dropped.push(
      ...left(kind, [name], Option.isNone(value) ? "invalid-value" : "looks-like-secret"),
    );
    return [];
  };
  for (const [key, value] of Object.entries(fields)) {
    const decode = CLAUDE_SETTINGS.get(key);
    if (decode !== undefined) {
      for (const accepted of accept("setting", key, decode(value))) {
        settings[key] = accepted;
        names.push(key);
      }
    } else if (key !== "permissions") {
      dropped.push(...leftClaudeSetting([key, value]));
    } else if (!Predicate.isObject(value)) {
      dropped.push(...left("permission", [key], "invalid-value"));
    } else {
      for (const [list, rules] of Object.entries(value)) {
        const name = `${key}.${list}`;
        if (!CLAUDE_GUARDS.has(list)) dropped.push(...left("permission", [name]));
        else if (!Array.isArray(rules))
          dropped.push(...left("permission", [name], "invalid-value"));
        else {
          const accepted = rules.flatMap((rule: unknown, at) =>
            accept("permission", `${name}[${at}]`, decodeRule(rule)),
          );
          if (accepted.length === 0) continue;
          permissions[list] = accepted;
          settings[key] = permissions;
          names.push(name);
        }
      }
    }
  }
  return { text: `${JSON.stringify(settings, null, 2)}\n`, left: dropped, names };
}

/**
 * The MCP servers in Claude Code's `.claude.json`, also those of a single project, which is where
 * `claude mcp add` puts them. The rest of that file is Claude's own state.
 */
export const leftInClaudeState = (text: string): LeftInFile => {
  const fields = readJson(text);
  if (fields === undefined) return undefined;
  const projects = Predicate.isObject(fields.projects) ? Object.values(fields.projects) : [];
  const names = [fields, ...projects].flatMap((holder) =>
    Predicate.isObject(holder) && "mcpServers" in holder ? namesIn(holder.mcpServers) : [],
  );
  return left("mcp-server", [...new Set(names)], "not-in-t3");
};

/** What Codex's `config.toml` holds, by name. None of it travels. */
export const leftInCodexConfig = (text: string): LeftInFile => {
  const fields = readToml(text);
  return (
    fields &&
    Object.entries(fields).flatMap(([key, value]) => {
      switch (key) {
        case "mcp_servers":
          return left("mcp-server", namesIn(value), "not-in-t3");
        case "hooks":
          return left("hook", namesIn(value));
        case "plugins":
        case "marketplaces":
          return left("plugin", namesIn(value));
        case "notify":
          return left("notification", [key]);
        case "shell_environment_policy":
          return left("environment-variable", [key], "environment-value");
        default:
          return left("setting", [key]);
      }
    })
  );
};

/** What Codex's `hooks.json` holds, by name. */
export const leftInCodexHooks = (text: string): LeftInFile => {
  const fields = readJson(text);
  return fields && left("hook", namesIn(fields.hooks));
};

const SUBAGENT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "tools",
  "disallowedTools",
  "model",
  "permissionMode",
  "maxTurns",
  "skills",
  "memory",
  "background",
  "effort",
  "isolation",
  "color",
  "initialPrompt",
]);
const CODEX_AGENT_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "developer_instructions",
  "nickname_candidates",
  "model",
  "model_reasoning_effort",
  "model_reasoning_summary",
  "model_verbosity",
  "sandbox_mode",
  "web_search",
]);

const leftKey = (key: string): ReadonlyArray<Left> => {
  if (key === "mcpServers" || key === "mcp_servers") return left("mcp-server", [key]);
  return left(key === "hooks" ? "hook" : "setting", [key]);
};

interface Definition {
  readonly text: string;
  readonly left: ReadonlyArray<Left>;
}

/**
 * A Claude subagent with only the settings above. Its MCP servers and hooks can hold keys. Lines are
 * kept as they are, because nothing here writes YAML. Undefined when the settings have no clear end.
 */
export function claudeSubagent(text: string): Definition | undefined {
  const [whole, start, fields, end] =
    /^(﻿?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text) ?? [];
  if (whole === undefined || fields === undefined) {
    return /^\s*---/.test(text) ? undefined : { text, left: [] };
  }
  const dropped: Array<Left> = [];
  let isKept = false;
  const kept = fields.split("\n").filter((line) => {
    const key = /^["']?([^\s"'#{[-][^\s"':]*)["']?\s*:/.exec(line)?.[1];
    if (key !== undefined) {
      isKept = SUBAGENT_KEYS.has(key);
      if (!isKept) dropped.push(...leftKey(key));
    } else if (/^[?:{]/.test(line)) {
      // Another way to write a key.
      isKept = false;
    }
    return isKept;
  });
  return { text: start + kept.join("\n") + end + text.slice(whole.length), left: dropped };
}

/** A Codex subagent with only the settings above, or undefined when it cannot be read. */
export function codexSubagent(text: string): Definition | undefined {
  const fields = readToml(text);
  if (fields === undefined) return undefined;
  const entries = Object.entries(fields);
  return {
    text: stringifyToml(Object.fromEntries(entries.filter(([key]) => CODEX_AGENT_KEYS.has(key)))),
    left: entries.flatMap(([key]) => (CODEX_AGENT_KEYS.has(key) ? [] : leftKey(key))),
  };
}
