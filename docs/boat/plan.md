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
      publishes it, and building.md says how to cut a build. The server, the command line, the
      service and the installers download only from this repository, and design.md has the version
      rules. Left for a VM: install a build of `cloud-threads` on a new VM, check `t3 --version`,
      run `t3 service install`, and check that it starts the installed version. With a second,
      higher version published, check that the server updates itself to it.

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
    <<<<<<< HEAD
  - `scripts/dev-fake-boat.ts` is a fake Boat API, so the later steps run end to end with no VM.
    building.md says how to use it.
    \=======
  - Write a fake Boat API for tests. Make its fork start a second local server, as
    `scripts/scenarios/second-server.ts` does, so the later steps run end to end with no VM. To act
    as a thread VM, that server needs what `service.env` sets on a real one, next to the fork's
    variables: `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud`, `T3_BOAT_THREAD_VM=1`, and
    `T3_BOAT_HOST_COMMAND` with a program that stands in for Boat's `host`.

> > > > > > > origin/boat/1.5-cloud-mode

- The maintainer has given a key with the nine actions from design.md and no environment limit.
  It is on the build machine and not in the repository. design.md says what it could do.
- Done when the page accepts that key in dev and shows the account.

- [x] **1.5 Cloud mode on a VM.** What this server does when it runs on a thread VM.
      `apps/server/src/boat/ThreadVmRequest.ts` has the schema of `T3_BOAT_VM` with its encoder and
      decoder, `ThreadVmRecord.ts` the file a VM reports its progress in, `ThreadVm.ts` the start of
      a server as a VM, and `ThreadVmPreparation.ts` the clone and the project. To see it without a
      VM, run `vp run dev:boat-vm <GitHub URL> --home <new folder>`. Run it again with the same
      folder to see a restart.

- [ ] **1.6 The template.**
  - `BoatApi` in `apps/server/src/boat/` makes the calls. `server.ts` provides it to `BoatAccount`
    only, so change that `Layer.provide` to `Layer.provideMerge` for the next service.
  - `createSandbox` and `forkSandbox` return while the VM still starts. Poll `getSandbox` until the
    state is `ready`, `idle` or `running`, and give up on `error` and `cancelled`.
  - Give the template a second section on the Cloud page (`CloudSettings.tsx`).
  - A service builds the template on Boat: new VM, this server's own version through the
    installer, the service, stop, and labels that mark it as the template and name its version.
  - The installer needs `T3CODE_VERSION`, and `cliInstallScriptUrl` in
    `packages/shared/src/cliRelease.ts` gives its address. A dev server's version has no release,
    so dev needs a way to name one.
  - The `ExecCondition` goes onto the VM before the service, because `t3 service install` starts
    the service. While the template is being built, the condition fails at once. On a fork, Boat's
    variables were there 1 second before the user's services started, so a short wait is enough.
    Wait for the variables file on every boot, also when the VM has its stored copy of the request.
  - `service.env` sets `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud`, `T3_BOAT_THREAD_VM=1`,
    `T3CODE_ENVIRONMENT_LABEL=Cloud` and `T3CODE_HOST=0.0.0.0`. Without the first two the server
    ignores `T3_BOAT_VM`. With them and no request it exits before it creates an identity, which
    backs up the `ExecCondition`. The stored copy of the request is `boat-thread-vm-request` in the
    state folder. T3's settings on the template point Claude and Codex at a wrapper
    that loads `/run/ascii-secrets/env.sh`, so an agent also gets the variables the user set in
    Boat. `/etc/boat-exact-stop` turns on exact stops.
  - Before the stop, check that the state folder holds no `environment-id` and no recovery copy.
  - Reach it from the Cloud page as "Set up cloud", with progress, and as an MCP tool.
  - Done when a fork of the new template answers as a T3 server with its own identity and a
    second fork has a different one.

- [ ] **1.7 A VM for a project.** The server side of the user picking Cloud.
      <<<<<<< HEAD
  - Fork the template with the variable from step 1.5. The request id becomes the environment id
    and Boat's idempotency key, so a retry finds the same VM. Label the VM with its role, the
    environment id, the repository and the version. An environment variable of the server can add
    labels, so that VMs of a dev server carry `t3boat=dev`.
  - Variables in a fork request replace the ones of the template, they do not add to them. Send
    all that the VM needs. A fork takes no name either, so set it with `updateSandbox` after.
    \=======
  - Fork the template with the variable from step 1.5, made by `encodeThreadVmRequest`. It refuses
    a URL that is not `https://github.com/<owner>/<repository>`, so turn an SSH remote into that
    first. `ref` is a branch on GitHub or null for the default branch. The request id becomes the
    environment id and Boat's idempotency key, so a retry finds the same VM. Label the VM with its
    role, the environment id, the repository and the version. An environment variable of the
    server can add labels, so that VMs of a dev server carry `t3boat=dev`.

> > > > > > > origin/boat/1.5-cloud-mode

- Compare the template's version label with this server first. A template from another version may
  not understand the request, so the user is asked to update it.
