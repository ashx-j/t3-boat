import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOAT_LEFT_BEHIND_MAX_PATHS,
  BoatThreadSendError,
  type BoatLocalWork,
  type BoatReadLocalWorkInput,
  type BoatSentLocalWork,
} from "@t3tools/contracts/boat";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { gitHubRepository, quote } from "./BoatThreadVms.ts";
import { BUNDLE_REF, uncommittedRef, type LocalWorkStart } from "./ThreadVmLocalWork.ts";

/** A VM takes no larger upload over Boat's address. */
const MAX_BUNDLE_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
/** Above this, Git would fill the disk with copies of files that cannot fit in the end. */
const MAX_FILE_BYTES = 10 * MAX_BUNDLE_BYTES;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 2 * 60_000;

/** Nobody sees this commit. The VM turns it back into uncommitted changes. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@localhost",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@localhost",
};

interface PackedLocalWork {
  readonly sent: BoatSentLocalWork;
  /** The local branch that is the base. Null for a detached checkout or a base that is not local. */
  readonly branch: string | null;
  /** Where the thread starts. Null when it starts from GitHub's state of the base. */
  readonly start: LocalWorkStart | null;
}

/**
 * What a project's checkout has and GitHub lacks. Reads the checkout and never writes to it: new
 * objects, the index they are made with and their ref live in the folder that `pack` is given.
 */
export class LocalWork extends Context.Service<
  LocalWork,
  {
    readonly read: (
      input: BoatReadLocalWorkInput,
    ) => Effect.Effect<BoatLocalWork, BoatThreadSendError>;
    /** Writes the bundle to `bundlePath`, if `start` has one. Leaves other files in `directory`. */
    readonly pack: (
      input: BoatReadLocalWorkInput & {
        readonly includeUncommitted: boolean;
        readonly directory: string;
        readonly bundlePath: string;
      },
    ) => Effect.Effect<PackedLocalWork, BoatThreadSendError>;
  }
>()("t3/boat/LocalWork") {}

const failed = (failure: BoatThreadSendError["failure"]) => new BoatThreadSendError({ failure });
const unreadable = (message: string) => failed({ reason: "local-work-unreadable", message });

/** `takeLocalWork`'s exit code when GitHub does not give the VM a commit. */
export const COMMIT_MISSING = 3;

/**
 * The command that brings local work into the VM's checkout, where it runs. The base becomes a
 * branch there as on the user's machine. Another run of it changes nothing.
 */
export function takeLocalWork(input: {
  readonly threadId: ThreadId;
  readonly branch: string | null;
  /** Null only clears what an earlier message of the thread left. */
  readonly start: LocalWorkStart | null;
  /** The bundle in the VM's folder of attachments. */
  readonly bundleFile: string | null;
}): string {
  const { branch, bundleFile, start, threadId } = input;
  const ref = uncommittedRef(threadId);
  const lines = [
    "set -e",
    "export GIT_TERMINAL_PROMPT=0",
    ...(start?.hasUncommitted ? [] : [`git update-ref -d ${ref}`]),
  ];
  if (start === null) return lines.join("\n");
  // A checkout does not notice a branch that was deleted on GitHub, whose commits a clone lacks.
  lines.push(
    `for commit in ${start.parents.join(" ")}; do`,
    `  git cat-file -e "$commit^{commit}" 2>/dev/null || git fetch --quiet --no-tags origin "$commit" || exit ${COMMIT_MISSING}`,
    "done",
  );
  if (bundleFile !== null) {
    lines.push(
      `bundle="$HOME/.t3/userdata/attachments/"${quote(bundleFile)}`,
      `git fetch --quiet --no-tags "$bundle" ${start.hasUncommitted ? `+${BUNDLE_REF}:${ref}` : BUNDLE_REF}`,
      'rm -f "$bundle"',
    );
  }
  // Without it, a checkout fails on a file whose contents were never pushed.
  lines.push("git config lfs.skipdownloaderrors true");
  if (branch !== null) {
    lines.push(
      `if [ "$(git symbolic-ref --quiet --short HEAD)" = ${quote(branch)} ]; then`,
      `  git reset --quiet --keep ${start.commit}`,
      "else",
      `  git branch --quiet --force --no-track ${quote(branch)} ${start.commit}`,
      "fi",
    );
  }
  return lines.join("\n");
}

interface Base {
  readonly branch: string | null;
  readonly commit: string;
  /** The root of the checkout that has it checked out. */
  readonly checkout: string | null;
}

