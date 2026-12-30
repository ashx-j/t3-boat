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

- [x] **1.3 The fork ships its own server.** `.github/workflows/boat-release.yml` builds and
      publishes it, and building.md says how to cut and install a build. The server, the command line and
      the service download only from this repository. The install scripts are upstream's and do so
      only with the address that building.md names. design.md has the version rules.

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
  - The maintainer has given a key with the actions from design.md and no environment limit. It is on the
    build machine and not in the repository.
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
      small public repository. Still to check:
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

- [x] **2.5 Check on real VMs.**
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
  - [ ] A machine where no agent is signed in, and none is picked, cannot start a cloud thread, because
        the app takes the agents and models from it. The composer asks for a provider also when "Run on" is Cloud.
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

- [x] **3.4 Check on real VMs.**
  - [x] Start from a branch that was pushed after the VM's clone. The fetch uses the GitHub sign-in that
        Boat gave the VM.
  - [x] Send to a VM that sleeps and comes back warm.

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
    When Boat stops the VM and not T3, no new copy comes. The thread then stays in no list until its VM
    wakes, and a client that never saw it on the VM shows it as not archived.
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
  - [x] The app. `threadDelete.ts` in client-runtime decides what would be lost and which machine to ask.
        In `apps/web/src/boat/`, `deleteCloudThread.ts` deletes, `ThreadLosses.tsx` is the question, and
        `draftVms.ts` ends the VMs that no message is for.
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

- [x] **4.5 Check on a real VM**, with a key that has `snapshot.read`. Copies of short and long threads and of
      a large repository came home after the stop, without a wake.
  - [ ] Compare the `requestedAt` of a stop with the `createdAt` of its snapshot. That needs the list of
        stops, which a key with T3's actions may not read.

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

- **5.3** moved to milestone 7.

- [x] **5.4 Setup commands.** `BoatTemplateVm.ts` runs the commands from `boat.setupCommands` at each
      setup, and `setupCommands.ts` has the shell and the checksum. `SetupCommands.tsx` in
      `apps/web/src/boat/` has the field and shows a command that failed.

- [x] **5.5 The check.** `ToolCheck.tsx` in `apps/web/src/boat/` opens the draft, and `toolCheck.ts` in
      client-runtime has the message.

- [x] **5.6 Check on real VMs.**
  - [x] When T3 takes back an imported file, its empty folder goes too.

- [x] **5.7 What the first version leaves behind.** `claudeSettings` in `agentHarnessConfig.ts` has the
      list of what travels from Claude's `settings.json`, and `claudeRules.ts` gives the `deny` and
      `ask` rules to Claude on the VM. MCP servers from the agents' own config stay,
      and the report says how to add them to T3's list.
  - [x] Check on a real VM that a `deny` rule stops Claude in a thread with full access.
  - [ ] The first turn after a wake can run before the hand-over has arrived. It then uses the old rules.

## Milestone 6: Cloud for every thread

Cloud is there for every new and every started thread, also from a machine that runs the official server and for
code that is not on GitHub. design.md has the decisions under "Picking Cloud", "Getting code onto a VM", "Moving
a started thread" and "Results". It comes in 3 parts, and each one is useful without the next.

### Part 1: "No project", GitHub projects on any machine, and the setup in the draft

- [x] **6.1 A project that the server does not know.** `boat.startThreadVm` and `boat.sendThread` take a
      description of the project next to a `projectId`, and `ThreadVmRequest` gets an optional `source`. The
      `boatThreadProjects` capability tells the app which servers take these requests.
  - [x] A dev server starts a thread for a repository it has no project for. It refuses a description
        with the id of one of its own projects.
  - [x] On delivery and after every wake, only the starter's own projects get their overrides and MCP
        servers. A project on another machine gets only what counts for all projects.

- [x] **6.2 "No project" on a VM.** The source `empty`. `ThreadVmPreparation.ts` makes no clone, and the thread
      works in its own folder. At the stop and before a delete, `ThreadWorkPack.ts` counts the files
      that only the VM has and names the first few.

