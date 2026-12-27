import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import {
  EnvironmentId,
  ForwardCompatibleOptional,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadLaunchInput, ThreadGroup } from "./orchestrationV2.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { SecretReference } from "./secretReference.ts";
import { ThreadPullRequestKey } from "./threadPullRequest.ts";

/** What a Boat API key must be allowed to do for cloud threads. */
export const BOAT_KEY_ACTIONS = [
  "sandbox.create",
  "sandbox.read",
  "sandbox.fork",
  "sandbox.resume",
  "sandbox.stop",
  "sandbox.update",
  "sandbox.delete-own",
  "exec",
  "account.read",
  "snapshot.read",
] as const;
export const BoatKeyAction = Schema.Literals(BOAT_KEY_ACTIONS);
export type BoatKeyAction = typeof BoatKeyAction.Type;

// Every Boat key starts like this, so the key of another service is never sent to Boat. Printable
// ASCII only, so a key always fits in a header.
export const BoatApiKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^boat_[!-~]+$/),
);

/**
 * Reads what only a newer server sends as `fallback`. `boat.subscribe` sends everything at once, so
 * one new reason or state would otherwise take all of it away from an older client.
 */
const readUnknownAs = <S extends Schema.Top>(schema: S, fallback: S["Type"]) =>
  Schema.Union([
    schema,
    Schema.Unknown.pipe(
      Schema.decodeTo(Schema.toType(schema), {
        decode: SchemaGetter.succeed(fallback),
        encode: SchemaGetter.forbidden(() => "Only a known value is sent."),
      }),
    ),
  ]);

/** The account behind a Boat key, as Boat's `GET /limits` reports it. */
export const BoatAccount = Schema.Struct({
  /** Null when Boat names no plan this build knows how to show. */
  plan: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("trial") }),
      Schema.Struct({ kind: Schema.Literal("paid"), monthlyDollars: Schema.Number }),
      Schema.Struct({ kind: Schema.Literal("unlimited") }),
    ]),
  ),
  /** Included compute in hours of a `default` VM; a `small` one uses half. Null when unlimited. */
  compute: Schema.NullOr(
    Schema.Struct({ totalHours: Schema.Number, remainingHours: Schema.Number }),
  ),
  sandboxes: Schema.Struct({ running: Schema.Number, limit: Schema.Number }),
  canStart: Schema.Boolean,
  /** Boat's own English sentence on why nothing can start; null when it gives none. */
  startBlockedReason: Schema.NullOr(Schema.String),
});
export type BoatAccount = typeof BoatAccount.Type;

/** Why a call to Boat failed, for any call. */
const KnownBoatProblem = Schema.Union([
  Schema.Struct({
    reason: Schema.Literals([
      "key-missing",
      /** The key's secret provider could not be read. */
      "key-unreadable",
      "key-refused",
      "payment-required",
      /** As many sandboxes run as the account may run at once. Waiting does not help. */
      "too-many-running",
      "unreachable",
      "unexpected-answer",
    ]),
  }),
  Schema.Struct({
    reason: Schema.Literal("key-not-allowed"),
    /** What the refused call needs, of which the key lacks at least one. */
    actions: Schema.Array(BoatKeyAction),
  }),
  Schema.Struct({
    reason: Schema.Literal("limit-reached"),
    retryAfterSeconds: Schema.NullOr(Schema.Number),
  }),
]);
export const BoatProblem = readUnknownAs(KnownBoatProblem, { reason: "unexpected-answer" });
export type BoatProblem = typeof BoatProblem.Type;

export const BoatAccountStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("no-key") }),
  Schema.Struct({ status: Schema.Literal("ready"), account: BoatAccount }),
  Schema.Struct({ status: Schema.Literal("unavailable"), problem: BoatProblem }),
]);
export type BoatAccountStatus = typeof BoatAccountStatus.Type;

export const BoatAccountInput = Schema.Struct({
  /** Reads the account with this key, which is not saved, instead of the saved one. */
  apiKey: Schema.optionalKey(Schema.Union([Schema.RedactedFromValue(BoatApiKey), SecretReference])),
});
export type BoatAccountInput = typeof BoatAccountInput.Type;

export const BoatSetUpTemplateInput = Schema.Struct({
  /** Also builds a new template when the current one can be used, and then replaces that one. */
  again: Schema.optionalKey(Schema.Boolean),
});
export type BoatSetUpTemplateInput = typeof BoatSetUpTemplateInput.Type;

export const BoatAgentSourceEnd = readUnknownAs(
  Schema.Literals([
    /** The agreement was for another Boat API key. */
    "key-changed",
    /** Another machine became the source or switched it off, or the template was made anew. */
    "changed-elsewhere",
    "unknown",
  ]),
  "unknown",
);
export type BoatAgentSourceEnd = typeof BoatAgentSourceEnd.Type;

const BoatTemplateFailure = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("boat"), problem: BoatProblem }),
  Schema.Struct({
    reason: Schema.Literals([
      /** This server's version was never released, so a VM cannot install it. */
      "version-not-released",
      "timed-out",
    ]),
  }),
  /** `message` is a sentence for the user on what went wrong on the VM, in English. */
  Schema.Struct({ reason: Schema.Literal("install-failed"), message: Schema.String }),
  /** One of the user's setup commands. */
  Schema.Struct({
    reason: Schema.Literal("command-failed"),
    /** Only for a client that may change settings, because the output can hold a secret. */
    command: Schema.optionalKey(Schema.String),
    /** Its last lines. Only for the same clients. */
    output: Schema.optionalKey(Schema.String),
    /** Null when it took too long. */
    exitCode: Schema.NullOr(Schema.Int),
  }),
]);
export type BoatTemplateFailure = typeof BoatTemplateFailure.Type;

