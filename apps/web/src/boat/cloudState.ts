import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatCloudState } from "@t3tools/contracts/boat/cloudState";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { boatEnvironment } from "../state/boat";
import { environmentPresentations } from "../state/presentation";

/** What the machine reports about its template and VMs. Null when it cannot start VMs for this user. */
export const cloudStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): BoatCloudState | null => {
    const machine = get(environmentPresentations.presentationAtom(environmentId));
    if (
      machine?.connection.phase !== "connected" ||
      machine.serverConfig?.environment.capabilities.boat !== true ||
      !get(boatEnvironment.startThreadVm.permissionAtom(environmentId)) ||
      !get(boatEnvironment.pairThreadVm.permissionAtom(environmentId))
    ) {
      return null;
    }
    return Option.getOrNull(
      AsyncResult.value(get(boatEnvironment.cloud({ environmentId, input: {} }))),
    );
  }),
);
