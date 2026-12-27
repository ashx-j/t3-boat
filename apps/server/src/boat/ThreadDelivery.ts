import * as NodeWS from "@effect/platform-node/NodeWS";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_UPLOAD_URL_TTL_MS } from "@t3tools/contracts/assets";
import { BoatThreadSendFailure, type BoatKeptLaunch } from "@t3tools/contracts/boat";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { findProviderModel, replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { attachmentRelativePath } from "../attachmentStore.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import type * as AgentFiles from "./AgentFiles.ts";
import type { BoatVmSession } from "./BoatThreadVms.ts";
import { BASE_MISSING, COMMIT_MISSING, GITHUB_SILENT, takeLocalWork } from "./LocalWork.ts";
import type { LocalWorkStart } from "./ThreadVmLocalWork.ts";
import { uploadOf } from "./ThreadSendRecord.ts";

const CALL_TIMEOUT = "30 seconds";
const LAUNCH_TIMEOUT = "2 minutes";
/** A new VM reports an agent a moment before it has the whole list of its models. */
const MODELS_LIMIT = Duration.seconds(20);
const MAX_MESSAGE_CHARS = 500;

/** Has no cause, because the errors of these calls can hold the sign-in or an upload address. */
export class ThreadDeliveryError extends Schema.TaggedError<ThreadDeliveryError>()(
  "ThreadDeliveryError",
  {
    failure: BoatThreadSendFailure,
    /** For a `refused` that can end without the user, so the delivery tries again. */
    canPass: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return `The cloud VM did not take the message (${this.failure.reason}).`;
  }
}

/** Says what broke and no more, because the error itself can hold the sign-in. */
const noAnswer = Effect.fnUntraced(function* (error: unknown) {
  const names: Array<string> = [];
  let current = error;
  while (Predicate.isObject(current) && names.length < 4) {
    names.push(
      Predicate.hasProperty(current, "_tag") ? String(current._tag) : current.constructor.name,
    );
    current = Predicate.hasProperty(current, "reason") ? current.reason : undefined;
  }
  yield* Effect.logWarning("A call to a cloud VM got no answer", { error: names.join(" > ") });
  return yield* new ThreadDeliveryError({ failure: { reason: "no-answer" } });
});
const refused = (message: string, canPass = false) =>
  new ThreadDeliveryError({
    failure: { reason: "refused", message: message.slice(0, MAX_MESSAGE_CHARS) },
    canPass,
  });
const notOnGitHub = (branch: string) => refused(`The branch ${branch} is not on GitHub.`);

/** A launch error's own message often says only that it failed. The one that says why is inside. */
function launchErrorText(error: OrchestrationV2ThreadLaunchError): string {
  let text = error.message;
  let cause = error.cause;
  while (Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)) {
    if (cause.message !== "") text = cause.message;
    cause = Predicate.hasProperty(cause, "cause") ? cause.cause : undefined;
  }
  return text;
}

type VmConfig = Pick<ServerConfig, "providers" | "settings">;

/** The model that a new thread of this project gets on this server, or on the VM whose config it is. */
export const defaultSelection = Effect.fnUntraced(function* (
  { providers, settings }: VmConfig,
  projectId: ProjectId,
) {
  const source = { settings: resolveProjectSettings(settings, projectId).settings, providers };
  return resolveNewThreadModelSelection({
    ...source,
    defaultSelection: replaceHiddenModel(source, projectId, source.settings.defaultModelSelection),
    fallbackSelection: replaceHiddenModel(
      source,
      projectId,
      source.settings.fallbackModelSelection,
    ),
    projectId,
    now: yield* Clock.currentTimeMillis,
  }).selection;
});

/**
 * The launch's model and modes on the VM. The VM itself takes any model and swaps a mode it lacks,
 * so this refuses what the VM does not list.
 */
