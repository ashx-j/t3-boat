import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import type {
  TerminalAttachInput,
  TerminalAttachStreamEvent,
  TerminalCloseInput,
  TerminalOpenInput,
  TerminalSessionSnapshot,
  TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { commonScript, sendScript, takeScript } from "./transferScripts.ts";

interface TransferRemote {
  readonly url: string;
  readonly token: string;
}

export type TransferAction =
  | { readonly mode: "count" }
  | (TransferRemote & {
      readonly mode: "send";
      readonly base: string | null;
      readonly remoteName?: string;
      readonly includeUncommitted: boolean;
      readonly canUseGitHub?: boolean;
    })
  | (TransferRemote & { readonly mode: "branch" | "folder"; readonly name: string });

export type MachineTransfer = {
  readonly threadId: string;
  readonly tryId: string;
} & (
  | { readonly follow: true; readonly action: Pick<TransferAction, "mode"> }
  | {
      readonly follow?: false;
      readonly cwd: string;
      readonly os: ExecutionEnvironmentPlatformOs;
      readonly serverVersion: string;
      readonly action: TransferAction;
    }
);

interface Terminal<R> {
  readonly onStarted?: Effect.Effect<void>;
  readonly open: (input: TerminalOpenInput) => Effect.Effect<TerminalSessionSnapshot, Error, R>;
  readonly attach: (
    input: TerminalAttachInput,
  ) => Stream.Stream<TerminalAttachStreamEvent, Error, R>;
  readonly write: (input: TerminalWriteInput) => Effect.Effect<unknown, Error, R>;
  readonly close: (input: TerminalCloseInput) => Effect.Effect<unknown, Error, R>;
}

export function transferEnvironment(action: TransferAction, windows: boolean) {
  const env: Record<string, string> = {
    T3CODE_TERMINAL_SHELL: windows ? "cmd.exe" : "/bin/sh",
    HISTFILE: "",
    ENV: "",
    T3B_COMMON: commonScript,
    T3B_ACTION: action.mode === "send" || action.mode === "count" ? sendScript : takeScript,
    T3B_MODE: action.mode,
    T3B_FILES: action.mode === "send" && !action.includeUncommitted ? "0" : "1",
    T3B_GITHUB: action.mode === "send" && action.canUseGitHub ? "1" : "0",
    T3B_REMOTE: action.mode === "send" ? (action.remoteName ?? "origin") : "origin",
    T3B_BASE: action.mode === "send" ? (action.base ?? "") : "",
    T3B_NAME: "name" in action ? action.name : "",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "alias.t3b",
    GIT_CONFIG_VALUE_0: '!eval "$T3B_COMMON$T3B_ACTION"',
  };
  if (action.mode !== "count") {
    const url = URL.parse(action.url);
    if (
      !url ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
      !/^[\w-]+$/.test(action.token)
    )
      return null;
    env.T3B_URL = url.href;
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_1 = `http.${url.origin}/.extraHeader`;
    env.GIT_CONFIG_VALUE_1 = `Authorization: Bearer ${action.token}`;
  }
  return Object.values(env).every((value) => value.length <= 8192 && !value.includes("\0"))
    ? env
    : null;
}

// ConPTY redraws lines with cursor sequences, sometimes inside the marker.
const terminalText = (history: string) =>
  history.replaceAll(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replaceAll(/[\r\n]/g, "");

function terminalResult(text: string, mode: TransferAction["mode"]) {
  const version = /git version (\d+)\.(\d+)/.exec(text);
  if (!version && !text.includes("T3B:started!")) return { status: "git-missing" } as const;
  if (version && (Number(version[1]) < 2 || (version[1] === "2" && Number(version[2]) < 31))) {
    return { status: "git-too-old" } as const;
  }
  if (!text.includes("T3B:started!")) return { status: "unavailable" } as const;
  if (text.includes("T3B:network!")) return { status: "network" } as const;
  const refusal = /T3B:refused:([a-z-]+)!/.exec(text);
  if (refusal?.[1]) return { status: "refused", reason: refusal[1] } as const;
  if (!text.includes("T3B:end:0!")) return { status: "failed" } as const;
  // Only the starter can confirm a send, by reading refs/t3b/answer on the VM.
  if (mode === "send") return { status: "await-answer" } as const;
  if (mode === "count") {
    const count = /T3B:count:(\d+):(\d+)!/.exec(text);
    if (count)
      return { status: "count", files: Number(count[1]), bytes: Number(count[2]) } as const;
  }
  return text.includes("T3B:taken!")
    ? ({ status: "taken" } as const)
    : ({ status: "failed" } as const);
}

export const runTransferTerminal = Effect.fn("Boat.runTransferTerminal")(
  function* <R>(terminal: Terminal<R>, input: MachineTransfer) {
    const session = {
      threadId: `cloud-transfer-${input.threadId}-${input.tryId}`,
      terminalId: input.action.mode,
    };
    const close = Effect.suspend(() => terminal.close({ ...session, deleteHistory: true })).pipe(
      Effect.ignore,
    );
    const events = Stream.suspend(() => terminal.attach(session));
    if (!input.follow) {
      const { action, cwd, os, serverVersion } = input;
      const windows = os === "windows";
      if (windows && cwd.length > 240) return { status: "path-too-long" } as const;
      if (/^0\.1\.(?:[0-9]|10)(?:\D|$)/.test(serverVersion))
        return { status: "unavailable" } as const;
      if (action.mode === "folder" && (!action.name || /[\\/:\x00-\x1f]|[. ]$/.test(action.name))) {
        return { status: "refused", reason: "invalid-name" } as const;
      }

      const env = transferEnvironment(action, windows);
      if (!env) return { status: "unavailable" } as const;
      const opened = yield* terminal.open({ ...session, cwd, cols: 200, rows: 50, env });
      // macOS drops input sent before the shell's first output.
      const ready =
        opened.history !== "" ||
        Option.isSome(
          yield* events.pipe(
            Stream.filter(
              (event) =>
                (event.type === "output" && event.data !== "") ||
                (event.type === "snapshot" && event.snapshot.history !== ""),
            ),
            Stream.runHead,
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => Option.none()),
          ),
        );
      if (!ready) {
        yield* close;
        return { status: "unavailable" } as const;
      }
      if (!terminalText(opened.history).includes("T3B:started!"))
        yield* terminal
          .write({ ...session, data: "git --version\rgit t3b\rexit\r" })
          .pipe(Effect.onError(() => close));
    }
    let history = "";
    let started = false;
    let timedOut = false;
    yield* events.pipe(
      Stream.interruptWhen(
        Effect.gen(function* () {
          yield* Effect.sleep("60 seconds");
          if (started) return yield* Effect.never;
          timedOut = true;
        }),
      ),
      Stream.runForEachWhile((event) =>
        Effect.gen(function* () {
          if (event.type === "output") history = (history + event.data).slice(-8192);
          if (event.type === "snapshot") history = event.snapshot.history;
          if (!started && terminalText(history).includes("T3B:started!")) {
            started = true;
            if (terminal.onStarted) yield* terminal.onStarted;
          }
          if (event.type === "snapshot") {
            return event.snapshot.status === "running" || event.snapshot.status === "starting";
          }
          return event.type !== "closed" && event.type !== "exited" && event.type !== "error";
        }),
      ),
    );
    yield* close;
    if (timedOut) return { status: "unavailable" } as const;
    return terminalResult(terminalText(history), input.action.mode);
  },
  Effect.orElseSucceed(() => ({ status: "unavailable" }) as const),
);
