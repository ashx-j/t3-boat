import { useAtomValue } from "@effect/atom-react";
import {
  type CloudDraft,
  type CloudHost,
  cloudSetupStep,
} from "@t3tools/client-runtime/boat/cloud-draft";
import {
  boatProblemText,
  boatTemplateFailureText,
  boatTemplatePhaseText,
} from "@t3tools/client-runtime/state/boat";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { CloudIcon } from "lucide-react";
import type { ReactNode } from "react";

import { APP_VERSION } from "../branding";
import { ServerUpdateAction } from "../components/ServerUpdateAction";
import { BoatKeyRow, useTemplateSetup } from "../components/settings/CloudSettings";
import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useScratchProject } from "../hooks/useScratchProject";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { boatEnvironment } from "../state/boat";
import { useEnvironment, useEnvironmentLabel } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { resolveServerSelfUpdateCapability, supportsDesktopAppUpdate } from "../versionSkew";
import { cloudHostsAtom, pickCloudModel } from "./pickCloud";
import { useProjectWork } from "./useProjectWork";

function SetupButton({ environmentId, label }: { environmentId: EnvironmentId; label: string }) {
  const { button, setUp, requestProblem } = useTemplateSetup(environmentId);
  return (
    <>
      {requestProblem}
      {button(label, "outline", () => void setUp())}
    </>
  );
}

function MoveToScratch({ draftId, cloud }: { draftId: DraftId; cloud: CloudDraft }) {
  const gt = useGT();
  const { openScratchProject } = useScratchProject();
  const move = async () => {
    const project = await openScratchProject(cloud.source.environmentId);
    if (project && useComposerDraftStore.getState().getDraftSession(draftId)?.cloud === cloud)
      moveDraftToProject(draftId, { ...project, isScratch: true });
  };
  return <Button size="xs" variant="outline" onClick={() => void move()}>{gt`No project`}</Button>;
}

const notice = (title: string, actions?: ReactNode, children?: ReactNode, busy = false) => ({
  reason: title,
  item: {
    id: "cloud-setup",
    variant: "info",
    icon: busy ? <Spinner size="xs" aria-hidden /> : <CloudIcon />,
    title: <span className="whitespace-normal">{title}</span>,
    actions,
    children,
  } satisfies ComposerBannerStackItem,
});

