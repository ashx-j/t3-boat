import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOAT_LOCAL_WORK_MAX_PATHS,
  BoatThreadSendError,
  isLikelySecret,
  type BoatLocalWork,
  type BoatReadLocalWorkInput,
} from "@t3tools/contracts/boat";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { gitHubRepository, quote } from "./BoatThreadVms.ts";
import { SENDS_FOLDER, UNFINISHED_PREFIX } from "./ThreadSendRecord.ts";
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
  readonly sent: BoatLocalWork;
  /** The base as GitHub names it, or would. Null for a detached checkout. */
  readonly branch: string | null;
  /** Where the thread starts. Null when it starts from GitHub's state of the base. */
  readonly start: LocalWorkStart | null;
  /** The bundle, if `start` has one. It goes with the scope. */
  readonly bundlePath: string;
}

/**
 * What a project's checkout has and GitHub lacks. Reads the checkout and never writes to it: new
 * objects, the index they are made with and their ref live in a folder next to the sends.
 */
export class LocalWork extends Context.Service<
  LocalWork,
  {
    readonly read: (
      input: BoatReadLocalWorkInput,
    ) => Effect.Effect<BoatLocalWork, BoatThreadSendError>;
    readonly pack: (
      input: BoatReadLocalWorkInput & { readonly includeUncommitted: boolean },
    ) => Effect.Effect<PackedLocalWork, BoatThreadSendError, Scope.Scope>;
  }
>()("t3/boat/LocalWork") {}

const failed = (failure: BoatThreadSendError["failure"]) => new BoatThreadSendError({ failure });
const unreadable = (message: string) =>
  failed({ reason: "local-work-unreadable", message, githubBranch: null });

/** `takeLocalWork`'s exit codes when GitHub lacks a commit, does not answer, or lacks the base. */
export const COMMIT_MISSING = 3;
export const GITHUB_SILENT = 4;
export const BASE_MISSING = 5;

/** T3 Code on the VM can hold a lock of the same checkout for a moment. */
const SHELL_FUNCTIONS = `again() {
  for _ in 1 2 3 4 5 6 7 8 9; do "$@" 2>/dev/null && return; sleep 0.3; done
  "$@"
}
move() {
  if [ "$(git symbolic-ref --quiet --short HEAD)" = "$1" ]; then again git reset --quiet --keep "$2"
  else again git branch --quiet --force --no-track "$1" "$2"; fi
}
need_github() {
  git ls-remote origin HEAD >/dev/null 2>&1 || exit ${GITHUB_SILENT}
}
drop() {
  git fetch --quiet --no-tags origin "+refs/heads/$1:refs/remotes/origin/$1" 2>/dev/null || need_github
  if git rev-parse --verify --quiet "refs/remotes/origin/$1" >/dev/null; then move "$1" "refs/remotes/origin/$1"
  elif git rev-parse --verify --quiet "refs/heads/$1" >/dev/null; then again git branch --quiet -D "$1"; fi
}`;

/**
 * The command that brings local work into the VM's checkout, where it runs. The base becomes a
 * branch there as on the user's machine. Another run of it ends in the same state.
 */