export const resolveOnVm = Effect.fn("ThreadDelivery.resolveOnVm")(function* (
  config: VmConfig,
  input: {
    readonly projectId: ProjectId;
    readonly launch: Pick<BoatKeptLaunch, "modelSelection" | "runtimeMode" | "interactionMode">;
    /** The kind of agent behind the selection on this server. */
    readonly driver: string | null;
  },
) {
  const { driver, launch, projectId } = input;
  const wanted: ModelSelection | null =
    launch.modelSelection ?? (yield* defaultSelection(config, projectId));
  if (wanted === null) return yield* refused("The cloud VM has no default model.");
  const able = config.providers.filter(
    (provider) =>
      provider.enabled &&
      (driver === null || provider.driver === driver) &&
      findProviderModel(provider, wanted.model) !== undefined,
  );
  // A second account of an agent has no instance of its own on a VM. An ACP instance is an agent
  // of its own, so another one is no replacement.
  const provider =
    able.find(({ instanceId }) => instanceId === wanted.instanceId) ??
    (driver === null || driver === "acpRegistry" ? undefined : able[0]);
  if (provider === undefined) {
    return yield* new ThreadDeliveryError({
      failure: { reason: "model-unavailable", model: wanted.model },
    });
  }
  const options = yield* OrchestratorMcp.validateModelOptions(
    provider,
    wanted.model,
    wanted.options,
  ).pipe(Effect.mapError(({ message }) => refused(message)));
  const { supportedRuntimeModes: modes = [] } = provider;
  if (launch.runtimeMode !== null && modes.length > 0 && !modes.includes(launch.runtimeMode)) {
    return yield* refused(
      `${provider.displayName ?? provider.instanceId} on the cloud VM has no ${launch.runtimeMode} mode.`,
    );
  }
  if (launch.interactionMode === "plan" && provider.showInteractionModeToggle === false) {
    return yield* refused(
      `${provider.displayName ?? provider.instanceId} on the cloud VM has no plan mode.`,
    );
  }
  return {
    modelSelection: {
      instanceId: provider.instanceId,
      model: wanted.model,
      ...(options === undefined ? {} : { options }),
    } satisfies ModelSelection,
    runtimeMode:
      launch.runtimeMode ??
      resolveProjectSettings(config.settings, projectId).settings.defaultRuntimeMode,
  };
});

