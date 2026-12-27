import {
  BoatThreadBranchError,
  type BoatCreateThreadBranchInput,
  type BoatCreateThreadBranchResult,
} from "@t3tools/contracts/boat";
import { branchNameFromTitle } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BoatThreadCopies from "./BoatThreadCopies.ts";
import { gitHubRepository } from "./BoatThreadVms.ts";
import * as CheckoutWork from "./CheckoutWork.ts";
import { cloneRemotes } from "./LocalWork.ts";
import { readBundleHeader, type ThreadBundle } from "./threadBundle.ts";
import { BUNDLE_REF } from "./ThreadVmLocalWork.ts";

const BRANCH_PREFIX = "t3code/cloud/";
const MAX_BRANCHES_OF_A_NAME = 100;
/** A small file can unpack into any size, or into a folder that contains itself many times. */
const MAX_OBJECTS = 200_000;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
/** The modes in Git's list of changes. */
const DELETED = "000000";
const SUBMODULE = "160000";
/** Git reads a file above this in pieces and not at once. */
const BIG_FILE_BYTES = 50 * 1024 * 1024;
/** Git refuses to take more memory at once, such as for a tree that says it has 50 GB. */
const GIT_ALLOC_LIMIT = "512m";

/** Keeps a command that adds commits from starting other work in the user's repository. */
const QUIET_FETCH = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.writeCommitGraph=false",
  "fetch",
  "--quiet",
  "--no-tags",
  "--no-write-fetch-head",
  "--no-recurse-submodules",
];

/**
 * Makes branches of the work that cloud threads left. In the user's checkout it adds commits and one
 * new branch. It changes no file, no index and no branch that exists, and runs no hook.
 */
export class BoatThreadBranches extends Context.Service<
  BoatThreadBranches,
  {
    readonly create: (
      input: BoatCreateThreadBranchInput,
    ) => Effect.Effect<BoatCreateThreadBranchResult, BoatThreadBranchError>;
  }
>()("t3/boat/BoatThreadBranches") {}

type PlainReason = Exclude<BoatThreadBranchError["failure"]["reason"], "git-failed">;
const failed = (reason: PlainReason, cause?: unknown) =>
  new BoatThreadBranchError({
    failure: { reason },
    ...(cause === undefined ? {} : { cause }),
  });

