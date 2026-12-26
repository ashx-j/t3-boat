import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BoatThreadVm } from "@t3tools/contracts/boat";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BoatApi from "./BoatApi.ts";
import * as BoatTemplateVm from "./BoatTemplateVm.ts";
import * as BoatThreadVms from "./BoatThreadVms.ts";
import type { ThreadVmRecord } from "./ThreadVmRecord.ts";
import { decodeThreadVmRequest } from "./ThreadVmRequest.ts";

const PROJECT = ProjectId.make("project-1");
const PAIRING_CODE = "PA1RCODE";
const THREAD = "thread-on-vm";
const vm = (name: string) => EnvironmentId.make(name);
const input = (name: string, ref: string | null = null) => ({
  environmentId: vm(name),
  projectId: PROJECT,
  ref,
});

/** A project in a folder of a checkout of a fork, whose `origin` is an SSH address. */
const layerProject = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projects = yield* ProjectService.ProjectService;
    const runner = yield* ProcessRunner.ProcessRunner;
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boat-thread-vms-" });
    const git = (...args: ReadonlyArray<string>) =>
      runner.run({ command: "git", args: ["-C", checkout, ...args] });
    yield* git("init");
    yield* git("remote", "add", "origin", "git@github.com:Me/App.git");
    yield* git("remote", "add", "upstream", "https://github.com/Upstream/App.git");
    const workspaceRoot = path.join(checkout, "packages/web");
    yield* fs.makeDirectory(workspaceRoot, { recursive: true });
    yield* projects.create({
      commandId: CommandId.make("create-project"),
      projectId: PROJECT,
      title: "Web app",
      workspaceRoot,
    });
  }),
).pipe(Layer.provide(ProcessRunner.layer), Layer.provideMerge(makeMcpTestBaseLayer()));

type Fork = Parameters<BoatApi.BoatApi["Service"]["forkSandbox"]>[0];

interface FakeVm {
  readonly fork: Fork;
  state: string;
  /** Whether T3 Code on it answers. */
  serving: boolean;
  record: Partial<ThreadVmRecord>;
  threads: number;
  readonly commands: Array<string>;
}

/**
 * Boat and its VMs in memory. `onServerStart` is what T3 Code on a VM does each time it starts. A
 * new layer over the same `sandboxes` is a restarted server.
 */