/** What the machine that starts VMs still lacks, with a way to solve it. Null once it is ready. */
export function useHostSetup(
  host: CloudHost | null,
  step: ReturnType<typeof cloudSetupStep>,
  onOpenProviders?: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const machine = useEnvironment(host?.environmentId ?? null);
  const { refresh, error, isPending } = useEnvironmentQuery(
    host?.loadFailed || host?.template?.status === "unavailable"
      ? boatEnvironment.cloud({ environmentId: host.environmentId, input: {} })
      : null,
  );
  if (!host || !machine) return notice(gt`Connect a machine running T3 Code with Boat support.`);
  const { environmentId, template } = host;
  const { label, serverConfig } = machine;
  switch (step) {
    case "update-server":
      return notice(
        gt`Update T3 Code on ${{ machine: label }} to start cloud threads.`,
        <ServerUpdateAction
          environmentId={environmentId}
          serverLabel={label}
          selfUpdate={resolveServerSelfUpdateCapability(serverConfig)}
          installation={serverConfig?.environment.capabilities.serverInstallation}
          desktopAppUpdate={supportsDesktopAppUpdate(serverConfig)}
          targetVersion={APP_VERSION}
          label={gt`Update`}
        />,
      );
    case "permission":
      return notice(gt`Connect to ${{ machine: label }} with permission to use Cloud.`);
    case "key":
      return notice(
        gt`Save a Boat API key on ${{ machine: label }}`,
        undefined,
        <div className="grid gap-1.5 ms-(--composer-banner-icon-column) pt-1 pe-2 pb-2 ps-1">
          {template?.status === "unavailable" ? (
            <div role="alert">{boatProblemText(template.problem, m)}</div>
          ) : null}
          {template?.status === "failed" ? (
            <div role="alert">{boatTemplateFailureText(template.failure, m)}</div>
          ) : null}
          <BoatKeyRow
            key={environmentId}
            inline
            environment={machine}
            saved={serverConfig?.settings.boat.apiKey ?? ""}
          />
        </div>,
      );
    case "building":
      return notice(
        template?.status === "building"
          ? gt`Setting up Cloud. ${{ step: boatTemplatePhaseText(template.phase, m) }}`
          : gt`Setting up`,
        undefined,
        undefined,
        true,
      );
    case "missing":
    case "update":
    case "failed":
      return notice(
        step === "missing"
          ? gt`Cloud is not set up.`
          : step === "update"
            ? gt`Cloud needs an update.`
            : gt`Setup failed`,
        <SetupButton
          key={environmentId}
          environmentId={environmentId}
          label={step === "missing" ? gt`Set up cloud` : step === "update" ? gt`Update` : gt`Retry`}
        />,
        template?.status === "failed" ? boatTemplateFailureText(template.failure, m) : undefined,
      );
    case "unavailable":
      return notice(
        gt`Status not loaded`,
        <Button
          size="xs"
          variant="outline"
          disabled={isPending}
          onClick={refresh}
        >{gt`Retry`}</Button>,
        template?.status === "unavailable" ? boatProblemText(template.problem, m) : error,
      );
    case "agent":
      return notice(
        gt`Choose Claude Code or Codex for Cloud.`,
        <Button
          size="xs"
          variant="outline"
          onClick={onOpenProviders}
          render={<Link to="/settings/providers" search={{ machine: environmentId }} />}
        >{gt`Open provider settings`}</Button>,
      );
    case "ready":
      return null;
    default:
      return notice(gt`Checking…`, undefined, undefined, true);
  }
}

export function useCloudSetup(
  draftId: DraftId | null,
  cloud: CloudDraft | null,
  instanceId: ProviderInstanceId | null,
) {
  const gt = useGT();
  const host = useAtomValue(cloudHostsAtom, (hostsFor) => {
    if (!cloud) return null;
    const hosts = hostsFor(cloud.source);
    return (
      (cloud.starterId
        ? hosts.find((h) => h.environmentId === cloud.starterId)
        : hosts.find((h) => !h.supportsProjects)) ?? null
    );
  });
  const remote =
    cloud?.project?.source === "github" && host?.environmentId !== cloud.source.environmentId;
  const setup = useHostSetup(
    host,
    remote && host?.supportsTransfers === false ? "update-server" : cloudSetupStep(host),
  );
  const source = useEnvironmentLabel(cloud?.source.environmentId ?? null);
  const baseRef = useComposerDraftStore((store) =>
    draftId ? (store.getDraftSession(draftId)?.branch ?? null) : null,
  );
  const onlyCommits = useProjectWork(cloud, baseRef).work?.onlyCommits;
  if (!draftId || !cloud) return null;
  if (cloud.project?.source === "files") {
    return notice(
      gt`Sending this project’s files to Cloud needs a later version.`,
      <MoveToScratch draftId={draftId} cloud={cloud} />,
    );
  }
  if (setup || !host) return setup;
  if (!host.agents.some((agent) => agent.instanceId === instanceId)) {
    return notice(
      gt`Choose Claude Code or Codex for Cloud.`,
      <Button
        size="xs"
        variant="outline"
        onClick={() => pickCloudModel(draftId, cloud)}
      >{gt`Switch model`}</Button>,
    );
  }
  if (!remote || !cloud.project) return null;
  return {
    ...notice(
      onlyCommits
        ? gt`Cloud sends unpushed commits from ${{ machine: source ?? cloud.project.title }}. Changes on other branches stay there.`
        : gt`Cloud sends local work from ${{ machine: source ?? cloud.project.title }}. Ignored files and changes to .env files stay there.`,
    ),
    reason: null,
  };
}