interface CheckoutStatus {
  readonly changed: ReadonlyArray<string>;
  readonly untracked: ReadonlyArray<string>;
  readonly ignoredFiles: ReadonlyArray<string>;
  readonly submodules: ReadonlyArray<string>;
  readonly nestedRepositories: ReadonlyArray<string>;
}
const NO_STATUS: CheckoutStatus = {
  changed: [],
  untracked: [],
  ignoredFiles: [],
  submodules: [],
  nestedRepositories: [],
};

const split = (output: string) => output.split("\0").filter((entry) => entry !== "");

/** Reads `git status --porcelain=v2 -z` without renames. */
function parseStatus(output: string): CheckoutStatus {
  const status = {
    changed: new Array<string>(),
    untracked: new Array<string>(),
    ignoredFiles: new Array<string>(),
    submodules: new Array<string>(),
    nestedRepositories: new Array<string>(),
  };
  for (const entry of split(output)) {
    const fields = entry.split(" ");
    switch (fields[0]) {
      case "1":
      case "u": {
        const path = fields.slice(fields[0] === "1" ? 8 : 10).join(" ");
        (fields[2]?.startsWith("S") ? status.submodules : status.changed).push(path);
        break;
      }
      case "?": {
        const path = entry.slice(2);
        (path.endsWith("/") ? status.nestedRepositories : status.untracked).push(path);
        break;
      }
      case "!":
        if (!entry.endsWith("/")) status.ignoredFiles.push(entry.slice(2));
        break;
    }
  }
  return status;
}

const firstPaths = (paths: ReadonlyArray<string>) => paths.slice(0, BOAT_LEFT_BEHIND_MAX_PATHS);