- Wait until the VM answers as the expected environment and its record says that the project is
  ready. Boat's exec reads the record, `~/.t3/userdata/boat-thread-vm.json`, and
  `decodeThreadVmRecord` parses it. It holds a reason to show when the phase is `failed`, and
  the public address that Boat printed. If `hosted` stays false, host the port through exec.
  After a failure, restart the service to try again. Until the restarted server gets to its
  preparation, the file still shows the last start, so compare `updatedAt`. Give the start and
  the clone their own time limits, and each request a short one, because a VM that sleeps lets a
  request hang. If the service was skipped, start it once through exec. If the VM is stopped,
  resume it.
- Create a pairing code on the VM through Boat's exec with
  `t3 auth pairing create --base-url <public address> --json`. Create a new one for each call.
  Return the address, the ids and the code. Never log the code.
- Expose one RPC with a declared scope. A second call with the same request id joins the first.
- The MCP tool starts a cloud thread with a message and returns the thread, not the code. The
  server can start it on the VM with `t3 thread start` through exec.
- Done with the fake Boat API when the RPC returns a pairing for a second local server that
  has the project cloned.

- [ ] **1.8 Cloud in the app.**
  - The machine selector gets a Cloud entry beside its two special entries
    (`apps/web/src/components/BranchToolbarEnvironmentSelector.tsx`). `BranchToolbar.tsx` has a
    second menu for narrow windows, and both are hidden today when the project is on one machine
    only. Show Cloud when the server has a key and a template and the project has a GitHub remote.
  - A cloud draft stays on the user's machine until its VM is ready. The VM starts once the draft
    has text. Then the app registers the VM without a prompt through
    `ConnectionOnboarding.registerPairing` with `expectedEnvironmentId`
    (`packages/client-runtime/src/connection/`) and moves the draft to the VM's project
    (`useDraftEnvironmentRouting.ts`).
  - A send before that waits, the way a send waits for load balancing today (`refreshBeforeSend`
    and `waitBeforeSend` in `useComposerSend.ts`). A draft that was not delivered keeps its text,
    also after a failure or when the user leaves.
  - Send the draft's base branch as the request's `ref`. A branch that is only on the user's machine
    makes the VM fail with that reason, so offer the default branch or say it before the VM starts.
  - The capability `threadMachine` marks a VM. Keep VMs out of the machine list, the picker, load
    balancing, handoff targets (`apps/web/src/hooks/useLogicalProjectEnvironments.ts` feeds the
    last three), the choice of machine for a new thread
    (`packages/client-runtime/src/state/newThreadProject.ts`) and settings for all machines.
    Remember on the client which environments are VMs.
  - Done with the fake Boat API and the Replay provider when picking Cloud and sending runs the
    thread on the second server.

- [ ] **1.9 Check on real VMs.** Build the template from a release of `cloud-threads`. In the
      dev web client, pick Cloud for a small public repository, send a short prompt to the
      cheapest Claude model and watch it finish. Repeat with a private repository, once the
      maintainer has given Boat's GitHub connection access to one. Record a clip
      with the `record-feature-clip` skill and write the timings into design.md. Then show the
      maintainer.

## Milestone 2: VMs sleep and wake

A VM stops itself when it has nothing to do. Opening its thread or sending to it wakes it, and
the app says "asleep" in between.

- [ ] **2.1 The VM knows its state.** Working, Waiting or Idle, as design.md defines them.
  - `apps/server/src/background/KeepAwake.ts` already answers whether a server is working, with
    `hasActiveWork` as one query and `activeWork` as a stream.
  - It differs from the design in four ways, so adjust in the Boat code. A run that is blocked on
    a question counts as working there and is Waiting here. A pull request watch with checks
    pending counts as active there and is Waiting here. An awaited command that needs the user
    counts there. A queued run does not count there and is Working here.
  - What a VM waits for comes from four places: pull request watches in the thread record,
    `scheduled_tasks.next_run_at`, the reset time of a usage limit, and workflow waits.
  - Test with a fake clock.

- [ ] **2.2 The VM stops itself.**
  - Stop after 10 minutes of Idle, after 1 hour of Waiting, and after 24 hours without output.
    Make the durations configurable for tests.
  - Before the stop, write what the VM waits for and when the next timer is due into Boat's
    labels. Setting labels replaces all of them, so send the full set.
  - Boat runs `~/.boat/pre-stop` before every stop, also when its auto-stop ends the VM. Put the
    checkpoint there too, so that path does not lose data.
  - Then checkpoint the database with `PRAGMA wal_checkpoint(TRUNCATE)`, as
    `DatabaseMaintenance.ts` does, and sync the disk. SQLite does not sync each commit here, so
    a stop that cuts power can lose the last 30 seconds.
  - Stop through Boat with the VM's own key.
  - While the VM works, keep moving Boat's auto-stop deadline forward, so a crashed server still
    stops.