- [x] **6.3 Two machines in the app.** Split `CloudDraft.host` into the machine with the project and the
      starter. `selectCloudHost` picks among all connected machines with the new capability.
  - [x] `useCloudMachine.ts` offers Cloud for GitHub projects on any machine and for "No project", also
        for a `t3 triage` draft. The check of the tools works in "No project" without a GitHub project.
  - [x] For a project on another machine the VM starts from GitHub's version of the branch. The composer
        says that local changes stay for now. Projects outside GitHub follow in part 3.
  - [x] When the starter is not the source of the agent files, the thread says that the VM has none.
  - [x] A pending or failed send stays under the draft's project. Taking the message back restores it
        there with its attachments, also after a reload.
  - [x] A copy keeps the project and its machine. For "No project" and for code that comes as files,
        `threadCopies.ts` no longer makes up a GitHub address.

- [x] **6.4 The setup in the draft.** Cloud can be picked before anything is set up. The draft shows the next
      missing step above the composer, the send button waits with the reason, and the VM starts after the last
      step. For a starter with only `boat`, the next step is to update that server. Reuse the parts of the
      Cloud page.

- [x] **6.5 The agents' tool.** `t3_cloud_thread_start` takes a GitHub address or no project too. Run the evals
      that `evals/README.md` names.

- [x] **6.6 Check on real VMs.** A "No project" thread that sleeps and wakes, and a GitHub project that only a
      machine with the official server has.

### Part 2: local work from any machine, and moving a thread

- [x] **6.7 Prove the transfer.** Before the main code, because each answer can change the design.
  - [x] The script against an official server on Windows and on macOS.
  - [x] The route in T3's own server on a real VM, with over 1 GB and with a push of over 5 minutes.
  - [x] A VM that sleeps or waits 10 minutes, and a push that would fill the disk.
  - [x] What Boat's record shows of the command that registers a token.
  - [x] Try `ThreadImportService` on a real VM with a prepared checkout.
  - Write the results into design.md and take them out of "Not tested yet".

- [x] **6.8 The route on the VM.** In `apps/server/src/boat/`, with one line in upstream's `server.ts`. The VM
      counts as working while it waits or receives. Each try has its own id and token. Starting a new try
      ends the old one, so a late push from it cannot change the files.

- [x] **6.9 A send that waits for files.** The send returns the VM's address as soon as Boat answers the
      fork. The starter makes and registers the token, shows progress and fails the send when nothing arrives.
      `takeLocalWork` reads from the route as it reads from a bundle.
  - [x] The starter records the commit. Lose the answer to a finished push and try again. The send uses
        what arrived without packing again.
  - [x] Taking the message back and restarting both clear away unfinished transfers.

- [x] **6.10 The script, and local work of a GitHub project from any machine.** The script and the hidden
      terminal belong in `packages/client-runtime/src/boat/`. The app says when a machine no longer lets it
      run the script. One list and one set of fixtures cover the script and `LocalWork.ts`. For `.env` and
      `.env.*` both leave behind untracked files and uncommitted changes to tracked ones.
  - [x] Send and take through the hidden terminal. Count a folder and test both the script and
        `LocalWork.ts` with `packages/client-runtime/testkit/boatTransfer.ts`.
  - [x] Connect the composer.

- [x] **6.11 `LocalWork` above 50 MiB.** In `CheckoutWork.ts` and `LocalWork.ts`, check free disk space
      in place of the fixed 500 MiB limit. Before accepting a send the starter saves the repository for
      the push in the send's folder, with all the objects it needs. Restart before the push and finish it
      without the checkout.

- [x] **6.12 A send with a conversation.** The starter remembers which original the thread continues. A
      call in `apps/server/src/boat/` on the VM accepts only the starter's delivery session and uses
      `ThreadImportService` directly with the prepared checkout.
  - [x] Interrupt delivery after the import writes the thread and before the dispatch. Even with a
        successful import, delivery waits for the VM to confirm `threadMoveMessageId(threadId)`.
        Another try leaves one thread and one copy of the message. A refusal that T3 recorded still
        leaves the move undelivered.