const KnownBoatTemplate = Schema.Union([
  /** No key is saved, or Boat has not been asked yet. */
  Schema.Struct({ status: Schema.Literals(["no-key", "checking", "missing"]) }),
  Schema.Struct({ status: Schema.Literal("unavailable"), problem: BoatProblem }),
  Schema.Struct({
    status: Schema.Literal("building"),
    phase: Schema.Literals(["starting", "installing", "running-commands", "stopping"]),
    /** The template that this one replaces starts threads until then. */
    replacesUsable: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    /** The T3 Code version on it. */
    version: Schema.String,
    /** Another version than this server's. No VM starts from it until it is set up again. */
    outdated: Schema.Boolean,
    /**
     * The environment id of the server whose agent files every thread VM gets. Without it nothing is
     * handed over. This server is named only if its own user agreed to it with the current Boat key.
     */
    agentSource: Schema.optionalKey(EnvironmentId),
    /** Why this server stopped being the source without its user saying so. Gone once they decide. */
    agentSourceEnded: Schema.optionalKey(BoatAgentSourceEnd),
    /** This server's setup commands are not the ones that ran on it. */
    setupCommandsChanged: Schema.optionalKey(Schema.Boolean),
    /** Why this server could not replace it the last time. It still starts threads. */
    replaceFailure: Schema.optionalKey(BoatTemplateFailure),
  }),
  Schema.Struct({
    /** And no template is there that starts threads. */
    status: Schema.Literal("failed"),
    failure: BoatTemplateFailure,
  }),
]);
/**
 * The template is a stopped VM with T3 Code and the user's tools. Every thread VM is a fork of it.
 */
export const BoatTemplate = readUnknownAs(KnownBoatTemplate, { status: "checking" });
export type BoatTemplate = typeof BoatTemplate.Type;

const KnownBoatThreadVmFailure = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("boat"), problem: BoatProblem }),
  Schema.Struct({
    reason: Schema.Literals([
      "project-not-found",
      "project-not-on-github",
      "template-missing",
      "template-outdated",
      /** The VM or its T3 Code did not come up. */
      "vm-failed",
      "timed-out",
    ]),
  }),
  /** The VM could not get the project. `message` is its sentence for the user, in English. */
  Schema.Struct({ reason: Schema.Literal("project-failed"), message: Schema.String }),
]);
export const BoatThreadVmFailure = readUnknownAs(KnownBoatThreadVmFailure, { reason: "vm-failed" });
export type BoatThreadVmFailure = typeof BoatThreadVmFailure.Type;

/** A VM that this server started for a thread since the server itself started. */
export const BoatThreadVm = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  state: readUnknownAs(
    Schema.Union([
      Schema.Struct({ phase: Schema.Literals(["starting", "booting", "cloning", "ready"]) }),
      Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadVmFailure }),
    ]),
    { phase: "booting" },
  ),
});
export type BoatThreadVm = typeof BoatThreadVm.Type;

export const BoatThreadSendFailure = readUnknownAs(
  Schema.Union([
    /** The VM did not start or cannot be reached. */
    KnownBoatThreadVmFailure,
    /** The VM has no agent that offers this model. The message was not sent. */
    Schema.Struct({ reason: Schema.Literal("model-unavailable"), model: Schema.String }),
    /**
     * The VM has the agent, and it reports an error or no sign-in. The message was not sent. Boat
     * writes the sign-ins when a VM starts, so only a new VM is sure to have the one that the user
     * renewed since.
     */
    Schema.Struct({ reason: Schema.Literal("agent-unavailable"), agent: Schema.String }),
    /** The VM does not have the thread and said why, in English. */
    Schema.Struct({ reason: Schema.Literal("refused"), message: Schema.String }),
    Schema.Struct({
      reason: Schema.Literals([
        /** The VM stopped answering, so it may have the message. Another try cannot send it twice. */
        "no-answer",
        /** Only a newer server knows this one. */
        "unknown",
      ]),
    }),
  ]),
  { reason: "unknown" },
);
export type BoatThreadSendFailure = typeof BoatThreadSendFailure.Type;

export const BOAT_SEND_TEXT_START_MAX_CHARS = 300;

/** How many paths each list of `BoatLocalWork` names. The likely secrets, such as `.env`, come first. */
export const BOAT_LOCAL_WORK_MAX_PATHS = 20;

const LIKELY_SECRET =
  /(^|\/)(\.env[^/]*|id_[^/]*|[^/]*(secret|credential)[^/]*|[^/]*\.(pem|key))$/i;
export const isLikelySecret = (path: string) => LIKELY_SECRET.test(path);

export const BoatReadLocalWorkInput = Schema.Struct({
  projectId: ProjectId,
  /** The draft's base branch, or null for what the project's folder has checked out. */
  baseRef: Schema.NullOr(GitRefName),
});
export type BoatReadLocalWorkInput = typeof BoatReadLocalWorkInput.Type;

/**
 * What the base has and GitHub lacks, as of the checkout's last fetch, or what a send took of it.
 * Nothing for a base that is not a local branch, such as `origin/main`.
 */
export const BoatLocalWork = Schema.Struct({
  commits: NonNegativeInt,
  /**
   * The folder that has the base checked out, whose files the rest is about. Null when none has, and
   * then only commits can go along.
   */
  checkout: Schema.NullOr(Schema.String),
  /** For a send 0 also when it was asked to leave the uncommitted part. The same for untracked ones. */
  changedFiles: NonNegativeInt,
  untrackedFiles: NonNegativeInt,
  /** The first of the untracked files, to show that one like `.env.local` goes along. */
  untrackedPaths: Schema.Array(Schema.String),
  /**
   * Files with an unresolved merge conflict. With any, a send that asks for the uncommitted part is
   * refused. An older server does not count them.
   */
  conflictedFiles: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /**
   * Whether the checkout is in a merge that nobody committed yet, also with every conflict resolved.
   * It counts as a conflict. An older server does not look for it.
   */
  hasUnfinishedMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * The base's branch on GitHub, which a send without `localWork` can start from. Null if GitHub has
   * none, for a base that is not a local branch, and from an older server.
   */
  githubBranch: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** What the VM does not get. */
  leftBehind: Schema.Struct({
    /** Does not count an ignored folder or what is in it. */
    ignoredFiles: NonNegativeInt,
    ignoredPaths: Schema.Array(Schema.String),
    /**
     * Changed Git LFS files, for a send only. The VM has their pointers, and their contents if
     * those were pushed.
     */
    lfsPaths: Schema.Array(Schema.String),
    /** Changed submodules, and repositories inside this one that it does not track. */
    submodulePaths: Schema.Array(Schema.String),
  }),
});
export type BoatLocalWork = typeof BoatLocalWork.Type;

