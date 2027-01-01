import { BoatThreadVmError } from "@t3tools/contracts/boat/threadVm";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import { BOAT_LABEL, extraLabels } from "./boatLabels.ts";

const Marker = Schema.String.check(Schema.isPattern(/^T3_BOAT_SPARE_[0-9A-F]{32}$/));
const Owner = Schema.Struct({ marker: Marker, id: Schema.optionalKey(Schema.String) });
type Owner = typeof Owner.Type;
const Intent = Schema.Struct({
  marker: Marker,
  environmentId: Schema.String,
  variables: Schema.Array(Schema.String),
  resume: Schema.optionalKey(Schema.Struct({ at: Schema.Number, replacementId: Schema.String })),
});
type Intent = typeof Intent.Type;
const Ownership = Schema.fromJsonString(
  Schema.Struct({
    ...Owner.fields,
    claim: Schema.optionalKey(Intent),
  }),
);
type Ownership = typeof Ownership.Type;
type Template = Effect.Success<BoatTemplateVm.BoatTemplateVm["Service"]["find"]>;
type Preferences = ServerSettings["boat"];
interface Spare {
  readonly owner: Ownership & { readonly id: string };
  readonly template: Template;
  readonly preferences: Preferences;
}

function matches(spare: Spare, template: Template, preferences: Preferences) {
  return (
    spare.template.sandboxId === template.sandboxId &&
    spare.template.environment === template.environment &&
    spare.preferences.machineSize === preferences.machineSize &&
    spare.preferences.setupCommands === preferences.setupCommands &&
    Equal.equals(spare.preferences.apiKey, preferences.apiKey)
  );
}

const ready = (vm: BoatApi.BoatSandbox) =>
  ["ready", "idle", "running"].includes(vm.state) && !vm.dataExpiredAt && !vm.stop;