- [x] **6.13 Moving a thread in the app, for GitHub projects.** The move menu offers Cloud with no linked
      machines and without permission to use them. The app links the 2 threads.
  - [x] A move takes one snapshot of the conversation and files, also across retries. Keep at most
        2,000 messages and 4 MiB in all. Cut each message at 200,000 characters.
  - [x] After delivery, also after a reload, compare the original's last position with the snapshot
        right before `thread.settle`. If it went on, leave both threads open and say so.
  - [x] Start a turn or queue a user message on another device after the last look. Settlement fails
        without interrupting the turn or cancelling that message. A new message reopens a settled original.

- [x] **6.14 Moving a "No project" thread.** Its folder is a plain folder with files in it. The VM accepts
      the files before the project is ready and imports into the prepared folder. The packing of a plain
      folder, the list of credential files and the refusal of the home folder come with this step.

- [x] **6.15 The branch on the machine the code came from.** Fetch the work into a new branch there, with
      all limits on what the VM may answer. The app keeps the machine and project until the thread goes.
  - [x] Fetch from a connected VM with no copy at home and a key without `snapshot.read`, also after the
        send's 30 days are up. Checked with a fake Boat and upstream's nightly as the project's machine.
  - [x] Fetch again without and with more work, with the project's machine away, and with the VM gone.
  - [x] Fetch over 1 GB after the app asked, and use the copy at home after the VM failed.
  - [x] Fetch over 1 GB from a real VM. The branch matched the file on the VM byte for byte.

- [x] **6.16 Cloud on the card of `t3_thread_handoff`.** Offer it without linked machines or permission to
      use them. Check that the request is still open right before starting the move. Close the app earlier
      and the card still waits for an answer. Check on an official server that closing the card starts no
      turn. If it does, show the maintainer.

- [x] **6.17 The scheduled check against upstream's nightly.** Run the transfer on Linux, Windows and
      macOS. Report a missing runner separately from a failed transfer. GitHub runs a schedule only from
      `main`, and at busy hours no Mac runner takes a job.

- [ ] **6.18 Check on real VMs.** Moves from both kinds of server, with Claude and with Codex. Fetch the
      work back to both.

### Part 3: code that is not on GitHub

- [x] **6.19 Git without GitHub.** For the source `files`, the VM accepts the transfer before
      `BoatThreadSends` waits for the finished project. The VM makes the project from the commit that
      arrived. This works for new threads and moves from both kinds of server, and for
      `t3_cloud_thread_start` with any repository on its machine. A repository without a commit and a
      branch with no history in common with GitHub's go as files too.

- [x] **6.20 Plain folders.** New threads and moves. The composer says what goes and what stays before the send.
      Nested repositories in plain folders and "No project" send their files without Git history.
      Cloud is now there for every project.

- [x] **6.21 A repository that Boat may not read.** The failure offers the link to Boat and to send the code from
      the machine that has it.

- [x] **6.22 Results into a new folder.** For plain folders and "No project", also with the VM connected
      and without a copy at home. It is a second `mode` of `boat.getThreadWork`, next to `branch`. The row
      and the question before a delete say that only the VM has the work, and until when.

- **6.23 Deferred.** Updating the original folder is the only step that would change files without
  history. A later version should do it only if the folder is unchanged since the send. Stage the new
  files first, move the earlier versions into a folder next to the original and undo any failed move.
  Never swap the folders. The download lacks files such as `.env` and folders such as `node_modules`.

- [ ] **6.24 Check on real VMs.** A large plain folder there and back, and a stop that only leaves the
      conversation at home.

## Later milestones

Each gets its steps when its turn comes. This is what is known now.

### 7. More machines, manager and timers

- **The key on other machines.** The client can write the key to every connected machine when
  the user pastes it, as "All environments" does for other settings. A machine that is offline
  then, or linked later, needs a second way, and no server-to-server sync of settings exists.
  Propose the way and ask the maintainer before building it.
- **A second device.** Any machine with the key lists the VMs from Boat and creates a code for
  the device, as design.md proposes.
- **A copy of the agent files in the template** (was step 5.3). For threads that a machine other than
  the source starts.
  - Boot the template, call the same `handOver`, stop it. Setting the template up includes it.
  - Decide when it runs again. A boot costs a start and the template cannot be forked meanwhile.
  - T3's settings with MCP secrets would then be on the template's disk. Decide whether they go there.
  - Keep the warning from step 6.3 until the agent files and Claude's `deny` and `ask` rules arrive.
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

### 8. Ship it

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