/** The first message of a cloud thread, which this server keeps until the VM has it. */
export const BoatThreadSend = Schema.Struct({
  /** The VM's environment. */
  environmentId: EnvironmentId,
  projectId: ProjectId,
  /** The id that the thread has on the VM. */
  threadId: ThreadId,
  title: Schema.String,
  /** At most `BOAT_SEND_TEXT_START_MAX_CHARS` of the message. Null once it is sent. */
  textStart: Schema.NullOr(Schema.String),
  /** Empty once it is sent. */
  attachments: Schema.Array(Schema.Struct({ name: Schema.String, sizeBytes: NonNegativeInt })),
  createdAt: IsoDateTime,
  /** Null for the VM's default model, in a send that an agent started on an older server. */
  modelSelection: Schema.NullOr(ModelSelection),
  /** Null for the VM's own default, and from an older server. */
  runtimeMode: Schema.NullOr(RuntimeMode).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The group that the thread starts in. Null for none, and from an older server. */
  group: Schema.NullOr(ThreadGroup).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Null when the send did not ask for it. */
  localWork: Schema.NullOr(BoatLocalWork).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  state: readUnknownAs(
    Schema.Union([
      Schema.Struct({
        phase: Schema.Literal("waiting"),
        /** How far the VM is. */
        vm: Schema.Literals(["starting", "booting", "cloning"]),
      }),
      /** The VM is ready, or wakes, and gets the attachments and the message. */
      Schema.Struct({ phase: Schema.Literal("delivering") }),
      /** The VM has confirmed that it has the thread. */
      Schema.Struct({ phase: Schema.Literal("sent"), sentAt: IsoDateTime }),
      Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadSendFailure }),
      /** Only a newer server knows this one. */
      Schema.Struct({ phase: Schema.Literal("unknown") }),
    ]),
    { phase: "unknown" },
  ),
});
export type BoatThreadSend = typeof BoatThreadSend.Type;

/**
 * `missing` means that the source could not give the VM its latest version. `not-removed` means that
 * no server is the source any more, and what one brought is still there.
 */
export const BoatAgentFilesProblemKind = readUnknownAs(
  Schema.Literals(["missing", "not-removed"]),
  "missing",
);
export type BoatAgentFilesProblemKind = typeof BoatAgentFilesProblemKind.Type;

/** A VM that this server could not bring up to date. Its next wake through this server tries again. */
export const BoatAgentFilesProblem = Schema.Struct({
  environmentId: EnvironmentId,
  /** The instructions, skills and other files. */
  files: Schema.optionalKey(BoatAgentFilesProblemKind),
  /** T3 Code's settings, such as the MCP servers. */
  settings: Schema.optionalKey(BoatAgentFilesProblemKind),
  /**
   * The `deny` and `ask` rules of the user's Claude, which count in full access too. They are `missing`,
   * or were `unreadable` when the VM had none, or `incomplete` because one of them cannot go along.
   */
  rules: Schema.optionalKey(
    readUnknownAs(Schema.Literals(["missing", "unreadable", "incomplete"]), "missing"),
  ),
  /** When the newest of them began. A repeat that fails in the same way does not change it. */
  since: IsoDateTime,
});
export type BoatAgentFilesProblem = typeof BoatAgentFilesProblem.Type;

/**
 * What a cloud thread's checkout has and GitHub lacks: the commits of its branch, and its uncommitted
 * and new files. Without what the user sent along with the thread. Ignored files only show in `leftOut`.
 */
export const BoatThreadWork = Schema.Struct({
  state: readUnknownAs(
    Schema.Literals([
      /** GitHub has all of the checkout's branch. `leftOut` can still have entries. */
      "none",
      /** This server has it, and `boat.createThreadBranch` makes a branch of it. */
      "saved",
      /** The VM saved it, and this server could not get it yet. It tries again, also in that call. */
      "coming",
      /** Only the VM has it. */
      "too-large",
      /** The VM could not read its checkout, so there may be something. */
      "unreadable",
    ]),
    "unreadable",
  ),
  /**
   * When the VM saved the work that this server has. Null when it has none. In a state other than
   * `saved` it is an earlier version, of which `boat.createThreadBranch` makes a branch as well. With
   * `none` it can be work that `leftOut` names now.
   */
  savedAt: Schema.NullOr(IsoDateTime),
  /** The VM's branch, or null when none was checked out. */
  branch: Schema.NullOr(Schema.String),
  commits: NonNegativeInt,
  /** Changed and new files that no commit has. They arrive as one more commit. */
  uncommittedFiles: NonNegativeInt,
  /** All of it, commits included. */
  changedFiles: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  /** What only the VM has. */
  leftOut: Schema.Array(
    Schema.Struct({
      reason: readUnknownAs(
        Schema.Literals([
          "too-large",
          /** Files with a merge conflict that is not resolved. */
          "conflict",
          "submodule",
          /** A repository inside the checkout that is no submodule. */
          "nested-repository",
          /** The contents of files in Git LFS, or uncommitted changes to such files. */
          "lfs",
          /** Uncommitted changes to files that another Git filter converts, as with git-crypt. */
          "filter",
          /** Versions of files that were staged before the files changed again. */
          "staged",
          /** Other checkouts of the repository with uncommitted changes. `paths` has their folders. */
          "other-worktrees",
          /**
           * Commits on other branches, or in another checkout without a branch. `count` counts the
           * commits and `paths` is empty.
           */
          "other-branches",
          "stash",
          /**
           * What Git ignores in the thread's checkout. A folder counts as one and its path ends with a
           * slash. Almost every VM has some, such as `node_modules/`, and `.env` files are here too.
           */
          "ignored",
          /** Only a newer server knows this one. */
          "other",
        ]),
        "other",
      ),
      count: NonNegativeInt,
      /** The first few. */
      paths: Schema.Array(Schema.String),
    }),
  ),
});
export type BoatThreadWork = typeof BoatThreadWork.Type;

