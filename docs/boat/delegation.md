# Delegating to Cloud

Milestone for [cloud threads on Boat](design.md#delegating-to-cloud). Steps 1 and 2 are built, and the
feature is on once a Boat key is saved. Build on `cloud-threads` using
[the fork's build process](building.md). The paths below
refer to that branch. The older `docs/boat-plan` checkout predates the server code.

**First demo.** Ask a local parent to have Claude review its uncommitted changes in Cloud. Keep
editing locally. Close the app. The reviewer sees the version sent, finishes, and the parent gets
the review once. Reopen the child from the normal task UI and ask a follow-up on the same VM.
No push, thread move or extra setup beyond working Cloud and provider access.

**Start here.** Build [one queued task](#step-1-accept-once-launch-once) and prove the
[restart cases](#verification-and-handoff) before calling Boat. The first release also needs
[control and recovery](#step-2-keep-the-parent-in-control). Keep sibling placement unavailable
until T3 can preserve every child's work.

## What the caller sees

Use the existing `delegate_task`. For the demo the parent supplies the provider instance returned
by `orchestrator_capabilities`. The example assumes that instance is called `claudeAgent`.

```json
{
  "task": "Review the changes in the supplied checkout. Report findings without editing files.",
  "clientRequestId": "review-17",
  "target": { "environmentId": "Cloud", "size": "small", "providerInstanceId": "claudeAgent" }
}
```

| Target                                   | Where the child runs                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| Omitted                                  | Existing local behavior, including on the parent's own VM.                                 |
| A linked machine                         | Existing peer delegation.                                                                  |
| `"Cloud"`                                | A new, exclusively assigned VM per distinct request. An unused compatible spare qualifies. |
| The returned `remoteChild.environmentId` | From step 4, another child on that specific VM, even if it is still starting.              |

Return the normal `taskId`, `remoteChild` with its reserved environment id, thread id and label,
and the child link. Keep remote ids in `remoteChild`. Do not invent a local child or run id.
Async returns after durable acceptance, before boot or provider startup. A queued task can fail
later. `mode: "wait"` uses the existing wait, capped at 45 seconds. Timing out leaves it running.

A fresh request accepts `target.size` of `small` or `default`. Omission snapshots the starter's
configured size at acceptance. Reject a size on every other target. A sibling call changes the
request id, uses the returned environment id, and sets `isolation` independently. The same
request id replays the original task. A subsequent message to that child uses `t3_thread_send`.

| Isolation             | Files the agent starts with                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared`, the default | On a fresh VM, copy the calling checkout with its unpushed commits and eligible staged, unstaged and untracked files. On a join, use the VM's shared checkout. |
| `worktree`            | A separate prepared checkout at the captured parent commit, including unpushed history. No dirty files.                                                        |

There is no live sync with the parent. Use the existing Cloud exclusions, size limits and
disclosures. A review prompt does not enforce read-only access. VM placement does not grant
new provider permissions or quota. Keep native provider subagents unchanged.

Cloud is a choice for the agent like a linked machine, but each new VM costs money. So the agent asks
the user before it starts one, unless the user or instructions such as AGENTS.md asked for Cloud or
allow it. T3 sets no limit on the number of VMs. Users open the delegated child like any remote task. Keep the
existing machine selector for top-level threads. No placement preferences, CPU heuristics,
pooling of unrelated threads, recently finished VM reuse or command execution feature.

## Build order and dependencies

1. Prove a single durable delegation on fake Boat. Start the 2 feasibility checks at the end of
   this plan alongside it. They must not block local parents.
2. Finish control, recovery and the user-visible task lifecycle. Release fresh delegation here.
3. Let the parent bring back an implementation child's work without pushing it.
4. Save each child's work independently, then enable sibling placement by id.
5. Enable new VMs from cloud parents and support official servers as each route proves viable.

### Changes to build on

Reviewed `cloud-threads` at `6eb911532b`. Startup and moves landed during planning. The other
2 rows below name separately reviewed heads. Before editing shared Boat files, check the merged
versions and use their tests. Work on the contracts and fake request path can start separately.

| Code                    | Constraint for delegation                                                                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #149, #152 `da01c30bc8` | Reuse `BoatThreadVms` and `SpareVm.claim` on demand. A delegate must never start on a draft, typing event or capability check. Preserve the existing spare reservation and recovery logic.         |
| #148 `6eb911532b`       | `threadCanMoveNow` checks pending subagents. Keep that projection valid from acceptance to completion. The parent stays visible. Never call handoff or import a copy of the parent's conversation. |
| #151 `6c6abd4a59`       | Reuse the starter's GitHub access fallback on the same VM with the same captured source. Only an eligible access failure triggers it. An arbitrary clone failure must remain a failure.            |
| #153 `e9adf978ed`       | A saved conversation and its work can be incomplete independently. Only the first listed thread gets a copy today. A saved copy is insufficient proof that a particular delegated run finished.    |

Before relying on #151 and #153 together, check `CheckoutWork.ts`, `ThreadVmThreads.ts`,
`ThreadWorkPack.ts` and `threadBundle.ts`. Prove that a private repository sent as files still
has the correct base after sleep, including a branch with no first commit. This is shared Cloud
work. Reuse its fix and add only the delegation case.

### Decisions to record before enabling each step

The new section in [design.md](design.md#delegating-to-cloud) is a proposal. Review these
exceptions to existing decisions with the maintainer when their step is built.

- For steps 1 and 2, allow a parent to request a fresh VM and specify its size. Keep the current
  defaults for ordinary cloud threads and delegates without a target.
- For step 4, make the parent the owner of the reservation. Deleting the first child must no
  longer delete siblings. Keep the existing owner rule for ordinary VMs.
- For step 5, authorize cloud parents to provision. Choose how authority reaches them separately.
  The account key stays off thread VMs throughout steps 1 to 4.

## Step 1. Accept once, launch once

Start with a parent on a server running this fork, with access to its project's files, a saved
Boat key and a working template. Keep the capability off outside the test setup until step 2.
In the rest of the plan, server paths are relative to `apps/server/src/`.

### Route just this request

- In `packages/contracts/src/orchestratorMcp.ts` derive a delegate-specific target from
  `OrchestratorMcpTarget`. Support the object and JSON-string forms. Keep `size` out of other
  tools that share the target. Cover the strict tool schema produced by `mcp/McpHttpServer.ts`.
- In `mcp/OrchestratorMcpService.ts` route the exact literal `Cloud` before
  `PeerForwarding.remoteTarget`. Resolve a previously allocated id only through a stored
  ownership match. Reject collisions, unavailable destinations and unsupported options with
  actionable errors. Never silently reroute a request locally or provision a replacement.
- Require the existing delegation checks, an active parent, and the same full-access and
  caller restrictions as `mcp/toolkits/cloudThread/handlers.ts`. Reject linked callers,
  cross-project requests and privilege increases. Preserve the child runtime and interaction
  modes. Validate the selected provider, model and options on the destination before starting
  a turn. Report missing sign-in or an unavailable model without substituting another.
- Add an optional delegation capability and advertise Cloud via `orchestrator_capabilities`
  only where authorized. Return available sizes and whether joining by id is supported.
  Answer Cloud discovery from the starter's supported provider configuration without
  provisioning. Confirm the selection on the VM. Model the conditional tool hint on
  `withCloudHandoffHint`, which currently only applies to handoff. Gate launch on compatible
  VM support. Keep `ORCHESTRATION_PROTOCOL_VERSION` and the provider context budget unchanged.
  Older clients must still decode ordinary tasks.

### Make the task durable before any paid operation

Use the orchestration task for lifecycle and the existing Boat send record for delivery.
Keep Boat-specific coordination under `boat/`. Feed a small destination adapter into
`peer/RemoteDelegation.ts` so ordinary peers keep their existing launch and follow logic.
The peer path currently launches first. The ordinary Boat path can call `startForPacking`
before a send is durable. Neither order works for a paid, cancellable task.

1. Key the request by the authenticated owning environment, parent thread and `clientRequestId`.
   `McpSessionRegistry` uses a provider session for `requestNamespace`, so a reconnect with a
   new session must find the same accepted task. Recheck access on every replay. Derive the
   command id once, use `idAllocator.derive.delegatedTaskNode` for the task id and use the
   Cloud launch convention for environment, child and initial message ids.
   Store a fingerprint of the caller's normalized inputs separately from resolved defaults.
   Serialize concurrent attempts. Replaying the same id and intent returns the
   original task even after files or settings change. Changed intent conflicts. Use a stable
   invocation id when available, otherwise generate a request id. Add an optional echoed
   `clientRequestId` to `OrchestratorMcpDelegateTaskResult`. Only retries carrying the same
   identity can be deduplicated. Identical prompts can be intentional.
2. Stage the captured inputs in a versioned `boat/ThreadSendRecord.ts`, keyed to the reserved
   task. Pin the source checkout, base, file bundle, effective size, model and parent identity.
   Use `BoatThreadSends`' atomic write and acceptance lock. A staged record cannot start
   delivery, appear as a normal send or trigger `startForPacking`. Finish capture before
   reporting acceptance. Never read a later version of the parent's files on retry.
3. While the parent run is active, dispatch `delegated_task.remote.request` with `queued: true`,
   the reserved `remoteChild` and the normal `completionWake`. This is the acceptance point.
   Return the ids and let the existing background worker release delivery only for an open,
   matching task. Keep the task-to-destination binding in durable orchestration state beyond
   send cleanup. Add an optional Cloud binding to `OrchestrationV2RemoteTaskChild` containing
   the reservation id, message id, effective size, isolation and request fingerprint. Keep
   credentials and file contents out of events. A missing record for a known Cloud task must
   never fall through to a peer.
4. On restart discard orphaned staged sends only after checking the parent log. Resume matched open
   tasks without requiring the parent turn to still be running. Never release a cancelled or
   terminal task. If required files are lost, fail visibly. Check cancellation again before
   allocation and launch. Reconcile an uncertain external call by its original ids first.
5. Pass the pinned size through `boat/BoatThreadVms.ts` to both the fork and `SpareVm.claim`.
   Check the actual spare size as well as current settings. Skip an incompatible spare. Keep
   the existing environment-based Boat idempotency key independent of size. Never change
   server settings, reassign a published environment id or reserve twice after a lost reply.
   Keep the existing proofs and cleanup for an unclaimed or ambiguously claimed spare.

On a permanent failure before launch, complete the parent task with the specific cause. Release
an unused reservation only after proving which sandbox it owns and that no child started.
If delivery might have succeeded, reconcile the launch receipt first. Keep a cleanup record
until the VM is confirmed stopped or released. Preserve any recoverable work.

### Deliver the right checkout and bind the actual run

- Pass the authenticated parent's `threadId` to `boat/LocalWork.ts` via `LocalWork.pack`.
  It already resolves a source thread's checkout. Leave `conversation` and `original` unset
  so the send cannot turn into a move. Preserve the selected subdirectory. Capture the start
  commit even when the branch exists on GitHub. Include eligible dirty files only for
  `shared`. A Git project still needs Boat's
  `workspaceStrategy.type = "worktree"` for `useFiles`. Record that prepared path as the
  shared checkout when requested. The repository root may lack the sent edits.
- Keep the original objects available for `LocalWork.completeSnapshot` if GitHub denies access.
  A changed branch or missing source cannot silently replace the captured base. A folder or
  scratch project uses the existing files or empty path. Reject `worktree` before allocation
  for a non-Git project or a repository with no commit. For `shared` support first files.
- Keep `boat/ThreadDelivery.ts` preparation and sign-in. Add a dedicated authenticated launch
  operation in `packages/contracts/src/boat/rpc.ts`, `boat/boatRpcHandlers.ts` and
  `boat/boatRpcPolicy.ts`. Follow the session validation of `boat.importThread`. Validate the
  destination environment, project, thread and request, then call
  `ThreadMessageIntake.launchThread` in `orchestration-v2/` with server-derived `delegatedFrom`.
  Use an ordinary remote thread as in peer delegation. Keep ancestry out of public launch input.
- Require a durable launch receipt. Resolve the run for the initial message id through
  `ThreadLaunchService` and orchestration records. An existing thread alone proves too little.
  If the reply is lost, look up that message before resending. Replay the same command and
  message only if needed. Reject a different binding. Never attach to the latest run by time.
- Extend `delegated_task.remote.start` in `packages/contracts/src/orchestrationV2.ts` and
  `orchestration-v2/Orchestrator.ts` to persist the confirmed remote run id and resolved model
  when supplied. Today the command only flips status. Keep older commands valid. Hold the
  task pending while the VM queues the launch. If it finishes immediately, bind the original
  run before completing it. A concurrent cancellation still wins over a late start.

**Proof for step 1.** With fake Boat and Replay, send the same request concurrently and drop
the response after launch. Restart the starter. Assert one accepted task, one assigned VM, one
child and one initial message. Verify the child's actual files and run id. Repeat with a
different id to prove deliberate second requests work. Count assignments separately from Boat
fork calls since the starter may have prepared a spare.

## Step 2. Keep the parent in control

### Reuse the remote task lifecycle

In `peer/RemoteDelegation.ts` keep the existing follower, wait, question sync, stop retry,
completion and wake logic. Choose the Boat transport only for a recorded Cloud destination.
Recover tasks through `ProjectionStore.getOpenRemoteDelegatedTasks` on startup. Resolve the
parent again for each operation. Access to an environment id or a link conveys no authority.

The initial delivery session ends when its scope closes. Add a server-side connection through
`boat/BoatThreadVms.ts` and `boat/VmClient.ts` for a verified, already-running VM. Issue a
short-lived session for the required operations, reuse it during the live follow, then revoke
it. Add an awake-only connection path because the ordinary sign-in path can wake a VM. Never
install a general peer link or give the child access back to the starter.

| Operation               | Behavior to implement                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status and wait         | `readRemoteTask` returns the local queued state while provisioning. For a live child, wait on its bound run with `untilDelegatedWorkSettled: true`. Keep the resulting `resultRun` distinct from the launch run. Do not complete while a nested task can still supply the answer.                                                               |
| Questions and approvals | Sync pending ids and end the wait with the child link. Today's remote result hardcodes `hasPendingQuestion: false` and `pendingApproval: null`. Expose verified pending state for Boat and direct the user to the child to answer. Preserve its approval rules.                                                                                 |
| Read and follow up      | Handle owned destinations before generic peer forwarding in `mcp/McpToolAccess.ts` and `mcp/toolkits/orchestrator/handlers.ts`. Route `t3_thread_read` and `t3_thread_send` to the bound thread. A follow-up may wake it. Steering stays on the current run. A new run after completion gets its own task and keeps the previous result intact. |
| Cancel or stop          | `task_cancel` stops that task. Explicit parent Stop propagates to outstanding children. Ending a turn normally or closing the app lets them continue. Before launch, suppress delivery. After launch, interrupt only the bound work and retain `stoppedThere` retry state until confirmed.                                                      |
| Complete                | Dispatch `delegated_task.remote.complete` once for the settled result. Reuse normal delivery acknowledgement and wake policy for async, synchronous wait and wait timeout. Repeated reads or reconnects cannot produce another completion.                                                                                                      |

Keep operations narrow on both sides. Verify the recorded parent, child, allowed action and
run or message id on every call. Reuse the thread management services for read, wait, send and
stop. Do not let a user-supplied target relay arbitrary RPCs. Exercise task cancellation during
boot, after a lost launch reply and while the parent is disconnected. An uncertain launch
keeps its pending stop until reconciled. A cancelled task must never restart on wake.

Carry the Cloud binding into `RemoteDelegation.followUp`. Record the send intent before
waking the VM, reuse the message id on retry and reconcile that message if the starter dies
between remote acceptance and recording the follow-up task. Clear the intent on confirmation.

### Recover a result even if the starter was off

Built. [design.md](design.md#delegating-to-cloud) has the rules.

At settlement, persist a small versioned record on the VM keyed by task and child. Include
launch message and run ids, final result run id, terminal state, bounded reply and a reference
to any saved work. Derive it from committed orchestration events. Make it replayable after a
crash. Flush before normal sleep via `boat/ThreadVmSleep.ts` and the copy writer. Retain the
record across follow-ups. A failing work export must still allow the text result to be saved.

| Observation on reconnect                         | Action                                                                                                                                                                                       |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Running and reachable                            | Resume the bounded live wait. Watching and reading must not count as VM activity.                                                                                                            |
| Asleep with a verified current snapshot          | Read the matching result through `BoatThreadCopies` and the existing ownership and freshness checks. Never infer completion from an idle thread, a copy's synthetic run id or a newer reply. |
| Asleep without proof, including a provider limit | Leave unresolved, show the reason and offer explicit resume. Use the existing scheduled wake if one exists. Status reads, timers and a disconnected client must not keep starting the VM.    |
| Temporarily unreachable                          | Back off through the existing follower. Recover on reconnect. A network failure alone proves nothing about completion.                                                                       |
| Confirmed gone                                   | Deliver a verified saved result if present. Otherwise report an interrupted task and exactly which work remains recoverable. Never substitute a fresh VM.                                    |

If snapshot access is missing, show that recovery needs a live connection. Follow-up or explicit
resume can obtain it. Keep result recovery independent of the user's choice of where to store
full conversations and work.

### Show one child throughout

Carry the remote parent marker through `packages/client-runtime/src/boat/threadSends.ts`,
`standInShell.ts` and `threadCopies.ts`. Merge queued, live and sleeping representations by
environment and thread id. Verify the usual task row and link in web and desktop, including
an actionable failure and the return to the parent. Keep the parent visible and blocked from
moving while its delegated work is pending. A settled task releases that restriction. Use the
fork's Boat catalogs for new text and keep both mobile apps compatible.

**Release check.** Run the first demo. Restart the starter during boot and again while the
child finishes offline. Interrupt a live task, ask a follow-up after sleep and exercise a
question and an approval. Check one final answer per task and zero wakes from idle observation.
Only then advertise fresh Cloud delegation.

## Step 3. Bring the code back

Expose the existing return-work service to the owning parent. The reviewed MCP tools lack a
task-scoped import. Add `t3_cloud_get_task_work` with the task id, `branch` or `folder`,
and a retry id. Derive the VM and source checkout from the task. Recheck destination project
access and branch or folder write permissions. A caller cannot supply an arbitrary source path.

1. Record the captured base and the exact work version at settlement. Reuse
   `boat/BoatThreadResults.ts`, `BoatThreadBranches.ts` and `ThreadWorkPack.ts` with
   `boat.getThreadWork`, `boat.serveThreadWork` and `boat.takeThreadWork`. Prefer a verified
   matching copy. An explicit transfer can fetch live work if it still matches.
2. Return a new local branch for Git or a new folder for files and scratch. Return its name,
   base, omitted files and any partial result. Identify inherited local edits in the result.
   Keep the parent's current checkout untouched. Never push, merge, switch branches or
   overwrite files. Deduplicate retries even after a successful import loses its reply.
3. If a newer run changed the checkout, never label its work as the earlier task's. Report
   unavailable, stale or oversized work separately from the answer. Offer the existing live
   transfer where appropriate. Preserve #153's stop budget, including the 200 MiB limit for
   standalone bundles, across the VM.

**Proof.** Return a child's unpushed commit and uncommitted file after the parent has edited
the same file locally. Compare both checkouts. Retry the import after losing its reply. Also
check private-repository fallback after sleep and first files in a folder without history.

## Step 4. Put siblings on one VM by explicit request

### Change ownership and storage first

Keep one durable reservation per environment on the starter, owned by the originating parent
thread. Store the starter environment, owning parent, root, project, captured base, effective
size and VM identity once. Each accepted task references that reservation, its own child,
checkout, run and result. The root is the original caller for limits across descendants. It
does not give a grandchild control over its parent's other VMs. No user-facing group id.

- Keep `BoatThreadSends.isAccepted`'s one-send rule for ordinary VMs. For a registered delegate
  VM serialize joins against the reservation. Same parent, project, access and source identity
  are required. A pending join waits on the original boot and checkout preparation. A failed
  boot finishes all waiting tasks with the cause. Never allocate another VM for a join.
- Change `ThreadVmCopy`, `ThreadCopyFormat`, `ThreadCopyRecord` and `BoatThreadCopies` to read
  old single-thread data and a new indexed format for delegated VMs. Enumerate registered
  children via `ThreadVmThreads`, including archived ones. Store per-child conversation,
  result and checkout references with independent freshness and failure states. Write
  completion records first. Share one aggregate time and byte budget. If one checkout cannot
  be packed, surface that on its task and preserve the others.
- Keep a shared checkout's work once per captured version. Label it as shared, since a diff
  cannot establish authorship. Pin the version for each result before later edits. If concurrent
  writes prevent a consistent capture, report it and offer a later combined export. Independent
  worktrees must always map to their own work. Make copy selection and relay preserve this index.
- Replace the first-thread inference in `BoatThreadDeletes.ownerOf` for registered delegated
  VMs only. Child deletion cannot delete siblings or a shared checkout they still use. Stop is
  separate from deletion. On parent deletion, list live children and unreturned work, and
  require the existing explicit loss confirmation before releasing a VM. Block new joins while
  deleting. Check Boat ownership and delete there first. Retain recovery records on failure.
  Require a reservation-specific delete operation. Refuse an ordinary whole-VM delete on
  such a reservation, including one submitted by an older client. Verify compatibility across
  starters with the same account before enabling joins.

### Enable joining by id only after the above works

```json
{
  "task": "Implement the independent test changes.",
  "clientRequestId": "tests-18",
  "target": { "environmentId": "<remoteChild.environmentId from review-17>" },
  "isolation": "worktree"
}
```

- A `shared` join opens the recorded shared path. A `worktree` join always prepares a fresh path
  at the reservation's original commit. A sibling never resends the parent's newer edits.
  When the first request was `worktree`, the VM received only committed files. Create a separate
  clean shared path on the first shared join. Never expose the first child's private worktree.
  A new Cloud request is how the parent sends a newer snapshot.
- Cancelling the first child during boot leaves the reservation alive for accepted siblings.
  Serialize the last cancellation against new joins. The VM can answer that it has no such thread
  while it still processes the launch, so once siblings share a VM, a cancellation may not delete
  the VM on that answer. Sleep only when the VM's existing activity
  checks and all children permit it. Retain access for follow-ups. A missing, foreign, deleted
  or incompatible id fails explicitly. Do not select another VM based on load.

**Proof.** Queue 2 joins before boot finishes. Check one assignment, the precise shared dirty
files and the independent clean worktree. Cancel and delete the first child, let the others
finish, stop the VM and recover both answers and work after restart. Test an unrelated parent
trying the same id, one oversized checkout and a shared join after a private first launch.

## Step 5. Let other parents request Cloud

Run these investigations using the same launch, follow, stop and result contract as step 1.
Keep the parent that owns the task distinct from the server that has Boat access. The first
implementation can use the same process for both.

### A parent already on Boat

The goal is explicit `Cloud` from a cloud parent with every personal machine offline. Omitting
the target continues to use its VM. A reachable trusted starter can handle provisioning when
available, but that alone does not meet the offline goal.

1. Trace what the starter needs for template selection, fork, settings, agent files, pairing,
   follow-up, stop, snapshot and cleanup. Exercise those operations against a permission-aware
   fake with a separate restricted credential. The current `BoatThreadVms.signInTo` uses
   `exec`. Removing it also removes the existing bootstrap path. Prove an alternative scoped
   sign-in on a child created for this request before relying on such a key.
2. Treat a credential available to a VM as readable by any agent with sufficient local access.
   Check Boat's [key scopes](https://docs.boat.dev/api-keys/scopes) and
   [network policy](https://docs.boat.dev/network-policy/outbound). Establish what other
   sandboxes it can read, fork, change or reach. Do not assume a key that lacks `exec` can
   safely fork arbitrary disks. Require a trusted template id and creator independent of
   labels. Check [creator information](https://docs.boat.dev/api/reference/sandboxes/list-sandboxes)
   against the starter's trusted record. Keep the existing copy and agent-file trust checks.
3. Prove who can remove every child after key rotation, parent loss or revocation.
   `sandbox.delete-own` depends on the creating key. Prove a safe return path for results
   without handing out account-wide snapshot access. Never put the main key in a VM,
   template, prompt, send record or log.
4. Reserve a bounded number of outstanding VM starts atomically per root across descendants.
   Count queued and running reservations, deduplicate retries and release on confirmed
   failure or cleanup. Bound cumulative starts as well as concurrency. A counter on each VM
   cannot enforce this across siblings. Identify a common authority and show that a
   compromised VM cannot bypass its limits with the credential it holds.

**Go or stop.** Demonstrate an offline parent starting a child, receiving its result and
cleaning up, with a second branch of the tree unable to exceed the same limits. If Boat
cannot confine the credential, keep direct provisioning disabled. Propose a trusted starter
that accepts only bounded, authenticated requests as a separate option. Document its
availability and cost. Get a decision on authority, limits and any key transfer before
building that route. No mandatory always-on service.

### A parent on an official T3 server

The app can coordinate Cloud with a fork starter, sometimes through a window and a terminal
on the source machine. That does not give a stock agent a server-side Cloud target.

- With an unmodified official server and a test fork starter, inspect the stock
  `orchestrator_capabilities` and existing linked-machine `delegate_task` path. Test a real
  linked environment id, project matching, `delegatedFrom`, parent stop and the return of a
  nested result. Check linked-caller restrictions before considering a second hop.
- Verify where the source files come from when the window is closed. A repository URL cannot
  stand in for local edits. Do not install a helper, silently run a terminal, grant a link
  extra rights or assume stock accepts the fork's `size` field.
- Pass only if the parent can make an explicit authorized request, supply the promised
  checkout, follow the task, cancel it and receive the result without an open app. Otherwise
  document the exact missing upstream capability and keep the existing user-driven Cloud flow.
  Do not advertise autonomous support on that server.

## Verification and handoff

The first implementation change should prove the acceptance order with a failing test in
`apps/server/src/orchestration-v2/RemoteDelegatedTask.test.ts` or the nearest existing Boat
send test. Pause the worker between staging and recording, restart it, and verify zero paid
calls. Then restart just after recording and verify one delivery. Add the route and worker
against that test before changing the UI.

Use [the fork's test setup](building.md) with a fresh disposable folder. Run focused suites
from the repository root, through `agent-build` when available. Start the fake separately for
the interactive checks.

```sh
agent-build vp test run apps/server/src/orchestration-v2/RemoteDelegatedTask.test.ts apps/server/src/peer/RemoteDelegation.test.ts
agent-build vp test run apps/server/src/boat/BoatThreadSends.test.ts apps/server/src/boat/BoatThreadVms.test.ts
agent-build vp test run apps/server/src/boat/ThreadVmCopy.test.ts apps/server/src/boat/BoatThreadCopies.test.ts
node scripts/dev-boat.ts "$(mktemp -d)/state" --idle-seconds 30
```

Cover invalid targeting and retry behavior in the existing MCP integration tests. Exercise
lost replies, broken starts, forced stops and missing snapshots with the fake's fault controls.
Use Replay for routine checks. Run the relevant `mcp-tool-use` cases from `evals/README.md`
when tool text or schemas change. Check that normal local and peer requests stay local or on
their chosen peer. Include Cloud size selection, same-VM siblings and a follow-up that should
use the existing child.

Before shipping a step, run scoped checks and `vp run check:changed`. For changed UI, check
the real web and desktop flow and translation catalogs. Reserve the isolated Boat lab for
what the fake cannot establish, especially provider sign-in, actual permissions, pre-stop
snapshots and warm wake. Record VM time. A planning review supplies no live verification.
