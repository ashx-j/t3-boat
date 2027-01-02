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
import * as Hex from "effect/encoding/Hex";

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

const PIN_PREFIX = "T3_BOAT_PIN_";
const pinVariable = (id: string, version: number) =>
  `${PIN_PREFIX}${version}_${Hex.encode(id).toUpperCase()}`;

// A user can upgrade an assigned VM. A different environment or an older version cannot satisfy the claim.
export function hasExpectedEnvironment(vm: BoatApi.BoatSandbox) {
  const pin = vm.variables?.find((key) => key.startsWith(PIN_PREFIX));
  if (!pin) return true;
  const version = Number(pin.slice(PIN_PREFIX.length).split("_")[0]);
  return (
    vm.environmentId != null &&
    vm.environmentVersion != null &&
    vm.environmentVersion >= version &&
    pin === pinVariable(vm.environmentId, version)
  );
}

const ready = (vm: BoatApi.BoatSandbox) =>
  ["ready", "idle", "running"].includes(vm.state) &&
  !vm.dataExpiredAt &&
  (!vm.stop || !BoatApi.isStopRunning(vm.stop));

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
  let renewedAt = -Infinity;
  let needsCleanup = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => true));

  const newMarker = random
    .uuidV4()
    .pipe(Effect.map((id) => "T3_BOAT_SPARE_" + id.replaceAll("-", "").toUpperCase()));

  // A fork made by hand inherits the variables but none of the labels.
  const locate = Effect.fn("SpareVm.locate")(function* ({ id, marker }: Owner) {
    const candidates = yield* boat.listSandboxes(
      { ...labels, [BOAT_LABEL.spare]: marker },
      "environmentId",
    );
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

  // Boat can acknowledge a deletion several seconds before it releases the slot and the key.
  const waitForRelease = (check: Effect.Effect<boolean | undefined, BoatApi.BoatApiError>) =>
    check.pipe(
      Effect.repeat({
        while: (done) => done === undefined,
        times: 8,
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.timeout("9 seconds"),
      Effect.map(Boolean),
      Effect.orElseSucceed(() => false),
    );

  let lastDeletion: { released: boolean } | undefined;
  const removeUnused = Effect.fn("SpareVm.removeUnused")(function* (
    owner: Owner,
    pending: Owner[],
  ) {
    const vm = yield* locate(owner);
    if (!vm || !unassigned(vm, owner)) return true;
    const remove = vm.state === "deleting" ? Effect.void : boat.deleteSandbox(vm.id);
    return yield* remove.pipe(
      Effect.map(() => {
        pending.push({ ...owner, id: vm.id });
        return true;
      }),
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
    claim.variables.every((key) => vm.variables?.includes(key)) &&
    hasExpectedEnvironment(vm);

  const recentResumes = new Map<string, number>();
  const rememberResume = (id: string, at: number) => {
    recentResumes.set(id, at);
    return Effect.sleep("10 seconds").pipe(
      Effect.tap(() => Effect.sync(() => recentResumes.delete(id))),
      Effect.forkIn(scope),
    );
  };

  // Stopping the unused replacement preserves the key while an assignment is uncertain.
  const stopReservation = (owner: Owner) => {
    let stopping = false;
    return Effect.gen(function* () {
      const current = yield* locate(owner);
      if (!current || !unassigned(current, owner)) return false;
      if (current.state === "archived") return true;
      if (!stopping && ready(current)) {
        yield* boat.stopSandbox({ sandboxId: current.id, retry: false });
        stopping = true;
      } else if (!stopping && current.state !== "archiving") {
        nextCheck = (yield* Clock.currentTimeMillis) + 5_000;
      }
      return undefined;
    });
  };

  const discard = Effect.fn("SpareVm.discard")(function* (retryMarker?: string) {
    const owner = spare?.owner ?? (yield* read);
    spare = undefined;
    if (owner) {
      const pending: Owner[] = [];
      const { claim } = owner;
      if (claim?.resume) {
        // Old variables can still be visible after a successful resume. Never delete this VM.
        const current = yield* locate(owner);
        if (!confirmed(current, claim)) {
          yield* stopReservation({ marker: claim.marker, id: claim.resume.replacementId });
          if (!owner.id || (yield* Clock.currentTimeMillis) - claim.resume.at < 120_000)
            return false;
          const observed = yield* boat
            .getSandbox(owner.id, "variables")
            .pipe(Effect.catchTags({ BoatNotFoundError: () => Effect.undefined }));
          // A crash before resume leaves an archived, unchanged spare. Release the reservation but keep that disk.
          if (current || observed) {
            if (
              !current ||
              !observed ||
              current.state !== "archived" ||
              observed.state !== "archived" ||
              !unassigned(current, owner) ||
              !unassigned(observed, owner)
            )
              return false;
          }
        } else if (owner.id) yield* rememberResume(owner.id, claim.resume.at);
      } else if (!(yield* removeUnused(owner, pending))) return false;
      if (
        claim &&
        !(yield* removeUnused(
          {
            marker: claim.marker,
            ...(claim.resume && { id: claim.resume.replacementId }),
          },
          pending,
        ))
      )
        return false;
      if (pending.length) {
        // After a refused claim only the replacement owns the fork key. Cleanup can finish the archived spare later.
        const required = retryMarker ? pending.filter((vm) => vm.marker === retryMarker) : pending;
        const released = yield* waitForRelease(
          Effect.forEach(required, locate).pipe(
            Effect.map((vms) => (vms.some(Boolean) ? undefined : true)),
          ),
        );
        lastDeletion = { released };
        if (!released || required.length !== pending.length) return released;
      }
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

  // A reservation costs one running slot. The thread itself must be able to take another.
  const hasRoom = boat.limits().pipe(
    Effect.map(
      ({ canStart, activeSandboxes, maxActiveSandboxes }) =>
        canStart && maxActiveSandboxes - activeSandboxes >= 2,
    ),
    Effect.timeout("1500 millis"),
    Effect.orElseSucceed(() => false),
  );

  const park = Effect.fn("SpareVm.park")(function* (
    current: BoatApi.BoatSandbox,
    ttlSeconds: number,
    now: number,
  ) {
    if (ready(current)) {
      yield* boat.stopSandbox({ sandboxId: current.id, retry: false });
    } else if (current.state === "archived") {
      const stoppedAt = Date.parse(current.stoppedAt ?? "");
      // Boat can return the same machine for ten minutes. Only recent input warrants renewing it.
      if (
        now - Math.max(stoppedAt, renewedAt) >= 9 * 60_000 &&
        activeAt !== undefined &&
        now - activeAt < 60_000 &&
        ttlSeconds >= 60 &&
        (yield* hasRoom)
      ) {
        renewedAt = now;
        yield* boat.resumeSandbox({ sandboxId: current.id, ttlSeconds });
        nextCheck = now + 5_000;
      }
    } else if (current.state !== "archiving") nextCheck = now + 5_000;
  });

  const reconcile = Effect.fn("SpareVm.reconcile")(
    function* () {
      const { boat: preferences } = yield* settings.getSettings;
      const now = yield* Clock.currentTimeMillis;
      const ttlSeconds = remaining(preferences, now);
      if (ttlSeconds <= 0) {
        activeAt = undefined;
        nextCheck = 0;
        if (needsCleanup && preferences.apiKey) {
          nextCheck = now + 30_000;
          if (yield* discard()) nextCheck = 0;
        } else spare = undefined;
        return;
      }
      if (now < nextCheck && (!spare || Equal.equals(spare.preferences, preferences))) return;
      nextCheck = now + Math.min(ttlSeconds, 60) * 1000;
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
          current.state !== "cancelled" &&
          !current.dataExpiredAt
        ) {
          spare = { ...spare, preferences };
          yield* park(current, ttlSeconds, now);
          return;
        }
      }
      if (needsCleanup && !(yield* discard())) return;
      if (
        Option.isNone(template) ||
        !template.value.environment ||
        ttlSeconds < 60 ||
        !(yield* hasRoom)
      )
        return;
      const marker = yield* newMarker;
      // A restart or a lost fork reply can leave the marker without a sandbox id.
      yield* save({ marker });
      needsCleanup = true;
      const { id } = yield* fork(template.value, preferences, ttlSeconds, marker, marker);
      const owner = { marker, id };
      yield* save(owner);
      spare = { owner, template: template.value, preferences };
      const current = yield* locate(owner);
      if (current && unassigned(current, owner)) yield* park(current, ttlSeconds, now);
      else nextCheck = now + 5_000;
    },
    lock.withPermit,
    Effect.catch(() => Effect.logWarning("Could not maintain the unused cloud VM")),
  );

  const check = Effect.suspend(() =>
    activeAt !== undefined || needsCleanup ? reconcile() : Effect.void,
  );
  yield* Effect.gen(function* () {
    if ((yield* Clock.currentTimeMillis) >= nextCheck) yield* check;
  }).pipe(Effect.repeat(Schedule.spaced("5 seconds")), Effect.forkIn(scope));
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

  const makeRoom = Effect.fn("SpareVm.makeRoom")(function* (retryMarker?: string) {
    nextCheck = (yield* Clock.currentTimeMillis) + 60_000;
    return yield* discard(retryMarker).pipe(Effect.orElseSucceed(() => false));
  });

  const releaseForThread = Effect.fn("SpareVm.releaseForThread")(
    function* (seen: typeof lastDeletion) {
      // Cleanup holds the lock through confirmation. Share its result with starts that overlapped it.
      if (lastDeletion !== seen) return lastDeletion?.released ?? false;
      if (!spare) {
        if (!needsCleanup) return false;
        const claim = (yield* read)?.claim;
        if (!claim?.resume) return yield* makeRoom();
        return yield* waitForRelease(
          stopReservation({ marker: claim.marker, id: claim.resume.replacementId }),
        );
      }
      const current = yield* locate(spare.owner);
      if (!current || !unassigned(current, spare.owner)) return false;
      return current.state === "archived" || (yield* makeRoom());
    },
    lock.withPermit,
    Effect.orElseSucceed(() => false),
  );

  const withCapacity = <A>(start: Effect.Effect<A, BoatApi.BoatApiError>, retry = start) =>
    Effect.suspend(() => {
      const seen = lastDeletion;
      return start.pipe(
        Effect.catchIf(
          (error) => error._tag === "BoatLimitReachedError" && error.code === "limit_reached",
          (error) =>
            releaseForThread(seen).pipe(
              Effect.flatMap((released) => (released ? retry : Effect.fail(error))),
            ),
        ),
      );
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
        readonly size: BoatApi.BoatSandboxSize;
        /** False once the thread is deleted. */
        readonly isWanted: Effect.Effect<boolean>;
      },
    ) {
      if (!needsCleanup) return;
      const environmentId = thread.labels[BOAT_LABEL.environment]!;
      const variables = Object.keys(thread.env);
      if (!spare) {
        const pending = (yield* read)?.claim;
        if (pending?.resume && pending.environmentId === environmentId) return yield* unavailable();
        return;
      }
      if (
        remaining(preferences, yield* Clock.currentTimeMillis) < 60 ||
        spare.preferences.machineSize !== thread.size ||
        !matches(spare, template, preferences)
      )
        return;
      const { owner } = spare;
      const sandboxId = owner.id;
      const [vm, room] = yield* Effect.all(
        [
          locate(owner).pipe(
            Effect.timeout("1500 millis"),
            Effect.orElseSucceed(() => undefined),
          ),
          hasRoom,
        ],
        { concurrency: 2 },
      );
      if (
        !room ||
        !vm ||
        vm.state !== "archived" ||
        vm.dataExpiredAt ||
        // A resume by hand can change it.
        (vm.type ?? thread.size) !== thread.size ||
        !unassigned(vm, owner) ||
        !vm.environmentId ||
        vm.environmentVersion == null ||
        !template.environment ||
        vm.environment !== template.environment
      )
        return;

      const latest = (yield* settings.getSettings.pipe(Effect.mapError(unavailable))).boat;
      const ttlSeconds = remaining(latest, yield* Clock.currentTimeMillis);
      if (ttlSeconds < 60 || !matches(spare, template, latest)) return;
      if (!(yield* thread.isWanted)) return;
      // A resume has no idempotency key. Only the winner of the account-wide fork may assign a spare.
      const intent = { marker: yield* newMarker, environmentId, variables };
      yield* save({ ...owner, claim: intent });
      spare = undefined;
      nextCheck = 0;
      const { id: replacementId } = yield* fork(
        template,
        preferences,
        ttlSeconds,
        intent.marker,
        thread.idempotencyKey,
      );
      const replacement = { marker: intent.marker, id: replacementId };
      // The fresh named fork pins the same version an ordinary thread would get, without reading any secrets.
      const fresh = yield* locate(replacement).pipe(
        Effect.repeat({
          while: (candidate) => !candidate?.environmentId || candidate.environmentVersion == null,
          times: 3,
          schedule: Schedule.spaced("200 millis"),
        }),
      );
      if (
        !fresh ||
        !unassigned(fresh, replacement) ||
        !fresh.environmentId ||
        fresh.environmentVersion == null ||
        fresh.environment !== template.environment
      )
        return yield* unavailable();
      const repin =
        vm.environmentId !== fresh.environmentId ||
        vm.environmentVersion !== fresh.environmentVersion;
      yield* boat.updateSandbox({
        sandboxId,
        labels: { ...thread.labels, [BOAT_LABEL.spare]: owner.marker },
      });
      const at = yield* Clock.currentTimeMillis;
      const pin = pinVariable(fresh.environmentId, fresh.environmentVersion);
      const claim = { ...intent, variables: [...variables, pin], resume: { at, replacementId } };
      yield* save({ ...owner, claim });
      if (!(yield* thread.isWanted)) {
        // Both machines are unused, as after a refusal below.
        yield* save({ ...owner, claim: intent });
        return;
      }
      const resumed = yield* boat
        .resumeSandbox({
          sandboxId,
          env: { ...thread.env, [pin]: "1" },
          ...(repin && { environment: template.environment }),
          ttlSeconds: thread.ttlSeconds,
        })
        .pipe(Effect.result);
      if (
        Result.isFailure(resumed) &&
        resumed.failure._tag !== "BoatUnavailableError" &&
        resumed.failure._tag !== "BoatConflictError" &&
        resumed.failure._tag !== "BoatAnswerInvalidError"
      ) {
        // A definite refusal leaves both machines unused.
        yield* save({ ...owner, claim: intent });
        // Deleting the replacement releases the key. Only an ordinary keyed fork can now win.
        if (
          resumed.failure._tag === "BoatLimitReachedError" &&
          resumed.failure.code === "limit_reached" &&
          (yield* makeRoom(replacement.marker))
        )
          return;
        return yield* resumed.failure;
      }
      const assigned = yield* locate(owner).pipe(
        Effect.map((assigned) => confirmed(assigned, claim)),
        Effect.repeat({ until: Boolean, times: 4, schedule: Schedule.spaced("250 millis") }),
      );
      if (!assigned) {
        if (Result.isFailure(resumed)) return yield* resumed.failure;
        return yield* new BoatApi.BoatAnswerInvalidError({ operation: "resumeSandbox" });
      }
      yield* rememberResume(sandboxId, yield* Clock.currentTimeMillis);
      yield* save(replacement);
      spare = { owner: replacement, template, preferences };
      return sandboxId;
    },
    lock.withPermitsIfAvailable(1),
    Effect.map(Option.getOrUndefined),
    (effect) => effect.pipe(Effect.ensuring(Effect.forkIn(check, scope))),
  );
  return {
    noteActivity,
    claim,
    withCapacity,
    resumedAt: (id: string) => recentResumes.get(id),
  };
});
