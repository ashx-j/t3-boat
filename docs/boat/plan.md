# Build plan

The order of work for cloud threads. Read [design.md](design.md) and [building.md](building.md)
first.

- Do the steps in order. One step is one pull request against `cloud-threads`.
- Tick the step in the same pull request.
- Milestones 1 and 2 are written out. Write out the steps of a later milestone in this file when
  you reach it, before its first pull request.
- When a step teaches you something that changes a later step, rewrite the later step.
- Delete this file with the last step.

The pointers name files and symbols as they were on 2026-12-26. Upstream moves fast, so search
for the symbol when a file has moved.

## Milestone 1: a thread runs on a VM

The user pastes a Boat key, sets up cloud once, picks Cloud for a project that is on GitHub, and
sends a message. The thread runs on a new VM and shows up live in the app. VMs do not stop
themselves yet. Boat's auto-stop ends them.

- [x] **1.1 Workspace.** Create `cloud-threads` from `main` and push it. Make a linked worktree,
      run `vp i`, start dev by the rules in building.md and run one thread with the Replay
      provider. Done when that thread finishes and the dev runner's state folder is inside the
      worktree.

- [x] **1.2 Prove the connection on a real VM.** The pairing design rests on two things nobody
      has tested, so this comes before any code.
  - Start a `small` VM, install stock T3 Code with upstream's installer, start the server on all
    interfaces and host its port without a token.
  - Create a code with `t3 auth pairing create --base-url <public address> --json` and add the VM
    in the dev web client from your worktree.
  - Check that the session is bound to a device key and that the thread list loads over the
    WebSocket. That shows an app served from another address can use the VM, and that Boat's
    proxy passes the `Host` header on unchanged.
  - Write the result into design.md under Evidence.
  - If the proxy rewrites `Host`, the server's idea of the request address
    (`apps/server/src/requestUrl.ts`) has to come from a configured public address in cloud
    mode. Write that into design.md and add a step for it.
  - If stock T3 Code and the dev client disagree on the protocol number, do this step after 1.3
    with the fork's own build.

- [ ] **1.3 The fork ships its own server.** `.github/workflows/boat-release.yml` builds and
      publishes it, and building.md says how to cut a build. The server, the command line and
      the service download only from this repository. The install scripts are upstream's and do so
      only with the address that building.md names. design.md has the version rules. Left for a VM:
      install a build of `cloud-threads` on a new VM, check `t3 --version`, run `t3 service install`,
      and check that it starts the installed version. With a second, higher version published, check
      that the server updates itself to it.

- [x] **1.4 Boat client and key.**
  - `apps/server/src/boat/` gets an Effect service for Boat's API with the calls the design
    needs: read a sandbox, list by label, fork with variables, labels and an idempotency key,
    resume, stop, set labels, and run a command. Errors are tagged, and the key never appears in
    an error or a log.
  - The key is a server setting stored as a secret. Copy how `cloudSpeechCredentials` does it:
    `SettingsSecretValue` in `packages/contracts/src/settings.ts`, an entry in
    `mapSecretFieldGroups` in `apps/server/src/settingsSecrets.ts`, and
    `SPARSE_NESTED_SETTINGS_KEYS`. Without the `settingsSecrets.ts` entry the key lands in
    `settings.json` as plain text and reaches clients.
  - A Cloud page in Settings (`apps/web/src/components/settings/`) takes the key and shows what
    Boat's `GET /limits` says about the account.
  - `scripts/dev-fake-boat.ts` is a fake Boat API, so the later steps run end to end with no VM.
    building.md says how to use it. To act as a thread VM, a second local server needs what
    `service.env` sets on a real one, next to the fork's variables:
    `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud`, `T3_BOAT_THREAD_VM=1`, and `T3_BOAT_HOST_COMMAND` with
    a program that stands in for Boat's `host`.
  - The maintainer has given a key with the nine actions from design.md and no environment limit.
    It is on the build machine and not in the repository. design.md says what it could do.
  - Done when the page accepts that key in dev and shows the account.

