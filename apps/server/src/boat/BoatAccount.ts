import type {
  BoatAccount as BoatAccountState,
  BoatAccountInput,
  BoatAccountProblem,
  BoatAccountStatus,
} from "@t3tools/contracts/boat";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as BoatApi from "./BoatApi.ts";

export class BoatAccount extends Context.Service<
  BoatAccount,
  {
    /** The account behind the saved Boat key, or behind `apiKey`, which is not saved. */
    readonly read: (input: BoatAccountInput) => Effect.Effect<BoatAccountStatus>;
  }
>()("t3/boat/BoatAccount") {}

const hours = (seconds: number) => seconds / 3600;

/** Boat's reason fields hold either a sentence or an internal code; only a sentence can be shown. */
const sentence = (value: string | null | undefined) =>
  value && value.trim().includes(" ") ? value.trim().slice(0, 500) : null;

function boatAccountState(limits: BoatApi.BoatLimits): BoatAccountState {
  const {
    trialComputeCapSeconds: trialSeconds,
    trialComputeUsedSeconds: trialUsedSeconds,
    planIncluded,
  } = limits;
  const trial = trialSeconds !== null || limits.sandboxPlanKey === "trial";
  return {
    plan: limits.unlimited
      ? { kind: "unlimited" }
      : trial
        ? { kind: "trial" }
        : limits.sandboxPlanDollars
          ? { kind: "paid", monthlyDollars: limits.sandboxPlanDollars }
          : null,
    compute: limits.unlimited
      ? null
      : trialSeconds !== null
        ? trialUsedSeconds === null
          ? null
          : {
              totalHours: hours(trialSeconds),
              remainingHours: Math.max(0, hours(trialSeconds - trialUsedSeconds)),
            }
        : planIncluded && {
            totalHours: planIncluded.vmHours,
            remainingHours: planIncluded.vmHoursRemaining,
          },
    sandboxes: { running: limits.activeSandboxes, limit: limits.maxActiveSandboxes },
    canStart: limits.canStart,
    startBlockedReason: limits.canStart
      ? null
      : (sentence(limits.startWindowFull?.message) ??
        sentence(limits.startBlockedReason) ??
        sentence(limits.blockedReason)),
  };
}

const unavailable = (problem: BoatAccountProblem) =>
  Effect.succeed<BoatAccountStatus>({ status: "unavailable", problem });

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;

  const read = Effect.fn("BoatAccount.read")(function* ({ apiKey }: BoatAccountInput) {
    return yield* boat.limits(Redacted.isRedacted(apiKey) ? Redacted.value(apiKey) : apiKey).pipe(
      Effect.map((limits): BoatAccountStatus => ({
        status: "ready",
        account: boatAccountState(limits),
      })),
      Effect.catchTags({
        BoatKeyMissingError: () => Effect.succeed<BoatAccountStatus>({ status: "no-key" }),
        BoatKeyUnreadableError: () => unavailable({ reason: "key-unreadable" }),
        BoatKeyRefusedError: () => unavailable({ reason: "key-refused" }),
        BoatKeyNotAllowedError: ({ actions }) =>
          unavailable({ reason: "key-not-allowed", actions }),
        BoatPaymentRequiredError: () => unavailable({ reason: "payment-required" }),
        BoatLimitReachedError: ({ retryAfterSeconds }) =>
          unavailable({ reason: "limit-reached", retryAfterSeconds }),
        BoatUnavailableError: () => unavailable({ reason: "unreachable" }),
        BoatNotFoundError: () => unavailable({ reason: "unexpected-answer" }),
        BoatConflictError: () => unavailable({ reason: "unexpected-answer" }),
        BoatRequestRejectedError: () => unavailable({ reason: "unexpected-answer" }),
        BoatAnswerInvalidError: () => unavailable({ reason: "unexpected-answer" }),
      }),
    );
  });

  return BoatAccount.of({ read });
});

export const layer = Layer.effect(BoatAccount, make);
