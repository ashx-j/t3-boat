import { TextGenerationError } from "@t3tools/contracts/git";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { PluginAcpAgent, PluginProviderDriverEnv } from "@t3tools/plugin-sdk/server/providers";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpProviderCapabilities, makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export type AcpAgentDriverEnv =
  | PluginProviderDriverEnv
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions;

const AcpAgentSettings = Schema.Struct({
  command: Schema.optional(Schema.String),
  args: Schema.optional(Schema.Array(Schema.String)),
});

export const makeAcpAgentDriver = (
  agent: PluginAcpAgent & { readonly kind: ProviderDriverKind },
): ProviderDriver<typeof AcpAgentSettings.Type, AcpAgentDriverEnv> => {
  const unsupported = (operation: keyof ProviderTextGeneration) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: `${agent.label} does not provide application text generation.`,
      }),
    );
  const textGeneration: ProviderTextGeneration = {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
  const choices = agent.models?.length ? agent.models : [{ id: "default", name: "Default" }];
  const models: ReadonlyArray<ServerProviderModel> = choices.map((model, index) => ({
    slug: model.id,
    name: model.name,
    isCustom: false,
    isDefault: index === 0,
    capabilities: null,
  }));
  const maintenance = makeManualOnlyProviderMaintenanceCapabilities({
    provider: agent.kind,
    packageName: null,
  });
  return {
    driverKind: agent.kind,
    metadata: { displayName: agent.label },
    configSchema: AcpAgentSettings,
    defaultConfig: () => ({}),
    create: Effect.fn("PluginAcpAgentDriver.create")(function* ({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }) {
      const processEnvironment = yield* mergeProviderInstanceEnvironment(environment, {
        ...(yield* HostProcess.Environment),
        ...agent.env,
      });
      const command = config.command?.trim() || agent.command;
      const args = config.args ?? agent.args ?? [];
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: agent.kind,
        instanceId,
      });
      const snapshot = withInstanceIdentity({
        instanceId,
        driverKind: agent.kind,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      })({
        ...buildServerProvider({
          presentation: { displayName: agent.label, showInteractionModeToggle: false },
          enabled,
          checkedAt: DateTime.formatIso(yield* DateTime.now),
          models,
          // Probing sign-in would start the agent during background refreshes.
          probe: { installed: true, version: null, status: "ready", auth: { status: "unknown" } },
        }),
        supportsTextGeneration: false,
      });
      const orchestrationAdapter = yield* makeAcpAdapter({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        environment: processEnvironment,
        flavor: {
          driver: agent.kind,
          runtimeHarness: agent.label,
          capabilities: AcpProviderCapabilities,
          makeRuntime: ({ runtimePolicy: _runtimePolicy, processEnvironment: turnEnv, ...input }) =>
            AcpSessionRuntime.make({
              ...input,
              spawn: {
                command,
                args,
                cwd: input.cwd,
                env: { ...processEnvironment, ...turnEnv },
              },
            }),
        },
      });
      return {
        instanceId,
        driverKind: agent.kind,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot: {
          resolveMaintenance: () => Effect.succeed(maintenance),
          getSnapshot: Effect.succeed(snapshot),
          refresh: Effect.succeed(snapshot),
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
        },
        orchestrationAdapter,
        textGeneration,
      };
    }),
  };
};
