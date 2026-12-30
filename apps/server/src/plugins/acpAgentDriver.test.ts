import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { readProviderReplayTranscript } from "@t3tools/provider-testing/replayTranscript";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SIMPLE_PROMPT } from "../../testkit/fixtures/shared.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "../../testkit/ReplayRuntimeInstructions.ts";
import { makeAcpAgentDriver } from "./acpAgentDriver.ts";

const kind = ProviderDriverKind.make("echoAcp");
const instanceId = ProviderInstanceId.make("echo-local");

it.effect("reports the plugin's models and unknown sign-in without starting the agent", () =>
  Effect.gen(function* () {
    const driver = makeAcpAgentDriver({
      kind,
      label: "Echo ACP",
      command: "echo-acp",
      models: [
        { id: "fast", name: "Fast" },
        { id: "large", name: "Large" },
      ],
    });
    const instance = yield* driver.create({
      instanceId,
      displayName: undefined,
      environment: [],
      enabled: true,
      config: driver.defaultConfig(),
    });
    const snapshot = yield* instance.snapshot.getSnapshot;
    assert.include(snapshot, {
      driver: kind,
      instanceId,
      displayName: "Echo ACP",
      status: "ready",
      supportsTextGeneration: false,
    });
    assert.equal(snapshot.auth.status, "unknown");
    assert.deepEqual(
      snapshot.models.map(({ slug, isDefault }) => [slug, isDefault]),
      [
        ["fast", true],
        ["large", false],
      ],
    );
    assert.deepEqual(yield* instance.snapshot.refresh, snapshot);
    const error = yield* Effect.flip(
      instance.textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "Hello",
        modelSelection: { instanceId, model: "fast" },
      }),
    );
    assert.equal(error.operation, "generateThreadTitle");
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("A status check must not start the agent")),
    ),
    Effect.scoped,
    Effect.provide(AdapterHarness.testLayer()),
  ),
);

it.live("runs a plugin ACP turn with the instance command, arguments and environment", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const script = yield* path.fromFileUrl(
      new URL("../../scripts/acp-replay-agent.ts", import.meta.url),
    );
    const recording = yield* readProviderReplayTranscript(
      new URL("../../testkit/fixtures/simple/registry_transcript.ndjson", import.meta.url),
    );
    const transcript = materializeReplayTranscriptRuntimeInstructions(recording, {
      driver: ProviderDriverKind.make(recording.provider),
      model: "default",
    });
    const transcriptPath = path.join(cwd, "transcript.json");
    const statusPath = path.join(cwd, "status.json");
    yield* fs.writeFileString(transcriptPath, JSON.stringify(transcript));
    const driver = makeAcpAgentDriver({
      kind,
      label: recording.provider,
      command: "echo-acp",
      args: ["--unused"],
      env: {
        T3_ACP_REPLAY_STATUS_PATH: statusPath,
        T3_ACP_REPLAY_TRANSCRIPT_PATH: path.join(cwd, "unused.json"),
      },
    });
    const instance = yield* driver.create({
      instanceId,
      displayName: "Local echo",
      enabled: true,
      environment: [
        { name: "T3_ACP_REPLAY_TRANSCRIPT_PATH", value: transcriptPath, sensitive: false },
        { name: "T3_ACP_REPLAY_WORKSPACE", value: "unused", sensitive: false },
      ],
      config: { command: process.execPath, args: ["--experimental-strip-types", script] },
    });
    const snapshot = yield* instance.snapshot.getSnapshot;
    assert.include(snapshot.models[0], { slug: "default", isDefault: true });
    assert.equal(instance.orchestrationAdapter.driver, kind);
    const harness = yield* AdapterHarness.open(instance.orchestrationAdapter, {
      cwd,
      model: "default",
      runtimeMode: "full-access",
      runtimePolicy: { environment: { T3_ACP_REPLAY_WORKSPACE: Redacted.make(cwd) } },
    });
    const thread = yield* harness.ensureThread();
    const { turn, terminal } = yield* thread.turn(SIMPLE_PROMPT);
    assert.equal(terminal.status, "completed");
    assert.equal(harness.assistantText(turn), "fixture simple ok");
    assert.isTrue(yield* fs.exists(statusPath));
  }).pipe(
    Effect.provideService(HostProcess.Environment, { T3_ACP_REPLAY_STATUS_PATH: "unused" }),
    Effect.scoped,
    Effect.provide(AdapterHarness.testLayer()),
  ),
);