- [x] **1.5 Cloud mode on a VM.** What this server does when it runs on a thread VM.
      `apps/server/src/boat/ThreadVmRequest.ts` has the schema of `T3_BOAT_VM` with its encoder and
      decoder, `ThreadVmRecord.ts` the file a VM reports its progress in, `ThreadVm.ts` the start of
      a server as a VM, and `ThreadVmPreparation.ts` the clone and the project. To see it without a
      VM, run `vp run dev:boat-vm <GitHub URL> --home <new folder>`. Run it again with the same
      folder to see a restart.

Steps 1.6 to 1.8 share one contract: `packages/contracts/src/boat/`, whose `rpc.ts` has the `boat.`
RPCs, the services `BoatTemplateVm` and `BoatThreadVms` in `apps/server/src/boat/`, where
`boatRpcHandlers.ts` answers those RPCs, and the atoms in `packages/client-runtime/src/state/boat.ts`.

- [x] **1.6 The template.** `BoatTemplateVm.ts` in `apps/server/src/boat/` builds, finds and
      replaces the template. `setUpTemplate.raw.sh` is everything that happens on the VM. The Cloud
      page and the tool `t3_cloud_set_up` start it. With the fake Boat, a fork of a new template
      answers with its own identity and a second fork has a different one. Step 1.9 shows the same on
      Boat.

- [x] **1.7 A VM for a project.** The server side of the user picking Cloud.
      `BoatThreadVms` in `apps/server/src/boat/` starts a VM, wakes it and pairs with it. The tool
      `t3_cloud_thread_start` starts a thread there for an agent.
      `node scripts/dev-boat.ts <new folder>` starts everything that steps 1.8 and later need, without Boat
      and without a model. building.md says how. With `--without-template` you set the
      template up yourself on the Cloud page.

- [x] **1.8 Cloud in the app.** The decisions are in `packages/client-runtime/src/boat/`:
      `threadMachines.ts` says which environments are VMs and folds their projects into the user's
      own. `apps/web/src/boat/` acts on it: `useCloudMachine.ts` adds Cloud to the machine
      selector, `useCloudDraft.tsx` starts the VM while the user types. `useEnvironments()` and
      `environmentPresentations.presentationsAtom` leave VMs out, so a new list hides them by
      itself. Code that looks an environment up by its id reads `allPresentationsAtom`.
      `connectThreadVms.ts` pairs with the VMs that an agent or another client started. The app
      takes only Claude and Codex to a VM, and in dev also Replay.
      Step 3.2 replaced its wait for the VM.

- [x] **1.9 Check on real VMs.** The template, the start and a thread on Haiku work on Boat with a
      small public repository. design.md has the timings. Still to check:
  - A private repository, once the maintainer has given Boat's GitHub connection access to one.
  - A variable that was added in Boat after the setup reaches a new thread VM, because the fork
    names the environment.
  - `~/.ascii/host 3773 --public` through exec, when the record says that the port is not hosted.
  - `t3 service restart` through exec after a failed clone.

- [x] **1.10 The user's name on commits.** A thread VM has no Git name and address, so agents commit
      as themselves. The user's machine sends its own `user.name` and `user.email` for the project
      with the request, and the VM sets them when it has none.

## Milestone 2: VMs sleep and wake

A VM stops itself when it has nothing to do. Opening its thread or sending to it wakes it, and
the app says "asleep" in between.

- [x] **2.1 The VM knows its state.** Working, Waiting or Idle, as design.md defines them.

- [x] **2.2 The VM stops itself.** After 10 minutes of Idle, 1 hour of Waiting or 24 hours without
      output. Step 2.5 has the check on a real VM.

