import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";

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
] as const;
export const BoatKeyAction = Schema.Literals(BOAT_KEY_ACTIONS);
export type BoatKeyAction = typeof BoatKeyAction.Type;

// Every Boat key starts like this, so the key of another service is never sent to Boat. Printable
// ASCII only, so a key always fits in a header.
export const BoatApiKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^boat_[!-~]+$/),
);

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
export const BoatProblem = Schema.Union([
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

/**
 * The template is a stopped VM with T3 Code and the user's tools. Every thread VM is a fork of it.
 */
export const BoatTemplate = Schema.Union([
  /** No key is saved, or Boat has not been asked yet. */
  Schema.Struct({ status: Schema.Literals(["no-key", "checking", "missing"]) }),
  Schema.Struct({ status: Schema.Literal("unavailable"), problem: BoatProblem }),
  Schema.Struct({
    status: Schema.Literal("building"),
    phase: Schema.Literals(["starting", "installing", "stopping"]),
  }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    /** The T3 Code version on it. */
    version: Schema.String,
    /** Another version than this server's. No VM starts from it until it is set up again. */
    outdated: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    failure: Schema.Union([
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
    ]),
  }),
]);
export type BoatTemplate = typeof BoatTemplate.Type;

export const BoatThreadVmFailure = Schema.Union([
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
export type BoatThreadVmFailure = typeof BoatThreadVmFailure.Type;

/** A VM that this server started for a thread since the server itself started. */
export const BoatThreadVm = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  state: Schema.Union([
    Schema.Struct({ phase: Schema.Literals(["starting", "booting", "cloning", "ready"]) }),
    Schema.Struct({ phase: Schema.Literal("failed"), failure: BoatThreadVmFailure }),
  ]),
});
export type BoatThreadVm = typeof BoatThreadVm.Type;

/** Sent whole at the start and after each change. */
export const BoatCloudState = Schema.Struct({
  template: BoatTemplate,
  threadVms: Schema.Array(BoatThreadVm),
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

export const BoatWakeThreadVmInput = Schema.Struct({ environmentId: EnvironmentId });
export type BoatWakeThreadVmInput = typeof BoatWakeThreadVmInput.Type;

export const BoatPairThreadVmInput = Schema.Struct({ environmentId: EnvironmentId });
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
