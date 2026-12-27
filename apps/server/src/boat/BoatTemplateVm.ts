import * as NodeUtil from "node:util";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BoatThreadVmError,
  type BoatAgentSourceEnd,
  type BoatSetAgentSourceInput,
  type BoatSetUpTemplateInput,
  type BoatTemplate,
  type BoatThreadVmFailure,
} from "@t3tools/contracts/boat";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  CLI_RELEASE_CHECKSUMS_FILE,
  cliInstallScriptUrl,
  cliReleaseAssetUrl,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { rawAsset } from "../rawAsset.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeAgentSourceConsent } from "./agentSourceConsent.ts";
import * as BoatApi from "./BoatApi.ts";
import { BOAT_LABEL, boatServerVersion, extraLabels } from "./boatLabels.ts";
import { THREAD_VM_REQUEST_VARIABLE } from "./ThreadVmRequest.ts";

const NAME = "T3 Code template";
/** Boat stops a VM that a crashed server left behind after this. */
const AUTO_STOP_SECONDS = 30 * 60;
const POLL_INTERVAL = "2 seconds";
const START_TIMEOUT = "3 minutes";
/** Node's fetch gives up after 5 minutes without an answer, and Boat answers when the script ends. */
const INSTALL_TIMEOUT_SECONDS = 4 * 60;
/** Boat itself retries a stop for 5 minutes when it cannot save the disk. */
const STOP_TIMEOUT = "6 minutes";

const SETUP_SCRIPT = rawAsset("boat/setUpTemplate.raw.sh");
const EXIT_NOT_RELEASED = 3;
/** Boat's codes for a command on a sandbox that does not run. */
const NOT_RUNNING_CODES: ReadonlySet<string | null> = new Set([
  "machine_not_running",
  "sandbox_not_ready",
]);

const BUILD_STARTS: BoatTemplate = { status: "building", phase: "starting" };

type TemplateFailure = Extract<BoatTemplate, { readonly status: "failed" }>["failure"];

class TemplateBuildError extends Schema.TaggedError<TemplateBuildError>()("TemplateBuildError", {
  reason: Schema.Literals(["version-not-released", "install-failed", "timed-out"]),
  sentence: Schema.String,
}) {
  override get message(): string {
    return this.sentence;
  }
}
const isTemplateBuildError = Schema.is(TemplateBuildError);

const installFailed = (sentence: string) =>
  new TemplateBuildError({ reason: "install-failed", sentence });

const templateFailure = (error: TemplateBuildError | BoatApi.BoatApiError): TemplateFailure => {
  if (!isTemplateBuildError(error)) {
    return { reason: "boat", problem: BoatApi.boatProblem(error) };
  }
  return error.reason === "install-failed"
    ? { reason: error.reason, message: error.sentence }
    : { reason: error.reason };
};

const fromBoat = (error: BoatApi.BoatApiError) =>
  new BoatThreadVmError({ failure: { reason: "boat", problem: BoatApi.boatProblem(error) } });

const agentSourceOf = (template: BoatApi.BoatSandbox | undefined) => {
  const source = template?.labels[BOAT_LABEL.agentSource]?.trim();
  return source ? EnvironmentId.make(source) : null;
};

const sourceIdOf = (template: BoatApi.BoatSandbox) =>
  template.labels[BOAT_LABEL.agentSourceId] ?? "";

const sourceLabels = (source: EnvironmentId, id: string) => ({
  [BOAT_LABEL.agentSource]: source,
  [BOAT_LABEL.agentSourceId]: id,
});

const withSource = (input: {
  readonly source: EnvironmentId | null;
  readonly ended?: BoatAgentSourceEnd | undefined;
}) => ({
  ...(input.source === null ? {} : { agentSource: input.source }),
  ...(input.ended === undefined ? {} : { agentSourceEnded: input.ended }),
});

