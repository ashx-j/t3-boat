import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BoatThreadVms from "../../../boat/BoatThreadVms.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const CloudThreadStartTool = Tool.make("t3_cloud_thread_start", {
  description:
    "Top-level thread on a new cloud VM, only when the user asks for a cloud thread. Task in `message`. The VM clones the project from GitHub; local and unpushed work stays here.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120_000)),
    title: Schema.optional(TrimmedNonEmptyString),
    branch: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "On GitHub, without `origin/`. Default: its default branch.",
      }),
    ),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["started", "starting"]),
    /** With `started`. */
    threadId: Schema.optional(ThreadId),
    link: Schema.optional(Schema.String),
    /** The VM's own environment. This server has no link to it. */
    environmentId: EnvironmentId,
    clientRequestId: Schema.String,
    runsOn: Schema.String,
    next: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BoatThreadVms.BoatThreadVms,
    Digest.Digest,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Start a cloud thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const CloudThreadToolkit = Toolkit.make(CloudThreadStartTool);