const make = Effect.gen(function* () {
  const { execute, find, makeStore, read, readWorktrees } = yield* CheckoutWork.make;
  const copies = yield* BoatThreadCopies.BoatThreadCopies;
  const projects = yield* ProjectService.ProjectService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const fs = yield* FileSystem.FileSystem;
  /** By the repository, which several projects can share. */
  const locks = yield* KeyedLock.make<string>();

  const readProject = Effect.fn("BoatThreadBranches.readProject")(function* ({
    projectId,
  }: BoatCreateThreadBranchInput) {
    const project = yield* projects.getById(projectId).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(() => failed("project-not-found")),
    );
    const identity = yield* enrichment.readRepositoryIdentity(project.workspaceRoot);
    const repository = gitHubRepository(identity);
    if (identity === null || repository === null) return yield* failed("other-repository");
    return { cwd: project.workspaceRoot, repository, remotes: cloneRemotes(identity) };
  });

  const lines = (output: string) => output.split("\n").filter((line) => line !== "");
  const succeeds = (cwd: string, args: ReadonlyArray<string>) =>
    execute(cwd, args, { allowNonZeroExit: true }).pipe(
      Effect.map(({ exitCode }) => exitCode === 0),
    );

  /**
   * The branch that an earlier call made of this commit, also with commits that the user added. One
   * that was made of other work can contain the commit too. The first entry of a branch's log tells.
   */
  const findBranch = Effect.fn("BoatThreadBranches.findBranch")(function* (
    cwd: string,
    head: string,
  ) {
    const branches = yield* find(cwd, [
      "for-each-ref",
      "--format=%(objectname) %(refname:lstrip=2)",
      `--contains=${head}`,
      `refs/heads/${BRANCH_PREFIX}`,
    ]);
    for (const line of lines(branches ?? "")) {
      const at = line.indexOf(" ");
      const branch = line.slice(at + 1);
      if (line.slice(0, at) === head) return branch;
      const log = yield* find(cwd, ["rev-list", "--walk-reflogs", `refs/heads/${branch}`, "--"]);
      if (lines(log ?? "").at(-1) === head) return branch;
    }
    return undefined;
  });

  /** Gets the commits that the work builds on. They land in the checkout without a ref. */
  const fetchBases = Effect.fn("BoatThreadBranches.fetchBases")(function* (
    cwd: string,
    remotes: ReadonlyArray<string>,
    bases: ReadonlyArray<string>,
  ) {
    const has = (base: string) => succeeds(cwd, ["cat-file", "-e", `${base}^{commit}`]);
    const missing = yield* Effect.filter(bases, (base) => Effect.map(has(base), (it) => !it));
    if (missing.length === 0) return;
    const env = { GIT_TERMINAL_PROMPT: "0" };
    let answers = false;
    for (const remote of remotes) {
      const args = [...QUIET_FETCH, remote, ...missing];
      const { exitCode } = yield* execute(cwd, args, { env, allowNonZeroExit: true });
      if (exitCode === 0) return;
      const asked = yield* execute(cwd, ["ls-remote", "--quiet", remote, "HEAD"], {
        env,
        allowNonZeroExit: true,
      });
      answers ||= asked.exitCode === 0;
    }
    return yield* failed(answers ? "base-missing" : "github-unreachable");
  });

  /** Unpacks the bundle next to the checkout and looks at what is in it. */
  const inspect = Effect.fn("BoatThreadBranches.inspect")(function* (
    cwd: string,
    store: string,
    { bundlePath }: BoatThreadCopies.HeldThreadWork,
    { bases, head, packStart }: ThreadBundle,
  ) {
    const inStore = (args: ReadonlyArray<string>, stdin?: string | Uint8Array) =>
      execute(store, [`--git-dir=${store}`, ...args], {
        allowNonZeroExit: true,
        env: { GIT_ALLOC_LIMIT },
        ...(stdin === undefined ? {} : { stdin }),
      }).pipe(
        // As when the answer is too long or takes too long.
        Effect.mapError((cause) => failed("not-accepted", cause)),
        Effect.filterOrFail(
          ({ exitCode }) => exitCode === 0,
          ({ stderr }) => failed("not-accepted", stderr.slice(0, 2000)),
        ),
        Effect.map(({ stdout }) => stdout),
      );
    const bundle = yield* fs
      .readFile(bundlePath)
      .pipe(Effect.mapError((cause) => failed("not-here-yet", cause)));
    // `--strict` is what a Git server does with a push: it refuses names like `.git/config`, links
    // that Git calls unsafe, and objects that name missing ones.
    yield* inStore(
      [
        "-c",
        `core.bigFileThreshold=${BIG_FILE_BYTES}`,
        "index-pack",
        "--strict",
        "--fix-thin",
        "--threads=2",
        "--stdin",
      ],
      bundle.subarray(packStart),
    ).pipe(
      Effect.catch((error) =>
        find(cwd, ["config", "--get-regexp", "^remote\\..*\\.promisor$"]).pipe(
          Effect.flatMap((partial) =>
            Effect.fail(partial === null ? error : failed("partial-clone", error)),
          ),
        ),
      ),
    );
    if ((yield* inStore(["cat-file", "-t", head])).trim() !== "commit") {
      return yield* failed("not-accepted");
    }
    const objects = lines(
      yield* inStore(["rev-list", "--objects", "--no-object-names", head, "--not", ...bases]),
    );
    if (objects.length > MAX_OBJECTS) return yield* failed("not-accepted");
    const readSizes = Effect.fnUntraced(function* (oids: ReadonlyArray<string>) {
      if (oids.length === 0) return [];
      const output = yield* inStore(
        ["cat-file", "--batch-check=%(objectname) %(objectsize)"],
        `${oids.join("\n")}\n`,
      );
      return lines(output).map((line) => {
        const [oid = "", size] = line.split(" ");
        return { oid, size: Number(size) };
      });
    });
    // Git writes the paths of every file, so a folder that contains itself passes the limit for the
    // output of a command.
    const changes = CheckoutWork.splitPaths(
      yield* inStore(["diff-tree", "-r", "-z", "--raw", "--no-renames", bases[0]!, head]),
    ).filter((entry) => entry.startsWith(":"));
    if (changes.length > MAX_OBJECTS) return yield* failed("not-accepted");
    /** How many changed files have the same content. */
    const uses = new Map<string, number>();
    for (const change of changes) {
      const [, mode, , oid = ""] = change.split(" ");
      const isFile = mode !== DELETED && mode !== SUBMODULE;
      if (isFile) uses.set(oid, (uses.get(oid) ?? 0) + 1);
    }
    const own = new Set(objects);
    // A small file can name one that GitHub has thousands of times. One use of it can be a move.
    const known = [...uses.keys()].filter((oid) => !own.has(oid));
    const [ownSizes, knownSizes] = [yield* readSizes(objects), yield* readSizes(known)];
    const total = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0);
    const objectBytes = total(ownSizes.map(({ size }) => size));
    const fileBytes = total([
      ...ownSizes.map(({ oid, size }) => size * (uses.get(oid) ?? 0)),
      ...knownSizes.map(({ oid, size }) => size * ((uses.get(oid) ?? 1) - 1)),
    ]);
    // A size that is no number is over the limit too.
    if (!(objectBytes <= MAX_UNPACKED_BYTES && fileBytes <= MAX_UNPACKED_BYTES)) {
      return yield* failed("not-accepted");
    }
    yield* inStore(["update-ref", BUNDLE_REF, head]);
  });

  /** Never takes a name that is in use. */
  const makeBranch = Effect.fn("BoatThreadBranches.makeBranch")(function* (
    cwd: string,
    title: string,
    head: string,
  ) {
    const name = `${BRANCH_PREFIX}${branchNameFromTitle(title) || "thread"}`;
    const branches = yield* read(cwd, [
      "for-each-ref",
      "--format=%(refname:lstrip=2)",
      `refs/heads/${BRANCH_PREFIX}`,
    ]);
    // A checked-out branch without a commit has no ref, and would get all of this as its history.
    const checkedOut = (yield* readWorktrees(cwd)).flatMap(({ branch }) => branch ?? []);
    const taken = new Set([...lines(branches), ...checkedOut].map((it) => it.toLowerCase()));
    for (let count = 1; count <= MAX_BRANCHES_OF_A_NAME; count++) {
      const branch = count === 1 ? name : `${name}-${count}`;
      if (taken.has(branch.toLowerCase())) continue;
      const ref = `refs/heads/${branch}`;
      // Git refuses it if somebody made the branch meanwhile.
      const none = "0".repeat(head.length);
      yield* read(cwd, [
        "update-ref",
        // `findBranch` reads it, also where the user keeps no logs.
        "--create-reflog",
        "-m",
        "branch: Created by T3 Code",
        ref,
        head,
        none,
      ]);
      return branch;
    }
    return yield* new CheckoutWork.CheckoutWorkError({
      message: `There are too many branches named ${name}.`,
    });
  });

  const create = Effect.fn("BoatThreadBranches.create")(
    function* (input: BoatCreateThreadBranchInput) {
      const { cwd, remotes, repository } = yield* readProject(input);
      const work = yield* copies.takeWork(input);
      if (work.repository.toLowerCase() !== repository.toLowerCase()) {
        return yield* failed("other-repository");
      }
      const bundle = yield* readBundleHeader(work.bundlePath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.mapError((cause) => failed("not-here-yet", cause)),
      );
      if (bundle === null) return yield* failed("not-accepted");
      const { savedAt, isNewest } = work;
      const commonDir = yield* read(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      return yield* locks.withLock(
        commonDir,
        Effect.gen(function* () {
          const existing = yield* findBranch(cwd, bundle.head);
          if (existing !== undefined) {
            return { branch: existing, created: false, savedAt, isNewest };
          }
          yield* fetchBases(cwd, remotes, bundle.bases);
          const store = yield* makeStore(cwd, work.folder);
          yield* inspect(cwd, store, work, bundle);
          yield* read(cwd, ["-c", "protocol.file.allow=always", ...QUIET_FETCH, store, BUNDLE_REF]);
          const branch = yield* makeBranch(cwd, work.title, bundle.head);
          return { branch, created: true, savedAt, isNewest };
        }),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.scoped,
        Effect.catchTags({
          CheckoutWorkError: ({ message }) =>
            Effect.fail(new BoatThreadBranchError({ failure: { reason: "git-failed", message } })),
        }),
        Effect.tapError((cause) =>
          Effect.logWarning("Could not make a branch of a cloud thread's work", { cause }),
        ),
      ),
  );

  return BoatThreadBranches.of({ create });
});

export const layer = Layer.effect(BoatThreadBranches, make);