- [x] **2.3 Wake from the user's machine.** `boat.readThreadVms` says which VMs sleep and
      `boat.wakeThreadVm` wakes one. A server with the key also wakes VMs whose timer is due.
      `node scripts/dev-boat.ts <new folder> --idle-seconds 30` shows a VM that sleeps.

- [x] **2.4 Asleep in the app.** `connection/machineSleep.ts` in `packages/client-runtime` asks about
      machines whose connection is gone and wakes them on request. `boat/threadVmSleep.ts` tells it
      how to do both for cloud VMs, and `apps/web/src/components/machineSleep.tsx` shows it. The
      supervisor does not retry a machine that rests. `awaitSession` in `operations/commands.ts`
      wakes a machine before a send. design.md has the rules.

- [x] **2.5 Check on real VMs.** The ninth round in design.md has the results.
      `T3_BOAT_IDLE_STOP_SECONDS`, `T3_BOAT_WAITING_STOP_SECONDS`, `T3_BOAT_SILENT_STOP_SECONDS` and
      `T3_BOAT_AUTO_STOP_SECONDS` in the environment of the VM's T3 service shorten the timers.
  - Open: a click on "Approve" during a cold wake has no effect and no message of its own. Find
    out what the VM answers, and whether the user needs to be told more than the notice in the thread.
  - Open: whether a T3 run counts as use for Boat after a stop that ended as `failed`. If
    not, Boat keeps trying to stop a VM that works again.

## Milestone 3: send and leave

The user sends and can close the app at once. Attachments and work that GitHub lacks go along.
design.md has the decisions under "Sending a thread".

- [x] **3.1 The user's server delivers.** `BoatThreadSends` in `apps/server/src/boat/` keeps a send
      on disk and goes on with it after a restart, and `ThreadDelivery.ts` gives it to the VM.
      `boat.sendThread`, `boat.retrySend` and `boat.discardSend` are the calls, and `sends` in
      `boat.subscribe` is the list. `t3_cloud_thread_start` uses the same delivery.

- [x] **3.2 The app hands over a send.** `threadSends.ts` in `packages/client-runtime/src/boat/` adds
      each entry of `sends`, with its VM, to the catalog, connection and thread lists until the VM
      lists the thread. The app reads those views from `apps/web/src/state/`. `useCloudSend.tsx`
      shows a send that waits or failed, and `takeBack.ts` puts a message back into a draft. The
      mobile apps do not read `sends`.
  - [x] The thread of a draft that was made from a pull request gets the link with the delivery.
  - [x] A send that fails notifies like a turn that failed.
  - [ ] "Try again" on a new VM leaves the old one on until it is idle, because T3 deletes it only once
        the message has another. A trial allows 2 running sandboxes, so its third try can fail.
  - [ ] When the machine refuses a message that it packed and the page was reloaded meanwhile, the
        banner goes and nothing says that the message was not sent. The text is still in the draft.
  - [ ] After a lost connection, a message waits for its VM without an end, and a reload brings its text
        back. Sent again it gets a new id, so it runs twice if the VM had it. A remote machine without
        Boat has the same gap, so the fix belongs into T3's composer.
  - [x] "Archive" hides the thread before its VM wakes, so nobody archives it twice. The same for its
        undo. The thread comes back with the reason when the VM does not wake.
  - [x] A picture that waits in the composer of a sleeping thread does not wake the VM.
  - [ ] With 2 machines that hold the key, archived threads of one that is offline come back until
        their VMs are awake. `startSavingArrivedThreads` forgets ids of a machine without an answer.
  - [x] A draft that is edited and sent right after a reload keeps the edit when the first version of
        the message arrives.
  - [x] An agent that has an error or no sign-in on the VM fails the send with that reason.