interface TemplateState {
  readonly template: BoatTemplate;
  /** The key that `template` was read with. */
  readonly key: SettingsSecretValue;
  /** For a failed build: it was to replace a template that works, and so is the next try. */
  readonly again: boolean;
}

/** The stopped VM on Boat that every thread VM is a fork of. */
export class BoatTemplateVm extends Context.Service<
  BoatTemplateVm,
  {
    /** The last known state, then the one Boat reports now, then each change. */
    readonly changes: Stream.Stream<BoatTemplate>;
    /** Asks Boat for the state once. */
    readonly read: Effect.Effect<BoatTemplate>;
    /** Starts to build the template, or to replace an outdated one. Joins a build that runs. */
    readonly setUp: (input?: BoatSetUpTemplateInput) => Effect.Effect<void>;
    /** Asks Boat for the template that this server's version can fork. */
    readonly find: Effect.Effect<
      {
        readonly sandboxId: string;
        /** The Boat environment it is in, which a fork has to name to get its current version. */
        readonly environment: string | null;
      },
      BoatThreadVmError
    >;
    /**
     * Asks Boat which server the agent files come from. Null for none, and for this server when its own
     * user has not agreed to it. Undefined when nobody can tell.
     */
    readonly agentSource: Effect.Effect<EnvironmentId | null | undefined, BoatThreadVmError>;
    /**
     * What the last clear answer to that was since this server started. `ended` if there was a source
     * before and is none now, and null if there never was one.
     */
    readonly lastAgentSource: Effect.Effect<EnvironmentId | "ended" | null>;
    /** Makes this server the source, or ends that for whichever server it is. */
    readonly setAgentSource: (
      input: BoatSetAgentSourceInput,
    ) => Effect.Effect<void, BoatThreadVmError>;
  }
>()("t3/boat/BoatTemplateVm") {}

