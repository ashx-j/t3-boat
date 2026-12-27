import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Effect from "effect/Effect";

import * as ThreadVm from "./ThreadVm.ts";

/**
 * Turns T3 Connect off on a thread VM, whose build has the values for home servers. As a policy, so
 * that every client hides it too: a phone that turns on notifications links each machine it can.
 */
export const threadVmPolicy = Effect.fnUntraced(function* (
  document: ManagedPolicyDocument | undefined,
): Effect.fn.Return<ManagedPolicyDocument | undefined> {
  if ((yield* ThreadVm.ThreadVm) === undefined) return document;
  return {
    schemaVersion: 1,
    // Clients show "Managed by Cloud".
    organization: "Cloud",
    ...document,
    limits: { ...document?.limits, connect: false },
  };
});
