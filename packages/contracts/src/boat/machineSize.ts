import * as Schema from "effect/Schema";

/** Boat's names for the machines that every plan has. */
export const BoatMachineSize = Schema.Literals(["small", "default"]);
export type BoatMachineSize = typeof BoatMachineSize.Type;
