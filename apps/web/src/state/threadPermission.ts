import type { MachineSleep } from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "./session";

/** Whether a message can go to a machine without a connection, because sending wakes it. */
export const canSendToMachine = (sleep: MachineSleep | undefined) =>
  sleep !== undefined && sleep.power !== "gone";

const canWake = (environmentId: EnvironmentId) =>
  Option.exists(
    AsyncResult.value(appAtomRegistry.get(environmentCatalog.stateAtom(environmentId))),
    ({ sleep }) => canSendToMachine(sleep),
  );

/**
 * Whether the user may change threads here. A machine that sleeps cannot say so on a fresh page, so
 * there only its refusal counts, and the server decides after the wake.
 */
export const readCanOperateThreads = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
  (canWake(environmentId) &&
    !readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope));