/** Connects once. A lost connection fails every call on it, and the caller starts over. */
const layerVmProtocol = ({ address, token }: BoatVmSession) => {
  const url = new URL("/ws", address);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  return RpcClient.layerProtocolSocket({
    retryPolicy: Schedule.recurs(0),
    pingTimeout: "15 seconds",
  }).pipe(
    Layer.provide(
      Socket.layerWebSocket(url.toString(), {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
};

const connect = Effect.fnUntraced(function* (session: BoatVmSession) {
  const context = yield* Layer.build(layerVmProtocol(session));
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(context));
});
type VmClient = Effect.Success<ReturnType<typeof connect>>;

const clientHasThread = (client: VmClient, threadId: BoatKeptLaunch["threadId"]) =>
  client[ORCHESTRATION_V2_WS_METHODS.getThreadTitles]({ threadIds: [threadId] }).pipe(
    Effect.timeout(CALL_TIMEOUT),
    Effect.map((titles) => titles[threadId] !== undefined),
    Effect.catch(noAnswer),
  );

/** Whether the VM has the thread. A new thread carries its first message from the start. */
export const hasThread = Effect.fn("ThreadDelivery.hasThread")(
  function* (session: BoatVmSession, threadId: BoatKeptLaunch["threadId"]) {
    return yield* clientHasThread(yield* connect(session), threadId);
  },
  Effect.scoped,
  Effect.catchDefect(noAnswer),
);

/** The change to a VM's settings, or null when this server has none to make. */
type SettingsPatch = Effect.Success<ReturnType<AgentFiles.AgentFiles["Service"]["settingsFor"]>>;

/** Gives the VM the user's settings, or returns false when it refuses them. */
const handOverSettings = Effect.fn("ThreadDelivery.handOverSettings")(function* (
  client: VmClient,
  settingsPatch: NonNullable<SettingsPatch>,
) {
  const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
    Effect.timeout(CALL_TIMEOUT),
    Effect.catch(noAnswer),
  );
  return yield* client[WS_METHODS.serverUpdateSettings]({ patch: settingsPatch(config) }).pipe(
    Effect.timeout(CALL_TIMEOUT),
    Effect.as(true),
    Effect.catchTags({ RpcClientError: noAnswer, TimeoutError: noAnswer }),
    Effect.catchIf(
      (error) => error._tag !== "ThreadDeliveryError",
      ({ _tag }) =>
        Effect.logWarning("A cloud VM refused the user's settings", { error: _tag }).pipe(
          Effect.as(false),
        ),
    ),
  );
});

interface DeliveryFile {
  readonly attachment: ChatAttachment;
  readonly read: Effect.Effect<Uint8Array, PlatformError.PlatformError>;
}

const upload = Effect.fn("ThreadDelivery.upload")(
  function* (client: VmClient, address: string, { attachment, read }: DeliveryFile) {
    const http = yield* HttpClient.HttpClient;
    const { attachmentId, relativeUrl } = yield* Effect.fromOption(uploadOf(attachment)).pipe(
      Effect.flatMap(client[WS_METHODS.attachmentsCreateUploadUrl]),
      Effect.timeout(CALL_TIMEOUT),
    );
    const { status } = yield* HttpClientRequest.post(new URL(relativeUrl, address)).pipe(
      HttpClientRequest.bodyUint8Array(yield* read, "application/octet-stream"),
      http.execute,
      Effect.timeout(ATTACHMENT_UPLOAD_URL_TTL_MS),
    );
    return { attachment: { ...attachment, id: ChatAttachmentId.make(attachmentId) }, status };
  },
  Effect.catch(noAnswer),
  // The address holds a signature that lets anyone upload.
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
);

/** The local work of a message, as `takeLocalWork` needs it. */
interface DeliveryLocalWork {
  readonly branch: string | null;
  readonly start: LocalWorkStart | null;
  readonly bundle: DeliveryFile | null;
  /** Null unless the VM can have local work of an earlier message, also when this one has none. */
  readonly formerBranches: ReadonlyArray<string> | null;
}

/** 507 is a full disk. Any other 5xx can come from Boat's proxy while the VM is away. */
const refusesUpload = (status: number) => (status >= 400 && status < 500) || status === 507;

const takeOnVm = Effect.fn("ThreadDelivery.takeOnVm")(function* (
  session: BoatVmSession,
  input: Parameters<typeof takeLocalWork>[0],
) {
  const { exitCode, stderr, timedOut } = yield* session
    .run(takeLocalWork(input))
    .pipe(Effect.mapError(({ failure }) => new ThreadDeliveryError({ failure })));
  if (timedOut) return yield* new ThreadDeliveryError({ failure: { reason: "timed-out" } });
  if (exitCode === 0) return;
  yield* Effect.logWarning("A cloud VM did not take the local work", { exitCode });
  if (exitCode === GITHUB_SILENT) {
    return yield* refused(
      "The cloud VM cannot reach GitHub, and needs it for this branch. Try again later.",
      true,
    );
  }
  if (exitCode === BASE_MISSING) return yield* notOnGitHub(input.base);
  return yield* refused(
    exitCode === COMMIT_MISSING
      ? "GitHub did not give the cloud VM a commit that this branch builds on. Push the branch, then try again."
      : `The cloud VM could not take the local work. ${stderr.trim().split("\n").at(-1)}`,
  );
});

/**
 * Gives the VM the thread, as the app does on any machine: uploads first, then the launch. Returns
 * once the VM has the thread, also when an earlier call brought it there.
 */
export const deliver = Effect.fn("ThreadDelivery.deliver")(
  function* (input: {
    readonly session: BoatVmSession;
    readonly projectId: ProjectId;
    readonly launch: BoatKeptLaunch;
    readonly driver: string | null;
    readonly files: ReadonlyArray<DeliveryFile>;
    readonly settingsPatch: SettingsPatch;
    readonly localWork: DeliveryLocalWork;
    /** Runs just before the launch leaves, after which the VM may have it. */
    readonly beforeLaunch: (outcome: {
      readonly settingsRefused: boolean;
    }) => Effect.Effect<void, ThreadDeliveryError>;
  }) {
    const { launch, localWork, projectId, session } = input;
    const client = yield* connect(session);
    if (yield* clientHasThread(client, launch.threadId)) return;
    const { workspaceStrategy } = launch;
    const baseRef = localWork.start ? (localWork.branch ?? localWork.start.commit) : session.branch;
    if (baseRef === null) {
      const asked = workspaceStrategy.baseRef ?? localWork.branch;
      return yield* asked === null
        ? refused("The project on the cloud VM has no branch checked out.")
        : notOnGitHub(asked);
    }
    // First, because the thread can need a model that only they name.
    const settingsRefused =
      input.settingsPatch !== null && !(yield* handOverSettings(client, input.settingsPatch));
    const readConfig = client[WS_METHODS.serverGetConfig]({}).pipe(
      Effect.timeout(CALL_TIMEOUT),
      Effect.catch(noAnswer),
    );
    const { config, choice } = yield* readConfig.pipe(
      Effect.flatMap((config) =>
        Effect.map(resolveOnVm(config, input), (choice) => ({ config, choice })),
      ),
      Effect.retry({
        schedule: Schedule.spaced("1 second").pipe(Schedule.upTo({ duration: MODELS_LIMIT })),
        while: ({ failure }) => failure.reason !== "no-answer",
      }),
    );
    if (localWork.start?.hasUncommitted && config.environment.capabilities.boatLocalWork !== true) {
      return yield* refused(
        "This cloud VM has an older T3 Code, which cannot take uncommitted changes. Send again on a new cloud VM or without them.",
      );
    }
    const send = (file: DeliveryFile) =>
      upload(client, session.address, file).pipe(
        Effect.flatMap(({ attachment, status }) => {
          if (status >= 200 && status < 300) return Effect.succeed(attachment);
          return refusesUpload(status)
            ? Effect.fail(refused(`The cloud VM did not take the file ${attachment.name}.`))
            : noAnswer({ _tag: `HTTP ${status}` });
        }),
      );
    const attachments = yield* Effect.forEach(input.files, send);
    if (localWork.start !== null || localWork.formerBranches !== null) {
      const bundle = localWork.bundle && (yield* send(localWork.bundle));
      yield* takeOnVm(session, {
        ...localWork,
        formerBranches: localWork.formerBranches ?? [],
        threadId: launch.threadId,
        base: baseRef,
        bundleFile: bundle && attachmentRelativePath(bundle),
      });
    }
    const { context, ...message } = launch.initialMessage;
    const onVm = remapComposerContextAttachments(context, message.attachments, attachments);
    yield* input.beforeLaunch({ settingsRefused });
    yield* client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
      ...launch,
      ...choice,
      projectId,
      workspaceStrategy: {
        ...workspaceStrategy,
        baseRef,
        // The local base has commits that GitHub's branch of the same name lacks.
        startFromOrigin:
          localWork.start === null &&
          (workspaceStrategy.startFromOrigin ?? config.settings.newWorktreesStartFromOrigin),
      },
      initialMessage: { ...message, attachments, ...(onVm && { context: onVm }) },
    }).pipe(
      Effect.timeout(LAUNCH_TIMEOUT),
      Effect.catchTags({
        // The only thread with this id is the one that an earlier launch of this send made.
        OrchestrationV2ThreadLaunchError: Effect.fnUntraced(function* (error) {
          if (error.threadIdTaken || (yield* clientHasThread(client, launch.threadId))) return;
          return yield* refused(launchErrorText(error));
        }),
        EnvironmentAuthorizationError: ({ message }) => Effect.fail(refused(message)),
        RpcClientError: noAnswer,
        TimeoutError: noAnswer,
      }),
    );
  },
  Effect.scoped,
  // A lost connection reaches some calls as a defect.
  Effect.catchDefect(noAnswer),
);