- [x] **3.3 Local work travels along.** Unpushed commits, uncommitted changes and untracked files.
      design.md has the decisions under "Local work".
  - [x] The server. `LocalWork.ts` reads and packs the checkout, `boat.readLocalWork` is the read for
        the composer, and `localWork` in `boat.sendThread` takes it along.
  - [x] The app. The composer shows what goes along and what stays, and the uncommitted changes can be
        switched off. After a refusal, one click sends with less. The thread's header keeps what came
        along.
  - [x] During a merge with conflicts, only the commits can go.
  - [x] The same for a merge that is resolved and not committed.
  - [x] After a reload while the machine packs, the draft says so and can cancel it.

- [x] **3.4 Check on real VMs.** The results are in design.md.
  - [ ] Start from a branch that was pushed after the VM's clone. That needs a test repository that we can
        push to. The fetch uses the GitHub sign-in that Boat gave the VM.
  - [ ] Send to a VM that sleeps and comes back warm.

## Milestone 4: finished threads come home

A finished cloud thread can be read while its VM sleeps and after it is gone, on every client, also one
that never paired with the VM. design.md has the decisions under "Finished threads".

- [x] **4.1 The user's server has the copies.** `ThreadVmCopy.ts` writes the copy on the VM before it
      stops. `BoatThreadCopies.ts` collects it, and `BoatThreadCopyRelay.ts` answers the `peerLinks.`
      reads from it when no link does. `boat.subscribeThreadCopies` is the list.

- [x] **4.2 The app shows them.** `threadCopies.ts` in client-runtime makes the row, `copiedThreads.ts`
      decides between the client's own messages and the copy, and `threadSends.ts` puts both into the
      lists. On the web `threadCopyNotice.tsx` says what is wrong with a copy, `VmOnly.tsx` what only the
      VM has, and `GoneThreadBar.tsx` takes the composer's place once the VM is gone.
  - [x] Settings shows the archived threads of VMs that are away. `archivedThreads.ts` in client-runtime
        takes them from the copies. A VM's other threads are only there while it is connected.
  - Not done: a reload while the VM wakes for an archive or its undo can lose the change.
  - Not done: a thread that was archived right before its VM stopped is in no list until the new copy is home.
  - Not done: an archived thread that another device deleted on the VM is back in Settings once the VM sleeps.
  - Not done: an archived thread is missing in Settings when it is in the VM's second project.
  - Not done: "Unarchive" shows for a thread that the VM lost or that is restored already, and then fails.
  - Not done: once the VM of an archived thread failed to start, "Unarchive" only says "Cloud is not
    connected". Starting it again can lose work, so that needs the "Try again" of the thread's page, and an
    archived thread has none. "Unarchive" could ask for it.
  - With more than 100 copies the client reads the older ones once per session, so it misses what another
    client deletes among them, and a reload can show "Thread unavailable" for a moment.
  - The saved list of threads that arrived loses entries while a machine still connects, and 2 windows
    overwrite each other's lists of arrived and deleted threads.
  - When the machine drops out during the first read of a copy, the page keeps loading and gives no
    reason.

- [x] **4.3 The work that GitHub lacks.** design.md has the decisions under "Work that GitHub lacks".
  - [x] The server. `ThreadWorkPack.ts` packs it on the VM, `BoatThreadCopies.ts` brings it home, and
        `boat.createThreadBranch` makes the branch.
  - [x] The app. `threadWork.ts` in client-runtime decides what to say and to offer, and
        `ThreadWorkLine.tsx` in `apps/web/src/boat/` is the line with its panel. `useThreadLifecycle.tsx`
        puts it under the last message.
  - [ ] **Unpushed work on more than one branch.** Only the checkout's branch comes home. When the agent
        starts another branch and that has unpushed work too, its bundle takes the place of the first
        one, and the first branch is then only on the VM. `leftOut` names it as `other-branches`. To fix it, the
        bundle has to hold every unpushed branch. `threadBundle.ts` accepts exactly one ref, and
        `boat.createThreadBranch` checks one and answers with one branch, so the file, that call and the
        app all change. A server with an older T3 Code refuses a bundle with 2 refs, so the first ref must
        stay a file of its own.
  - Not done: the unpacked bundle can take about 1 GB of the server's disk until the call ends.
  - Not done: with `core.hooksPath` inside the repository, a checkout of the branch runs the branch's hooks.