/** How many copies `boat.subscribeThreadCopies` lists. `boat.readThreadCopies` has all of them. */
export const BOAT_LISTED_COPIES = 100;

/**
 * This server's copy of a cloud thread, which its VM made before it stopped. Read it with the
 * `peerLinks.` calls that read a linked environment's thread. They wake nothing.
 */
export const BoatThreadCopy = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** The snapshot that `peerLinks.subscribeThread` sends has the same one, if it comes from this copy. */
  copyId: Schema.String,
  title: Schema.String,
  projectId: ProjectId,
  projectTitle: Schema.String,
  /** `<owner>/<repository>` on GitHub. */
  repository: Schema.String,
  /** How the last run ended. `unfinished` waits for the user, a timer or a usage limit. */
  outcome: readUnknownAs(
    Schema.Literals([
      "completed",
      "failed",
      "interrupted",
      "cancelled",
      "unfinished",
      /** The thread has no run, or only a newer server knows this one. */
      "none",
    ]),
    "none",
  ),
  /** The thread has a question or an approval that only the user can answer. */
  needsAnswer: Schema.Boolean,
  /** When the last run ended. Null when it did not end. */
  endedAt: Schema.NullOr(IsoDateTime),
  /** When the user started the thread. Absent when this version cannot read what the VM wrote. */
  createdAt: ForwardCompatibleOptional(IsoDateTime),
  /**
   * The next eight are as in the thread's shell when the VM made the copy. One is absent when this
   * version cannot read what the VM wrote. Null means that the thread is not archived, and so on.
   */
  modelSelection: ForwardCompatibleOptional(ModelSelection),
  archivedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  settledAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  snoozedUntil: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  snoozedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  lastVisitedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  pinnedAt: ForwardCompatibleOptional(Schema.NullOr(IsoDateTime)),
  group: ForwardCompatibleOptional(Schema.NullOr(ThreadGroup)),
  savedAt: IsoDateTime,
  /**
   * What only the VM has. Always `tool-output`, `diffs`, `attachments` and `child-threads`. Also
   * `earlier-turns` for a thread that was too long, and `other-threads` when the user started more
   * than one on the VM.
   */
  missing: Schema.Array(Schema.String),
  /**
   * `current`: this is how the thread ended, as far as Boat knew when this server last asked
   * (`askedAt`). After `older` the VM ran on. No VM is ever deleted because of it.
   */
  freshness: readUnknownAs(Schema.Literals(["current", "older", "unknown"]), "unknown"),
  /** Null unless `freshness` is `unknown`. */
  unknownBecause: Schema.Union([
    Schema.Null,
    readUnknownAs(
      Schema.Literals([
        /** The VM is on, so the thread can go on there. */
        "vm-on",
        /** Its last start failed. */
        "vm-failed",
        /** The VM stopped again, and this server has not looked at its disk since. */
        "not-looked",
        /** This server could not get what the VM left at its last stop. It tries again. */
        "look-failed",
        /**
         * What the VM left at its last stop is damaged, or needs another version of T3 Code here. Also
         * when this server could not read its own copy. It gets that again if the VM's disk has it.
         */
        "not-readable",
        /** The VM's disk or its last stop does not show whether the thread went on. */
        "not-proven",
        /** Boat has no such VM, see `disk`. */
        "not-found",
        /** Several VMs have this id, so this server reads none of them. */
        "several-vms",
      ]),
      "not-proven",
    ),
  ]),
  /**
   * `kept` also while the VM runs. Boat deleted the disk of an `expired` one. `not-found` was deleted
   * by hand, or the saved key belongs to another account. Neither of the two can wake.
   */
  disk: readUnknownAs(Schema.Literals(["kept", "expired", "not-found"]), "kept"),
  /** Boat keeps the disk of a stopped VM at least until then. Null while it runs or is gone. */
  diskKeptUntil: Schema.NullOr(IsoDateTime),
  /**
   * As of `savedAt` of the copy. Null when the VM ran a T3 Code that did not look, so there may be
   * something.
   */
  work: Schema.NullOr(BoatThreadWork).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type BoatThreadCopy = typeof BoatThreadCopy.Type;

export const BoatThreadCopies = Schema.Struct({
  /** The newest first by `savedAt`. A subscription has `BOAT_LISTED_COPIES` at most. A `sent` one in `sends` can be the same thread. */
  copies: Schema.Array(BoatThreadCopy),
  copyCount: NonNegativeInt,
  /**
   * When Boat last said what the VMs do, which all of `freshness`, `disk` and `diskKeptUntil` depend
   * on. Null since the server started without an answer. An old time means that nobody knows by now.
   */
  askedAt: Schema.NullOr(IsoDateTime),
  /**
   * `key-not-allowed` when the saved key lacks `snapshot.read`, else null. Finished threads then stay
   * on their VMs, and everything else works. `Null` is first, because `BoatProblem` reads any value.
   */
  problem: Schema.Union([Schema.Null, BoatProblem]),
});
export type BoatThreadCopies = typeof BoatThreadCopies.Type;

/**
 * `boat.subscribeThreadCopies` sends it at the start and after a change, at most once in 2 seconds.
 * Without `copies` they are as before. Boat is asked every minute at times, and the list is large.
 */
export const BoatThreadCopiesUpdate = Schema.Struct({
  ...BoatThreadCopies.fields,
  copies: Schema.optionalKey(BoatThreadCopies.fields.copies),
});
export type BoatThreadCopiesUpdate = typeof BoatThreadCopiesUpdate.Type;

export const BoatDeleteThreadCopyInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /**
   * For the thread that the VM was made for, which goes with its VM. The server then drops all it has of
   * the VM and never shows or wakes it again. Without it only this thread's copy and message go.
   */
  forgetsVm: Schema.optionalKey(Schema.Boolean),
  /**
   * Leaves a copy that has work which GitHub lacks, and only drops the message. For a delete that this
   * client did not ask the user about. Has no effect with `forgetsVm`.
   */
  keepsWork: Schema.optionalKey(Schema.Boolean),
});
export type BoatDeleteThreadCopyInput = typeof BoatDeleteThreadCopyInput.Type;