const fakeBoat = (options: {
  readonly onServerStart: (sandbox: FakeVm, starts: number) => void;
}) => {
  const sandboxes = new Map<string, FakeVm>();
  const starts = new Map<string, number>();
  const startServer = (id: string) => {
    const count = (starts.get(id) ?? 0) + 1;
    starts.set(id, count);
    options.onServerStart(sandboxes.get(id)!, count);
  };
  const environmentOf = (sandbox: FakeVm) => sandbox.fork.labels!["t3.environment"]!;
  const describeVm = (id: string): BoatApi.BoatSandbox => ({
    id,
    name: null,
    state: sandboxes.get(id)!.state,
    labels: sandboxes.get(id)!.fork.labels ?? {},
    url: `https://${id}.on.boat.dev`,
    archiveAfter: null,
    dataExpiredAt: null,
    error: null,
  });
  const boat = BoatApi.BoatApi.of({
    limits: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    createSandbox: () => Effect.fail(new BoatApi.BoatKeyMissingError()),
    stopSandbox: ({ sandboxId }) =>
      Effect.sync(() => {
        sandboxes.get(sandboxId)!.state = "archived";
      }),
    deleteSandbox: (id) => Effect.sync(() => void sandboxes.delete(id)),
    listSandboxes: (labels) =>
      Effect.sync(() =>
        [...sandboxes.keys()]
          .map(describeVm)
          .filter((sandbox) =>
            Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value),
          ),
      ),
    getSandbox: (id) => Effect.sync(() => describeVm(id)),
    forkSandbox: (fork) =>
      Effect.sync(() => {
        const id = `box-${sandboxes.size + 1}`;
        sandboxes.set(id, {
          fork,
          state: "ready",
          serving: false,
          record: {},
          threads: 0,
          commands: [],
        });
        startServer(id);
        return { id };
      }),
    updateSandbox: () => Effect.void,
    resumeSandbox: ({ sandboxId }) =>
      Effect.sync(() => {
        sandboxes.get(sandboxId)!.state = "ready";
        startServer(sandboxId);
      }),
    runCommand: ({ sandboxId, command, stdin }) =>
      Effect.sync(() => {
        const sandbox = sandboxes.get(sandboxId)!;
        const answer = (stdout: string) => ({ stdout, stderr: "", exitCode: 0, timedOut: false });
        if (command.startsWith("cat ")) {
          return answer(
            JSON.stringify({
              version: 1,
              requestId: environmentOf(sandbox),
              environmentId: environmentOf(sandbox),
              phase: "cloning",
              reason: null,
              projectId: PROJECT,
              workspacePath: null,
              hosted: true,
              publicUrl: null,
              updatedAt: `start ${starts.get(sandboxId)}`,
              ...sandbox.record,
            }),
          );
        }
        sandbox.commands.push(command);
        if (command.endsWith("service restart")) startServer(sandboxId);
        if (command.includes("auth pairing create")) {
          const baseUrl = /--base-url '([^']+)'/.exec(command)![1];
          return answer(JSON.stringify({ pairUrl: `${baseUrl}/pair#token=${PAIRING_CODE}` }));
        }
        if (command.includes("thread list")) {
          return answer(
            JSON.stringify(Array.from({ length: sandbox.threads }, () => ({ threadId: THREAD }))),
          );
        }
        if (command.includes("thread start")) {
          assert.strictEqual(stdin, "Say 'hi' to $HOME");
          sandbox.threads++;
          return answer(JSON.stringify({ threadId: THREAD, projectId: PROJECT, runId: "run-1" }));
        }
        return answer("");
      }),
  });
  const http = HttpClient.make((request) => {
    const id = /^https:\/\/(.+)-3773\.on\.boat\.dev\/\.well-known\/t3\/environment$/.exec(
      request.url,
    )?.[1];
    const sandbox = id === undefined ? undefined : sandboxes.get(id);
    return sandbox?.serving && sandbox.state === "ready"
      ? Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ environmentId: environmentOf(sandbox) }),
          ),
        )
      : Effect.never;
  });
  const layer = BoatThreadVms.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(BoatApi.BoatApi, boat),
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.succeed(BoatTemplateVm.BoatTemplateVm, {
          changes: Stream.empty,
          setUp: Effect.void,
          find: Effect.succeed({ sandboxId: "box-template" }),
        }),
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_BOAT_LABELS: "t3boat=dev" })),
      ),
    ),
  );
  return { sandboxes, layer };
};

const becomesReady = (sandbox: FakeVm) => {
  sandbox.serving = true;
  sandbox.record = { phase: "ready", workspacePath: "/home/vm/app" };
};

const awaitPhase = (name: string, phase: BoatThreadVm["state"]["phase"]) =>
  Effect.gen(function* () {
    const { changes } = yield* BoatThreadVms.BoatThreadVms;
    const found = yield* changes.pipe(
      Stream.map((vms) => vms.find(({ environmentId }) => environmentId === name)?.state),
      Stream.filter((state) => state?.phase === phase),
      Stream.runHead,
    );
    return Option.getOrThrow(found);
  });

/** Lets `effect` run while the clock moves by `minutes`, and gives its result. */
const within = <A, E, R>(minutes: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect, { startImmediately: true });
    yield* TestClock.adjust(`${minutes} minutes`);
    return yield* Fiber.join(fiber);
  });

