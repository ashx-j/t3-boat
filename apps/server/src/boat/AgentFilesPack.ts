import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import {
  BOAT_AGENT_FILE_MAX_PATHS,
  type BoatAgentFile,
  type BoatAgentFileLeft,
  type BoatAgentFiles,
} from "@t3tools/contracts/boat";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import { hasSecret, isLocalDataName, isSecretFileName } from "./agentFileSecrets.ts";
import {
  claudeSubagent,
  codexSubagent,
  leftInClaudeSettings,
  leftInClaudeState,
  leftInCodexConfig,
  leftInCodexHooks,
} from "./agentHarnessConfig.ts";

/** Raise it when the same files would be written differently, so that every VM gets them again. */
const FORMAT = 1;
/** Boat takes 5 MB of standard input. The paths can get longer when they are fitted to the VM. */
const MAX_ENCODED_BYTES = 4_500_000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_SKILL_BYTES = 10_000_000;
const MAX_SKILL_FILES = 2_000;
const MAX_FOLDER_DEPTH = 10;
/** How deep a `SKILL.md` can be in a folder that groups skills. */
const MAX_SKILL_DEPTH = 3;
/** Claude follows an import of an import up to this far. */
const MAX_IMPORT_HOPS = 4;
const IMPORT_EXTENSIONS = [".md", ".mdx", ".mdc", ".markdown", ".txt"];

/** Of a folder such as `commands`. A link in it can lead to a folder of something else. */
const MAX_FOLDER_FILES = 300;
const INSTALLED_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
]);

/** A folder with one of these is an agent's home, or a copy of one. */
const AGENT_HOME_FILES = [".credentials.json", ".claude.json", "auth.json", "history.jsonl"];

/** Folders of the user's own files in each agent's home. Everything else there is the agent's. */
const CLAUDE_FOLDERS = ["rules", "skills", "agents", "commands", "output-styles", "workflows"];
const CODEX_FOLDERS = ["skills", "agents", "prompts"];

export interface AgentHomes {
  readonly home: string;
  /** Claude Code's folder, which is `~/.claude` on a VM. */
  readonly claude: string;
  /** Codex's folder, which is `~/.codex` on a VM. */
  readonly codex: string;
}

interface AgentFile {
  /** From the home folder of the VM, with `/` between its parts. */
  readonly path: string;
  readonly executable: boolean;
  readonly content: Uint8Array;
}

export interface AgentFilesPack {
  readonly files: ReadonlyArray<AgentFile>;
  /** The same for the same files on every machine. */
  readonly hash: string;
  readonly report: BoatAgentFiles;
}

type Agent = BoatAgentFile["agent"];
type Kind = BoatAgentFile["kind"];
type LeftReason = BoatAgentFileLeft["reason"];

interface Unit {
  readonly agent: Agent;
  readonly kind: Kind;
  readonly name: string;
  readonly files: ReadonlyArray<AgentFile>;
  readonly details?: Pick<BoatAgentFile, "linksTo" | "paths">;
}

const sizeOf = (files: ReadonlyArray<AgentFile>) =>
  files.reduce((sum, { content }) => sum + content.byteLength, 0);

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Undefined for a file that is not text. */
const textOf = (content: Uint8Array) => {
  if (content.includes(0)) return undefined;
  try {
    return utf8.decode(content);
  } catch {
    return undefined;
  }
};
const latin1 = new TextDecoder("latin1");
const encoder = new TextEncoder();