/** The thread that the VM was made for. Another thread on it is deleted like one of a linked machine. */
export const BoatDeleteThreadInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /**
   * When this server's key may not delete the VM, fails with `key-not-allowed` and changes nothing. For
   * a user whose other machine can have the right key and cannot be asked now.
   */
  onlyWithVm: Schema.optionalKey(Schema.Boolean),
});
export type BoatDeleteThreadInput = typeof BoatDeleteThreadInput.Type;

export const BoatDeleteThreadResult = Schema.Struct({
  /** `not-found` when Boat had no such VM any more, or never had one. */
  vm: Schema.Literals(["deleted", "not-found", "kept"]),
  /** Null unless `vm` is `kept`. The user can delete that VM on Boat's page. */
  keptBecause: Schema.Union([
    Schema.Null,
    readUnknownAs(
      Schema.Literals([
        /** Boat lets a key delete only the VMs that it created. */
        "key-not-allowed",
        /** The VM could be something else, such as a copy that the user made of it by hand. */
        "not-certain",
      ]),
      "not-certain",
    ),
  ]),
});
export type BoatDeleteThreadResult = typeof BoatDeleteThreadResult.Type;

export const BoatDeleteThreadFailure = readUnknownAs(
  Schema.Union([
    /**
     * Nothing has changed. `boat.deleteThreadCopy` with `forgetsVm` deletes the thread in T3 Code
     * without Boat.
     */
    Schema.Struct({ reason: Schema.Literal("boat"), problem: BoatProblem }),
    Schema.Struct({
      reason: Schema.Literals([
        /** The VM was made for another thread, so nothing has changed. */
        "other-thread",
        /** The VM is dealt with, but this server could not write to its disk. Another try can work. */
        "not-saved",
        /** Only a newer server knows this one. */
        "unknown",
      ]),
    }),
  ]),
  { reason: "unknown" },
);
export type BoatDeleteThreadFailure = typeof BoatDeleteThreadFailure.Type;

export class BoatDeleteThreadError extends Schema.TaggedError<BoatDeleteThreadError>()(
  "BoatDeleteThreadError",
  { failure: BoatDeleteThreadFailure, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    switch (this.failure.reason) {
      case "boat":
        return "Boat did not delete the cloud VM. Nothing has changed.";
      case "other-thread":
        return "This cloud VM belongs to another thread. Nothing has changed.";
      case "not-saved":
        return "The thread could not be removed from this server's disk. Try again.";
      case "unknown":
        return "The cloud thread could not be deleted.";
    }
  }
}

export const BoatReadVmOwnerInput = Schema.Struct({
  environmentId: EnvironmentId,
  /** The oldest thread that the client saw on the VM. It counts when the server knows of none. */
  oldestThreadId: ThreadId,
});
export type BoatReadVmOwnerInput = typeof BoatReadVmOwnerInput.Type;

export const BoatReadThreadLossesInput = Schema.Struct({
  /** The one that the user wants to delete. */
  threadId: ThreadId,
});
export type BoatReadThreadLossesInput = typeof BoatReadThreadLossesInput.Type;

/** What would go with a cloud VM, as its own server sees it now. */
export const BoatThreadLosses = Schema.Struct({
  /**
   * The oldest thread there. Null when the VM has none, could not tell, or is no cloud VM.
   */
  threadId: Schema.NullOr(ThreadId),
  /** How many threads the user has on the VM besides the one that was asked for. */
  otherThreads: NonNegativeInt,
  /**
   * As in the thread's copy, where `saved` here only means that there is some and `savedAt` is null.
   * Null when nobody could look. If the VM no longer has the thread, it is about the oldest one there.
   */
  work: Schema.NullOr(BoatThreadWork),
});
export type BoatThreadLosses = typeof BoatThreadLosses.Type;

export const BoatReadThreadPresenceInput = Schema.Struct({ threadId: ThreadId });
export type BoatReadThreadPresenceInput = typeof BoatReadThreadPresenceInput.Type;

export const BoatThreadPresence = Schema.Struct({
  /** `missing` when the machine's disk never had the thread, or is from before it. */
  state: Schema.Literals(["here", "deleted", "missing"]),
});
export type BoatThreadPresence = typeof BoatThreadPresence.Type;

export const BoatCreateThreadBranchInput = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** A project on this server whose folder is a checkout of the thread's repository. */
  projectId: ProjectId,
});
export type BoatCreateThreadBranchInput = typeof BoatCreateThreadBranchInput.Type;

export const BoatCreateThreadBranchResult = Schema.Struct({
  branch: Schema.String,
  /** False when an earlier call made it. It then still has the work, and what the user added. */
  created: Schema.Boolean,
  /** When the VM saved this work. */
  savedAt: IsoDateTime,
  /** Only true when Boat said during this call that nothing ran after `savedAt`. */
  isNewest: Schema.Boolean,
});
export type BoatCreateThreadBranchResult = typeof BoatCreateThreadBranchResult.Type;

export const BoatThreadBranchFailure = readUnknownAs(
  Schema.Union([
    Schema.Struct({
      reason: Schema.Literals([
        /** GitHub has all of it, or this server knows of none. */
        "no-work",
        /** It is too large, or the VM could not read it. */
        "only-on-vm",
        /** Boat did not give it now. Another try can work. */
        "not-here-yet",
        "project-not-found",
        /** The project's folder is no checkout of the thread's repository. */
        "other-repository",
        /** The work builds on a commit that neither the checkout nor GitHub has any more. */
        "base-missing",
        /**
         * The checkout knows so little of GitHub's branches that T3 cannot tell the work from the rest.
         * It works after a `git fetch` there.
         */
        "checkout-behind",
        /** The checkout lacks a commit, and GitHub did not answer or refused the sign-in. */
        "github-unreachable",
        /** The checkout is a partial clone, and Git needs a file that it lacks to read the work. */
        "partial-clone",
        /** The VM's file is damaged, too large or holds something that Git calls unsafe. */
        "not-accepted",
        /** Only a newer server knows this one. */
        "unknown",
      ]),
    }),
    /** Git's own words, in English. */
    Schema.Struct({ reason: Schema.Literal("git-failed"), message: Schema.String }),
  ]),
  { reason: "unknown" },
);
export type BoatThreadBranchFailure = typeof BoatThreadBranchFailure.Type;

