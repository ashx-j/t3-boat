import { useAtomValue } from "@effect/atom-react";
import {
  type CloudDraft,
  type CloudHost,
  cloudSetupStep,
} from "@t3tools/client-runtime/boat/cloud-draft";
import { localFolderHistoryText } from "@t3tools/client-runtime/boat/local-work";
import { boatTemplatePhaseText } from "@t3tools/client-runtime/state/boat";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { CloudIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { ComposerBannerStackItem } from "../components/chat/ComposerBannerStack";
import { Button } from "../components/ui/button";
import { Spinner } from "../components/ui/spinner";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { formatBytes } from "../lib/formatBytes";
import { localWorkQuery } from "./localWork";
import { useEnvironment, useEnvironmentLabel } from "../state/environments";
import { useEnvironmentScopeDenied } from "../state/session";
import { useEnvironmentQuery } from "../state/query";
import { cloudHostsAtom, pickCloudModel } from "./pickCloud";
import { openCloudSetup } from "./SetupDialog";
import { useProjectWork } from "./useProjectWork";

const notice = (title: string, actions?: ReactNode, busy = false) => ({
  reason: title,
  item: {
    id: "cloud-setup",
    variant: "info",
    icon: busy ? <Spinner size="xs" aria-hidden /> : <CloudIcon />,
    title: <span className="whitespace-normal">{title}</span>,
    actions,
  } satisfies ComposerBannerStackItem,
});

/** What the machine that starts VMs still lacks, with a way to solve it. Null once it is ready. */
export function useHostSetup(
  host: CloudHost | null,
  step: ReturnType<typeof cloudSetupStep>,
  openGuide: () => void,
  onOpenProviders?: () => void,
) {
  const gt = useGT();
  const m = useMessages();
  const machine = useEnvironment(host?.environmentId ?? null);
  const template = host?.template;
  const open = (label: string) => (
    <Button size="xs" variant="outline" onClick={openGuide}>
      {label}
    </Button>
  );
  if (!host || !machine || step === "permission" || step === "update-server")
    return notice(gt`Connect a machine running T3 Code with Boat support.`, open(gt`Cloud setup`));
  const { environmentId } = host;
  switch (step) {
    case "key":
    case "missing":
      return notice(gt`Cloud is not set up.`, open(gt`Set up cloud`));
    case "building":
      return notice(
        template?.status === "building"
          ? gt`Setting up Cloud. ${{ step: boatTemplatePhaseText(template.phase, m) }}`
          : gt`Setting up`,
        open(gt`Cloud setup`),
        true,
      );
    case "update":
      return notice(gt`Cloud needs an update.`, open(gt`Update`));
    case "failed":
      return notice(gt`Setup failed`, open(gt`Cloud setup`));
    case "unavailable":
      return notice(gt`Status not loaded`, open(gt`Cloud setup`));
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
      return notice(gt`Checking…`, undefined, true);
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
  const files = cloud?.project?.source === "files";
  const remote =
    (cloud?.project?.source === "github" || files) &&
    host?.environmentId !== cloud.source.environmentId;
  const setup = useHostSetup(host, cloudSetupStep(host, cloud ?? undefined), () =>
    openCloudSetup({ starter: host?.environmentId ?? null, ...(draftId && { draftId }) }),
  );
  const isDenied = useEnvironmentScopeDenied(
    cloud?.source.environmentId ?? null,
    AuthFilesystemReadScope,
  );
  const source = useEnvironmentLabel(cloud?.source.environmentId ?? null);
  const baseRef = useComposerDraftStore((store) =>
    draftId ? (store.getDraftSession(draftId)?.branch ?? null) : null,
  );
  const m = useMessages();
  const { work, status } = useProjectWork(cloud, baseRef);
  const local = useEnvironmentQuery(
    files && !remote && !isDenied && host?.supportsFileProjects
      ? localWorkQuery(cloud, baseRef)
      : null,
  );
  const onlyCommits = work?.onlyCommits;
  if (!draftId || !cloud) return null;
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
  if (files) {
    const folder = local.data?.folder;
    const count = folder?.files;
    const machine = source ?? cloud.project.title;
    const summary =
      folder && count !== undefined
        ? `${m(msg`${plural({ count }, { one: part`${{ count }} file`, other: part`${{ count }} files` })}`)} · ${formatBytes(folder.bytes)}`
        : null;
    const known = remote ? (work?.commitUnknown ? null : work) : local.data;
    const plain = remote ? status.data?.isRepo === false : folder && !known?.unborn;
    const title = plain
      ? gt`Cloud sends project files from ${{ machine }}. Ignored files, node_modules, known credential files and .env files stay there.`
      : !known || known.unborn
        ? gt`Cloud sends local work from ${{ machine }}. Ignored files and changes to .env files stay there.`
        : gt`Cloud sends the branch and its commits from ${{ machine }}. Ignored files and uncommitted changes to .env files stay there.`;
    const history = known && localFolderHistoryText(known, m);
    return { ...notice([summary, title, history].filter(Boolean).join(" · ")), reason: null };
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
