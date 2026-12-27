import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ServerConfig from "../config.ts";

/** In the server's state folder. */
export const AGENT_SOURCE_CONSENT_FILE = "boat-agent-source";

/** Differs for every Boat key and every server, so an agreement ends with either. */
export const agentSourceConsent = Effect.fn("agentSourceConsent")(function* (
  environmentId: EnvironmentId,
  key: SettingsSecretValue,
) {
  const digest = yield* Digest.Digest;
  const content = new TextEncoder().encode(`${environmentId}\n${toText(key)}`);
  return Hex.encode(yield* digest.digest(Digest.sha256, content).pipe(Effect.orDie));
});
const toText = (key: SettingsSecretValue) => JSON.stringify(key);

/**
 * Whether the user of this server agreed to hand over their files. The label at Boat alone does not
 * say so, because everybody with access to the Boat account can set it.
 */
export const makeAgentSourceConsent = Effect.fn("makeAgentSourceConsent")(function* (
  environmentId: EnvironmentId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const filePath = path.join(stateDir, AGENT_SOURCE_CONSENT_FILE);
  const withdraw = fs.remove(filePath, { force: true }).pipe(Effect.orDie);
  return {
    has: Effect.fn("AgentSourceConsent.has")(function* (key: SettingsSecretValue) {
      const saved = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
      if (saved === null) return false;
      if (saved === (yield* agentSourceConsent(environmentId, key))) return true;
      yield* withdraw;
      return false;
    }, Effect.provide(context)),
    give: Effect.fn("AgentSourceConsent.give")(function* (key: SettingsSecretValue) {
      const contents = yield* agentSourceConsent(environmentId, key);
      yield* writeFileStringAtomically({ filePath, contents }).pipe(Effect.orDie);
    }, Effect.provide(context)),
    withdraw,
  };
});