/** No branch was made, and the checkout is as it was. */
export class BoatThreadBranchError extends Schema.TaggedError<BoatThreadBranchError>()(
  "BoatThreadBranchError",
  { failure: BoatThreadBranchFailure, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    const { failure } = this;
    switch (failure.reason) {
      case "no-work":
        return "This thread has no work that GitHub lacks.";
      case "only-on-vm":
        return "Only the cloud VM has this thread's work. Wake it to get the work.";
      case "not-here-yet":
        return "Boat did not give this thread's work. Try again.";
      case "project-not-found":
        return "This project does not exist.";
      case "other-repository":
        return "This project is not a checkout of the thread's repository.";
      case "base-missing":
        return "The work builds on a commit that GitHub no longer has.";
      case "checkout-behind":
        return "This checkout is too far behind GitHub. Fetch in it first, then try again.";
      case "github-unreachable":
        return "The checkout lacks a commit that the work builds on, and GitHub did not give it.";
      case "partial-clone":
        return "This checkout is a partial clone and lacks files that the work builds on.";
      case "not-accepted":
        return "The file with this thread's work is too large, damaged or not safe.";
      case "git-failed":
        return `Git could not make the branch: ${failure.message}`;
      case "unknown":
        return "The branch could not be made.";
    }
  }
}

/** This server could not write to its disk. */
export class BoatThreadCopyError extends Schema.TaggedError<BoatThreadCopyError>()(
  "BoatThreadCopyError",
  { environmentId: EnvironmentId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The copy of the cloud thread could not be deleted.";
  }
}