const make = Effect.gen(function* () {
  const boat = yield* BoatApi.BoatApi;
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const extra = yield* extraLabels;
  const version = yield* boatServerVersion;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  const consent = yield* makeAgentSourceConsent(environmentId);
  /**
   * The template's label and the agreement on this server have to be read together. An answer from
   * before a change of them would make the new agreement look like one that somebody else ended.
   */
  const sourceTurn = yield* Semaphore.make(1);

  const finishedLabels = {
    ...extra,
    [BOAT_LABEL.role]: "template",
    [BOAT_LABEL.version]: version,
  };

  const readKey = settings.getSettings.pipe(
    Effect.map(({ boat }) => boat.apiKey),
    Effect.orElseSucceed(() => ""),
  );
  /** `building` doubles as the lock: only the build that runs in this server sets it. */
  const state = yield* SubscriptionRef.make<TemplateState>({
    template: { status: "checking" },
    key: yield* readKey,
    again: false,
  });

  /**
   * Boat's list, newest first, of the finished templates and of this server's unfinished ones. A
   * template with a label of someone else belongs to a server with other `T3_BOAT_LABELS`, and one
   * that another server is building is that server's to finish or delete.
   */
  const list = boat.listSandboxes({ ...extra, [BOAT_LABEL.role]: "template" }).pipe(
    Effect.map((sandboxes) => {
      const ours = sandboxes.filter(
        ({ labels, variables }) =>
          // A VM can give itself any label, so an agent on one could offer its disk as the template.
          variables?.includes(THREAD_VM_REQUEST_VARIABLE) === false &&
          Object.keys(labels).every((key) => key.startsWith("t3.") || Object.hasOwn(extra, key)),
      );
      const finished = ours.filter(({ labels }) => labels[BOAT_LABEL.building] === undefined);
      // Boat deletes the disk of a sandbox that was stopped for long.
      const usable = finished.filter(
        ({ dataExpiredAt, state }) => dataExpiredAt === null && state !== "error",
      );
      return {
        finished,
        /** The one to fork, or else the one to update. */
        newest: usable.find(({ labels }) => labels[BOAT_LABEL.version] === version) ?? usable[0],
        unfinished: ours.filter(({ labels }) => labels[BOAT_LABEL.building] === environmentId),
      };
    }),
  );

  let lastSource: EnvironmentId | "ended" | null = null;
  const rememberSource = (source: EnvironmentId | null) =>
    Effect.sync(() => {
      lastSource = source ?? (lastSource === null ? null : "ended");
    });

  /** The source that counts, and why this server no longer is it. Call it in a `sourceTurn`. */
  const confirmedSource = Effect.fn("BoatTemplateVm.confirmedSource")(function* (
    template: BoatApi.BoatSandbox,
  ) {
    const source = agentSourceOf(template);
    const isNamed = source === environmentId;
    const { holds, ended } = yield* consent.check(
      yield* readKey,
      isNamed ? sourceIdOf(template) : null,
    );
    const counts = isNamed && holds === false ? null : source;
    yield* rememberSource(counts);
    return { source: counts, ended, isUnclear: isNamed && holds === null };
  });

  /** A template that is gone took its label along. The other machines then no longer count either. */
  const sourceWithoutTemplate = Effect.flatMap(consent.mayHold, (mayHold) =>
    mayHold ? Effect.undefined : Effect.as(rememberSource(null), null),
  );

  const describe = Effect.fn("BoatTemplateVm.describe")(function* (
    template: BoatApi.BoatSandbox | undefined,
  ): Effect.fn.Return<BoatTemplate> {
    if (template === undefined) return { status: "missing" };
    const templateVersion = template.labels[BOAT_LABEL.version] ?? "";
    return {
      status: "ready",
      version: templateVersion,
      outdated: templateVersion !== version,
      ...withSource(yield* confirmedSource(template)),
    };
  });

  const describeProblem = (error: BoatApi.BoatApiError): BoatTemplate =>
    error._tag === "BoatKeyMissingError"
      ? { status: "no-key" }
      : { status: "unavailable", problem: BoatApi.boatProblem(error) };

  const lookOnce = Effect.gen(function* () {
    const found = yield* Effect.result(list);
    const template = Result.isSuccess(found)
      ? yield* describe(found.success.newest)
      : describeProblem(found.failure);
    return { found, template };
  }).pipe(sourceTurn.withPermit);

  /**
   * Asks Boat and shows what it says. That never replaces a build, and a failure stays in view until
   * the template or the key changed. Asks again when something else changed the state meanwhile,
   * because the answer can then be older than the state.
   */
  const look = Effect.gen(function* () {
    while (true) {
      const before = yield* SubscriptionRef.get(state);
      const key = yield* readKey;
      const { found, template } = yield* lookOnce;
      const isUsable = template.status === "ready" && !template.outdated;
      const after = yield* SubscriptionRef.updateAndGet(state, (current) => {
        const isKept =
          current !== before ||
          current.template.status === "building" ||
          (current.template.status === "failed" && Equal.equals(current.key, key) && !isUsable);
        const next = { template, key, again: false };
        return isKept || Equal.equals(current, next) ? current : next;
      });
      const isBuilding = after.template.status === "building";
      if (isBuilding || after === before || after.template === template) {
        return { found, isBuilding };
      }
    }
  });

  const deleteAll = (sandboxes: ReadonlyArray<BoatApi.BoatSandbox>) =>
    Effect.forEach(
      sandboxes,
      ({ id }) =>
        boat.deleteSandbox(id).pipe(
          Effect.catchTags({ BoatNotFoundError: () => Effect.void }),
          Effect.catch((error) =>
            Effect.logWarning("Could not delete a template VM on Boat.", {
              sandboxId: id,
              reason: error.message,
            }),
          ),
        ),
      { discard: true },
    );

  /** Waits for one of `reached`, and gives up on one of `over`. */
  const waitForState = (
    sandboxId: string,
    wait: {
      readonly reached: ReadonlyArray<string>;
      readonly over: ReadonlyArray<string>;
      readonly timeout: Duration.Input;
      readonly sentence: string;
    },
  ) =>
    boat.getSandbox(sandboxId).pipe(
      Effect.tap(({ state }) =>
        wait.over.includes(state) ? Effect.fail(installFailed(wait.sentence)) : Effect.void,
      ),
      Effect.repeat({
        schedule: Schedule.spaced(POLL_INTERVAL),
        until: ({ state }) => wait.reached.includes(state),
      }),
      Effect.timeoutOrElse({
        duration: wait.timeout,
        orElse: () =>
          Effect.fail(new TemplateBuildError({ reason: "timed-out", sentence: wait.sentence })),
      }),
    );

  const install = Effect.fn("BoatTemplateVm.install")(function* (sandboxId: string) {
    const result = yield* boat.runCommand({
      sandboxId,
      // A login shell, so the script finds the commands that the user would.
      command: 'exec bash -lc "$T3_SETUP_SCRIPT"',
      env: {
        T3_SETUP_SCRIPT: SETUP_SCRIPT,
        T3_VERSION: version,
        T3_CHECKSUMS_URL: cliReleaseAssetUrl(version, CLI_RELEASE_CHECKSUMS_FILE),
        T3_INSTALL_URL: cliInstallScriptUrl(version, "install.sh"),
      },
      timeoutSeconds: INSTALL_TIMEOUT_SECONDS,
    });
    if (result.exitCode === 0) return;
    const lines = NodeUtil.stripVTControlCharacters(result.stderr)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    yield* Effect.logWarning("The setup script of the Boat template failed.", {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      stderr: lines.slice(-20),
    });
    const sentence = lines.at(-1)?.slice(0, 500) ?? "The setup of the VM failed.";
    return yield* new TemplateBuildError({
      reason: result.timedOut
        ? "timed-out"
        : result.exitCode === EXIT_NOT_RELEASED
          ? "version-not-released"
          : "install-failed",
      sentence,
    });
  });

  const show = (template: BoatTemplate) =>
    SubscriptionRef.update(state, (current) => ({ ...current, template }));

  /** Makes a stopped VM a template, with the source that the one before it has by now. */
  const finish = Effect.fn("BoatTemplateVm.finish")(function* (sandboxId: string) {
    // Without an answer there is none, because an old one could be what the user has ended since.
    const newest = yield* list.pipe(
      Effect.map(({ newest }) => newest),
      Effect.orElseSucceed(() => undefined),
    );
    const agentSource = newest === undefined ? { source: null } : yield* confirmedSource(newest);
    yield* boat.updateSandbox({
      sandboxId,
      labels: {
        ...finishedLabels,
        ...(newest === undefined || agentSource.source === null
          ? {}
          : sourceLabels(agentSource.source, sourceIdOf(newest))),
      },
    });
    return agentSource;
  });

  const installAndSave = Effect.fn("BoatTemplateVm.installAndSave")(
    function* (sandboxId: string) {
      yield* waitForState(sandboxId, {
        reached: ["ready", "idle", "running"],
        over: ["error", "cancelled", "archiving", "archived"],
        timeout: START_TIMEOUT,
        sentence: "Boat could not start the VM.",
      });

      yield* show({ status: "building", phase: "installing" });
      yield* install(sandboxId);

      yield* show({ status: "building", phase: "stopping" });
      yield* boat.stopSandbox({ sandboxId, exact: true });
      yield* waitForState(sandboxId, {
        reached: ["archived"],
        over: ["error", "cancelled"],
        timeout: STOP_TIMEOUT,
        sentence: "Boat could not stop the VM.",
      });
      return yield* finish(sandboxId).pipe(sourceTurn.withPermit);
    },
    Effect.catchIf(
      (error) =>
        error._tag === "BoatNotFoundError" ||
        (error._tag === "BoatConflictError" && NOT_RUNNING_CODES.has(error.code)),
      () => Effect.fail(installFailed("The VM was stopped or deleted during the setup.")),
    ),
  );

  const build = Effect.fn("BoatTemplateVm.build")(function* (again: boolean) {
    const key = yield* readKey;
    yield* SubscriptionRef.update(state, (current) => ({ ...current, key }));
    const { found, template: existing } = yield* lookOnce;
    const before = yield* Effect.fromResult(found);
    yield* deleteAll(before.unfinished);
    if (!again && existing.status === "ready" && !existing.outdated) return existing;

    const { id: sandboxId } = yield* boat.createSandbox({
      name: NAME,
      size: "small",
      ttlSeconds: AUTO_STOP_SECONDS,
      labels: { ...finishedLabels, [BOAT_LABEL.building]: environmentId },
      idempotencyKey: yield* random.uuidV4(),
    });
    const agentSource = yield* installAndSave(sandboxId);

    // Only older ones, because two servers that finish together must not delete each other's. A
    // higher version is the template of a server that has updated already.
    const finished = yield* list.pipe(
      Effect.map(({ finished }) => finished),
      Effect.orElseSucceed(() => []),
    );
    const own = finished.findIndex(({ id }) => id === sandboxId);
    const older = own === -1 ? [] : finished.slice(own + 1);
    yield* deleteAll(
      older.filter(
        ({ labels }) => compareSemverVersions(labels[BOAT_LABEL.version] ?? "", version) <= 0,
      ),
    );
    return {
      status: "ready",
      version,
      outdated: false,
      ...withSource(agentSource),
    } satisfies BoatTemplate;
  });

  const run = (again: boolean) =>
    build(again).pipe(
      // A build that ends without a state would block every later one.
      Effect.catchDefect((defect) =>
        Effect.logError("The build of the Boat template crashed.", { defect }).pipe(
          Effect.andThen(Effect.fail(installFailed("T3 Code stopped the setup after an error."))),
        ),
      ),
      // A server that shuts down leaves its VM to the next `check`.
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("The build of the Boat template failed.", {
            reason: error.message,
          });
          yield* list.pipe(
            Effect.flatMap(({ unfinished }) => deleteAll(unfinished)),
            Effect.ignore,
          );
          return error._tag === "BoatKeyMissingError"
            ? describeProblem(error)
            : ({ status: "failed", failure: templateFailure(error) } satisfies BoatTemplate);
        }),
      ),
      Effect.flatMap((template) =>
        SubscriptionRef.update(state, ({ key }) => ({ template, key, again })),
      ),
    );

  const setUp = Effect.fn("BoatTemplateVm.setUp")(function* (input: BoatSetUpTemplateInput = {}) {
    const before = yield* SubscriptionRef.getAndUpdate(state, (current) =>
      current.template.status === "building" ? current : { ...current, template: BUILD_STARTS },
    );
    if (before.template.status === "building") return;
    const again = input.again ?? (before.template.status === "failed" && before.again);
    yield* Effect.interruptible(run(again)).pipe(Effect.forkIn(scope));
  }, Effect.uninterruptible);

  /** Also deletes the VM of a build that a restart of this server cut short. Never starts one. */
  const check = Effect.gen(function* () {
    const { found, isBuilding } = yield* look;
    if (Result.isSuccess(found) && !isBuilding) yield* deleteAll(found.success.unfinished);
  }).pipe(Effect.withSpan("BoatTemplateVm.check"));

  const notSaved = (cause: unknown) =>
    Effect.logWarning("Could not save whether this machine shares its agent files", { cause }).pipe(
      Effect.andThen(
        Effect.fail(
          new BoatThreadVmError({
            failure: { reason: "boat", problem: { reason: "key-unreadable" } },
          }),
        ),
      ),
    );

  /** On every template, because each version of T3 Code forks its own. */
  const changeAgentSource = Effect.fn("BoatTemplateVm.changeAgentSource")(function* ({
    enabled,
  }: BoatSetAgentSourceInput) {
    if (!enabled) {
      yield* consent.withdraw.pipe(Effect.catch(notSaved));
      if (lastSource === environmentId) yield* rememberSource(null);
    }
    const { finished } = yield* list.pipe(Effect.mapError(fromBoat));
    if (finished.length === 0) {
      // Without a template there is no label, so the agreement was all there was.
      if (!enabled) return;
      return yield* new BoatThreadVmError({ failure: { reason: "template-missing" } });
    }
    const agreementId = yield* random.uuidV4();
    yield* Effect.forEach(
      finished,
      ({ id, labels: before }) => {
        const {
          [BOAT_LABEL.agentSource]: _source,
          [BOAT_LABEL.agentSourceId]: _sourceId,
          ...labels
        } = before;
        return boat.updateSandbox({
          sandboxId: id,
          labels: enabled ? { ...labels, ...sourceLabels(environmentId, agreementId) } : labels,
        });
      },
      { discard: true },
    ).pipe(Effect.mapError(fromBoat));
    if (!enabled) return yield* rememberSource(null);
    // Last, because a label that does not name this server ends it.
    yield* consent.give(yield* readKey, agreementId).pipe(Effect.catch(notSaved));
  });
  const setAgentSource = (input: BoatSetAgentSourceInput) =>
    changeAgentSource(input).pipe(sourceTurn.withPermit, Effect.ensuring(look));

  return BoatTemplateVm.of({
    changes: Stream.unwrap(
      Effect.gen(function* () {
        const settingsChanges = yield* settings.subscribeChanges;
        const newKeys = settingsChanges.pipe(
          Stream.filterEffect(({ boat }) =>
            Effect.map(SubscriptionRef.get(state), ({ key }) => !Equal.equals(key, boat.apiKey)),
          ),
        );
        const checks = Stream.concat(Stream.succeed(undefined), newKeys).pipe(
          Stream.mapEffect(() => check),
          Stream.drain,
        );
        return SubscriptionRef.changes(state).pipe(
          Stream.map(({ template }) => template),
          Stream.merge(checks),
          Stream.changes,
        );
      }),
    ),
    read: Effect.andThen(
      check,
      Effect.map(SubscriptionRef.get(state), ({ template }) => template),
    ),
    setUp,
    find: look.pipe(
      Effect.flatMap(({ found }) => Effect.fromResult(found)),
      Effect.mapError((error): BoatThreadVmFailure => ({
        reason: "boat",
        problem: BoatApi.boatProblem(error),
      })),
      Effect.flatMap(({ newest }) =>
        newest === undefined
          ? Effect.fail<BoatThreadVmFailure>({ reason: "template-missing" })
          : newest.labels[BOAT_LABEL.version] === version
            ? Effect.succeed({ sandboxId: newest.id, environment: newest.environment })
            : Effect.fail<BoatThreadVmFailure>({ reason: "template-outdated" }),
      ),
      Effect.mapError((failure) => new BoatThreadVmError({ failure })),
      Effect.withSpan("BoatTemplateVm.find"),
    ),
    agentSource: list.pipe(
      Effect.flatMap(({ newest }) =>
        newest === undefined
          ? sourceWithoutTemplate
          : Effect.map(confirmedSource(newest), ({ source, isUnclear }) =>
              isUnclear ? undefined : source,
            ),
      ),
      sourceTurn.withPermit,
      Effect.mapError(fromBoat),
      Effect.withSpan("BoatTemplateVm.agentSource"),
    ),
    // After a start without an answer yet, this machine's own agreement says enough.
    lastAgentSource: Effect.suspend(() =>
      lastSource === null
        ? Effect.map(consent.mayHold, (mayHold) => (mayHold ? environmentId : null))
        : Effect.succeed(lastSource),
    ),
    setAgentSource,
  });
});

export const layer = Layer.effect(BoatTemplateVm, make);
