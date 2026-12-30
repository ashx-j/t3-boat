import {
  type PluginFailure,
  PluginId,
  type PluginListResult,
  type PluginReportWebFailureInput,
  type PluginState,
  type PluginStatus,
} from "@t3tools/contracts/plugins";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { PluginActivation } from "./PluginApi.ts";
import * as PluginHooks from "./PluginHooks.ts";
import { PluginCodeError, pluginCodeScope } from "./api/facade.ts";
import type { DiscoveredPlugin } from "./pluginDiscovery.ts";
import type { makePluginSkillFolders } from "./pluginSkillFolders.ts";
import { shownSource } from "./pluginSources.ts";
import type { makePluginsConfig, PluginConfigRecord } from "./pluginsConfig.ts";

const MAX_WEB_FAILURE_CHARS = 1_000;
const FAILURE_INTERVAL_MS = 5_000;

export class PluginNotFoundError extends Schema.TaggedError<PluginNotFoundError>()(
  "PluginNotFoundError",
  { pluginId: PluginId },
) {
  override get message(): string {
    return `Plugin ${this.pluginId} is not installed.`;
  }
}

type SkillFolders = Effect.Success<typeof makePluginSkillFolders>;

interface FailureReports {
  web?: string;
  server?: string;
  pending?: string;
  publishedAt?: number;
}

interface PluginRecord {
  readonly plugin: DiscoveredPlugin;
  readonly status: PluginStatus;
  readonly failure?: PluginFailure;
  readonly activation?: PluginActivation;
  readonly revision?: number;
  readonly prepared?: Effect.Success<ReturnType<SkillFolders["prepare"]>>;
  readonly reports: FailureReports;
}

const initialRecord = (
  plugin: DiscoveredPlugin,
  saved: PluginConfigRecord | undefined,
): PluginRecord => {
  if ("failure" in plugin) {
    return { plugin, status: "failed", failure: plugin.failure, reports: {} };
  }
  if (saved?.crashed !== undefined) {
    return {
      plugin,
      status: "failed",
      failure: { stage: "crash", message: saved.crashed },
      reports: {},
    };
  }
  return { plugin, status: saved?.enabled === true ? "loading" : "disabled", reports: {} };
};

const toState = (
  { plugin, status, failure, revision, reports }: PluginRecord,
  saved: PluginConfigRecord | undefined,
): PluginState => {
  const manifest = "manifest" in plugin ? plugin.manifest : undefined;
  const source = plugin.source === "installed" ? saved?.source : undefined;
  return {
    id: plugin.id,
    name: manifest?.name ?? plugin.id,
    ...(manifest === undefined ? {} : { version: manifest.version }),
    ...(manifest?.description === undefined ? {} : { description: manifest.description }),
    ...(manifest?.settingsSchema === undefined ? {} : { settingsSchema: manifest.settingsSchema }),
    ...(manifest?.contributes === undefined ? {} : { contributes: manifest.contributes }),
    permissions: manifest?.permissions ?? [],
    source: plugin.source,
    ...(plugin.source === "dev" ? { linkedFolder: plugin.folder } : {}),
    enabled: saved?.enabled === true,
    status,
    ...(failure === undefined ? {} : { failure }),
    ...(revision === undefined ? {} : { revision }),
    ...(source === undefined ? {} : { installSource: shownSource(source) }),
    ...(source === undefined || saved?.availableUpdate === undefined
      ? {}
      : { availableUpdate: { version: saved.availableUpdate } }),
    hasServer: manifest?.server !== undefined,
    hasWeb: manifest?.web !== undefined,
    ...("hasSkills" in plugin ? { hasSkills: plugin.hasSkills } : {}),
    ...(reports.web === undefined ? {} : { webFailure: reports.web }),
    ...(reports.server === undefined ? {} : { serverFailure: reports.server }),
  };
};

type UpdateRecords = (
  current: ReadonlyArray<PluginRecord>,
  initial: (plugin: DiscoveredPlugin) => PluginRecord,
) => ReadonlyArray<PluginRecord>;