/** Sent whole at the start and after each change. */
export const BoatCloudState = Schema.Struct({
  template: BoatTemplate,
  threadVms: Schema.Array(BoatThreadVm),
  /**
   * Show each as its thread, under the same ids, until the VM's own list has that thread. The newest
   * 100 sent ones stay for 30 days or until Boat no longer has the VM, for a client that has not
   * paired with it. One that disappears without having been `sent` was discarded.
   */
  sends: Schema.Array(BoatThreadSend).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * The VMs that stopped without a snapshot of what they wrote last, with the newest such stop that
   * this server knows of. `stopId` tells one stop from another.
   */
  forcedStops: Schema.Array(
    Schema.Struct({ environmentId: EnvironmentId, stopId: Schema.String }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * The VMs of messages whose local work this server packs right now, before it takes them. A client
   * that has such a message in a draft says so. Nothing of it outlives this server.
   */
  packing: Schema.Array(EnvironmentId).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** What this server knows since it started. */
  agentFilesProblems: Schema.Array(BoatAgentFilesProblem).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type BoatCloudState = typeof BoatCloudState.Type;

export const BoatStartThreadVmInput = Schema.Struct({
  /**
   * The id the VM's server will answer under, made up by the caller. It is also Boat's idempotency
   * key, so a repeated call finds the same VM, also after a failure or a restart of this server.
   */
  environmentId: EnvironmentId,
  /** The project on this server. It has the same id on the VM. */
  projectId: ProjectId,
  /** A branch on GitHub, without `origin/`, or null for the default branch. */
  ref: Schema.NullOr(TrimmedNonEmptyString),
});
export type BoatStartThreadVmInput = typeof BoatStartThreadVmInput.Type;

const {
  projectId: _projectId,
  reuseExistingThread: _reuseExistingThread,
  ...ThreadLaunchFields
} = OrchestrationV2ThreadLaunchInput.fields;

/**
 * What the app would give `orchestration.launchThread` on the VM. The VM's project has the id of
 * this server's project. The attachments are uploads on this server.
 */
export const BoatThreadLaunch = Schema.Struct({
  ...ThreadLaunchFields,
  /** The draft's id. The thread keeps it on the VM. */
  threadId: ThreadId,
  workspaceStrategy: Schema.Struct({
    type: Schema.Literal("worktree"),
    /**
     * A branch on GitHub, with or without `origin/`, or the branch that the VM checked out. With
     * `localWork` a local branch, or what the project's folder has checked out.
     */
    baseRef: Schema.optional(GitRefName),
    branch: Schema.optional(GitRefName),
    /** Without it, the VM's own setting. */
    startFromOrigin: Schema.optional(Schema.Boolean),
  }),
  initialMessage: ThreadLaunchFields.initialMessage.schema.members[0].mapFields((fields) => ({
    ...fields,
    messageId: MessageId,
  })),
  /** Linked to the thread as soon as the VM has it. */
  pullRequest: Schema.optionalKey(
    Schema.Struct({ ...ThreadPullRequestKey.fields, url: TrimmedNonEmptyString }),
  ),
});
export type BoatThreadLaunch = typeof BoatThreadLaunch.Type;

export const BoatLocalWorkInput = Schema.Struct({
  /** Also takes changed and untracked files. Commits that GitHub lacks always go along. */
  includeUncommitted: Schema.Boolean,
  /**
   * True when only an unfinished merge keeps the uncommitted part here. A discard gives it back, so
   * that the message takes that part along once the merge is done.
   */
  wantsUncommitted: Schema.optionalKey(Schema.Boolean),
});
export type BoatLocalWorkInput = typeof BoatLocalWorkInput.Type;

export const BoatSendThreadInput = Schema.Struct({
  ...BoatStartThreadVmInput.fields,
  /**
   * Takes along what GitHub lacks of the launch's `baseRef`, or without one of what the project's
   * folder has checked out, as it is before the call returns. If there is any, the thread starts from
   * the local branch, whatever `startFromOrigin` says. `ref` then has to be null, here and in
   * `boat.startThreadVm`, as a VM cannot start with a branch that GitHub lacks. Default: none.
   */
  localWork: Schema.optionalKey(BoatLocalWorkInput),
  /**
   * Its command and message id name this send. A repeated call has to be equal to the first, and
   * joins it. After a discard the message needs a new command id.
   */
  launch: BoatThreadLaunch,
});
export type BoatSendThreadInput = typeof BoatSendThreadInput.Type;

/**
 * Tries a failed send again. This also repairs a VM whose power is `failed`, which can lose what the
 * VM wrote since Boat's last snapshot.
 */
export const BoatRetrySendInput = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * Moves the send to a new VM with this id, for a VM that is broken or was deleted. Refused with
   * `may-be-sent` once the first VM may have the message.
   */
  newEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type BoatRetrySendInput = typeof BoatRetrySendInput.Type;

export const BoatDiscardSendInput = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * The thread of the message. Without it the call takes back whatever message the VM waits for by
   * then, which can be another one.
   */
  threadId: Schema.optionalKey(ThreadId),
  /**
   * Only stops a send that is still in `packing`, and answers `not-found` for one that this server
   * has taken by now. For a client that has the message itself.
   */
  onlyPacking: Schema.optionalKey(Schema.Boolean),
});
export type BoatDiscardSendInput = typeof BoatDiscardSendInput.Type;

/** Null leaves the choice to the VM, for an agent that named none. */
export const BoatKeptLaunch = BoatThreadLaunch.mapFields((fields) => ({
  ...fields,
  modelSelection: Schema.NullOr(fields.modelSelection),
  runtimeMode: Schema.NullOr(fields.runtimeMode),
}));
export type BoatKeptLaunch = typeof BoatKeptLaunch.Type;

/** Everything to put back into a draft. A repeated call within a day gives the same. */
export const BoatDiscardSendResult = Schema.Struct({
  /** Its attachments are new uploads on this server, which last a day as any upload does. */
  launch: BoatKeptLaunch,
  /** The branch of the VM's first start, which another send to that VM has to repeat. */
  ref: BoatStartThreadVmInput.fields.ref,
  /**
   * The VM could not be asked, so the thread may still turn up there. `sendThread` then refuses the
   * thread's and the VM's ids, and the message needs new ones.
   */
  mayHaveArrived: Schema.Boolean,
  /** As it was asked for. Sending the message again takes the local work of that moment. */
  localWork: Schema.optionalKey(BoatLocalWorkInput),
});
export type BoatDiscardSendResult = typeof BoatDiscardSendResult.Type;

const GitHubBase = { githubBranch: BoatLocalWork.fields.githubBranch };

export class BoatThreadSendError extends Schema.TaggedError<BoatThreadSendError>()(
  "BoatThreadSendError",
  {
    failure: Schema.Union([
      Schema.Struct({
        reason: Schema.Literals([
          /** This thread or this VM already has a send with another content. */
          "other-send",
          /** This server could not write it to its disk. */
          "not-saved",
          "not-found",
          /** The VM has the message. */
          "sent",
          /** A VM may have this message or one that was discarded, so these ids cannot be used again. */
          "may-be-sent",
          /** This very send was taken back. */
          "discarded",
        ]),
      }),
      /** The rest is about local work, for `localWork` and `boat.readLocalWork` only. */
      Schema.Struct({
        reason: Schema.Literals([
          "project-not-found",
          "project-not-on-github",
          /**
           * The checkout has conflicts or an unfinished merge. The files could have conflict markers,
           * and the VM would not know about the merge. Only for `includeUncommitted`.
           */
          "local-work-conflicts",
        ]),
      }),
      /** The base and GitHub's branches share no commit, as of the checkout's last fetch. */
      Schema.Struct({ reason: Schema.Literal("no-commit-on-github"), ...GitHubBase }),
      Schema.Struct({
        reason: Schema.Literal("local-work-too-large"),
        bytes: NonNegativeInt,
        maxBytes: NonNegativeInt,
        /** Whether the uncommitted part is in it, so that leaving that behind can help. */
        hasUncommitted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
        ...GitHubBase,
      }),
      Schema.Struct({
        reason: Schema.Literal("local-work-unreadable"),
        /** Git's reason, in English. */
        message: Schema.String,
        ...GitHubBase,
      }),
      Schema.Struct({
        reason: Schema.Literals([
          /** This server no longer has the file, or a VM cannot take its type. */
          "attachment-unavailable",
          "attachment-too-large",
        ]),
        name: Schema.String,
      }),
    ]),
  },
) {
  override get message(): string {
    const { failure } = this;
    const megabytes = (bytes: number) => Math.ceil(bytes / 1024 / 1024);
    switch (failure.reason) {
      case "other-send":
        return "Cloud already has another message for this thread.";
      case "not-saved":
        return "Your machine could not save the message.";
      case "not-found":
        return "Your machine no longer has this message.";
      case "sent":
        return "Cloud already has this message.";
      case "may-be-sent":
        return "Cloud may already have this message.";
      case "discarded":
        return "This message was taken back.";
      case "attachment-unavailable":
        return `${failure.name} cannot go to Cloud. Attach it again or remove it.`;
      case "attachment-too-large":
        return `${failure.name} is too large for Cloud. Remove it first.`;
      case "project-not-found":
        return "This project is no longer on your machine.";
      case "project-not-on-github":
        return "The project's `origin` remote is not on GitHub, so a cloud VM cannot clone it.";
      case "no-commit-on-github":
        return "This branch shares no commit with GitHub. Push it, then try again.";
      case "local-work-conflicts":
        return "The checkout has an unfinished merge. Resolve its conflicts and commit it, or send without the uncommitted changes.";
      case "local-work-too-large":
        return `The local work is ${megabytes(failure.bytes)} MB, and at most ${megabytes(failure.maxBytes)} MB can go to a cloud VM.`;
      case "local-work-unreadable":
        return `Git could not read the local work. ${failure.message}`;
    }
  }
}

/** A thread VM on the Boat account, whichever machine started it. Boat says this, not the VM. */
export const BoatThreadVmPower = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * `awake` also while it starts or wakes. `stopping` and `asleep` VMs do not answer. Boat lost
   * contact with a `failed` VM or could not start it. A wake can repair that and loses what was
   * written since Boat's last snapshot, so only wake it when the user asks. A `lost` VM can never
   * start again.
   */
  power: Schema.Literals(["awake", "stopping", "asleep", "failed", "lost"]),
  /** When the next timer of an `asleep` VM is due, which wakes it. Else null. */
  wakesAt: Schema.NullOr(IsoDateTime),
});
export type BoatThreadVmPower = typeof BoatThreadVmPower.Type;

