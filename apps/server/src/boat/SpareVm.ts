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

const Ownership = Schema.fromJsonString(
  Schema.Struct({
    marker: Schema.String.check(Schema.isPattern(/^T3_BOAT_SPARE_[0-9A-F]{32}$/)),
    id: Schema.optionalKey(Schema.String),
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
  const save = (owner: Ownership) =>
    writeFileStringAtomically({
      filePath,
      contents: JSON.stringify(owner),
    }).pipe(Effect.provide(context));
  const read = fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Ownership)),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
  );
  let spare: Spare | undefined;
  let activeAt: number | undefined;
  let nextCheck = 0;
  let needsCleanup = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => true));

  // A fork made by hand inherits the variables but none of the labels.
  const locate = Effect.fn("SpareVm.locate")(function* ({ id, marker }: Ownership) {
    const candidates = yield* boat.listSandboxes({ ...labels, [BOAT_LABEL.spare]: marker });
    const owned = candidates.filter(
      (vm) => (!id || vm.id === id) && vm.variables?.length === 1 && vm.variables.includes(marker),
    );
    if (owned.length > 1 || candidates.some((vm) => vm.variables === null))
      return yield* new BoatApi.BoatAnswerInvalidError({ operation: "listSandboxes" });
    return owned[0];
  });

  const clear = fs.remove(filePath, { force: true }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        needsCleanup = false;
      }),
    ),
  );

  const discard = Effect.fn("SpareVm.discard")(function* () {
    spare = undefined;
    const owner = yield* read;
    if (owner) {
      const vm = yield* locate(owner);
      if (vm)
        yield* boat
          .deleteSandbox(vm.id)
          .pipe(Effect.catchTags({ BoatNotFoundError: () => Effect.void }));
      yield* clear;
    }
    needsCleanup = false;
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
      if (needsCleanup) yield* discard();
      if (Option.isNone(template) || ttlSeconds < 60) return;
      const marker = "T3_BOAT_SPARE_" + (yield* random.uuidV4()).replaceAll("-", "").toUpperCase();
      // A restart or a lost fork reply can leave the marker without a sandbox id.
      yield* save({ marker });
      needsCleanup = true;
      const { sandboxId, environment } = template.value;
      const { id } = yield* boat.forkSandbox({
        idempotencyKey: marker,
        sourceId: sandboxId,
        ...(environment !== null && { environment }),
        size: preferences.machineSize,
        ttlSeconds,
        env: { [marker]: "1" },
        labels: { ...labels, [BOAT_LABEL.role]: "spare", [BOAT_LABEL.spare]: marker },
      });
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
      },
    ) {
      if (
        !spare ||
        remaining(preferences, yield* Clock.currentTimeMillis) <= 0 ||
        !matches(spare, template, preferences)
      )
        return;
      const vm = yield* locate(spare.owner);
      if (!vm || !ready(vm)) return;
      const { id: sandboxId } = vm;
      const marker = spare.owner.marker;
      spare = undefined;
      nextCheck = 0;
      // No thread variables were sent yet, so a failed stop can fall back to a normal fork.
      const stopped = yield* Effect.gen(function* () {
        yield* boat.updateSandbox({
          sandboxId,
          labels: { ...thread.labels, [BOAT_LABEL.spare]: marker },
        });
        yield* boat.stopSandbox({ sandboxId });
        yield* boat.getSandbox(sandboxId).pipe(
          Effect.repeat({
            until: (state) => state.state === "archived",
            schedule: Schedule.spaced("500 millis"),
          }),
        );
      }).pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
      if (!stopped) return;
      const resumed = yield* boat
        .resumeSandbox({
          sandboxId,
          env: thread.env,
          ttlSeconds: thread.ttlSeconds,
          ...(template.environment !== null && { environment: template.environment }),
        })
        .pipe(Effect.result);
      // A lost resume reply must never cause a second start for this thread.
      const listed = yield* boat.listSandboxes({ ...labels, [BOAT_LABEL.spare]: marker });
      const claimed = listed.find((candidate) => candidate.id === sandboxId);
      if (!Object.keys(thread.env).every((key) => claimed?.variables?.includes(key))) {
        if (Result.isFailure(resumed)) return yield* resumed.failure;
        return yield* new BoatApi.BoatAnswerInvalidError({ operation: "resumeSandbox" });
      }
      yield* clear.pipe(Effect.ignore);
      return sandboxId;
    },
    lock.withPermitsIfAvailable(1),
    Effect.map(Option.getOrUndefined),
    (effect) => effect.pipe(Effect.ensuring(Effect.forkIn(check, scope))),
  );
  return { noteActivity, claim };
});
