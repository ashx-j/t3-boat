import { PluginRpcName } from "@t3tools/contracts/plugins";
import type { PluginApi } from "@t3tools/plugin-sdk/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { isJson, isJsonObject } from "../pluginJson.ts";
import type * as PluginSettingsStore from "../PluginSettingsStore.ts";
import type * as PluginStorage from "../PluginStorage.ts";
import { type makeFacadeContext, refused } from "./facade.ts";

export const T3_STORAGE_PREFIX = "t3.";

const isT3Key = (key: unknown) => typeof key === "string" && key.startsWith(T3_STORAGE_PREFIX);
const refuseT3Key = () =>
  refused(new TypeError(`Storage keys starting with "${T3_STORAGE_PREFIX}" belong to T3.`));
const isPluginRpcName = Schema.is(PluginRpcName);
const isPluginRpcAccess = Schema.is(Schema.Literals(["read", "write"]));

type CoreApi = Pick<
  PluginApi,
  "version" | "id" | "rootDir" | "log" | "settings" | "storage" | "rpc" | "onDeactivate"
>;

export const makeCoreApi = (
  facade: ReturnType<typeof makeFacadeContext>,
  services: {
    readonly settings: PluginSettingsStore.PluginSettingsStore["Service"];
    readonly storage: PluginStorage.PluginStorage["Service"];
  },
  {
    rootDir,
    settingsSchema,
  }: {
    readonly rootDir: string;
    readonly settingsSchema: Schema.JsonObject | undefined;
  },
): CoreApi => {
  const { pluginId: id, activation, call } = facade;
  const { settings, storage } = services;
  const runSync = Effect.runSyncWith(facade.context);
  const log =
    (level: "Debug" | "Info" | "Warn" | "Error") => (message: string, fields?: Schema.JsonObject) =>
      facade.fork(
        Effect.logWithLevel(level)(message, fields ?? {}).pipe(
          Effect.annotateLogs({ pluginId: id }),
        ),
      );

  return {
    version: 1,
    id,
    rootDir,
    log: { debug: log("Debug"), info: log("Info"), warn: log("Warn"), error: log("Error") },
    settings: {
      get: () =>
        call(settings.get(id, settingsSchema).pipe(Effect.map((value) => structuredClone(value)))),
      update: (patch) =>
        isJsonObject(patch)
          ? call(settings.update(id, settingsSchema, structuredClone(patch)).pipe(Effect.asVoid))
          : refused(new TypeError("Settings must be a JSON object.")),
      changes: () =>
        facade.iterate(settings.changes(id).pipe(Stream.map((value) => structuredClone(value)))),
    },
    storage: {
      get: (key) => call(storage.get(id, key).pipe(Effect.map(Option.getOrUndefined))),
      set: (key, value) => {
        if (isT3Key(key)) return refuseT3Key();
        if (!isJson(value)) return refused(new TypeError("Storage values must be JSON."));
        return call(storage.set(id, key, value));
      },
      delete: (key) => (isT3Key(key) ? refuseT3Key() : call(storage.remove(id, key))),
      list: (prefix) =>
        call(
          storage.list(id, prefix).pipe(Effect.map((keys) => keys.filter((key) => !isT3Key(key)))),
        ),
    },
    rpc: {
      register: (method, handler, options) => {
        facade.assertActive();
        if (!isPluginRpcName(method)) {
          throw new TypeError(`"${method}" is not a valid method name.`);
        }
        // Plain JavaScript plugins can misspell the access level on a write method.
        const access = options?.access;
        if (!isPluginRpcAccess(access)) {
          throw new TypeError(`Method "${method}" needs access "read" or "write".`);
        }
        if (activation.methods.has(method)) {
          throw new Error(`Method "${method}" is already registered.`);
        }
        activation.methods.set(method, { handler, access });
      },
      publish: (channel, value) => {
        facade.assertActive();
        if (!isPluginRpcName(channel)) {
          throw new TypeError(`"${channel}" is not a valid channel name.`);
        }
        if (!isJson(value)) throw new TypeError("Published values must be JSON.");
        const snapshot =
          value !== null && typeof value === "object" ? structuredClone(value) : value;
        // publishUnsafe skips the sliding queue's overflow policy and drops the newest update.
        runSync(PubSub.publish(activation.publications, { channel, value: snapshot }));
      },
    },
    onDeactivate: (cleanup) => {
      if (activation.controller.signal.aborted) {
        void Promise.resolve()
          .then(() => facade.asPlugin(cleanup))
          .catch(() => undefined);
        return;
      }
      activation.cleanups.push(cleanup);
    },
  };
};