/**
 * The answer can be a few seconds old. A VM that is not in it was deleted, or Boat has not made it
 * yet: `boat.subscribe` has those that this server is starting.
 */
export const BoatReadThreadVmsResult = Schema.Array(BoatThreadVmPower);
export type BoatReadThreadVmsResult = typeof BoatReadThreadVmsResult.Type;

/** False unless the user accepts what a wake of a `failed` VM loses. Older clients send none. */
const repairs = Schema.optionalKey(Schema.Boolean);

export const BoatWakeThreadVmInput = Schema.Struct({ environmentId: EnvironmentId, repairs });
export type BoatWakeThreadVmInput = typeof BoatWakeThreadVmInput.Type;

export const BoatPairThreadVmInput = Schema.Struct({ environmentId: EnvironmentId, repairs });
export type BoatPairThreadVmInput = typeof BoatPairThreadVmInput.Type;

/** `pairingUrl` holds a one-time code that gives full access to the VM. Never log it. */
export const BoatPairThreadVmResult = Schema.Struct({ pairingUrl: Schema.String });
export type BoatPairThreadVmResult = typeof BoatPairThreadVmResult.Type;

export class BoatThreadVmError extends Schema.TaggedError<BoatThreadVmError>()(
  "BoatThreadVmError",
  { failure: BoatThreadVmFailure },
) {
  override get message(): string {
    return this.failure.reason === "project-failed"
      ? this.failure.message
      : `The cloud thread's VM is not available (${this.failure.reason}).`;
  }
}

/**
 * True makes this server the source of the agent files for every new or waking thread VM, in place of
 * any other. False ends that for whichever server it is. Boat keeps the answer on the template, so
 * this fails with `template-missing` before cloud threads are set up.
 */
/**
 * `true` lets this server hand over its user's files, MCP secrets included, to every cloud VM. Every
 * agent there can read them. `false` ends it for whichever server is the source.
 */
export const BoatSetAgentSourceInput = Schema.Struct({ enabled: Schema.Boolean });
export type BoatSetAgentSourceInput = typeof BoatSetAgentSourceInput.Type;

/** How many files of a skill `BoatAgentFile` names. */
export const BOAT_AGENT_FILE_MAX_PATHS = 50;

const agentFileFields = {
  /** Whose file or setting it is. */
  agent: readUnknownAs(Schema.Literals(["claude", "codex", "t3", "unknown"]), "unknown"),
  kind: readUnknownAs(
    Schema.Literals([
      "instructions",
      "skill",
      "subagent",
      "command",
      "output-style",
      "workflow",
      "permission",
      "mcp-server",
      "model",
      "hook",
      "status-line",
      "notification",
      "credential-helper",
      "plugin",
      "environment-variable",
      "setting",
      "other",
    ]),
    "other",
  ),
  /**
   * The name of a skill, a server, a variable or a setting, never its value. Else the path in the
   * agent's folder, or from the home folder with `~/` in front.
   */
  name: Schema.String,
};

export const BoatAgentFile = Schema.Struct({
  ...agentFileFields,
  /** 0 for what T3 Code sends as a setting. */
  files: NonNegativeInt,
  sizeBytes: NonNegativeInt,
  /** Where a skill's folder leads that is a link, from the home folder with `~/` in front. */
  linksTo: Schema.optionalKey(Schema.String),
  /**
   * At most `BOAT_AGENT_FILE_MAX_PATHS` of a skill's files, from its folder. Those that are no
   * Markdown come first, the largest in front, because one that should stay is among them.
   */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * How many files and folders of a skill stay behind, so above 0 it arrives incomplete.
   * `leftBehind` has each of them with the skill's name and `/` in front.
   */
  missing: Schema.optionalKey(NonNegativeInt),
});
export type BoatAgentFile = typeof BoatAgentFile.Type;

export const BoatAgentFileLeft = Schema.Struct({
  ...agentFileFields,
  reason: readUnknownAs(
    Schema.Literals([
      /** Its name or its text looks like a password, a key or a token. */
      "looks-like-secret",
      /** The value of a variable never travels. It belongs in Boat's environment. */
      "environment-value",
      /** This version of T3 Code hands over nothing of this kind. */
      "not-supported",
      /** Its type is not the one that the agent takes. */
      "invalid-value",
      /** An MCP server that only an agent's own settings name. T3 Code hands over those of its list. */
      "not-in-t3",
      /** A permission rule that goes along and matches nothing there, such as one for a Windows drive. */
      "not-in-cloud",
      "too-large",
      /** Not under the home folder, so it has no place on a VM. */
      "outside-home",
      /** A link that leads out of its folder, or to a folder that holds the whole home folder. */
      "link-leaves-folder",
      /** Among the files that the agent itself writes, such as sessions and memory. */
      "agent-data",
      /** What a program wrote for itself, such as a database, a log, a history or cookies. */
      "local-data",
      /** Its name starts with a dot. Tools keep settings and sign-ins in such files and folders. */
      "hidden",
      /** A file type that has no meaning in that folder. */
      "unsupported-file",
      /** A folder among the skills without a `SKILL.md`. One that stays behind gives its own reason. */
      "not-a-skill",
      /** `node_modules` and the like, which are made for this machine. */
      "installed-packages",
      /** The agent's own account brings it to every machine. */
      "from-account",
      /** Its address is on this machine or in its network. */
      "unreachable-from-cloud",
      /** It is switched off here. */
      "turned-off",
      "unreadable",
      /** Only a newer server knows this one. */
      "unknown",
    ]),
    "unknown",
  ),
});
export type BoatAgentFileLeft = typeof BoatAgentFileLeft.Type;

/**
 * What this server would hand over now, whether or not it is the source. `leftBehind` has what the user
 * could expect on a VM. It does not list what an agent writes for itself in its own folder, such as
 * sign-ins, sessions, history and memory.
 */
export const BoatAgentFiles = Schema.Struct({
  files: Schema.Array(BoatAgentFile),
  leftBehind: Schema.Array(BoatAgentFileLeft),
});
export type BoatAgentFiles = typeof BoatAgentFiles.Type;