export const makePluginHostState = Effect.fn("PluginHostState.make")(function* (
  config: Pick<Effect.Success<typeof makePluginsConfig>, "current">,
) {
  const hooks = yield* PluginHooks.PluginHooks;
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<never>();
  const lock = yield* Semaphore.make(1);
  const states = yield* SubscriptionRef.make<Required<PluginListResult>>({
    plugins: [],
    agentTools: false,
  });
  let records: ReadonlyArray<PluginRecord> = [];
  // A client can stay connected across a server restart.
  let revision = yield* Clock.currentTimeMillis;

  // Serialize the read with publication so a slow writer cannot publish an older snapshot last.
  const publish = Effect.fn("PluginHostState.publish")(
    function* (update?: UpdateRecords) {
      const saved = yield* config.current;
      if (update) {
        records = update(records, (plugin) => initialRecord(plugin, saved.plugins?.[plugin.id]));
      }
      const plugins = records.map((record) => toState(record, saved.plugins?.[record.plugin.id]));
      const agentTools = saved.agentTools ?? false;
      const previous = yield* SubscriptionRef.get(states);
      if (Equal.equals(plugins, previous.plugins)) {
        if (agentTools !== previous.agentTools) {
          yield* SubscriptionRef.set(states, { plugins: previous.plugins, agentTools });
        }
        return;
      }
      const prepared = records.flatMap((record) =>
        record.status === "active" && record.prepared ? [record.prepared] : [],
      );
      yield* hooks.setSkillFolders(
        prepared.map(({ folder }) => folder),
        prepared.flatMap(({ skills }) => skills),
      );
      yield* SubscriptionRef.set(states, { plugins, agentTools });
    },
    (effect, _update?: UpdateRecords) => effect.pipe(lock.withPermits(1), Effect.uninterruptible),
  );

  const findRecord = (id: PluginId) => records.find((record) => record.plugin.id === id);
  const stateOf = Effect.fn("PluginHostState.stateOf")(function* (pluginId: PluginId) {
    const state = (yield* SubscriptionRef.get(states)).plugins.find(
      (plugin) => plugin.id === pluginId,
    );
    if (!state) return yield* new PluginNotFoundError({ pluginId });
    return state;
  });

  // Discovery puts the copy in use first. Later copies keep their own failures and linked folders.
  const setRecord = (id: PluginId, update: Omit<PluginRecord, "plugin" | "revision" | "reports">) =>
    publish((current) => {
      const index = current.findIndex((record) => record.plugin.id === id);
      const previous = current[index];
      if (!previous || "failure" in previous.plugin) return current;
      return current.with(index, {
        plugin: previous.plugin,
        ...update,
        ...(update.status === "active" ? { revision: ++revision } : {}),
        reports:
          previous.status === "loading" && update.status === "failed" ? previous.reports : {},
      });
    });

  const reportWebFailure = Effect.fn("PluginHostState.reportWebFailure")(function* (
    report: PluginReportWebFailureInput,
  ) {
    const record = findRecord(report.pluginId);
    if (!record) return yield* new PluginNotFoundError({ pluginId: report.pluginId });
    if (record.revision !== report.revision) return;
    record.reports.web = report.message.slice(0, MAX_WEB_FAILURE_CHARS);
    yield* publish();
  }, Effect.uninterruptible);

  // Keep the pending message out of unrelated snapshots until this start's timer fires.
  const flushFailure = Effect.fnUntraced(function* (id: PluginId, reports: FailureReports) {
    if (reports.publishedAt !== undefined) {
      const wait = reports.publishedAt + FAILURE_INTERVAL_MS - (yield* Clock.currentTimeMillis);
      if (wait > 0) yield* Effect.sleep(wait);
    }
    if (findRecord(id)?.reports !== reports) return;
    const message = reports.pending;
    delete reports.pending;
    if (message === undefined || reports.server === message) return;
    reports.server = message;
    reports.publishedAt = yield* Clock.currentTimeMillis;
    yield* Effect.logWarning("plugin code failed outside a call", { pluginId: id });
    yield* publish();
  });

  const reportServerFailure = (id: PluginId, cause: unknown) => {
    const record = findRecord(id);
    if (!record || (record.status !== "active" && record.status !== "loading")) return;
    const { reports } = record;
    const message = new PluginCodeError({ cause }).message;
    if ((reports.pending ?? reports.server) === message) return;
    const waiting = reports.pending !== undefined;
    reports.pending = message;
    if (waiting) return;
    pluginCodeScope.exit(() => {
      Effect.runForkWith(context)(
        Effect.forkIn(flushFailure(id, reports), scope, { startImmediately: true }),
      );
    });
  };

  return {
    states,
    records: Effect.sync(() => records),
    findRecord,
    stateOf,
    publish,
    setRecord,
    reportWebFailure,
    reportServerFailure,
  };
});