const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const execute = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Pick<GitVcsDriver.ExecuteGitInput, "env" | "stdin" | "allowNonZeroExit"> = {},
  ) =>
    driver
      .execute({
        operation: "BoatLocalWork",
        cwd,
        args,
        timeoutMs: TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...options,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.tapError((cause) => Effect.logWarning("Could not read local work", { cause })),
        Effect.mapError(({ detail }: GitCommandError) => unreadable(detail)),
      );
  const read = (...input: Parameters<typeof execute>) =>
    execute(...input).pipe(Effect.map(({ stdout }) => stdout));
  /** The answer without its line end, or null when Git found nothing. */
  const find = (cwd: string, args: ReadonlyArray<string>) =>
    execute(cwd, args, { allowNonZeroExit: true }).pipe(
      Effect.map(({ exitCode, stdout }) =>
        exitCode === 0 ? stdout.replace(/\r?\n$/, "") || null : null,
      ),
    );

  const readProject = Effect.fn("BoatLocalWork.readProject")(function* (projectId: ProjectId) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed({ reason: "project-not-found" })),
    );
    const { workspaceRoot } = project;
    const identity = yield* enrichment.readRepositoryIdentity(workspaceRoot);
    if (gitHubRepository(identity) === null) {
      return yield* failed({ reason: "project-not-on-github" });
    }
    return workspaceRoot;
  });

  const findBase = Effect.fn("BoatLocalWork.findBase")(function* (
    cwd: string,
    baseRef: string | null,
  ): Effect.fn.Return<Base | null, BoatThreadSendError> {
    if (baseRef === null) {
      const [branch, commit, checkout] = yield* Effect.all([
        find(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
        find(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
        find(cwd, ["rev-parse", "--show-toplevel"]),
      ]);
      if (commit === null) return yield* failed({ reason: "no-commit-on-github" });
      return { branch, commit, checkout };
    }
    const ref = `refs/heads/${baseRef}`;
    const format = "--format=%(refname) %(objectname) %(worktreepath)";
    // The pattern also matches `<ref>/...`.
    const line = (yield* read(cwd, ["for-each-ref", format, ref]))
      .split("\n")
      .find((entry) => entry.startsWith(`${ref} `));
    if (line === undefined) return null;
    const [commit = "", ...checkout] = line.slice(ref.length + 1).split(" ");
    const folder = checkout.join(" ");
    const exists =
      folder !== "" && (yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)));
    return { branch: baseRef, commit, checkout: exists ? folder : null };
  });

  const readStatus = (checkout: string | null) =>
    checkout === null
      ? Effect.succeed(NO_STATUS)
      : read(checkout, [
          "status",
          "--porcelain=v2",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          // Names an ignored folder, not everything in it.
          "--ignored=matching",
          "--ignore-submodules=dirty",
        ]).pipe(Effect.map(parseStatus));

  /** The commits that no branch of GitHub has, and the ones of GitHub that they build on. */
  const readCommits = Effect.fn("BoatLocalWork.readCommits")(function* (
    cwd: string,
    commit: string,
  ) {
    const lines = (yield* read(cwd, [
      "rev-list",
      "--boundary",
      commit,
      "--not",
      "--remotes=origin",
    ]))
      .split("\n")
      .filter((line) => line !== "");
    const parents = lines.flatMap((line) => (line.startsWith("-") ? [line.slice(1)] : []));
    const count = lines.length - parents.length;
    if (count > 0 && parents.length === 0) return yield* failed({ reason: "no-commit-on-github" });
    return { count, parents: count === 0 ? [commit] : parents };
  });

  const inspect = Effect.fn("BoatLocalWork.inspect")(function* ({
    projectId,
    baseRef,
  }: BoatReadLocalWorkInput) {
    const cwd = yield* readProject(projectId);
    const base = yield* findBase(cwd, baseRef);
    if (base === null) return null;
    const [commits, status] = yield* Effect.all(
      [readCommits(cwd, base.commit), readStatus(base.checkout)],
      { concurrency: 2 },
    );
    return { cwd, base, commits, status };
  });

  const isLfs = Effect.fnUntraced(function* (checkout: string, files: ReadonlyArray<string>) {
    const fields = split(
      yield* read(checkout, ["check-attr", "-z", "--stdin", "filter"], {
        stdin: files.join("\0"),
      }),
    );
    return new Set(fields.filter((_, index) => fields[index + 2] === "lfs"));
  });

  /** Fails before Git copies files that cannot fit. Of a file in Git LFS only the pointer goes along. */
  const requireSize = Effect.fn("BoatLocalWork.requireSize")(function* (
    checkout: string,
    files: ReadonlyArray<string>,
  ) {
    const sizes = yield* Effect.forEach(
      files,
      (file) =>
        fs.lstat(path.join(checkout, file)).pipe(
          Effect.map(({ size }) => ({ file, size: Number(size) })),
          Effect.orElseSucceed(() => ({ file, size: 0 })),
        ),
      { concurrency: 16 },
    );
    const total = (entries: typeof sizes) => entries.reduce((sum, { size }) => sum + size, 0);
    if (total(sizes) <= MAX_FILE_BYTES) return;
    const lfs = yield* isLfs(checkout, files);
    const bytes = total(sizes.filter(({ file }) => !lfs.has(file)));
    if (bytes <= MAX_FILE_BYTES) return;
    return yield* failed({
      reason: "local-work-too-large",
      bytes,
      maxBytes: MAX_BUNDLE_BYTES,
    });
  });

  /** A repository that reads the checkout's objects and keeps new ones to itself. */
  const makeStore = Effect.fn("BoatLocalWork.makeStore")(
    function* (cwd: string, directory: string) {
      const store = path.join(directory, "objects.git");
      const pathOf = (name: string) =>
        read(cwd, ["rev-parse", "--path-format=absolute", "--git-path", name]).pipe(
          Effect.map((output) => output.replace(/\r?\n$/, "")),
        );
      yield* execute(directory, ["init", "--quiet", "--bare", "--template=", store]);
      yield* fs.makeDirectory(path.join(store, "objects", "info"), { recursive: true });
      yield* fs.writeFileString(
        path.join(store, "objects", "info", "alternates"),
        `${yield* pathOf("objects")}\n`,
      );
      const shallow = yield* pathOf("shallow");
      if (yield* fs.exists(shallow)) yield* fs.copyFile(shallow, path.join(store, "shallow"));
      return store;
    },
    Effect.catchTags({ PlatformError: ({ message }) => Effect.fail(unreadable(message)) }),
  );

  /** The checkout's files as a commit on `base`, or null when they are the same. */
  const snapshot = Effect.fn("BoatLocalWork.snapshot")(
    function* (
      store: string,
      checkout: string,
      base: string,
      nestedRepositories: ReadonlyArray<string>,
    ) {
      const index = path.join(store, "checkout-index");
      const env = {
        ...IDENTITY,
        GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: path.join(store, "objects"),
      };
      const own = (yield* read(checkout, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ])).replace(/\r?\n$/, "");
      if (yield* fs.exists(own)) {
        const { mtime } = yield* fs.stat(own);
        yield* fs.copyFile(own, index);
        // Git trusts a file's saved size and time only if the index is younger than the file.
        if (Option.isSome(mtime)) {
          const seconds = (mtime.value.getTime() - 1) / 1000;
          yield* fs.utimes(index, seconds, seconds);
        }
      }
      yield* execute(
        checkout,
        [
          // Git LFS otherwise keeps a copy of each changed file in the checkout's `.git`.
          "-c",
          `lfs.storage=${path.join(store, "lfs")}`,
          "add",
          "--all",
          "--",
          ":/",
          ...nestedRepositories.map((folder) => `:(top,exclude,literal)${folder}`),
        ],
        { env },
      );
      const tree = (yield* read(checkout, ["write-tree"], { env })).trim();
      if (tree === (yield* read(checkout, ["rev-parse", `${base}^{tree}`])).trim()) return null;
      const args = ["commit-tree", tree, "-p", base, "-m", "Uncommitted changes"];
      return (yield* read(checkout, args, { env })).trim();
    },
    Effect.catchTags({ PlatformError: ({ message }) => Effect.fail(unreadable(message)) }),
  );

  const pack: LocalWork["Service"]["pack"] = Effect.fn("BoatLocalWork.pack")(function* (input) {
    const { bundlePath, directory, includeUncommitted } = input;
    const found = yield* inspect(input);
    if (found === null) {
      const leftBehind = { ignoredFiles: [], lfsFiles: [], submodules: [] };
      return {
        sent: { commits: 0, changedFiles: 0, untrackedFiles: 0, leftBehind },
        branch: null,
        start: null,
      };
    }
    const { base, commits, cwd, status } = found;
    const files = [...status.changed, ...status.untracked];
    const store = yield* makeStore(cwd, directory);
    const inStore = (...args: ReadonlyArray<string>) => [`--git-dir=${store}`, ...args];
    let uncommitted: string | null = null;
    if (includeUncommitted && base.checkout !== null && files.length > 0) {
      yield* requireSize(base.checkout, files);
      uncommitted = yield* snapshot(store, base.checkout, base.commit, status.nestedRepositories);
    }
    const hasBundle = commits.count > 0 || uncommitted !== null;
    let lfsFiles: ReadonlyArray<string> = [];
    if (hasBundle) {
      const head = uncommitted ?? base.commit;
      yield* execute(directory, inStore("update-ref", BUNDLE_REF, head));
      const onGitHub = yield* read(cwd, [
        "for-each-ref",
        "--format=^%(objectname)",
        "refs/remotes/origin",
      ]);
      yield* execute(directory, inStore("bundle", "create", "--quiet", bundlePath, "--stdin"), {
        stdin: `${BUNDLE_REF}\n${onGitHub}`,
      });
      const bytes = yield* fs.stat(bundlePath).pipe(
        Effect.map(({ size }) => Number(size)),
        Effect.mapError(({ message }) => unreadable(message)),
      );
      if (bytes > MAX_BUNDLE_BYTES) {
        return yield* failed({
          reason: "local-work-too-large",
          bytes,
          maxBytes: MAX_BUNDLE_BYTES,
        });
      }
      // Every change to a file in Git LFS changes this line of its pointer.
      lfsFiles = split(
        yield* read(
          directory,
          inStore(
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--diff-filter=d",
            "-G^oid sha256:[0-9a-f]{64}$",
            commits.parents[0]!,
            head,
          ),
        ),
      );
    }
    const isOnGitHub =
      base.branch !== null &&
      (yield* find(cwd, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/remotes/origin/${base.branch}`,
      ])) !== null;
    return {
      sent: {
        commits: commits.count,
        changedFiles: uncommitted === null ? 0 : status.changed.length,
        untrackedFiles: uncommitted === null ? 0 : status.untracked.length,
        leftBehind: {
          ignoredFiles: firstPaths(status.ignoredFiles),
          lfsFiles: firstPaths(lfsFiles),
          submodules: firstPaths([...status.submodules, ...status.nestedRepositories]),
        },
      },
      branch: base.branch,
      start:
        hasBundle || !isOnGitHub
          ? {
              commit: base.commit,
              parents: commits.parents,
              hasBundle,
              hasUncommitted: uncommitted !== null,
            }
          : null,
    };
  });

  return LocalWork.of({
    read: Effect.fn("BoatLocalWork.read")(function* (input) {
      const found = yield* inspect(input);
      const { changed, ignoredFiles, untracked } = found?.status ?? NO_STATUS;
      return {
        commits: found?.commits.count ?? 0,
        changedFiles: changed.length,
        untrackedFiles: untracked.length,
        ignoredFiles: firstPaths(ignoredFiles),
      };
    }),
    pack,
  });
});

export const layer = Layer.effect(LocalWork, make);