it.layer(layerProject)("BoatThreadVms", (it) => {
  it.effect(
    "forks one VM for repeated starts, for the repository that this checkout pushes to",
    () => {
      const { sandboxes, layer } = fakeBoat({
        onServerStart: becomesReady,
      });
      return Effect.gen(function* () {
        const threadVms = yield* BoatThreadVms.BoatThreadVms;
        yield* Effect.all(
          [threadVms.start(input("vm-1", "feature")), threadVms.start(input("vm-1", "feature"))],
          { concurrency: 2 },
        );
        yield* within(1, awaitPhase("vm-1", "ready"));
        yield* threadVms.start(input("vm-1", "feature"));
        const { pairingUrl } = yield* threadVms.pair({ environmentId: vm("vm-1") });
        assert.strictEqual(pairingUrl, `https://box-1-3773.on.boat.dev/pair#token=${PAIRING_CODE}`);

        assert.strictEqual(sandboxes.size, 1);
        const { env, ...fork } = sandboxes.get("box-1")!.fork;
        const { "t3.version": _version, ...labels } = fork.labels!;
        assert.deepStrictEqual(
          { ...fork, labels },
          {
            sourceId: "box-template",
            idempotencyKey: "vm-1",
            size: "small",
            ttlSeconds: 7200,
            labels: {
              t3boat: "dev",
              "t3.role": "thread",
              "t3.environment": "vm-1",
              "t3.repository": "Me/App",
            },
          },
        );
        assert.deepStrictEqual(yield* decodeThreadVmRequest(env!.T3_BOAT_VM!), {
          version: 1,
          requestId: "vm-1",
          environmentId: vm("vm-1"),
          project: {
            id: PROJECT,
            title: "Web app",
            repositoryUrl: "https://github.com/Me/App",
            ref: "feature",
            subdirectory: "packages/web",
            scripts: [],
          },
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("tries again on the same VM after a failure, while another VM hangs", () => {
    const { sandboxes, layer } = fakeBoat({
      onServerStart: (sandbox, starts) => {
        if (sandbox.fork.idempotencyKey === "vm-hangs") return;
        sandbox.serving = true;
        sandbox.record =
          starts === 1 ? { phase: "failed", reason: "GitHub refused." } : { phase: "ready" };
      },
    });
    return Effect.gen(function* () {
      const threadVms = yield* BoatThreadVms.BoatThreadVms;
      yield* threadVms.start(input("vm-hangs"));
      yield* threadVms.start(input("vm-1"));
      assert.deepStrictEqual(yield* within(0.5, awaitPhase("vm-1", "failed")), {
        phase: "failed",
        failure: { reason: "project-failed", message: "GitHub refused." },
      });
      yield* threadVms.start(input("vm-1"));
      yield* within(0.5, awaitPhase("vm-1", "ready"));
      assert.strictEqual(sandboxes.size, 2);
      assert.deepStrictEqual(yield* within(3, awaitPhase("vm-hangs", "failed")), {
        phase: "failed",
        failure: { reason: "timed-out" },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("sends the first message once, also after this server restarted", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    const startThread = BoatThreadVms.BoatThreadVms.use((threadVms) =>
      threadVms.startThread({ ...input("vm-1"), message: "Say 'hi' to $HOME" }),
    );
    return Effect.gen(function* () {
      const both = Effect.all([startThread, startThread], { concurrency: 2 });
      const [first] = yield* within(1, both).pipe(Effect.provide(layer));
      assert.strictEqual(first.threadId, THREAD);
      const again = yield* within(1, startThread).pipe(Effect.provide(layer));
      assert.deepStrictEqual(again, first);
      assert.strictEqual(sandboxes.size, 1);
      assert.strictEqual(sandboxes.get("box-1")!.threads, 1);
    });
  });

  it.effect("wakes a sleeping VM to pair and keeps the link out of logs and spans", () => {
    const { sandboxes, layer } = fakeBoat({ onServerStart: becomesReady });
    const seen: Array<unknown> = [];
    const logger = Logger.make(({ message, cause }) => void seen.push(message, cause));
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const start = BoatThreadVms.BoatThreadVms.use(({ start }) => start(input("vm-1"))).pipe(
      Effect.andThen(awaitPhase("vm-1", "ready")),
    );
    return Effect.gen(function* () {
      yield* within(1, start).pipe(Effect.provide(layer));
      const sandbox = sandboxes.get("box-1")!;
      sandbox.state = "archived";
      const pair = BoatThreadVms.BoatThreadVms.use(({ pair }) =>
        pair({ environmentId: vm("vm-1") }),
      );
      const { pairingUrl } = yield* within(1, pair).pipe(Effect.provide(layer));
      assert.include(pairingUrl, PAIRING_CODE);
      assert.strictEqual(sandbox.state, "ready");
      assert.isAbove(spans.length, 0);
      // A span also holds the result of its effect, which no exporter writes.
      const exported = spans.map(({ name, attributes, events }) => ({ name, attributes, events }));
      assert.notInclude(NodeUtil.inspect([seen, exported], { depth: 12 }), PAIRING_CODE);
    }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])));
  });
});
