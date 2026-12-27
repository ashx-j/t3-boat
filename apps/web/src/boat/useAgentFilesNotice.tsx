import { useAtomValue } from "@effect/atom-react";
import { agentFilesMissingText } from "@t3tools/client-runtime/boat/agent-files";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BoatAgentFilesMissing } from "@t3tools/contracts/boat";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { CloudIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { environmentPresentations } from "../state/presentation";
import { cloudStateAtom } from "./cloudState";

/** What the machine that is the source could not give this VM. */
const missingAtom = Atom.family((vmId: EnvironmentId) =>
  Atom.make((get): BoatAgentFilesMissing | null => {
    for (const hostId of get(environmentPresentations.presentationsAtom).keys()) {
      const missing = get(cloudStateAtom(hostId))?.agentFilesMissing.find(
        ({ environmentId }) => environmentId === vmId,
      );
      if (missing !== undefined) return missing;
    }
    return null;
  }),
);

/** Says in a cloud thread that its agents work without the user's instructions or tools. */
export function useAgentFilesNotice(
  environmentId: EnvironmentId,
): ReadonlyArray<ComposerBannerStackItem> {
  const m = useMessages();
  const missing = useAtomValue(missingAtom(environmentId));
  const [dismissed, setDismissed] = useState<BoatAgentFilesMissing | null>(null);
  if (missing === null || missing === dismissed) return [];
  return [
    {
      id: "cloud-agent-files",
      variant: "default",
      group: "environment",
      icon: <CloudIcon />,
      title: agentFilesMissingText(missing, m),
      description: m(msg("T3 Code tries again the next time this thread wakes.")),
      dismissLabel: m(msg("Dismiss")),
      onDismiss: () => setDismissed(missing),
    },
  ];
}