/** Owned by the starter, so all of its clients contend for the same spare. */
export const makeSpareVm = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const templates = yield* BoatTemplateVm.BoatTemplateVm;
  const settings = yield* Settings.ServerSettingsService;
  const scope = yield* Scope.Scope;
  const random = yield* SecureRandom.SecureRandom;
  const labels = yield* extraLabels;
  const lock = yield* Semaphore.make(1);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, "boat-spare.json");
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const unavailable = () => new BoatThreadVmError({ failure: { reason: "vm-failed" } });
  const save = (owner: Ownership) =>
    writeFileStringAtomically({
      filePath,
      contents: JSON.stringify(owner),
    }).pipe(Effect.provide(context), Effect.mapError(unavailable));
  const read = fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Ownership)),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.mapError(unavailable),
  );
  let spare: Spare | undefined;
  let activeAt: number | undefined;
  let nextCheck = 0;
  let needsCleanup = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => true));

  const newMarker = random
    .uuidV4()
    .pipe(Effect.map((id) => "T3_BOAT_SPARE_" + id.replaceAll("-", "").toUpperCase()));

  // A fork made by hand inherits the variables but none of the labels.
  const locate = Effect.fn("SpareVm.locate")(function* ({ id, marker }: Owner) {
    const candidates = yield* boat.listSandboxes({ ...labels, [BOAT_LABEL.spare]: marker });
    const owned = candidates.filter((vm) => !id || vm.id === id);
    if (owned.length > 1 || owned.some((vm) => vm.variables === null))
      return yield* new BoatApi.BoatAnswerInvalidError({ operation: "listSandboxes" });
    return owned[0];
  });
  const unassigned = (vm: BoatApi.BoatSandbox, owner: Owner) =>
    vm.variables?.length === 1 && vm.variables.includes(owner.marker);

  const clear = fs.remove(filePath, { force: true }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        needsCleanup = false;
      }),
    ),
  );

  const removeUnused = Effect.fn("SpareVm.removeUnused")(function* (owner: Owner) {
    const vm = yield* locate(owner);
    if (!vm || !unassigned(vm, owner)) return true;
    return yield* boat.deleteSandbox(vm.id).pipe(
      Effect.as(true),
      Effect.catchTags({
        BoatNotFoundError: () => Effect.succeed(true),
        BoatKeyNotAllowedError: () => {
          if (vm.state === "archived" || vm.state === "cancelled" || vm.dataExpiredAt)
            return Effect.succeed(true);
          return Effect.logWarning(
            "The current Boat key cannot delete the unused VM. Waiting for auto-stop.",
          ).pipe(Effect.as(false));
        },
      }),
    );
  });

  const confirmed = (vm: BoatApi.BoatSandbox | undefined, claim: Intent) =>
    vm?.labels[BOAT_LABEL.role] === "thread" &&
    vm.labels[BOAT_LABEL.environment] === claim.environmentId &&
    claim.variables.every((key) => vm.variables?.includes(key));

  const recentResumes = new Map<string, number>();
  const rememberResume = (id: string, at: number) => {
    recentResumes.set(id, at);
    return Effect.sleep("10 seconds").pipe(
      Effect.tap(() => Effect.sync(() => recentResumes.delete(id))),
      Effect.forkIn(scope),
    );
  };

  const discard = Effect.fn("SpareVm.discard")(function* () {
    spare = undefined;
    const owner = yield* read;
    if (owner) {
      const { claim } = owner;
      if (claim?.resume) {
        // Old variables can still be visible after a successful resume. Never delete this VM.
        const current = yield* locate(owner);
        if (!confirmed(current, claim)) {
          if (current || !owner.id || (yield* Clock.currentTimeMillis) - claim.resume.at < 120_000)
            return false;
          const missing = yield* boat
            .getSandbox(owner.id)
            .pipe(
              Effect.as(false),
              Effect.catchTags({ BoatNotFoundError: () => Effect.succeed(true) }),
            );
          if (!missing) return false;
        } else if (owner.id) yield* rememberResume(owner.id, claim.resume.at);
      } else if (!(yield* removeUnused(owner))) return false;
      if (
        claim &&
        !(yield* removeUnused({
          marker: claim.marker,
          ...(claim.resume && { id: claim.resume.replacementId }),
        }))
      )
        return false;
      yield* clear;
    }
    needsCleanup = false;
    return true;
  });

  const fork = (
    template: Template,
    preferences: Preferences,
    ttlSeconds: number,
    marker: string,
    idempotencyKey: string,
  ) =>
    boat.forkSandbox({
      idempotencyKey,
      sourceId: template.sandboxId,
      ...(template.environment !== null && { environment: template.environment }),
      size: preferences.machineSize,
      ttlSeconds,
      env: { [marker]: "1" },
      labels: { ...labels, [BOAT_LABEL.role]: "spare", [BOAT_LABEL.spare]: marker },
    });

  const remaining = (preferences: Preferences, now: number) =>
    preferences.vmStartup === "spare" && preferences.apiKey && activeAt !== undefined
      ? Math.ceil((activeAt + preferences.spareIdleMinutes * 60_000 - now) / 1000)
      : 0;

  const reconcile = Effect.fn("SpareVm.reconcile")(
    function* () {
      const { boat: preferences } = yield* settings.getSettings;
      const now = yield* Clock.currentTimeMillis;
      const ttlSeconds = remaining(preferences, now);
      if (ttlSeconds <= 0) {
        activeAt = undefined;
        spare = undefined;
        nextCheck = 0;
        if (needsCleanup && preferences.apiKey) yield* discard();
        return;
      }
      if (now < nextCheck && (!spare || Equal.equals(spare.preferences, preferences))) return;
      nextCheck = now + 60_000;
      const template = yield* templates.find.pipe(
        Effect.asSome,
        Effect.catchIf(
          ({ failure }) =>
            failure.reason === "template-missing" || failure.reason === "template-outdated",
          () => Effect.succeedNone,
        ),
      );
      if (spare && Option.isSome(template) && matches(spare, template.value, preferences)) {
        const current = yield* locate(spare.owner);
        if (current?.state === "error") {
          // A broken template must not burn through the account's start quota.
          activeAt = undefined;
          nextCheck = now + 5 * 60_000;
          yield* discard();
          return;
        }
        if (
          current &&
          unassigned(current, spare.owner) &&
          !["archived", "cancelled"].includes(current.state) &&
          !current.dataExpiredAt
        ) {
          yield* boat.updateSandbox({
            sandboxId: current.id,
            ttlSeconds,
          });
          spare = { ...spare, preferences };
          return;
        }
      }
      if (needsCleanup && !(yield* discard())) return;
      if (Option.isNone(template) || ttlSeconds < 60) return;
      const marker = yield* newMarker;
      // A restart or a lost fork reply can leave the marker without a sandbox id.
      yield* save({ marker });
      needsCleanup = true;
      const { id } = yield* fork(template.value, preferences, ttlSeconds, marker, marker);
      const owner = { marker, id };
      yield* save(owner);
      spare = { owner, template: template.value, preferences };
    },
    lock.withPermit,
    Effect.catch(() => Effect.logWarning("Could not maintain the unused cloud VM")),
  );

  const check = Effect.suspend(() =>
    activeAt !== undefined || needsCleanup ? reconcile() : Effect.void,
  );
  yield* check.pipe(Effect.repeat(Schedule.spaced("30 seconds")), Effect.forkIn(scope));
  yield* settings.streamChanges.pipe(
    Stream.map((value) => value.boat),
    Stream.changesWith(Equal.equals),
    Stream.runForEach(() => check),
    Effect.forkIn(scope),
  );

  const noteActivity = Effect.gen(function* () {
    const preferences = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(preferences) || preferences.value.boat.vmStartup !== "spare") return;
    activeAt = yield* Clock.currentTimeMillis;
    yield* Fiber.join(yield* Effect.forkIn(reconcile(), scope));
  });

  const claim = Effect.fn("SpareVm.claim")(
    function* (
      template: Template,
      preferences: Preferences,
      thread: {
        readonly labels: Readonly<Record<string, string>>;
        readonly env: Readonly<Record<string, string>>;
        readonly ttlSeconds: number;
        readonly idempotencyKey: string;
      },
    ) {
      if (!needsCleanup) return;
      const environmentId = thread.labels[BOAT_LABEL.environment]!;
      const variables = Object.keys(thread.env);
      const owner = spare?.owner ?? (yield* read);
      if (!owner?.id) return;
      const sandboxId = owner.id;
      let intent = owner.claim;
      let replacementId: string;
      if (intent?.resume && intent.environmentId === environmentId) {
        const current = yield* locate(owner);
        if (
          !current ||
          current.labels[BOAT_LABEL.repository] !== thread.labels[BOAT_LABEL.repository] ||
          current.labels[BOAT_LABEL.environment] !== environmentId ||
          variables.length !== intent.variables.length ||
          !variables.every((key) => intent?.variables.includes(key))
        )
          return yield* unavailable();
        if (confirmed(current, intent)) {
          yield* rememberResume(sandboxId, intent.resume.at);
          return sandboxId;
        }
        // Only a retry for the same thread can finish a claim interrupted just before resume.
        if (
          !unassigned(current, owner) ||
          current.state !== "archived" ||
          current.environment !== template.environment ||
          (yield* Clock.currentTimeMillis) - intent.resume.at < 120_000 ||
          (yield* boat.getSandbox(sandboxId)).state !== "archived" ||
          !(yield* locate({ marker: intent.marker, id: intent.resume.replacementId }))
        )
          return yield* unavailable();
        replacementId = intent.resume.replacementId;
      } else {
        if (
          !spare ||
          !matches(spare, template, preferences) ||
          remaining(preferences, yield* Clock.currentTimeMillis) < 60
        )
          return;
        const vm = yield* locate(owner);
        if (!vm || !unassigned(vm, owner) || !ready(vm) || vm.environment !== template.environment)
          return;
        const original = spare;
        intent = { marker: yield* newMarker, environmentId, variables };
        yield* save({ ...owner, claim: intent });
        spare = undefined;
        nextCheck = 0;
        // The spare has no thread data to flush. A slow stop can still fall back to a normal fork.
        const stopped = yield* Effect.gen(function* () {
          yield* boat.stopSandbox({ sandboxId, exact: false, retry: false });
          yield* boat.getSandbox(sandboxId).pipe(
            Effect.repeat({
              until: (state) => state.state === "archived",
              schedule: Schedule.spaced("200 millis"),
            }),
          );
        }).pipe(Effect.timeout("2 seconds"), Effect.isSuccess);
        const latest = (yield* settings.getSettings.pipe(Effect.mapError(unavailable))).boat;
        const ttlSeconds = remaining(latest, yield* Clock.currentTimeMillis);
        if (!stopped || ttlSeconds < 60 || !matches(original, template, latest)) return;
        // A resume has no idempotency key. Only the winner of the account-wide fork may assign a spare.
        const replacement = yield* fork(
          template,
          preferences,
          ttlSeconds,
          intent.marker,
          thread.idempotencyKey,
        );
        replacementId = replacement.id;
        yield* boat.updateSandbox({
          sandboxId,
          labels: { ...thread.labels, [BOAT_LABEL.spare]: owner.marker },
        });
      }
      const at = yield* Clock.currentTimeMillis;
      const claim = { ...intent, resume: { at, replacementId } };
      yield* save({ ...owner, claim });
      const resumed = yield* boat
        .resumeSandbox({
          sandboxId,
          env: thread.env,
          ttlSeconds: thread.ttlSeconds,
        })
        .pipe(Effect.result);
      if (
        !intent.resume &&
        Result.isFailure(resumed) &&
        resumed.failure._tag !== "BoatUnavailableError" &&
        resumed.failure._tag !== "BoatConflictError" &&
        resumed.failure._tag !== "BoatAnswerInvalidError"
      ) {
        // A definite refusal of the first attempt leaves both machines unused.
        yield* save({ ...owner, claim: intent });
        return yield* resumed.failure;
      }
      const assigned = yield* locate(owner).pipe(
        Effect.map((vm) => confirmed(vm, claim)),
        Effect.repeat({ until: Boolean, times: 4, schedule: Schedule.spaced("250 millis") }),
      );
      if (!assigned) {
        if (Result.isFailure(resumed)) return yield* resumed.failure;
        return yield* new BoatApi.BoatAnswerInvalidError({ operation: "resumeSandbox" });
      }
      yield* rememberResume(sandboxId, yield* Clock.currentTimeMillis);
      const replacement = { marker: claim.marker, id: replacementId };
      yield* save(replacement);
      if (!intent.resume) {
        spare = { owner: replacement, template, preferences };
        nextCheck = (yield* Clock.currentTimeMillis) + 60_000;
      }
      return sandboxId;
    },
    lock.withPermitsIfAvailable(1),
    Effect.map(Option.getOrUndefined),
    (effect) => effect.pipe(Effect.ensuring(Effect.forkIn(check, scope))),
  );
  return { noteActivity, claim, resumedAt: (id: string) => recentResumes.get(id) };
});