- [x] **4.4 Threads and VMs go away.** design.md has the decisions under "Deleting a thread".
  - [x] The server. `BoatThreadDeletes.ts` deletes the thread and `remove` in `BoatThreadVms.ts` its VM.
        `ThreadVmLosses.ts` answers on a VM that runs.
  - [x] The app, with a server that has the capability `boatThreadDelete`. `threadDelete.ts` in
        client-runtime decides what would be lost and which machine to ask. In `apps/web/src/boat/`,
        `deleteCloudThread.ts` deletes, `ThreadLosses.tsx` is the question, and `draftVms.ts` ends the VMs
        that no message is for.
  - Not done: when somebody deletes a VM's first thread outside the app, a server that keeps its copy still
    takes it for the owner. If the user then deletes the others, the VM stays in the Boat account. That costs
    nothing, because the VM is stopped and Boat drops its disk after 14 days. A rule that deletes the VM with
    its last thread had to ask about work that the user does not see.
  - Not done: another client that has paired with the VM keeps the thread, read-only, until the user deletes it
    there too.
  - Not done: after "Delete without Boat", a machine that was off at the time still has the VM. When it is
    back, it can wake the VM for a timer.
  - [ ] Leftover VM project: "Remove project" of a project that only a VM still has deletes the VM's threads
        and leaves the VM.
  - [ ] **The kept work of a thread that was deleted on its VM.** When somebody deletes a thread outside the
        app, a home server keeps its copy if that has work which GitHub lacks. A client that has connected
        to the VM shows no row for it, so nobody can get the work from there.

- [ ] **4.5 Check on a real VM**, with a key that has `snapshot.read`.
  - A thread finishes, its VM sleeps, and the copy arrives without a wake.
  - Write into design.md how much longer the stop takes, also for a long thread, and how long the
    download takes.
  - Write how long packing the work takes for a large repository on a `small` VM.
  - Wake the VM within 10 minutes and after them, and stop it from Boat's side. Only a copy after which
    nothing ran may be `current`.
  - Compare the `requestedAt` of a stop with the `createdAt` of its snapshot. Look at the same after an
    auto-stop.

## Milestone 5: agent files and tools

The user's global instructions, skills, subagents, commands and T3's MCP servers are on every VM.
design.md has the decisions under "Agent files and tools".

- [x] **5.1 The source hands over.** `AgentFiles` in `apps/server/src/boat/` is the service.
      `AgentFilesPack.ts` decides what travels, `applyAgentFiles.raw.mjs` writes it on the VM, and
      `AgentSettings.ts` does the same for T3's settings. `boat.readAgentFiles` is the report,
      `boat.setAgentSource` names this server as the source or ends that, and `agentSource` in the
      template state says who it is.

- [x] **5.2 The Cloud page, and taking back.** `AgentFilesSettings.tsx` in `apps/web/src/boat/` shows
      who the source is and what goes along, and `agentFiles.ts` in `packages/client-runtime/src/boat/`
      turns the report into that list. `refreshAgentFiles` in `BoatThreadVms.ts` runs on every wake. It
      brings the current files and T3 settings, or takes both back when no machine is the source.

- **5.3** moved to milestone 6.

- [x] **5.4 Setup commands.** `BoatTemplateVm.ts` runs the commands from `boat.setupCommands` at each
      setup, and `setupCommands.ts` has the shell and the checksum. `SetupCommands.tsx` in
      `apps/web/src/boat/` has the field and shows a command that failed.

- [x] **5.5 The check.** `ToolCheck.tsx` in `apps/web/src/boat/` opens the draft, and `toolCheck.ts` in
      client-runtime has the message.