export function takeLocalWork(input: {
  readonly threadId: ThreadId;
  readonly branch: string | null;
  /** Null only clears what an earlier message of the thread left. */
  readonly start: LocalWorkStart | null;
  /** The bundle in the VM's folder of attachments. */
  readonly bundleFile: string | null;
  /** Branches that an earlier message of the thread brought. They go back to GitHub's state. */
  readonly formerBranches: ReadonlyArray<string>;
  /** What the thread starts from. T3 Code would take the default branch if it is gone. */
  readonly base: string;
}): string {
  const { base, branch, bundleFile, formerBranches, start, threadId } = input;
  const ref = uncommittedRef(threadId);
  const lines = [
    "set -e",
    "export GIT_TERMINAL_PROMPT=0",
    SHELL_FUNCTIONS,
    ...(bundleFile === null
      ? []
      : [
          `bundle="$HOME/.t3/userdata/attachments/"${quote(bundleFile)}`,
          // Every try uploads another one.
          `trap 'rm -f "$bundle"' EXIT`,
        ]),
    ...[...new Set(formerBranches)]
      .filter((former) => start === null || former !== branch)
      .map((former) => `drop ${quote(former)}`),
    ...(start?.hasUncommitted ? [] : [`again git update-ref -d ${ref}`]),
  ];
  if (start === null) {
    lines.push(
      `git rev-parse --verify --quiet ${quote(`${base}^{commit}`)} >/dev/null || exit ${BASE_MISSING}`,
    );
    return lines.join("\n");
  }
  // A checkout does not notice a branch that was deleted on GitHub, whose commits a clone lacks.
  lines.push(
    `for commit in ${start.parents.join(" ")}; do`,
    '  git cat-file -e "$commit^{commit}" 2>/dev/null && continue',
    '  git fetch --quiet --no-tags origin "$commit" && continue',
    "  need_github",
    `  exit ${COMMIT_MISSING}`,
    "done",
  );
  if (bundleFile !== null) {
    lines.push(
      `git fetch --quiet --no-tags "$bundle" ${start.hasUncommitted ? `+${BUNDLE_REF}:${ref}` : BUNDLE_REF}`,
    );
  }
  // Without it, a checkout fails on a file whose contents were never pushed.
  lines.push("again git config lfs.skipdownloaderrors true");
  if (branch !== null) lines.push(`move ${quote(branch)} ${start.commit}`);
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
  /** How many of the changed ones have an unresolved conflict. */
  readonly conflicts: number;
  readonly untracked: ReadonlyArray<string>;
  readonly ignoredFiles: ReadonlyArray<string>;
  readonly submodules: ReadonlyArray<string>;
  readonly nestedRepositories: ReadonlyArray<string>;
}
const NO_STATUS: CheckoutStatus = {
  changed: [],
  conflicts: 0,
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
    conflicts: 0,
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
        const isConflict = fields[0] === "u";
        if (isConflict) status.conflicts += 1;
        const path = fields.slice(isConflict ? 10 : 8).join(" ");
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

const firstPaths = (paths: ReadonlyArray<string>) =>
  [
    ...paths.filter((path) => isLikelySecret(path)),
    ...paths.filter((path) => !isLikelySecret(path)),
  ].slice(0, BOAT_LOCAL_WORK_MAX_PATHS);

/** Git's own reason, which can follow warnings and come before the line that only says it failed. */
function gitReason(stderr: string): string {
  const lines = stderr.trim().split(/\r?\n/);
  const reason = lines.find((line) => /^(error|fatal): /.test(line)) ?? lines.at(-1);
  return (reason || "It gave no reason.").slice(0, 500);
}

/** The remotes that are the repository a VM clones. T3 Code names one of several for the same. */
const cloneRemotes = ({ locator, origin }: RepositoryIdentity) => [
  ...new Set(origin === undefined ? [locator.remoteName, "origin"] : ["origin"]),
];

const make = Effect.gen(function* () {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  const makeFolder = Effect.gen(function* () {
    const directory = path.join(stateDir, SENDS_FOLDER);
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    return yield* fs.makeTempDirectoryScoped({ directory, prefix: UNFINISHED_PREFIX });
  }).pipe(Effect.mapError(({ message }) => unreadable(message)));

  /** Keeps a command that reads the files from running the repository's monitor or writing to `.git`. */
  const readsFiles = (folder: string) => [
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "splitIndex.sharedIndexExpire=never",
    // Git LFS keeps a copy of each changed file that Git compares.
    "-c",
    `lfs.storage=${path.join(folder, "lfs")}`,
  ];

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
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
        Effect.mapError(({ detail }: GitCommandError) => unreadable(detail)),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0 || options.allowNonZeroExit === true,
          ({ stderr }) => unreadable(gitReason(stderr)),
        ),
        Effect.tapError((cause) => Effect.logWarning("Could not read local work", { cause })),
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
    if (identity === null || gitHubRepository(identity) === null) {
      return yield* failed({ reason: "project-not-on-github" });
    }
    return { cwd: workspaceRoot, remotes: cloneRemotes(identity) };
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
      if (commit === null) {
        return yield* failed({ reason: "no-commit-on-github", githubBranch: null });
      }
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

  const readStatus = (checkout: string | null, folder: string) =>
    checkout === null
      ? Effect.succeed(NO_STATUS)
      : read(checkout, [
          ...readsFiles(folder),
          "status",
          "--porcelain=v2",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          // Names an ignored folder, not everything in it.
          "--ignored=matching",
          "--ignore-submodules=none",
        ]).pipe(Effect.map(parseStatus));

  /** The commits that no branch of GitHub has, and the ones of GitHub that they build on. */
  const readCommits = Effect.fn("BoatLocalWork.readCommits")(function* (
    cwd: string,
    commit: string,
    remotes: ReadonlyArray<string>,
  ) {
    const lines = (yield* read(cwd, [
      "rev-list",
      "--boundary",
      commit,
      "--not",
      ...remotes.map((remote) => `--remotes=${remote}`),
    ]))
      .split("\n")
      .filter((line) => line !== "");
    const parents = lines.flatMap((line) => (line.startsWith("-") ? [line.slice(1)] : []));
    const count = lines.length - parents.length;
    if (count > 0 && parents.length === 0) {
      return yield* failed({ reason: "no-commit-on-github", githubBranch: null });
    }
    return { count, parents: count === 0 ? [commit] : parents };
  });

  /**
   * The base's branch on GitHub, as of the last fetch. Null if there is none. A checkout that fetches
   * no branches, such as a bare clone, cannot tell, so it names the branch that GitHub should have.
   */
  const findGitHubBranch = Effect.fnUntraced(function* (
    cwd: string,
    remotes: ReadonlyArray<string>,
    branch: string | null,
  ) {
    if (branch === null) return null;
    const refs = remotes.map((remote) => `refs/remotes/${remote}/${branch}`);
    const found = yield* find(cwd, ["for-each-ref", "--format=%(refname)", ...refs]);
    // The pattern also matches `<ref>/...`.
    if (found?.split("\n").some((ref) => refs.includes(ref))) return branch;
    const all = remotes.map((remote) => `refs/remotes/${remote}`);
    const anyRef = yield* find(cwd, ["for-each-ref", "--count=1", "--format=%(refname)", ...all]);
    return anyRef === null ? branch : null;
  });

  /** Lets a refusal say what the message can start from without local work. */
  const namesGitHubBranch = (githubBranch: string | null) =>
    Effect.mapError(({ failure }: BoatThreadSendError) =>
      failed("githubBranch" in failure ? { ...failure, githubBranch } : failure),
    );

  const inspect = Effect.fn("BoatLocalWork.inspect")(function* ({
    projectId,
    baseRef,
  }: BoatReadLocalWorkInput) {
    const { cwd, remotes } = yield* readProject(projectId);
    const folder = yield* makeFolder;
    const base = yield* findBase(cwd, baseRef);
    if (base === null) {
      const remote = remotes.find((name) => baseRef?.startsWith(`${name}/`));
      const branch = remote === undefined ? baseRef : baseRef!.slice(remote.length + 1);
      return { base, branch, folder, githubBranch: null, status: NO_STATUS };
    }
    const githubBranch = yield* findGitHubBranch(cwd, remotes, base.branch);
    const [commits, status] = yield* Effect.all(
      [readCommits(cwd, base.commit, remotes), readStatus(base.checkout, folder)],
      { concurrency: 2 },
    ).pipe(namesGitHubBranch(githubBranch));
    return { base, branch: base.branch, commits, cwd, folder, githubBranch, remotes, status };
  });

  const describe = (
    found: Effect.Success<ReturnType<typeof inspect>>,
    sent?: { readonly hasUncommitted: boolean; readonly lfsPaths: ReadonlyArray<string> },
  ): BoatLocalWork => {
    const { changed, conflicts, ignoredFiles, nestedRepositories, submodules, untracked } =
      found.status;
    const goesAlong = sent?.hasUncommitted ?? true;
    return {
      commits: found.base === null ? 0 : found.commits.count,
      checkout: found.base?.checkout ?? null,
      changedFiles: goesAlong ? changed.length : 0,
      untrackedFiles: goesAlong ? untracked.length : 0,
      untrackedPaths: goesAlong ? firstPaths(untracked) : [],
      conflictedFiles: conflicts,
      githubBranch: found.githubBranch,
      leftBehind: {
        ignoredFiles: ignoredFiles.length,
        ignoredPaths: firstPaths(ignoredFiles),
        lfsPaths: firstPaths(sent?.lfsPaths ?? []),
        submodulePaths: firstPaths([...submodules, ...nestedRepositories]),
      },
    };
  };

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
      hasUncommitted: true,
      githubBranch: null,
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
      // Git otherwise refuses files outside a sparse checkout's folders. Older versions take them.
      const sparse =
        (yield* find(checkout, ["config", "--type=bool", "core.sparseCheckout"])) === "true" &&
        /--(\[no-\])?sparse\b/.test(
          yield* execute(checkout, ["add", "-h"], { allowNonZeroExit: true }).pipe(
            Effect.map(({ stderr, stdout }) => stdout + stderr),
          ),
        );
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
          ...readsFiles(store),
          // Only the bundle has to be small, and Git compresses the files again for it.
          "-c",
          "core.looseCompression=0",
          "-c",
          "pack.compression=0",
          "add",
          "--all",
          ...(sparse ? ["--sparse"] : []),
          "--",
          ":/",
          ...nestedRepositories.map((folder) => `:(top,exclude,literal)${folder}`),
        ],
        { env },
      );
      const tree = (yield* read(checkout, [...readsFiles(store), "write-tree"], { env })).trim();
      if (tree === (yield* read(checkout, ["rev-parse", `${base}^{tree}`])).trim()) return null;
      const args = ["commit-tree", tree, "-p", base, "-m", "Uncommitted changes"];
      return (yield* read(checkout, args, { env })).trim();
    },
    Effect.catchTags({ PlatformError: ({ message }) => Effect.fail(unreadable(message)) }),
  );

  /** The files in Git LFS whose version in `head` none of `parents` has. */
  const readLfsPaths = Effect.fnUntraced(function* (
    store: string,
    parents: ReadonlyArray<string>,
    head: string,
  ) {
    let paths: ReadonlyArray<string> | undefined;
    for (const parent of parents) {
      const changed = new Set(
        split(
          yield* read(store, [
            `--git-dir=${store}`,
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--diff-filter=d",
            // Every change to such a file changes this line of its pointer.
            "-G^oid sha256:[0-9a-f]{64}$",
            parent,
            head,
          ]),
        ),
      );
      paths = paths === undefined ? [...changed] : paths.filter((entry) => changed.has(entry));
      if (paths.length === 0) break;
    }
    return paths ?? [];
  });

  const packFound = Effect.fn("BoatLocalWork.packFound")(function* (
    found: Effect.Success<ReturnType<typeof inspect>>,
    includeUncommitted: boolean,
  ): Effect.fn.Return<PackedLocalWork, BoatThreadSendError, Scope.Scope> {
    const { base, branch, folder, status } = found;
    const bundlePath = path.join(folder, "bundle");
    if (base === null) return { sent: describe(found), branch, start: null, bundlePath };
    if (includeUncommitted && status.conflicts > 0) {
      return yield* failed({ reason: "local-work-conflicts" });
    }
    const { commits, cwd, remotes } = found;
    const files = [...status.changed, ...status.untracked];
    const store = yield* makeStore(cwd, folder);
    let uncommitted: string | null = null;
    if (includeUncommitted && base.checkout !== null && files.length > 0) {
      yield* requireSize(base.checkout, files);
      uncommitted = yield* snapshot(store, base.checkout, base.commit, status.nestedRepositories);
    }
    const hasBundle = commits.count > 0 || uncommitted !== null;
    let lfsPaths: ReadonlyArray<string> = [];
    if (hasBundle) {
      const head = uncommitted ?? base.commit;
      yield* execute(store, [`--git-dir=${store}`, "update-ref", BUNDLE_REF, head]);
      const onGitHub = yield* read(cwd, [
        "for-each-ref",
        "--format=^%(objectname)",
        ...remotes.map((remote) => `refs/remotes/${remote}`),
      ]);
      yield* execute(
        store,
        [
          `--git-dir=${store}`,
          "-c",
          "pack.compression=1",
          "bundle",
          "create",
          "--quiet",
          bundlePath,
          "--stdin",
        ],
        { stdin: `${BUNDLE_REF}\n${onGitHub}` },
      );
      const bytes = yield* fs.stat(bundlePath).pipe(
        Effect.map(({ size }) => Number(size)),
        Effect.mapError(({ message }) => unreadable(message)),
      );
      if (bytes > MAX_BUNDLE_BYTES) {
        return yield* failed({
          reason: "local-work-too-large",
          bytes,
          maxBytes: MAX_BUNDLE_BYTES,
          hasUncommitted: uncommitted !== null,
          githubBranch: null,
        });
      }
      lfsPaths = yield* readLfsPaths(store, commits.parents, head);
    }
    // GitHub can have the commit without having it on this branch.
    let isOnGitHub = false;
    for (const remote of branch === null ? [] : remotes) {
      isOnGitHub ||= yield* execute(
        cwd,
        ["merge-base", "--is-ancestor", base.commit, `refs/remotes/${remote}/${branch}`],
        { allowNonZeroExit: true },
      ).pipe(Effect.map(({ exitCode }) => exitCode === 0));
    }
    const hasUncommitted = uncommitted !== null;
    return {
      sent: describe(found, { hasUncommitted, lfsPaths }),
      branch,
      start:
        hasBundle || !isOnGitHub
          ? { commit: base.commit, parents: commits.parents, hasBundle, hasUncommitted }
          : null,
      bundlePath,
    };
  });

  const pack: LocalWork["Service"]["pack"] = Effect.fn("BoatLocalWork.pack")(function* (input) {
    const found = yield* inspect(input);
    return yield* packFound(found, input.includeUncommitted).pipe(
      namesGitHubBranch(found.githubBranch),
    );
  });

  return LocalWork.of({
    read: Effect.fn("BoatLocalWork.read")((input: BoatReadLocalWorkInput) =>
      inspect(input).pipe(
        Effect.map((found) => describe(found)),
        Effect.scoped,
      ),
    ),
    pack,
  });
});

export const layer = Layer.effect(LocalWork, make);
