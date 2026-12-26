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

- [ ] **1.3 The fork ships its own server.** A VM has to run this fork's server, and a fork
      server must never update itself to upstream's build.
  - Point the release constants at this repository: `CLI_RELEASE_REPOSITORY` in
    `packages/shared/src/cliRelease.ts`, and the repository in `scripts/install.sh` and
    `scripts/install.ps1`.
  - Name versions after upstream's with a suffix, such as `0.1.18-boat.1`. The installer looks up
    only plain `X.Y.Z` tags by itself, so every install passes `T3CODE_VERSION`.
  - Add one workflow on `ubuntu-24.04` that builds the Linux x64 archive, writes `SHA256SUMS` and
    publishes a GitHub release with the default token. It starts by hand for any branch, as a
    pre-release, and on a version tag. The build steps are the ones of the archive job in
    `.github/workflows/release-desktop.yml`. `release.yml` cannot run in a fork.
  - Build in CI, not on the build machine. The archive needs Node at the exact version in
    `package.json`, cargo and patchelf.
  - Check whether `t3 service install` downloads upstream's archive of the same version
    (`apps/server/src/cloud/bootService.ts`). It must use the fork's.
  - Done when a new VM installs that release with the installer and `t3 --version` prints the
    fork's version.

- [ ] **1.4 Boat client and key.**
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
  - Write a fake Boat API for tests. Make its fork start a second local server, as
    `scripts/scenarios/second-server.ts` does, so the later steps run end to end with no VM.
  - The maintainer has given a key with the nine actions from design.md and no environment limit.
    It is on the build machine and not in the repository. design.md says what it could do.
  - Done when the page accepts that key in dev and shows the account.

- [ ] **1.5 Cloud mode on a VM.** What this server does when it runs on a thread VM.
      `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud` already marks the machine.
  - Start the Boat code with `ServerActivation.forkParked`
    (`apps/server/src/serverActivation.ts`), so nothing runs before recovery ends or while an
    update is being checked.
  - Boat puts its variables, and the ones from the fork request, in a file that only login shells
    load. `readLoginShellVariables` in `apps/server/src/os-jank.ts` reads named variables from
    the login shell. Read the Claude and Codex sign-in variables there before the application
    loads, because a provider copies the environment when it is built
    (`apps/server/src/serverStartup.ts`).
  - Write the environment id from the fork request into the state folder before the server
    creates one (`apps/server/src/environment/ServerEnvironment.ts`). Set the display name with
    `T3CODE_ENVIRONMENT_LABEL`.
  - A service listens on loopback by default. Set `T3CODE_HOST` so Boat's proxy can reach it,
    and host the port from inside the VM. Boat's `host` command works there with the VM's own
    token.
  - On first boot, clone the project and create it. Call `ProjectCloneTracker.start` with your
    own `createProject` and `onCloned`. The app's are inline in `apps/server/src/ws.ts`. Pass an
    HTTPS URL, because the clone tries SSH first. Pass the project's setup scripts in the fork
    request, because the server reads scripts from settings and ignores `t3.json`.
  - Report the VM as ready only after the clone. A launch during the clone fails.
  - Keep a full clone. The clone arguments are fixed in `SourceControlRepositoryService.ts`, and
    design.md says why they stay.
  - Done when a second local server in cloud mode, given a fake fork request, clones a public
    repository and answers under the given id and name.

- [ ] **1.6 The template.**
  - A service builds the template on Boat: new VM, this server's own version through the
    installer, the service configuration in `~/.t3/service.env`, stop, and a label that marks it
    as the template and names its version.
  - T3 starts on a VM only when the fork request names it a thread VM. A template that boots for
    an update then starts nothing. Record this in design.md, where it settles the open point
    about updating a template.
  - Reach it from the Cloud page as "Set up cloud", with progress, and as an MCP tool.
  - Done when a fork of the new template answers as a T3 server with its own identity and a
    second fork has a different one.

- [ ] **1.7 A VM for a project.** The server side of the user picking Cloud.
  - Fork the template with a new environment id, the name, the repository URL and ref, and the
    setup scripts. Label the VM with its role, the environment id and the project. Send an
    idempotency key, so a retry cannot make two VMs.
  - Wait until the VM answers as the expected environment. Retry while it answers 503 or
    nothing, for up to 30 seconds.
  - Create a pairing code on the VM through Boat's exec with
    `t3 auth pairing create --base-url <public address> --json`. Return the address, the id and
    the code. Never log the code.
  - Expose one RPC with a declared scope, and the matching MCP tool.
  - Done with the fake Boat API when the RPC returns a pairing for a second local server that
    has the project cloned.

- [ ] **1.8 Cloud in the app.**
  - The machine selector gets a Cloud entry beside its two special entries
    (`apps/web/src/components/BranchToolbarEnvironmentSelector.tsx`). Show it when the server has
    a key and a template and the project has a GitHub remote.
  - Picking it calls the RPC, shows progress in the composer, and registers the VM without a
    prompt through `ConnectionOnboarding.registerPairing` with `expectedEnvironmentId`
    (`packages/client-runtime/src/connection/`).
  - The existing path does the rest. The draft points at the VM and its copy of the project
    (`useDraftEnvironmentRouting.ts`), and sending calls `orchestration.launchThread` on the
    VM's own connection.
  - Keep VMs out of the machine list and the machine picker.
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

- A plain prompt on pushed code fits in the fork request, which returned in 0.4 seconds.
- For anything else, the user's server delivers once the VM answers, so it needs its own way
  into the VM. A peer link made with a code from exec (`PeerLinks.link`, full access) lets it
  launch, send and upload.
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
- A stock app's Update button asks a server for the app's own version, which the fork may not
  have. Other code still points at upstream: the model manifest
  (`apps/server/src/provider/ModelManifest.ts`), the npm lookup
  (`apps/server/src/cloud/npmRelease.ts`) and the desktop update links.
- Write the user page in `docs/user/`.
- Cut the two changes from step 2.4 as branches from upstream's main, and tell the maintainer
  that they and a clip are ready for the upstream discussion.
- Delete this file.