/** The paths after `@` in Claude's instructions, outside of code. */
function importsIn(text: string): ReadonlyArray<string> {
  const prose = text.replaceAll(/^(```|~~~)[\s\S]*?^\1/gm, "").replaceAll(/`[^`\n]*`/g, "");
  return Array.from(prose.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g), ([, target = ""]) =>
    target.replaceAll("\\ ", " ").replace(/#.*$/, ""),
  );
}

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces a folder on a Windows drive. A text has it with either separator, with a doubled `\` inside
 * of quotes, or as `/c/Users`, which Git Bash uses. The rest of the path gets the VM's separator.
 */
function fitWindowsFolder(folder: string, onVm: string) {
  const [drive = "", ...names] = folder.split(/[\\/]+/).filter((name) => name !== "");
  const paths = new RegExp(
    String.raw`(?<![\w.~})-])(?:${drive}|/${drive.charAt(0)})(\\\\|\\|/)` +
      names.map(escapeRegExp).join(String.raw`(?:\1|/)`) +
      String.raw`(?![\w-]|\.\w)((?:(?:\1|/)[^\s\\/"'<>|\x60]*)*)`,
    "gi",
  );
  return (text: string) =>
    text.replaceAll(
      paths,
      (_path, _separator, rest: string) => onVm + rest.replaceAll(/\\+/g, "/"),
    );
}

/** Replaces the folders of this machine in a text by the ones of a VM with this home folder. */
export function toVmPaths({ home, claude, codex }: AgentHomes, vmHome: string) {
  const folders = [
    [claude, `${vmHome}/.claude`],
    [codex, `${vmHome}/.codex`],
    [home, vmHome],
  ] as const;
  if (/^[a-z]:[\\/]/i.test(home)) {
    const fits = folders
      .filter(([from]) => /^[a-z]:[\\/]+[^\\/]/i.test(from))
      .toSorted(([left], [right]) => right.length - left.length)
      .map(([from, onVm]) => fitWindowsFolder(from, onVm));
    return (text: string) => fits.reduce((fitted, fit) => fit(fitted), text);
  }
  // The first one that fits wins, and an agent's folder can be in the home folder.
  const pattern = folders
    .map(([from]) => from)
    .filter((from) => /[\\/][^\\/]/.test(from))
    .toSorted((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join("|");
  if (pattern === "") return (text: string) => text;
  const paths = new RegExp(`(?<![\\w.~})-])(?:${pattern})(?![\\w-]|\\.\\w)`, "g");
  const replacements = new Map<string, string>(folders.toReversed());
  return (text: string) => text.replaceAll(paths, (from) => replacements.get(from) ?? from);
}

const gzip = NodeUtil.promisify(NodeZlib.gzip);

const toJson = (files: ReadonlyArray<AgentFile>, hash: string, fitText: (text: string) => string) =>
  JSON.stringify({
    hash,
    files: files.map(({ path, executable, content }) => {
      const text = textOf(content);
      return text === undefined
        ? { path, executable, base64: Buffer.from(content).toString("base64") }
        : { path, executable, text: fitText(text) };
    }),
  });

/** The standard input of `applyAgentFiles.raw.mjs`. Compresses it outside of the event loop. */
export const encodeAgentFiles = Effect.fn("AgentFiles.encode")(function* (
  { files, hash }: Pick<AgentFilesPack, "files" | "hash">,
  fitText: (text: string) => string = (text) => text,
) {
  const compressed = yield* Effect.promise(() => gzip(toJson(files, hash, fitText)));
  return compressed.toString("base64");
});

/**
 * Reads the user's own files out of the agents' folders. Takes only what is listed here by name, so
 * a sign-in, a session or a file that a later version of an agent adds never gets in.
 */
export const packAgentFiles = Effect.fn("AgentFiles.pack")(function* (homes: AgentHomes) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const units: Array<Unit> = [];
  const leftBehind: Array<BoatAgentFileLeft> = [];
  const leave = (agent: Agent, kind: Kind, name: string, reason: LeftReason) =>
    void leftBehind.push({ agent, kind, name, reason });

  const realPath = (file: string) => fs.realPath(file).pipe(Effect.option);
  const orItself = (file: string) => fs.realPath(file).pipe(Effect.orElseSucceed(() => file));
  const isWithin = (folder: string, file: string) => {
    const relative = path.relative(folder, file);
    return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
  };

  const agentsSkills = path.join(homes.home, ".agents", "skills");
  const realHome = yield* orItself(homes.home);
  const agentFolders = [
    { root: yield* orItself(homes.claude), folders: CLAUDE_FOLDERS },
    { root: yield* orItself(homes.codex), folders: CODEX_FOLDERS },
  ];
  const skillFolders = yield* Effect.forEach(
    [path.join(homes.claude, "skills"), path.join(homes.codex, "skills"), agentsSkills],
    orItself,
  );

  /** Whether a real path is among an agent's own files. A link or an import can lead there. */
  const isAgentData = (file: string) =>
    agentFolders.some(({ root, folders }) => {
      if (!isWithin(root, file)) return false;
      const [first = "", ...rest] = path.relative(root, file).split(path.sep);
      return rest.length === 0 && first.endsWith(".md") ? false : !folders.includes(first);
    });

  /** Whether a link's target is, or is in, something that is a secret by its name. */
  const isSecretPlace = (file: string) =>
    (isWithin(realHome, file) ? path.relative(realHome, file) : file)
      .split(path.sep)
      .some(isSecretFileName);

  /** Where a file of this machine goes on a VM, or null for one outside of the home folder. */
  const toVm = (file: string) => {
    for (const [folder, onVm] of [
      [homes.claude, ".claude/"],
      [homes.codex, ".codex/"],
      [homes.home, ""],
    ] as const) {
      if (isWithin(folder, file)) {
        return onVm + path.relative(folder, file).split(path.sep).join("/");
      }
    }
    return null;
  };

  /** `target` is the real path that was checked. A link that leads elsewhere by now is not read. */
  const readFile = Effect.fnUntraced(
    function* (file: string, target: string) {
      const { mode, size, type } = yield* fs.stat(target);
      if (type !== "File") return "unsupported-file" as const;
      if (isSecretFileName(path.basename(file)) || isSecretFileName(path.basename(target))) {
        return "looks-like-secret" as const;
      }
      if (Number(size) > MAX_FILE_BYTES) return "too-large" as const;
      const content = yield* fs.readFile(target);
      if ((yield* fs.realPath(file)) !== target) return "unreadable" as const;
      if (hasSecret(latin1.decode(content))) return "looks-like-secret" as const;
      // Windows has no mode for it, so a script counts by its first line.
      const isScript = content[0] === 0x23 && content[1] === 0x21;
      return { content, executable: isScript || (mode & 0o111) !== 0 };
    },
    Effect.orElseSucceed(() => "unreadable" as const),
  );

  interface Found {
    readonly file: string;
    readonly target: string;
    /** From the folder that was looked through, with `/` between its parts. */
    readonly name: string;
  }
  /**
   * Every file below a folder, in order, without what is hidden, an agent's own or a secret by its
   * name. Follows a link only when `follows` allows its target, and in a linked folder only links that
   * stay in it.
   */
  const filesIn = Effect.fn("AgentFiles.filesIn")(function* (
    root: string,
    options: {
      readonly follows: (target: string) => boolean;
      readonly leaves: (name: string, reason: LeftReason) => void;
      readonly limit: number;
      /** The real path of the folder when it is itself a linked one. */
      readonly linkedFolder?: string;
    },
  ) {
    const found: Array<Found> = [];
    const checkName = (entry: string): LeftReason | null => {
      if (INSTALLED_NAMES.has(entry)) return "installed-packages";
      if (isSecretFileName(entry)) return "looks-like-secret";
      if (entry.startsWith(".")) return "hidden";
      return isLocalDataName(entry) ? "local-data" : null;
    };
    // Within the span of the whole folder.
    const visit = Effect.fnUntraced(
      function* (
        folder: string,
        prefix: string,
        parents: ReadonlyArray<string>,
        linkedFolder: string | undefined,
      ): Effect.fn.Return<void, PlatformError.PlatformError> {
        const real = yield* fs.realPath(folder);
        if (parents.includes(real)) return;
        if (parents.length > MAX_FOLDER_DEPTH)
          return options.leaves(prefix.slice(0, -1), "too-large");
        const entries = yield* fs.readDirectory(real);
        if (prefix !== "" && AGENT_HOME_FILES.some((name) => entries.includes(name))) {
          return options.leaves(prefix.slice(0, -1), "agent-data");
        }
        for (const entry of entries.toSorted()) {
          if (found.length > options.limit) return;
          const name = prefix + entry;
          const file = path.join(folder, entry);
          const badName = checkName(entry);
          if (badName !== null) {
            options.leaves(name, badName);
            continue;
          }
          const resolved = yield* realPath(file);
          if (Option.isNone(resolved)) {
            options.leaves(name, "unreadable");
            continue;
          }
          const target = resolved.value;
          if (isAgentData(target)) {
            options.leaves(name, "agent-data");
            continue;
          }
          const isLink = target !== path.join(real, entry);
          const isAllowed =
            linkedFolder === undefined ? options.follows(target) : isWithin(linkedFolder, target);
          if (isLink && !isAllowed) {
            options.leaves(name, "link-leaves-folder");
            continue;
          }
          if (isLink && isSecretPlace(target)) {
            options.leaves(name, "looks-like-secret");
            continue;
          }
          const { type } = yield* fs.stat(target);
          if (type !== "Directory") {
            found.push({ file, target, name });
          } else {
            const linkedFrom = linkedFolder ?? (isLink ? target : undefined);
            yield* visit(file, `${name}/`, [...parents, real], linkedFrom);
          }
        }
      },
      (effect, _folder, prefix) =>
        effect.pipe(
          Effect.catch(() =>
            Effect.sync(() => options.leaves(prefix.slice(0, -1) || ".", "unreadable")),
          ),
        ),
    );
    yield* visit(root, "", [], options.linkedFolder);
    return found;
  });

  const packSkill = Effect.fnUntraced(function* (
    agent: Agent,
    folder: string,
    vmFolder: string,
    skill: string,
  ) {
    const root = yield* realPath(folder);
    if (Option.isNone(root)) return leave(agent, "skill", skill, "unreadable");
    if (isAgentData(root.value) || isWithin(root.value, realHome)) {
      return leave(agent, "skill", skill, "agent-data");
    }
    if (!skillFolders.some((parent) => isWithin(parent, root.value)) && isSecretPlace(root.value)) {
      return leave(agent, "skill", skill, "looks-like-secret");
    }
    const isLink = root.value !== path.join(yield* orItself(path.dirname(folder)), skill);
    const left: Array<BoatAgentFileLeft> = [];
    const leaves = (name: string, reason: LeftReason) =>
      void left.push({ agent, kind: "skill", name: `${skill}/${name}`, reason });
    const found = yield* filesIn(folder, {
      follows: (target) =>
        [root.value, ...skillFolders].some((allowed) => isWithin(allowed, target)),
      leaves,
      limit: MAX_SKILL_FILES,
    });
    const isSkill = found.some(({ name }) => {
      const parts = name.split("/");
      return parts.at(-1)?.toLowerCase() === "skill.md" && parts.length <= MAX_SKILL_DEPTH;
    });
    if (!isSkill) return leave(agent, "skill", skill, "not-a-skill");
    const files: Array<AgentFile> = [];
    let isTooLarge = found.length > MAX_SKILL_FILES;
    for (const { file, name, target } of found) {
      if (isTooLarge) break;
      const read = yield* readFile(file, target);
      if (typeof read === "string") {
        leaves(name, read);
        continue;
      }
      const { content, executable } = read;
      files.push({ path: `${vmFolder}/${skill}/${name}`, content, executable });
      isTooLarge = sizeOf(files) > MAX_SKILL_BYTES;
    }
    if (isTooLarge) return leave(agent, "skill", skill, "too-large");
    leftBehind.push(...left);
    if (files.length === 0) return;
    const skillPath = `${vmFolder}/${skill}/`;
    const isMarkdown = (file: AgentFile) => (file.path.endsWith(".md") ? 1 : 0);
    const paths = files
      .toSorted((a, b) => isMarkdown(a) - isMarkdown(b) || sizeOf([b]) - sizeOf([a]))
      .slice(0, BOAT_AGENT_FILE_MAX_PATHS)
      .map((file) => file.path.slice(skillPath.length));
    const linksTo = isWithin(realHome, root.value)
      ? `~/${path.relative(realHome, root.value).split(path.sep).join("/")}`
      : root.value;
    units.push({
      agent,
      kind: "skill",
      name: skill,
      files,
      details: { paths, ...(isLink ? { linksTo } : {}) },
    });
  });

  const packSkills = Effect.fnUntraced(function* (agent: Agent, folder: string, vmFolder: string) {
    const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []));
    for (const name of names.toSorted()) {
      // Codex keeps its own skills in `.system`.
      if (name.startsWith(".")) {
        leave(agent, "skill", name, "hidden");
        continue;
      }
      if (agent === "claude" && name === "synced") {
        leave(agent, "skill", name, "from-account");
        continue;
      }
      const skill = path.join(folder, name);
      const isFile = yield* fs.stat(skill).pipe(
        Effect.map(({ type }) => type === "File"),
        Effect.orElseSucceed(() => false),
      );
      if (!isFile) yield* packSkill(agent, skill, vmFolder, name);
    }
  });

  /** Files of one type in a folder of an agent, and in the folders below it. */
  const packFolder = Effect.fnUntraced(function* (
    agent: "claude" | "codex",
    kind: Kind,
    folderName: string,
    extension: string,
    /** Undefined for a file that cannot be read. */
    rewrite?: (text: string) => ReturnType<typeof codexSubagent>,
  ) {
    const folder = path.join(homes[agent], folderName);
    const real = yield* realPath(folder);
    if (Option.isNone(real)) return [];
    if (isAgentData(real.value) || isWithin(real.value, realHome)) {
      leave(agent, kind, folderName, "agent-data");
      return [];
    }
    if (isSecretPlace(real.value)) {
      leave(agent, kind, folderName, "looks-like-secret");
      return [];
    }
    const packed: Array<Found & { readonly text: string }> = [];
    const isLink = real.value !== path.join(yield* orItself(homes[agent]), folderName);
    const found = yield* filesIn(folder, {
      follows: (target) => !isWithin(target, realHome),
      leaves: (name, reason) => leave(agent, kind, `${folderName}/${name}`, reason),
      limit: MAX_FOLDER_FILES,
      ...(isLink ? { linkedFolder: real.value } : {}),
    });
    if (found.length > MAX_FOLDER_FILES) {
      leave(agent, kind, folderName, "too-large");
      return [];
    }
    for (const { file, name: nameInFolder, target } of found) {
      const name = `${folderName}/${nameInFolder}`;
      // A link can have the right name and lead to something else.
      const isSupported = [file, target].every((name) => name.endsWith(extension));
      const read = isSupported ? yield* readFile(file, target) : "unsupported-file";
      if (typeof read === "string") {
        leave(agent, kind, name, read);
        continue;
      }
      let text = textOf(read.content);
      if (text !== undefined && rewrite !== undefined) {
        const rewritten = rewrite(text);
        for (const { kind, name: key, reason } of rewritten?.left ?? []) {
          leave(agent, kind, `${name}: ${key}`, reason);
        }
        text = rewritten?.text;
      }
      if (text === undefined) {
        leave(agent, kind, name, "unreadable");
        continue;
      }
      units.push({
        agent,
        kind,
        name,
        files: [{ path: `.${agent}/${name}`, content: encoder.encode(text), executable: false }],
      });
      packed.push({ file, target, name, text });
    }
    return packed;
  });

  const imported = new Set<string>();
  /** The files that Claude reads because an instruction file names them. */
  const packImports = Effect.fn("AgentFiles.packImports")(function* (
    file: string,
    text: string,
    hops: number,
  ): Effect.fn.Return<void> {
    if (hops > MAX_IMPORT_HOPS) return;
    const real = yield* orItself(file);
    for (const written of importsIn(text)) {
      const places = (target: string): ReadonlyArray<readonly [at: string, from: string]> => {
        if (target.startsWith("~/")) {
          const inHome = path.join(homes.home, target.slice(2));
          return [[inHome, inHome]];
        }
        // A linked file can mean its neighbours at either end of the link.
        const at = path.resolve(path.dirname(file), target);
        return [
          [at, at],
          [at, path.resolve(path.dirname(real), target)],
        ];
      };
      // The end of a sentence can follow the path. Most words after an `@` are no file at all.
      const candidates = [written, written.replace(/[.,;:!?)\]'"]+$/, "")].flatMap(places);
      const found = yield* Effect.findFirst(candidates, ([, from]) =>
        fs.stat(from).pipe(
          Effect.map(({ type }) => type === "File"),
          Effect.orElseSucceed(() => false),
        ),
      );
      if (Option.isNone(found)) continue;
      const [at, from] = found.value;
      if (imported.has(at)) continue;
      imported.add(at);
      const onVm = toVm(at);
      const name = isWithin(homes.claude, at)
        ? path.relative(homes.claude, at).split(path.sep).join("/")
        : onVm === null
          ? at
          : `~/${onVm}`;
      const target = yield* orItself(from);
      const isText = [from, target].every((name) =>
        IMPORT_EXTENSIONS.includes(path.extname(name).toLowerCase()),
      );
      const read =
        isAgentData(at) || isAgentData(target)
          ? "agent-data"
          : onVm === null
            ? "outside-home"
            : isSecretPlace(target)
              ? "looks-like-secret"
              : isText
                ? yield* readFile(from, target)
                : "unsupported-file";
      if (typeof read === "string" || onVm === null) {
        leave("claude", "instructions", name, typeof read === "string" ? read : "outside-home");
        continue;
      }
      const { content } = read;
      units.push({
        agent: "claude",
        kind: "instructions",
        name,
        files: [{ path: onVm, content, executable: false }],
      });
      yield* packImports(at, textOf(content) ?? "", hops + 1);
    }
  });

  const packInstructions = Effect.fnUntraced(function* (agent: "claude" | "codex", name: string) {
    const file = path.join(homes[agent], name);
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return;
    const target = yield* orItself(file);
    if (isAgentData(target)) return leave(agent, "instructions", name, "agent-data");
    if (isSecretPlace(target)) return leave(agent, "instructions", name, "looks-like-secret");
    if (!target.endsWith(".md")) return leave(agent, "instructions", name, "unsupported-file");
    const read = yield* readFile(file, target);
    if (typeof read === "string") return leave(agent, "instructions", name, read);
    imported.add(file);
    units.push({
      agent,
      kind: "instructions",
      name,
      files: [{ path: `.${agent}/${name}`, content: read.content, executable: false }],
    });
    if (agent === "claude") yield* packImports(file, textOf(read.content) ?? "", 1);
  });

  /** Names what a config file holds. The file itself never travels. */
  const reportConfig = Effect.fnUntraced(function* (
    agent: "claude" | "codex",
    file: string,
    namesIn: typeof leftInClaudeSettings,
  ) {
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true)))) return;
    const text = yield* fs.readFileString(file).pipe(Effect.option);
    const left = Option.isNone(text) ? undefined : namesIn(text.value);
    if (left === undefined) return leave(agent, "setting", path.basename(file), "unreadable");
    for (const { kind, name, reason } of left) leave(agent, kind, name, reason);
  });

  /** Names a folder that never travels, if it is there. */
  const reportFolder = Effect.fnUntraced(function* (
    agent: "claude" | "codex",
    kind: Kind,
    name: string,
  ) {
    const isThere = yield* fs
      .exists(path.join(homes[agent], name))
      .pipe(Effect.orElseSucceed(() => false));
    if (isThere) leave(agent, kind, name, "not-supported");
  });

  yield* packInstructions("claude", "CLAUDE.md");
  for (const { file, text } of yield* packFolder("claude", "instructions", "rules", ".md")) {
    yield* packImports(file, text, 1);
  }
  yield* packSkills("claude", path.join(homes.claude, "skills"), ".claude/skills");
  yield* packFolder("claude", "subagent", "agents", ".md", claudeSubagent);
  yield* packFolder("claude", "command", "commands", ".md");
  yield* packFolder("claude", "output-style", "output-styles", ".md");
  yield* packFolder("claude", "workflow", "workflows", ".js");
  yield* packInstructions("codex", "AGENTS.md");
  yield* packInstructions("codex", "AGENTS.override.md");
  yield* packSkills("codex", agentsSkills, ".agents/skills");
  yield* packSkills("codex", path.join(homes.codex, "skills"), ".codex/skills");
  yield* packFolder("codex", "subagent", "agents", ".toml", codexSubagent);
  yield* packFolder("codex", "command", "prompts", ".md");
  // Codex writes each command into it that the user allows, with any password in the command.
  yield* reportFolder("codex", "permission", "rules");
  yield* reportFolder("claude", "hook", "hooks");

  for (const name of ["settings.json", "settings.local.json"]) {
    yield* reportConfig("claude", path.join(homes.claude, name), leftInClaudeSettings);
  }
  // Without its own variable, Claude keeps this file next to its folder.
  const isDefaultClaude = homes.claude === path.join(homes.home, ".claude");
  const claudeState = path.join(isDefaultClaude ? homes.home : homes.claude, ".claude.json");
  yield* reportConfig("claude", claudeState, leftInClaudeState);
  yield* reportConfig("codex", path.join(homes.codex, "config.toml"), leftInCodexConfig);
  yield* reportConfig("codex", path.join(homes.codex, "hooks.json"), leftInCodexHooks);

  // The smallest first, so that the largest stay behind. Each is compressed once and by itself, which
  // comes out a little larger than all of them together.
  const kept = new Set<Unit>();
  let encodedBytes = 0;
  for (const unit of units.toSorted((a, b) => sizeOf(a.files) - sizeOf(b.files))) {
    if (encodedBytes <= MAX_ENCODED_BYTES) {
      encodedBytes += (yield* encodeAgentFiles({ files: unit.files, hash: "" })).length;
    }
    if (encodedBytes <= MAX_ENCODED_BYTES) kept.add(unit);
    else leave(unit.agent, unit.kind, unit.name, "too-large");
  }
  const packed = units.filter((unit) => kept.has(unit));
  const files = [
    ...new Map(packed.flatMap((unit) => unit.files).map((file) => [file.path, file])).values(),
  ].toSorted((a, b) => (a.path < b.path ? -1 : 1));

  const hashOf = (content: Uint8Array) =>
    digest.digest(Digest.sha256, content).pipe(Effect.map(Hex.encode));
  const sums = yield* Effect.forEach(files, ({ path, executable, content }) =>
    Effect.map(hashOf(content), (sum) => `${sum} ${executable} ${path}`),
  );
  return {
    files,
    hash: yield* hashOf(encoder.encode([FORMAT, ...sums].join("\n"))),
    report: {
      files: packed.map(({ agent, kind, name, files, details }) => ({
        agent,
        kind,
        name,
        files: files.length,
        sizeBytes: sizeOf(files),
        ...details,
      })),
      leftBehind,
    },
  } satisfies AgentFilesPack;
}, Effect.orDie);
