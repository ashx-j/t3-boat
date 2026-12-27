import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { CloudOffIcon, MoonIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { getDocumentActivity } from "../lib/documentActivity";
import { isElementOfAnyWindow, useOwnerWindow } from "../lib/ownerWindow";
import type { EnvironmentPresentation } from "../state/environments";
import { machineSleep } from "../state/machineSleep";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import type { ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";

const useWake = () =>
  useAtomCommand(machineSleep.wake, { reportFailure: false, reportDefect: false });

/** Whether a message can go to a machine without a connection, because sending wakes it. */
export const canSendToMachine = (environment: EnvironmentPresentation | null) =>
  environment?.connection.sleep !== undefined && environment.connection.sleep.power !== "gone";

/** Wakes the machine when the user opens its thread or types in the composer. */
export function useWakeForThread(threadKey: string, environment: EnvironmentPresentation | null) {
  const wake = useWake();
  const ownerWindow = useOwnerWindow();
  const openedKeyRef = useRef<string | null>(null);
  const environmentId = environment?.environmentId ?? null;
  const sleep = environment?.connection.sleep;
  const canSleep = sleep !== undefined;
  const wakesByTyping =
    environment?.connection.phase !== "connected" &&
    sleep?.problem === null &&
    sleep.wakeRequestedAt === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a thread has no single handler: a link, a shortcut and a page load all end here
  useEffect(() => {
    if (environmentId === null || !canSleep || openedKeyRef.current === threadKey) return;
    openedKeyRef.current = threadKey;
    if (getDocumentActivity(ownerWindow).visible) void wake(environmentId);
  }, [canSleep, environmentId, ownerWindow, threadKey, wake]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the draft also changes without the user, so only the browser's input events tell that someone types
  useEffect(() => {
    if (environmentId === null || !wakesByTyping) return;
    const onInput = ({ target }: Event) => {
      if (isElementOfAnyWindow(target) && target.closest("[data-chat-composer-form]")) {
        void wake(environmentId);
      }
    };
    const view = ownerWindow.document;
    const events = ["beforeinput", "paste", "drop", "change"] as const;
    for (const event of events) view.addEventListener(event, onInput);
    return () => {
      for (const event of events) view.removeEventListener(event, onInput);
    };
  }, [environmentId, ownerWindow, wake, wakesByTyping]);
}

/** What a thread says about its sleeping machine. Undefined when the connection says it all. */
export function useMachineSleepBanner(
  environment: EnvironmentPresentation | null,
): ComposerBannerStackItem | null | undefined {
  const gt = useGT();
  const messages = useMessages();
  const wake = useWake();
  const sleep = environment?.connection.sleep;
  if (
    environment === null ||
    sleep === undefined ||
    sleep.power === "awake" ||
    environment.connection.phase === "connected"
  ) {
    return undefined;
  }
  const machine = environment.label;
  const item = {
    id: `machine-sleep:${environment.environmentId}`,
    variant: "default",
    group: "environment",
  } as const;
  if (sleep.power === "gone") {
    return {
      ...item,
      icon: <CloudOffIcon />,
      title: gt`The machine of this thread no longer exists`,
    };
  }
  const { power, problem } = sleep;
  if (power === "unknown" && problem === null) return null;
  if (
    power === "waking" ||
    (power !== "unknown" && sleep.wakeRequestedAt !== null && problem === null)
  ) {
    return {
      ...item,
      icon: <Spinner size="xs" aria-hidden="true" />,
      title: <span aria-live="polite">{gt`Waking ${{ machine }}`}</span>,
    };
  }
  return {
    ...item,
    icon: power === "unknown" ? <CloudOffIcon /> : <MoonIcon />,
    title: power === "unknown" ? gt`${{ machine }} is not connected` : gt`${{ machine }} is asleep`,
    description: problem?.(messages),
    actions: (
      <Button size="xs" variant="ghost" onClick={() => void wake(environment.environmentId)}>
        {problem === null ? (
          <T context="verb, starts a machine that sleeps">Wake</T>
        ) : (
          <T>Try again</T>
        )}
      </Button>
    ),
  };
}

/** What a thread's row says while its machine sleeps or wakes. */
export function useMachineSleepLabel(environmentId: EnvironmentId): string | null {
  const gt = useGT();
  const power = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.sleep?.power,
  );
  if (power === "asleep" || power === "stopping") {
    return gt({ context: "thread status: its machine sleeps" })`Asleep`;
  }
  return power === "waking"
    ? gt({ context: "thread status: its machine is starting again" })`Waking`
    : null;
}
