import * as NodeUtil from "node:util";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

/**
 * Runs the command on its standard input like a terminal on the VM would, which is also how the T3
 * server there reads its `PATH`. A command then finds what the one before it put into `~/.bashrc`.
 * Without `pipefail`, `curl … | sh` would count as done when the download failed.
 */
export const RUN_SETUP_COMMAND =
  'command="$(cat)"; exec bash -o pipefail -ilc "$command" </dev/null 2>&1';

/** What an interactive bash prints when it has no terminal. */
const NO_TERMINAL = /^bash: (cannot set terminal process group|no job control in this shell)/;
const MAX_LINES = 10;
const MAX_LINE_LENGTH = 300;

export class SetupCommandError extends Schema.TaggedError<SetupCommandError>()(
  "SetupCommandError",
  { command: Schema.String, output: Schema.String, exitCode: Schema.NullOr(Schema.Int) },
) {
  // Goes to the log, where neither the command nor its output belongs.
  override get message(): string {
    return this.exitCode === null
      ? "A setup command took too long."
      : `A setup command ended with code ${this.exitCode}.`;
  }
}

export const setupCommandLines = (commands: string) =>
  commands
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** The last lines that a command showed. A progress bar counts as its last state. */
export const lastOutput = (output: string) =>
  NodeUtil.stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.trimEnd().split("\r").at(-1)!.trimEnd().slice(0, MAX_LINE_LENGTH))
    .filter((line) => line !== "" && !NO_TERMINAL.test(line))
    .slice(-MAX_LINES)
    .join("\n");

/** The label of a template on which this server ran these commands. Undefined for none. */
export const setupCommandsLabel = Effect.fn("setupCommandsLabel")(function* (
  environmentId: EnvironmentId,
  commands: ReadonlyArray<string>,
) {
  if (commands.length === 0) return undefined;
  const digest = yield* Digest.Digest;
  const content = new TextEncoder().encode(commands.join("\n"));
  const sum = Hex.encode(yield* digest.digest(Digest.sha256, content).pipe(Effect.orDie));
  return `${environmentId}/${sum.slice(0, 16)}`;
});

const sumOfLabel = (label: string) => label.slice(label.lastIndexOf("/") + 1);

/**
 * Compares the label of a template with the one that this server would write now. A server without
 * commands has nothing to say about a template that another one built.
 */
export const setupCommandsDiffer = (input: {
  readonly environmentId: EnvironmentId;
  readonly onTemplate: string | undefined;
  readonly wanted: string | undefined;
}) => {
  const { environmentId, onTemplate, wanted } = input;
  if (wanted === undefined) return onTemplate?.startsWith(`${environmentId}/`) ?? false;
  return onTemplate === undefined || sumOfLabel(onTemplate) !== sumOfLabel(wanted);
};