- [ ] **2.3 Wake from the user's machine.**
  - Read a VM's state from Boat without touching the VM. Wake it with a resume, then wait for T3.
  - A resume with `freshMachine` forces a cold wake, which saves the 10 minutes in a test.
  - A wake within about 10 minutes keeps the process. A later one restarts the server, and then
    a turn that was cut resumes by itself (`continueThreadsAfterServerUpdate`), a pending
    question survives and its answer starts a new run, and a pending approval is lost.
  - Decide what the user sees for a lost approval and record it.

- [ ] **2.4 Asleep in the app.**
  - A cloud thread whose VM is stopped shows as asleep, not as reconnecting.
  - Opening the thread or sending wakes the VM through the user's server. The client then
    reconnects at once with `EnvironmentRegistry.retryNow`.
  - Build this as two changes with no Boat names in them: a machine can be asleep, and a machine
    can say how to wake it. Both are meant for upstream later.

- [ ] **2.5 Check on real VMs.** With short timers, check the idle stop, a wake by opening, a
      wake by sending, and a question across a cold wake. Record a clip. Then show the
      maintainer.

## Later milestones

Each gets its steps when its turn comes. This is what is known now.

### 3. Send and leave

The user sends and can close the app at once. Attachments and work that GitHub lacks go along.

- The user's server delivers the message once the VM is ready, so it needs its own way into the
  VM. Boat's exec takes up to 5 MB on standard input and needs no T3 session, so `t3 thread start`
  through exec may be enough for text. A peer link made with a code from exec (`PeerLinks.link`,
  full access) lets it launch, send and upload.
- A repeated delivery reuses the same thread, message and command ids. T3 then recognises it.
- Work that GitHub lacks travels as the move bundle: `HandoffGit.pack` on the user's machine,
  upload, `HandoffGit.apply` on the VM, then a launch with `existing_worktree`. The limit is 50
  MiB. Ignored files and LFS contents stay behind.
- A pending send survives a restart of the user's server, and the thread shows that it is still
  sending.

### 4. Finished threads come home

A finished cloud thread can be read while its VM is off.

- No server keeps a copy of another server's thread today. `PeerThreadRelay` stores nothing.
- The existing move does not fit as it is. The VM would have to connect to the user's machine,
  which fails behind a home router. It always starts a new agent turn on the destination. It
  makes the source read-only.
- Build a pull. A route on the VM returns the bundle and the messages, and the user's server
  calls `HandoffGit.apply` and `ThreadImportService.importThread` with no continuation prompt.
  The conversation builder in `ThreadHandoff.ts` is private today.
- The import needs a project with that repository on the user's machine and does not create
  one.
- The copy holds the user's and the assistant's text and the work. Tool calls, diffs and
  attachments stay on the VM. Say so at the milestone demo.
- A wake that only collects must not resume a turn that was cut.
- Settle when a thread's VM is deleted.

### 5. Agent files and tools

The user's global instructions, skills and tools are on every VM.

- design.md has the proposal: one source machine, a fixed list per harness, a hash on the
  template as a label, updates in the background, and a check thread that lists what is
  missing.
- Updating the template boots it. Step 1.6 keeps T3 from starting there.
- A sleeping thread VM gets the new files when it next wakes.

### 6. More machines, manager and timers

- **The key on other machines.** The client can write the key to every connected machine when
  the user pastes it, as "All environments" does for other settings. A machine that is offline
  then, or linked later, needs a second way, and no server-to-server sync of settings exists.
  Propose the way and ask the maintainer before building it.
- **A second device.** Any machine with the key lists the VMs from Boat and creates a code for
  the device, as design.md proposes.
- **The manager.** Setup asks whether the user has an always-on machine, wants one from Boat,
  or neither. An always-on VM costs money while it runs, so ask before starting one for a test.
- **Timers.** A scheduled run at a fixed time is skipped when it is more than 10 minutes late,
  and schedules use the server's time zone. A VM needs the user's time zone and a wake before
  the time. Claude's own timers live in the Claude process and are gone after a cold stop.
- **The template's disk.** A machine wakes the template at least every two weeks.

### 7. Ship it

- A desktop build needs the fork's own name and icons. Ask the maintainer.
- A fork server refuses the version that a stock app's Update button asks for, and says why. The
  app compares only `X.Y.Z`, so it shows no update between two fork builds of the same upstream
  version. Decide whether the app should.
- Other code still points at upstream: the model manifest
  (`apps/server/src/provider/ModelManifest.ts`), the desktop update links, the install commands the
  web app shows (`apps/web/src/components/InstallT3Commands.tsx`) and the one in the SSH error
  (`packages/ssh/src/tunnel.ts`).
- The mobile apps and the desktop app's SSH setup now look for releases in this repository. The
  mobile apps could offer a stock server a fork version, and SSH setup with a plain version finds no
  archive. Choose the repository by version before either ships.
- The release workflow builds Linux x64 only. A server on another platform needs its own archive.
- Write the user page in `docs/user/`.
- Cut the two changes from step 2.4 as branches from upstream's main, and tell the maintainer
  that they and a clip are ready for the upstream discussion.
- Delete this file.