- [x] **5.6 Check on real VMs.** The results are in design.md.
  - [ ] The same with a release from before step 5.1 on the VM, because older VMs have to work too.
  - [x] When T3 takes back an imported file, its empty folder goes too.

- [x] **5.7 What the first version leaves behind.** `claudeSettings` in `agentHarnessConfig.ts` has the
      list of what travels from Claude's `settings.json`, and `claudeRules.ts` gives the `deny` and
      `ask` rules to Claude on the VM. MCP servers from the agents' own config stay,
      and the report says how to add them to T3's list.
  - [ ] Check on a real VM that a `deny` rule stops Claude in a thread with full access.
  - [ ] The first turn after a wake can run before the hand-over has arrived. It then uses the old rules.

## Later milestones

Each gets its steps when its turn comes. This is what is known now.

### 6. More machines, manager and timers

- **The key on other machines.** The client can write the key to every connected machine when
  the user pastes it, as "All environments" does for other settings. A machine that is offline
  then, or linked later, needs a second way, and no server-to-server sync of settings exists.
  Propose the way and ask the maintainer before building it.
- **A second device.** Any machine with the key lists the VMs from Boat and creates a code for
  the device, as design.md proposes.
- **A copy of the agent files in the template** (was step 5.3). For threads that a machine other than
  the source starts, which nothing does before this milestone.
  - Boot the template, call the same `handOver`, stop it. Setting the template up includes it.
  - Decide when it runs again. A boot costs a start and the template cannot be forked meanwhile.
  - T3's settings with MCP secrets would then be on the template's disk. Decide whether they go there.
  - When another machine is the source and has not sent its `deny` and `ask` rules yet, a new VM has none
    and shows no warning.
- **The manager.** Setup asks whether the user has an always-on machine, wants one from Boat,
  or neither. An always-on VM costs money while it runs, so ask before starting one for a test.
- **Timers.** A scheduled run at a fixed time is skipped when it is more than 10 minutes late,
  and schedules use the server's time zone. A VM needs the user's time zone and a wake before
  the time. Claude's own timers live in the Claude process and are gone after a cold stop.
- **Cloud threads on the official phone app.** The home machine serves one extra environment "Cloud",
  with its own id, the label "Cloud" and the machine kind `cloud`. It lists all cloud threads from their
  copies and wakes a VM when the phone sends a message. It needs a T3 Connect link of its own. Until
  then the app shows what design.md says under "The official phone app".
- **The template's disk.** A machine wakes the template at least every two weeks.

### 7. Ship it

- A desktop build needs the fork's own name and icons. Ask the maintainer.
- A fork server refuses the version that a stock app's Update button asks for, and says why. The
  app then hides the button for that version. It compares only `X.Y.Z`, so it shows no update
  between two fork builds of the same upstream version. Decide whether the app should.
- Other code still points at upstream: the model manifest
  (`apps/server/src/provider/ModelManifest.ts`), the desktop update links, the install commands the
  web app shows (`apps/web/src/components/InstallT3Commands.tsx`) and the one in the SSH error
  (`packages/ssh/src/tunnel.ts`).
- The README, `docs/user/install.md`, `npx t3 triage` and `sudo npx t3 browser setup` also install or
  run the official build. The fallback `npx t3@<version>` in `versionSkew.ts` fails for a fork
  version, because npm has none.
- The mobile apps and the desktop app's SSH setup now look for releases in this repository. The
  mobile apps could offer a stock server a fork version, and SSH setup with a plain version finds no
  archive. Choose the repository by version before either ships.
- The release workflow builds Linux x64 only. A server on another platform needs its own archive.
- Write the user page in `docs/user/`.
- Cut the two changes from step 2.4 as branches from upstream's main, and tell the maintainer
  that they and a clip are ready for the upstream discussion.
- Delete this file.
