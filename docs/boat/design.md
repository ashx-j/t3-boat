# Cloud threads on Boat

This fork adds cloud threads to T3 Code. You pick Cloud as the machine, the thread runs on a VM in
your own [Boat](https://boat.dev) account, and the result is there when you come back. It has to
work for someone who has no always-on machine.

Each section lists what the maintainer decided and what was proposed and not objected to. A proposal can
still change. Rewrite the affected text when a decision changes. A timing was measured on real VMs unless
it is a limit in the code. [Evidence](#evidence) has the facts about Boat that belong to no single
section, and what nobody has tested.

[plan.md](plan.md) says what is built and what comes next. [building.md](building.md) holds the rules for
working in this fork.

## Ground rules

Decided:

- The fork stays close to upstream T3 Code, with few server changes. T3's internal names stay:
  `~/.t3`, `T3CODE_`, the `t3` command and `t3code://`.
- The feature lives in the T3 server. There is no separate program next to a stock server.
- Nothing in it is a paid feature for now.
- A client reaches a cloud VM on Boat's public address. T3's own pairing and sessions are the only
  lock. T3 Connect plays no part.
- The user connects Claude and Codex in Boat's dashboard, and Boat puts the sign-ins on the VMs.
  T3 never reads, copies or stores a sign-in.
- The first version supports Claude Code and Codex. Antigravity needs one sign-in per VM, Grok
  Build and Muse Code are not on Boat, and nobody has checked Pi.
- Server and app versions do not have to match. The client compares one protocol number and can
  run the server's self-update on a mismatch. The fork points self-update at its own releases.

Proposed:

- All Boat code sits in its own folder, so a sync with upstream only conflicts where that code is called.
- A machine with the official server gets nothing installed. When its files have to go to a VM, the app
  runs one short script in a terminal there, see [Files from another machine](#files-from-another-machine).
- A version is upstream's plus `-boat.N`, such as `0.1.18-boat.1`. `N` counts up and compares as a
  number. A test build adds a name and a number after a dot, such as `0.1.18-boat.1.rc.1`, which
  sorts between `boat.1` and `boat.2`. With a dash it would sort above every `boat.N`, so the
  release workflow refuses that form.
- A fork build counts as the stable channel, because T3's channel check knows only upstream's
  nightly and preview names. `t3 update` skips a pre-release, so a test build reaches a server only
  when someone names its version.
- An always-on server of the fork does not download a release ahead of time, as upstream's does every
  hour. That download also runs the release for a check, and an agent on a VM may be able to publish one
  with the user's GitHub sign-in.
- A fork build refuses an upstream version that a client, an update mirror or a lookup offers. A
  stock app asks every server for the app's own version, and upstream's build has no Boat code.
  `t3 update <version>` with `T3CODE_RELEASE_BASE_URL` set to upstream's releases still installs
  upstream's build, because then the user asked for it.
- The fork's server does not offer npm lookups to clients. npm's `t3` package is upstream's, so its
  version and migration number say nothing about a fork build.
- Release builds carry the public T3 Connect values from upstream's `.env.example`, so that a home server
  keeps its link when it moves to the fork. A thread VM runs the same build, so the template has a policy
  file that turns T3 Connect off there, as an administrator's would. An agent with `sudo` can remove it.
  The builds report telemetry as `dev`.
- Semver puts `0.1.18-boat.1` below upstream's `0.1.18` and below `0.1.18-nightly.*`. Moving a machine
  from stock 0.1.18 to a fork build of 0.1.18 therefore needs `--allow-downgrade`.

## Picking Cloud

Decided:

- Cloud is always in the "Run on" picker of a new thread, and always a destination for a started thread. No
  rule says when it is available, and it is never greyed out without a way forward.
- It works from machines that run the official T3 server.
- Agents get the same abilities through the existing tools.

Proposed:

- Two machines can take part. One has the project. The other, the starter, has the Boat key and starts the
  VM. Often they are the same. Where the sections below say "the user's machine" for a VM or a send, they
  mean the starter.
- The draft stays with its project. Title, scripts, branches and Git status come from there. The starter
  supplies the template, models and settings. A Cloud draft asks neither machine which permission
  modes its folder allows, because the agent runs on the VM. The user names the source of the
  [agent files](#agent-files-and-tools) separately. The composer says once that the instructions and
  skills can differ from those on the machine with the project.
- Any connected machine can start a VM if it announces the new capability for these requests, also one
  without the project. With only `boat` it needs an update, and the draft offers that as the next step.
  Before a VM starts, another machine that finishes setup first can take over. Once the draft requests
  a VM or hands over a message, the starter stays the same through reloads and retries.
- Only the starter has to be connected to send a draft of a GitHub project. Without the project's machine
  the thread starts from GitHub, and the composer says that local work stays there. A project outside
  GitHub has its code only on that machine, so the composer names it and keeps the message until it
  is back. Permission to send comes from the starter.
- Cloud settings on the starter decide when to spend a start. “On send” waits for Send or a
  confirmed move. “While composing” is the default. It also starts on user input with content
  or a deliberate pick of Cloud with content. “On selection” includes an empty draft and an
  explicit choice in the move dialog. Both pickers warn about the start in this mode. Restoring
  a draft, opening a dialog with only one destination and finishing setup by themselves never
  start a thread VM. A starter checks the trigger too, because an older client can still ask.
- A fourth choice keeps one unused VM per starter. It waits for Send or a confirmed move to
  assign a project. A foreground client reports user activity, never a timer or a reconnect.
  After 15 minutes without activity by default, the starter deletes the spare. Boat's auto-stop
  bounds the cost even if the starter dies or loses its key. A restart cleans up the old spare
  before making another. Changing size, template or setup invalidates an unused spare.
- The starter serializes creating, claiming and discarding the spare across windows and devices.
  Until a claim, a spare has no thread request, project, agent files or public port. The starter
  records its ownership before the fork. Then it reads T3 Code's files into the spare's memory and
  stops it. Boat usually keeps the stopped machine for 10 minutes. Recent user activity can renew it.
  The starter checks for 2 free slots before preparing a spare or claiming one, leaving the last
  slot for the user's work. A fork or wake that runs out of slots can give up an unused spare. The
  starter retains ownership until Boat confirms deletion, so a caller can share a cleanup already in
  progress. A wake checks the VM again before its one retry. A failed start on another device must
  never turn a wake into an unauthorized repair.
- A resume with new variables always boots another machine, which made a claimed spare slower than a
  new VM. So the variables of a spare never change. The name of its one variable holds a public key,
  and only the starter has the private key. To assign the spare, the starter signs its sandbox id and
  the names of the variables that the thread's own fork would have. The names and the signature are
  labels. Every starter checks the signature, so a VM can drop its assignment but cannot make one.
- A claim forks the next spare under the thread's account-wide idempotency key and resumes the old
  one at the same time. Only the starter that wins the key may assign a VM to the thread. The fork
  also shows which Boat environment id and version a new thread would get. If the spare has the same
  ones and Boat accepts its resume within 6 seconds, it goes to the thread and the fork is the next spare. Otherwise the
  thread gets the fork itself, so a failed claim costs about as much as a start without a spare.
- The starter saves an assignment before it sends the labels, and the same assignment can be sent
  again. After a restart or a lost answer, the next try for that thread does so. If none comes, the
  starter waits 2 minutes, in which both VMs stay, and deletes what has no thread. It leaves a VM
  that another key made in Boat if it cannot delete it, and waits until Boat has stopped it.
- A move starts early only when the starter can also delete its VM. Confirming
  uses the same move id. Changing the destination or closing without sending discards the VM
  like a dropped draft. A Web Lock protects the saved reservation while the dialog is open.
  After a reload the client can recover it and discard an unused VM. Plain HTTP lacks Web Locks,
  so it queues cleanup when the page closes. Sending a draft asks for its VM before checking or
  packing local work, in case typing did not start one.
- Cloud is there for a `t3 triage` draft too. The move menu and the agent's card offer Cloud even
  without linked machines or permission to use them.
- For a project on another machine the starter gets a short description. It says where the code comes
  from, which is GitHub, an empty folder or files. The starter refuses an id that belongs to one of its
  own projects. It checks a GitHub address as for its own projects and passes the rest on as data.
  Nothing of it reaches a shell.
- Servers announce `boatThreadProjects` for these requests. The description carries the project's
  machine, title and scripts. For GitHub it also has the HTTPS address and any folder within the
  checkout. Git takes its author from the starter's global configuration when there is no checkout there.
- A "No project" thread starts in an empty folder on the VM, as it does on any machine. The VM gives
  its own "No project" the id of the draft's project. The ordinary launch then makes the thread's folder.
  Until files can come back, the VM counts them and names the first few at each stop and before a delete.
- When something is missing, the draft shows the one next step above the composer, with a button. The steps
  are to save the key, to set up the template or update an outdated one, to pick an agent that Boat supports,
  and to sign in at Boat. The setup shows its progress there. The user stays in the draft where the parts of
  the Cloud page allow that.
- T3 sees a missing sign-in only on a running VM. That step can therefore come after a send that failed.
- If no connected machine can start VMs, the draft says so and what to do. It has no button that moves a
  machine to this fork, because the fork changes the database and older builds of upstream then refuse it.
- The send button waits and gives the reason, and the text stays in the draft. After the last step the draft
  follows the startup choice, and the app says that Cloud is ready. A queue for the message was rejected. Only
  the app would have that message, although the user takes it for sent.
  If setup finishes on another page, the app still reports that Cloud is ready.
- Cloud keeps the selected project, including a plain folder, on either kind of server. The draft
  names the machine sending the files and what stays there. A project outside GitHub needs a
  starter and a VM with `boatFileProjects`. An older starter or template needs an update.
- The draft hides the choice of a worktree, because the VM decides that by the project. It remembers the
  earlier choice and restores it when the user picks another machine. While a VM starts early, only the
  machine picker shows it.
- The check of the tools opens a "No project" draft. For triage the VM prepares its own playbook
  before the first turn and replaces the link to the file on the original machine.
- `t3_cloud_thread_start` takes a project of the machine it runs on, a GitHub address or no project. An
  official server does not have this tool. An agent there can ask the user to move its thread, see
  [Moving a started thread](#moving-a-started-thread).

## Delegating to Cloud

Proposed in the [delegation plan](delegation.md). The decisions below still describe ordinary
cloud threads. The plan calls out which decisions would change for delegates.

- A parent can choose Cloud in `delegate_task`. It gets a task and the reserved environment id
  before the VM is ready, so it can keep working. Each new Cloud request gets a separate VM.
  The parent can choose its size or use the starter's setting.
- An agent asks the user before it starts a VM, unless the user or their instructions asked for Cloud or
  allow it. This is a rule in the tool's text, not a check in the server, which sets no limit either.
- To put siblings on the same VM, the parent names the environment it got back. Choose the
  checkout separately. Starting a VM with a shared checkout includes the parent's eligible
  local edits. Each independent worktree starts at the captured commit.
- The parent thread owns its delegated VMs. Each child has its own result, follow-ups and
  recoverable work. Stopping one child leaves the others running.
- A cloud parent still delegates on its own VM by default. The goal is to let it request a new
  VM even when the user's other machines are off. How to authorize that is still open.
- Only the parent's task shows a delegate until its VM has the thread. The list of pending cloud
  messages leaves it out, because a retry or a take-back there would change what the task is bound to.
- A delegate that fails before the VM has its message gives the VM back at once, since nobody tries
  it again. A VM that may have the message stays.
- Before a VM sleeps, it writes how the work of each delegated message ended into a file of its copy,
  once that work and the tasks nested in it settled. It writes this first and from its log, so a copy
  without the conversation or the files still has it, and a crash loses nothing. The starter collects it
  with its own copies, also when another machine stores the conversations.
- Only a result for the task's own message ends the task. An idle thread, a newer reply or a copy
  without that result is no proof, so the task of a sleeping VM then stays open and `task_status` says
  why. Nothing wakes the VM for it. An older VM writes no results, so its tasks also wait for a wake.
- A result never changes once the VM wrote it. So it also counts in a copy that is no longer current or
  that outlived its VM, and a later turn of the thread cannot replace it. Without a result, the task of a
  VM that is gone ends as interrupted and names what the starter still has of the child.
- A child that ended on a usage limit and goes on by itself has no result yet. Its answer is then the one
  of the run that went on.
- The starter saves a follow-up before it wakes the VM, and again right before the message leaves. After a
  crash it asks the VM for the message, but only if the VM is awake. If nobody can say yet whether the
  message arrived, the parent gets an open task that says so. A lost message is never sent later by
  itself: its task fails, and the parent's agent decides.
- A `clientRequestId` names one message to a child for good. Once the message has a task, only that task
  says what came of it. A repeat after a loss or a cancel is refused and needs a new id. Otherwise an old
  cancel could stop the new attempt.
- A parent's stop counts for the turn that sent the message. Nothing of that turn starts on a VM any more,
  also if the user continues the parent later.
- Only the user answers a question or an approval of a cloud child, in the child itself. The parent gets
  the link, and a blocking wait ends for it.
- The VM names the version of its checkout and the commit that the work starts from once, right when the
  task settles, and saves both. A later look could find what a terminal or a background process changed
  since. The version is the one that the copies and a direct fetch compute too, so all three can be
  compared, and a copy belongs to a result only if its version is the same.
- The parent's agent brings the work back with `t3_cloud_get_task_work`. It names only the task and gets a
  new branch or a new folder. Nothing is merged, pushed or switched, so the agent decides what to use.
- Work comes back only if its version is the task's. Work of a later turn, or of a VM that did not name the
  version, is refused with the reason. The user can still bring back whatever is there from the child.
- A complete copy with the right version is used first, and then the VM stays asleep. Otherwise the call
  wakes it, because the agent asked for the files. When the VM is gone, an incomplete copy still comes
  back and is marked as partial.
- The same request gives the same branch or folder for as long as it exists. A branch counts while it
  still has the imported commit. A new request always gets its own, because the parent can have added
  commits to the first. An import goes on when its caller goes away, and the next call with the same
  request gets its result.
- Work that no branch can carry, such as a repository inside the checkout, is named with the task and by
  the import. A problem on this machine, such as a full disk, never wakes the VM.
- The result lists which files still have the parent's own uncommitted edits, and which of them the child
  changed further. Those edits are in the branch too, so a parent could otherwise take them for the
  child's work.

## Boat access

Decided:

- The user pastes one Boat API key, and T3 copies it to the user's linked machines. Any of those
  machines can then start and wake VMs.
- The key stays off thread VMs for now. An agent in a cloud thread cannot start another VM, and its
  subagents share its VM. Letting VMs start more VMs when one runs out of compute is a topic for
  later.
- The key is not limited to one Boat environment.

Proposed:

- New keys carry 11 actions: `sandbox.create`, `sandbox.read`, `sandbox.fork`, `sandbox.resume`,
  `sandbox.stop`, `sandbox.update`, `sandbox.delete-own`, `exec`, `account.read`, `host` and
  `snapshot.read`. Without `host` the VM opens its own port. Without `snapshot.read` only the
  copies of finished threads are missing. A fork needs
  both `sandbox.create` and `sandbox.fork`. `account.read` lets the Cloud page show the account's
  limits. It also lists the names of the account's keys, never a secret.
- The Cloud page saves only a key that Boat accepts, so a mistyped key never replaces one that works. The
  check reads the account and proves only `account.read`. Proving the other actions would start a
  VM, so a missing one shows when a call first needs it. Boat then answers 403 with
  `api_key_action_forbidden` and does not name the action, so the error lists what the call needs.
- Reading the account needs the permission to change settings, because it shows billing details of the
  key's owner. Saving the key also needs the one to manage providers, because another key sends later
  messages and local work to another account.
- A server announces the feature with a capability named `boat`. The Cloud page says so when a
  machine runs a T3 Code without it.
- Agents see the tool that starts a cloud thread only while a key is saved, because its text goes into
  every thread. The tool for the setup is always there. It says where the key goes, and it can set up
  a linked machine.
- An error from the Boat client carries Boat's code and drops the original failure, which holds the key
  in a header and a VM's variables in the body of the request.
- The client sends a call again only if a second one does no more than the first, in at most 3 tries.
  Create and fork qualify because they carry an idempotency key. A resume and a command do not, so
  the client repeats them only when Boat says it did not run them. A wait of more than 10 seconds
  goes to the caller, who can show it.

A key limited to one environment was rejected for three reasons. The template has to sit inside that
environment. A new environment withholds every sign-in and the VM's own Boat key until its "safe for
third parties" setting is turned off. A fork or a resume has to name the environment to pick up a changed
setting.

"Sign in with Boat" lost against the key for two reasons. Two places that renew the same sign-in end it,
so it cannot be copied between machines. An app signed in this way can never create API keys, so one
machine cannot hand a credential to another. It can be added later as a second way in.

## VMs and the template

Decided:

- Each top-level thread gets one VM, forked from a stopped template. A top-level thread is one the
  user starts. Its subagents and child threads run on its VM.
- The VM starts booting when the user opens a cloud thread and starts typing.
- The size of a new thread's VM is a setting of the machine that starts it, `small` or `default`. It
  starts at `default`, because an agent that builds or tests a project needs the memory. The template
  stays `small`, and a VM keeps its size for good.
- The template holds only what cannot be downloaded: T3, the tools the user installed and the
  user's agent files. It holds no repositories and no dependencies.

Proposed:

- T3 starts on a VM only when the fork request names it a thread VM. The template has the T3 service, and
  a systemd `ExecCondition` skips it when the request is missing. If T3 ever ran on the template, for
  example during an update, every fork would copy its identity. systemd counts a skipped service as
  inactive and not as failed, also with `Restart=always`.
- The condition fails at once on the template itself, by a mark in memory that is gone after the next
  boot. Elsewhere it waits up to 20 seconds for the request, in Boat's variables or in the state
  folder. A spare has neither, so T3 never runs on it before a claim. The condition sits in a drop-in,
  because T3 writes the service file anew at each update.
- Setup runs only the database migrations in a temporary directory, then links the closed database
  into the template. Even listing sessions would give the template an identity and signing key.
  The final check rejects either one. A development server targeting another release leaves the
  migrations to the first boot because the release may lack the migration command.
- Boat accepts commands before it restores enabled services. At a new fork the starter queues a
  command that starts the same service through systemd and reads the executable in parallel. For a
  claimed spare this command also writes the request, which a running machine cannot get as a variable.
  The request goes in the command's own environment, which Boat keeps out of its command history.
  It ends once T3 answers on the VM. Until then the starter leaves the public address alone, because
  Boat's proxy can refuse a port for about a minute after repeated early tries.
  Boat still restores the service if the command fails. Neither path restarts a running server.
- The template carries the version of the server that built it, and only a server of that version forks
  it. Setup installs that version from this fork's releases, so a version without a release cannot be
  set up.
- A label with the server's environment id marks an unfinished template. A build that failed deletes its
  VM. After a restart during a build, the server deletes its own unfinished VM the next time somebody
  looks, and the user starts the setup again. A read never creates a VM.
- A new template replaces the old one only once it is stopped and complete. It deletes only templates
  that are older than itself and whose version is not higher. Two servers that finish together then keep
  the newer one, and machines on different versions can each keep a template. A server takes the newest
  template of its own version, or else shows the newest one as outdated.
- A server counts only templates of the person behind the key. In a Boat organization the list also
  holds the sandboxes of teammates.
- Only a sandbox that was created with `T3_BOAT_TEMPLATE` is the template, and one that was forked with
  `T3_BOAT_VM` never is, whatever their labels say. A sandbox can change its labels but not its
  variables, and an agent could otherwise offer its sandbox's disk for every later thread. The label
  `t3.role` has to be there as well, because a fork that the user makes of the template by hand has all
  of its variables and none of its labels. A fork whose request has variables of its own, as each one of
  T3's has, gets only those.
- For the same reason, a sandbox counts as the VM of a thread only when one of its variables proves the
  environment id in its label. The name of that variable is a hash of the id, because Boat lists the
  names of variables and not their values. On a VM that was a spare, the starter's signature stands for
  that variable. T3 uses no VM of an id that two of them have.
- A fork names the template's Boat environment, so a new thread gets the variables and sign-ins that the
  user has in Boat now. A sandbox keeps its version of the environment for life, so a fork that names
  none gets the one the template was built with. That also happens when Boat no longer knows the name.
- A server ignores a template with a label that is neither T3's nor in its own `T3_BOAT_LABELS`, so a dev
  server and an install can share an account.
- A server neither lists, copies nor wakes a thread VM whose label `t3boat` is not its own. For VMs only
  this one label counts, because a user can label a VM by hand in Boat and must not lose its thread.
- The server asks Boat for the template only when somebody looks at it or needs it, never at its
  start.
- An agent can read the state of the setup. Starting it needs full access, like a change to the
  settings, because it creates a VM in the user's account.
- Everything the VM has to know travels in one variable of the fork request, `T3_BOAT_VM`, as versioned
  JSON. The VM keeps a copy in its state folder, and a claimed spare gets only that copy. One schema
  serves both sides, so a new field changes one file. It stays at version 1 for code that does not come from GitHub, because a server forks only a
  template of its own version and so never meets a VM that is older.
- The request counts only on a server whose own environment marks it as a thread VM, with
  `T3_BOAT_THREAD_VM=1` and the machine kind `cloud` from the service's settings. Every shell on a VM has
  `T3_BOAT_VM`, so a T3 dev server that an agent starts there would otherwise get the VM's identity too.
  The server removes both variables from the environment of its agents and terminals.
- A marked server that finds no request, or already has another identity, exits with the reason. A
  start under a new identity would leave the user's machine waiting for a server that never comes.
- The VM records on disk how far it got with preparing the project, because T3's own clone tracker keeps
  its state in memory. A clone that a restart cut short is then started again and never taken for a
  finished one. The same record says which files from another machine have arrived.
- T3 deletes a VM only with its thread or draft, or when a new VM took its place for the same message,
  see [Deleting a thread](#deleting-a-thread). Nothing looks for unused VMs. A stopped VM costs nothing,
  and a label that says "unused" can be wrong after a crash.
- Not built yet: a machine wakes the template for a moment at least every two weeks. Boat promises to
  keep a stopped disk for only 14 days, although its cleanup deletes nothing so far, and a permanent
  snapshot needs Boat's $100 plan. Without its disk the template shows as missing, and the user has to
  set it up again.

One VM per thread was chosen over one shared cloud machine because every thread gets its own CPU and
memory, the cost follows use, and one thread cannot disturb another's checkout or processes.

## Reaching a VM

Proposed:

- T3's port on a VM is hosted without Boat's access token. Boat's protected link refuses a write
  or a WebSocket that comes from another site, so an app that is served from anywhere but the VM
  could not use it.
- The port has the VM's own address with `-3773` added to its first label. It stays the same when the VM
  sleeps. A stopped sandbox has no `url`, so T3 remembers the one it had or makes it from `subdomain`.
- T3 on a VM needs no setting for its public address. A session is bound to a device key and to the address
  of the request, and Boat's proxy passes `Host` on unchanged and sets `X-Forwarded-Proto`.
- The app makes up the environment id of a VM when the user picks Cloud, and the VM takes that id before
  T3 first starts there. The app and the user's machine then know which server to expect. The id
  determines Boat's idempotency key, even when two starters have different sizes configured.
  The app derives it from the draft and its project, so a second window asks for the same VM. Only a VM that
  broke gets a new id, because Boat would answer the old id with the broken VM. After a delete Boat would
  make a new VM for the old id, so T3 refuses it.
- Starting a VM, watching it and pairing with it are separate calls to the user's machine. A start
  returns at once and a subscription reports the progress, so a dropped connection loses nothing. A
  pairing link is made only when a client asks for one.
- Every VM has the fixed display name "Cloud", because its hostname changes on a cold wake. The app shows
  it on the thread's row.
- A machine with the Boat key creates a one-time pairing code on the VM through Boat's exec. T3 takes
  only the code from the VM's output and puts the VM's address from Boat in front. The client checks the
  environment id and redeems the code at once, without asking the user. The code lasts 1 minute instead
  of 5, because Boat keeps the output of a command for 24 hours.
- Boat is the directory. Any machine with the key lists the user's VMs from Boat and creates a code for a
  client that is connected to it, such as a second device. With no such machine reachable, a paired
  client can still create a code for another device on the VM itself, as in any T3 Code.
- A VM is not listed as a machine, because one entry per thread would bury the user's own machines. The
  client remembers it from the pairing, so a VM that sleeps stays hidden after a reload. A client that
  got its code from the VM itself goes by a capability that the VM announces. No new thread, load
  balancing or settings change for all machines picks a VM either.
- A VM's project belongs to the user's project it was started from, which has the same id and can be on a
  machine that did not start the VM. Otherwise it belongs to one of the same repository, in every grouping
  mode. If the user's machines have neither, it keeps a group of its own, so its thread stays reachable. A
  cloud thread without a project is listed under "No project".
- The Usage page leaves out the tokens that threads used on VMs, because it adds up machines.
- Every client connected to the machine that started a VM pairs with it by itself once it is ready, also
  when an agent or another client started it. Pairing wakes a VM, so a client asks once a minute, while
  the app is visible, and pairs only with one that is awake. The thread of a VM that sleeps comes from
  the list of sends or from its copy. Changing that thread, for example with Archive or Rename, pairs and
  wakes the VM, and `useOrchestrationCommand` waits for it. Settle and Snooze only need the pairing,
  because the client keeps those until later.
- An agent that starts a cloud thread gets the thread, never the pairing code, which gives its holder a
  terminal on the VM.
- Only an agent with full access can start a cloud thread, also when an administrator allows less
  on the user's machine. The thread runs under the VM's own settings, which no limit from that
  machine reaches.
- T3 gets 3 minutes to answer on a VM and 15 minutes to clone the project. A start that takes longer fails
  and can be repeated on the same VM. Files from another machine have no such limit while bytes arrive.
  When T3 stays silent, the user's machine hosts the port once after 15 seconds if the VM could not, and
  starts the service once after 40 seconds. It restarts a running service only when the project failed.
  Otherwise a silent server can be busy, and a restart would end its turns.
- A VM keeps the repository of its first start, and a label names it or says that the code came another
  way. A start for anything else fails and says so. The branch comes with the message, so a VM also starts
  before the user picks one. For an agent's thread the branch and the project are part of the environment
  id, so a corrected branch gets a new VM.
- Whoever asks for a pairing link needs every permission of a standard client, because the link gives
  them all on the VM.
- What a VM says about a failed start is cut at 500 characters. An agent that started the thread gets it
  marked as data, because it runs on the user's machine and the VM may not be trustworthy.

Two other routes were rejected. Working through the user's own server over a peer link stops everything
when that machine is off, and that relay only reads today. A credential planted in the fork request
passes a secret through Boat and does not help a second device.

## The official phone app

The fork ships no phone app. Upstream's app works with a home server of the fork, and only the server
can adapt to it.

- The app shows the home machine and its threads. It has no list of cloud threads, and they send no
  notifications to the phone, because VMs do not use T3 Connect.
- A link to a cloud thread opens read-only through the home machine, without waking the VM. The home
  machine answers from its copy. For that, `peerLinks.names` gives every thread VM the name "Cloud". The
  app opens such a link only when that list has the machine. A thread that runs and has no copy yet shows
  only after "Connect to interact".
- "Connect to interact" wakes the VM and pairs the phone with it. The home machine answers
  `peerLinks.pairClient` with the pairing that `boat.pairThreadVm` gives, for the same permissions. The
  VM then shows as "Cloud" with the cloud icon, and its thread can be answered. After the VM has slept,
  only the same link and button wake it again. When the wake fails, the app opens its form for adding a
  machine by hand, which does not help here.
- Deleting a cloud thread on the phone deletes it on the VM only. The VM stays in Boat until the thread
  is deleted in the fork's app.
- Once the app settles the original of a moved thread, the phone shows it as settled, without the link
  to the cloud thread.
- The app's Update button asks for upstream's version. The home machine refuses, and the app hides the
  button for that version until the server restarts.

The names list also feeds the app's `@` menu, so typing `@cl` offers one "Cloud" machine per VM. The server
cannot prevent that without losing the links, and an agent finds no link to such a machine. The machine
pickers, handoff and the agents' tools read `peerLinks.list`, which has no VMs. The names carry a mark, by
which the fork's own app leaves them out.

## Getting code onto a VM

Decided:

- If GitHub cannot provide the code, it comes from the machine that has it. There is no fixed size limit.
- Secrets and ignored files do not travel, and the app says so.

Proposed:

- A project on GitHub is cloned from there, and only what GitHub does not have travels separately. Such a
  thread waits for no other machine unless that one has local work for it.
- A branch that shares no history with GitHub sends its full history. A repository without a commit
  sends its first files as a commit. For a GitHub project the clone can already be in progress when
  Git finds this out, so the same push supplies the history to that checkout. This requires no extra
  check before starting a clone.
- The clone starts as soon as the VM boots, before the user sends. It is a full clone. Fetching
  file contents on demand saved 0.7 seconds on a large monorepo, which does not pay for a change
  to T3's clone code. A repository with 41,700 files and 1.3 GB of history took 86 seconds.
- The clone happens in a folder of its own in T3's state folder, and one rename moves it to
  `projects/<repository>`, where T3 puts the projects it creates. The project's folder therefore exists
  only for a finished checkout, and T3 never clones over it or changes it. It has the default branch
  checked out, and the thread's worktree starts from its own.
- The VM clones the repository that the checkout has as `origin`. In a checkout of a fork that is the
  fork, where the user can push, although T3 shows such a project under the repository it came from.
- Boat writes the GitHub sign-in about a second after T3 starts. On an access refusal, including
  GitHub hiding a private repository behind “repository not found”, try once more after 2 seconds.
  Another refusal lets the same VM wait for files. Connection and other clone errors keep the
  ordinary retries and never trigger a file transfer.
- Only a saved send or confirmed move starts that transfer. The VM remembers across restarts that
  it needs files. The starter keeps the VM's original GitHub identity for verification, and the same
  message, conversation, project, checkout and delivery ids. It uses the project machine the user
  chose, even when another connected machine has the same repository. No sign-in goes with the code.
- A push or bundle already saved by the starter supplies the selected work. A bundle needs the
  checkout's objects to complete its history. Once the push is complete, a restarted starter verifies
  the VM against the saved repository even if the checkout has moved. A script already packing on
  another machine keeps its snapshot and ticket. If GitHub would have supplied the branch, use that
  remote's last fetched version. An agent that asked for neither a branch nor local work gets the
  repository default. A selected remote branch uses the checkout's name for the remote. A local
  branch or worktree that has the same name takes precedence. A partial list cannot rule one out.
  When the status read cannot tell, the client checks the full name against local refs and HEAD
  on the project machine before sending. A branch without a first commit exists only in HEAD.
  If the check cannot finish, the draft stays in the composer. While that machine is away, the client
  uses the branch list it loaded earlier. If the machine disconnects after the user pressed Send, the
  message goes back to the composer, because the draft never said that local work stays behind.
  The composer lists edits on another
  branch only when the checkout has confirmed which branch the send uses.
  The starter saves the resolved branch once, including for sends that leave local work behind.
  GitHub, file transfers and retries use it literally. A missing branch needs a fetch on that machine.
- Only a window with access to the project can pick up an automatic fallback. If no window claims
  the request, the starter explains how to reconnect before the ordinary upload timeout. A window
  reconnecting in that time can claim once the project and session are available. A claim
  that nobody renews before the script starts counts as none.
- When a user replaces a VM after a failure, the starter checks the saved repository and folder
  before using the replacement, even if it is already running. The starter saves those details
  with the accepted send, before it knows whether the VM can clone. A different remote on the same
  project must never receive the saved files. A restarted starter also checks the VM's own
  checkout record before opening the transfer. Its project may have moved inside the repository.
- A missing checkout, mismatched repository or missing terminal permission leaves the send available
  for retry or take back. An agent starting from just an address has no project machine. For that
  case and older VMs without this support, the user can still give Boat access in
  [Environment](https://boat.dev/dashboard?tab=environment) or choose a matching checkout.
- A GitHub project sent as files has the branch history and a working Git checkout. The agent can
  edit, test and commit. There is no GitHub remote in that checkout. A link to an existing pull
  request gives no access to it. Without access the agent cannot push, open a pull request or
  update one. Use “Create branch” on the machine that supplied the files, then push from there.
- As soon as a new VM leaves provisioning, the starter asks Boat to host T3's port. On refusal or
  timeout the early command runs the VM's own `host` while T3 starts. A mark in the user session
  tells T3 the port is open. Without it, including on a cold wake, T3 runs `host` in a login shell
  for Boat's variables and retries in parallel with the clone.
- The send returns the VM's address as soon as Boat answers the fork. The thread starts only once the
  project is ready, because it would otherwise work on the wrong files.
- For a project outside GitHub the VM accepts the transfer as soon as its server answers. The
  starter records the commit and whether the source was a plain folder before it asks the VM to
  check out the snapshot. Only a shallow transfer needs a history walk to check the boundary.
  The published checkout includes uncommitted files so the project can live in a new subdirectory.
  The thread starts at the original commit and restores those files as uncommitted changes.
  A rename puts the checkout at `projects/project` with a marker in `.git` for this delivery.
  An existing folder without that marker cannot become the project. When an official server
  lacks a repository identity, the script's Git prefix tells the VM which subdirectory to use
  for the project and its setup.
- The agent sees a Git repository even for a plain folder. The first commit holds exactly the files
  sent. This lets T3 use its normal worktrees and setup scripts. The original folder stays outside Git.
- For "No project", the VM prepares the project independently and checks out the files in the
  thread's own folder during import.
- A new thread on a GitHub project starts at the root of its worktree, as in T3 Code. A new
  thread on a project sent as files starts in the selected project folder after the VM restores
  its changes. A moved thread keeps the selected folder with either source.
- T3's normal worktree setup names the branch, runs the project's setup script and feeds the pull
  request flow. Setup starts with the send. Measure that delay before running setup earlier.
- A Git bundle or a push carries what GitHub does not have, see [Local work](#local-work).
- The values of an `.env` that stays at home belong in Boat's environment variables.

A template per project and one template holding every project were both rejected, because they store
gigabytes that GitHub and the package registry already hold. The download is cheap. A large monorepo with
1,077 packages went from nothing to installed dependencies in about 25 seconds on a `small` VM.

### Files from another machine

Proposed:

- The files travel with Git over HTTPS, as a push to a temporary bare repository on the VM. The
  sender needs only Git. For a GitHub project the starter gives the script its address early, then
  waits for the clone before it registers the transfer. Other sources need no clone.
- To avoid uploading history the VM already has, the transfer borrows objects from the clone. A local
  mirror keeps hard links to those objects until the transfer is removed, even if Git cleans up the
  clone meanwhile. A missing or broken clone leaves the transfer ready for a full push.
- The receiver advertises up to 5,000 recent commit ids from the clone. A sender behind GitHub may know
  an older commit even when it knows none of the branch tips. The token grants no fetch access. If Git
  finds no common commit, it sends the full history available to the sender.
- For a GitHub project on another machine the app skips the transfer when it knows that GitHub has
  everything. The files come from the quick local status at the send. The unpushed commits come from the
  last full status, but only while the same commit is checked out. The draft asks for that one early,
  because it can wait for a fetch. If no folder has the base checked out, the draft says that only commits
  can go and names the changes on the other branch. The send waits at most 2.5 seconds for all of it. When in doubt the
  app asks for a snapshot.
- The script then decides. It answers `nothing` when no change would travel and GitHub's branch of the same
  name has every commit, or when the branch exists only on GitHub. The starter goes on as if nobody had
  asked for local work, so a machine that is behind never sets the version. A branch that GitHub lacks, a
  detached HEAD, a move and a project outside GitHub always transfer. Counting commits against all of
  GitHub's branches was rejected here, because the thread starts from one of them.
- A detached checkout starts at HEAD. The official server cannot list ignored files in advance. The send
  keeps a bounded sample of excluded names from the report or the answer for display.
- On a machine with the official server, the app starts the script in a hidden terminal, which any client
  with the permission for terminals may open. The app says once in words that T3 Code sends this folder from
  that machine. The terminal's id names the thread and the try, so a second window finds the same one.
- Only the user starts a send. A second window can finish starting its script. Nothing that a VM says becomes part of a command on a machine
  of the user's, because an agent has root on the VM.
- The script takes its snapshot first, then asks the VM until that accepts the token, and then pushes. So the
  files are those from the moment of the send, and the app can close as soon as the script runs. It cannot
  leave the files with the machine that starts the VM, because that one often has no address it can reach.
- The snapshot is in a temporary folder. The script checks the free space first and avoids `/tmp` where that
  is memory. The user's checkout gets no ref, no object and no changed index.
- The machine that starts the VM makes a random token for each transfer and keeps it with the send. Once
  the VM is up, it registers only the token's hash there through exec, because Boat keeps a command and
  its output for a while. A token counts for one transfer in one direction and ends with it. A hash in the
  fork request was rejected, because a repeated request would carry another one and Boat would refuse it.
- Each try has its own id. A new try ends the one before it. The VM closes the transfer when the last
  ref arrives, and the starter records both commit ids. A late push then changes nothing.
- `boat.sendThread` takes `localWork.transferFrom`, the environment of the project. Only a client that
  may operate threads can ask `boat.readTransfer` for the URL, bearer token, try id and limit. The URL
  can come before the VM boots. The sending window claims the try with that call. Other windows follow
  the saved byte count. Each claim has its own id. Only the newest one can report a failure through
  `boat.failTransfer`, or a window that comes back late would end a transfer that works. The starter
  keeps the claim on its disk, so a restart changes none of this. The renewals are only in memory, so a
  restarted starter gives the claim its full time again.
- The sending window renews its claim while it works on the transfer. Another window can take the try
  over once nobody has renewed it for a while and no bytes arrive, also after the script started. A
  window that closed or reloaded therefore does not leave the transfer to the 10-minute limit. Both
  windows use the same terminal, so that the new one can follow a script that still runs. A window whose
  computer slept learns late that it lost the claim. It asks the starter before it opens, types into or
  closes that terminal.
- When the project's machine disconnects, the card says that it waits for it by name. The window picks
  up the same terminal when the machine is back. If T3 Code restarted there, its terminal is gone and
  the window runs the script again. After 3 minutes the window reports `disconnected`. A try that
  begins while the machine is away waits only 20 seconds. The starter
  ignores that report while bytes still arrive, because the machine can reach the VM when this window cannot
  reach the machine.
- The user can retry with a fresh snapshot or explicitly switch the failed send to the GitHub branch.
  The starter refuses that switch for a move and when the app knew that GitHub has no such branch.
  The script runs `git ls-remote "$T3B_URL/limit" 'refs/t3b-limit/*' refs/t3b-full-history`
  until it sees the limit in bytes. The VM also advertises `refs/t3b-full-history` on fallback.
  A script that would answer `nothing` then pushes the fetched branch instead. Neither name grants
  access to fetch files. If an older script already answered `nothing` for a new thread, the
  starter asks a compatible window for just that branch on the original machine. It keeps the
  exclusions the script reported.
- The starter reports that Cloud is starting until registration on the VM succeeds. A sender can
  already have the address by then. The app reports file preparation only when the sending
  terminal has also started. After registration the starter checks the push once a second and
  backs off on command failures.
- The script pushes `refs/t3b/start` first and `refs/t3b/head` second. The blob at `refs/t3b/answer`
  says `done` and must arrive before or together with `refs/t3b/report`, even for a shallow clone.
  The report names the branch, start and head. A refusal sends only the answer, with `refused=<reason>`
  and, when the files do not fit, `bytes` and `maxBytes`. `nothing` is also only an answer, with the branch
  and the names of what stayed. An exit code alone proves nothing.
- Registration reads the disk size and free space in the same command. Keep 10% of the disk free and
  divide the rest by 3 for the transfer repository, the project's objects and the checkout. Before
  fetching, the VM checks again using the size of the new objects and the uncompressed files in
  each checkout. Borrowed objects need no second copy. Each push also has Git's own limit on the pack.
  The starter wakes and registers again when Boat refuses a command during a stop.
- A push may have to start over. The sender disables redirects, sets `pack.window=0` and retries after
  network failures. Git gives up below 1 byte a second for 120 seconds on a push or 60 on a fetch.
  The VM removes Git's unfinished object folders when a push ends, before another and at startup.
- Before trying again, the starter looks whether the transfer arrived after all. If it did, it uses that
  commit without packing again. Taking the send back or restarting clears away unfinished transfers.
- T3's web server ends a request after 5 minutes. The route needs the exception that large uploads have.
- For its own projects the starter always uses `LocalWork`. It writes a bundle while the work fits 50 MiB.
  Above that, or without GitHub, it pushes from the send's own repository to the same route.
- So 2 packers decide what travels. One written list says what they must do, and one set of fixtures tests
  both. Otherwise the same file could travel from one machine and stay on another.
- Git ignores only untracked files. Changes to a tracked file travel even if an ignore rule matches it.
  Files and folders named `.env` or `.env.*` are an exception at any depth, regardless of case. Only
  their committed versions travel. Submodule pointers also stay at the base commit's version.
- The checkout of the chosen branch supplies its index and working files. A branch without a checkout
  sends only its commits. A repository with no commits can send files only with uncommitted work enabled.
- A plain folder leaves out all names starting with `.env`, along with `node_modules`, `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker/config.json`,
  `.npmrc`, `.netrc`, `_netrc`, `.git-credentials`, and files ending in `.pem`, `.key`, `.p12` or `.pfx`.
  Names starting with `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `id_ed448` or `id_xmss` stay too.
  These rules apply at any depth and ignore case. A hard link counts by its own name, like a copy.
  A fixed list cannot know every secret. Empty folders do not travel.
- The starter and the official server run the same Git script for a plain folder. The starter saves
  the temporary repository with the send. The official server pushes it directly to the VM.
  Both ignore Git attributes to preserve file bytes and retry once if files change during packing.
- In a plain folder or a "No project" thread, a repository at any depth contributes the current
  files, even before its first commit. In both directions a file stays behind if the plain folder
  rules exclude it or Git ignores it in the repository or any enclosing repository or folder.
  Git stops listing files at a repository boundary, so each parent checks the paths found below
  that boundary too. Each repository uses its own ignore file and case settings with an empty index.
  The count and the send name the folders whose Git history stays home, including the thread's
  own folder once it has a commit. A broken repository stays
  home with its files and the app names it separately.
- Before the send the composer says what stays, and for a plain folder also what goes, with the number of
  files and their size when the starter has the folder and can count them. An official server has
  no call to count these files. The app waits for Send before it opens a terminal, so the draft gives
  the general rule there. Afterwards the thread names what stayed.
- Upstream can close the way through the terminal at any time. The app then says that this machine cannot
  send its files. A scheduled workflow tries the transfer against upstream's current nightly on Linux,
  Windows and macOS, so that a maintainer sees it first. It reports a missing runner separately from a
  failed transfer. It is no part of a sync.

### What cannot work

- A machine that is not connected cannot send its files, and neither can one without Git. A second format
  for machines without Git was rejected, because it would serve few users. The app says what is missing.
- An official server before 0.1.11 does not let a client choose the shell of a terminal, so it has to update.
  Git must be at least 2.31 to take the alias and the authorization header from the environment.
- Transfers use SHA-1 repositories. A partial clone needs Git 2.45 or newer to disable automatic
  downloads. The send stops if the clone lacks objects needed to push the selected history.
- A disk root, the home folder and any folder containing it cannot be sent. On Windows the project path may have at most
  240 characters. At 259, opening the terminal stopped the official server in tests.
- A control character in a file name stops the snapshot. A Git project also refuses names that
  Git must quote even with `core.quotePath=false`. A plain folder can send names with quotes.
- In a Git project only the outer repository travels. The contents of Git LFS files and
  submodules stay too, because a VM has no `git lfs` and a submodule is a repository of its own. The app
  names all of them.

## Agent files and tools

Decided:

- One machine that the user names is the source for the global agent files. T3 never merges the
  files of two machines.
- The label `t3.agent-source` on the template holds the environment id of that machine, so every
  machine reads the same answer from Boat and changing it boots nothing. Without the label, nobody
  hands over anything. "Set up cloud" ends with that choice on the page, and it is off until the user
  makes it.
- The label alone is not enough, because everybody with access to the Boat account can set it. The
  machine also keeps its own user's agreement on its disk. The agreement ends with another Boat key,
  also when the key is a reference to a secret store and only the secret behind it changed. It also
  ends once another machine became the source, even if the label names this one again by the time this
  one looks. A random value for each agreement, in a second label and in the file, tells those apart.
  The file then keeps the reason, so the page can say why it is off. Removing the key ends the
  agreement too, without a reason to show, so the same key later does not turn the sharing on again.
  Only a change that someone saves in T3 counts as that, because a broken `settings.json` looks like a
  missing key as well.
- The source hands its files over through exec while a new VM clones the project, and the VM counts as
  ready only after that. A VM that wakes gets newer ones in the background, so the wake does not wait.
- **Every agent on a VM can read everything that was handed over, MCP secrets included.** The page
  says so and lists what goes along, and nobody can turn it on before that list is there.
- In a Boat organization, teammates can open a VM that has none of its creator's personal logins, and so
  read what was handed over. With the user's Claude or Codex login on it, a VM is private.
- The arguments of an MCP server that is a command show up in Boat's process records for up to 7 days.
  A secret for it belongs in an environment variable, and one for a remote server in a header.
- What T3 brought goes away again. If no machine is the source, a wake takes back what a hand-over put
  on that VM, and a wake also brings the current T3 settings. A removed or replaced MCP secret so
  leaves every VM the next time it wakes. A VM that is awake keeps what it has until then, because nothing
  runs on a timer for this. A server that somebody added on the VM stays.
- What travels is a list of folders in the agents' homes and of keys. Whatever else is there stays
  behind, also a kind of file that a later version of an agent adds. A skill is a folder with anything
  in it, so everything in it goes except what looks private. That is a guess from names and text, and
  no promise. Holding back a harmless file is cheap, and a leaked secret is not.
- An agent's own config file never travels. Neither do its sign-ins, history, sessions, memories and
  the variables in its config.
- From Claude's `settings.json` a few plain settings go into a new file, such as the language and the
  attribution of commits. That file is like every other one, so a file that a VM has already wins.
- Its `deny` and `ask` rules count in every permission mode, and cloud threads run with full access.
  Without them, a rule such as "never push" would be gone there and nobody would notice. An installer
  or the agent itself can replace Claude's file, so the hand-over writes the rules to
  `claude-rules.json` in T3's folder, and T3 on the VM passes them to each session of Claude. Every
  wake compares that file. A Claude that somebody starts in a terminal there has no such rules.
- The rules go through the SDK's `settings`, not its `managedSettings`. Claude drops the latter without a
  word if the user's organization has settings of its own. An organization that allows only its own rules
  switches the user's off in both cases, as it does at home. The rules are in the command line of Claude,
  which Boat's process records can have for up to 7 days.
- Changed rules start Claude again at the next turn, like changed skills. If Claude still has
  background work then, the message fails and asks the user to wait or to press Stop. The SDK's
  `applyFlagSettings` can change the rules of a running process, but not reliably. With Claude 2.1.322
  it never lifted a rule that the process had started with. With
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set it changed nothing, and the call still succeeded.
- The review guide runs Claude with tools too, so it gets the `deny` rules as well. At home it gets no `ask`
  rules either, because nobody can answer there.
- The thread warns when the rules did not arrive, when the source cannot read its file and the VM has none
  from before, and when a rule stays behind. That one has something like a secret in it or a wrong type.
  The report names its place in the list and not its text.
- In a rule, the user's home folder becomes that of the VM. A rule for a path that a VM cannot have, or for
  a project's own folder, goes along and matches nothing. The report names those too. T3 does not translate
  the project's folder.
- `deny` and `ask` in a project's `settings.local.json` stay behind, and the report names the file.
- The rest stays out for good. `allow` rules do nothing with full access and can hold a command with a
  password in it, like Codex's `rules`. Variables and credential helpers are secrets, and hooks, plugins,
  status lines and the sandbox count on programs and paths of the user's machine. T3 sets what matters of
  Codex's `config.toml` itself.
- MCP servers that only an agent's own config names do not travel either. They would send tokens that the
  user never gave to T3, and one that is in both lists would need a rule for which of them wins.
  Settings → Tools can add them to T3's list, and the report points there.
- What the user could expect on a VM and does not get is in a report with its reason, for the Cloud
  page. What an agent writes for itself in its own folder is not in it.
- T3 keeps a list on the VM of what it wrote and changes nothing else. A file that the source no longer
  has goes away, unless somebody on the VM changed it.

Proposed:

- In all of these folders, every file and folder whose name starts with a dot stays behind, also below a
  link. That covers `.claude`, `.mcp.json`, `.aws` and the ones that nobody thought of. So do files and
  folders with the usual names of secrets, databases, logs, `.jsonl`, histories, cookies and a copy of an
  agent's home folder. Code and Markdown can have a word such as `token` in their name.
- Those rules count for what a link leads to as well, because the name of a link can hide it. Inside a
  skill or a linked folder they count for every part of the target below that folder. Outside of them
  only the last part counts, or a skill in `~/.dotfiles` would never travel, and any part with the name
  of a secret.
- Many people link their agents' files from a dotfiles folder. So T3 looks where the links in an agent's
  home lead, and what is not the user's own there stays behind at the other end too.
- A scan of the content holds back databases, exported cookies and a file with something like a key, a
  token or a password. It cannot know every kind, such as a password in a sentence. For each skill the
  report names some of its files and says where a link leads, so that the user can spot the rest.
- A skill whose `SKILL.md` stays behind does so as a whole. One that loses another file travels, and the
  report counts what is missing.
- A link in a skill is followed only within that skill and to other skills. In the other folders a link
  can lead anywhere except to a folder that holds the home folder, and below it only links that stay
  inside count. A link to a folder with more than 300 files stays behind, without the user's other files.
- What cannot be read at home, such as a dead link, stays on the VM as it is. Only what is gone at home
  goes away on the VM.
- The files are the global instructions with the files they import, rules, skills, subagents, commands,
  output styles and workflows of Claude Code, and the instructions, skills, subagents and prompts of
  Codex. Of a subagent only the keys that T3 knows travel, because its file can hold MCP servers and
  hooks. The front matter of a skill travels as it is, with any hooks in it.
- An import outside Claude's folder travels to the same place under the VM's home folder if it is a text
  file. Other files that the instructions only mention stay behind.
- Absolute paths of the source's home folder become those of the VM. On Windows that covers both
  separators and the `/c/Users` of Git Bash.
- A skill that somebody else put on the VM stays whole, such as Boat's own, because half a skill from
  each side would be worse than either. A folder without a `SKILL.md` is what a deleted skill left
  behind.
- If the source and the VM both changed a file, the source wins. If only the VM did, the VM keeps it, and
  a deletion there counts as a change. A file that was on the VM before is never T3's, also when the
  source has the same one.
- Once T3 answers, the starter checks Boat's project variables and sends settings while the project
  clones or files arrive. This session needs no checkout and cannot run a thread. Delivery checks
  the settings again before choosing a model, because the user can change them while drafting.
  They include MCP servers with their
  secrets, disabled skills and servers, the names of custom models and the instruction texts. A server
  that is a command goes with its arguments and variables. MCP servers at a local or private address and
  browser sign-ins to MCP servers stay behind. Of the agents' own settings only the custom models go,
  and no program path, home folder, variable or key.
- The starter's overrides and MCP servers for a project count only for its own projects. A project from
  another machine gets only what counts for all projects, at delivery and at every wake. The names of
  variables on the fork distinguish the two even after a restart. The VM can change its labels and its
  own record, so neither of those decides which settings it gets.
- A wake brings those settings through a session, with the same calls as a delivery. Writing them through
  exec was rejected, because a script would have to repeat how T3 writes its settings file and its
  separate store for MCP secrets, while T3 on the VM is running. The session costs a sign-in, so T3 first
  asks a small list on the VM through exec whether anything differs.
- That list has the names of the MCP servers that T3 brought, each with a checksum of the version that
  arrived. An edit on the VM stays until the source changes or removes the server, or sharing ends. Then
  T3 replaces or removes it, edited or not, or an old secret could stay on a VM for good. T3 never
  touches a server that was on the VM before one of that name came from the source.
- T3 writes a name into the list before the settings change, so a change that was cut short is repeated
  and leaves no server without an owner. In return, T3 takes a server that somebody adds on that VM for
  its own if it has the name of one that did not arrive.
- One lock for each VM covers every change of its files and settings, by a delivery and by a wake.
  Whoever has the lock asks for the source only then, so an older change cannot overwrite the user's
  last decision.
- An agent on the VM can change the list there, so the list decides only what T3 replaces or removes on
  that VM, never what the source sends. For the same reason nobody believes the VM about its project,
  whose MCP servers can have secrets. A variable of the fork request, whose name stands for the project,
  proves it. A delivery asks for that proof before it signs in, because the VM could also claim the id of
  a thread that has no VM yet. Taking back needs none.
- Apart from MCP servers, the settings of the source replace what somebody changed on the VM, once they
  differ from the last ones that arrived.
- A hand-over that fails does not stop the thread, because an agent without the user's files is more
  useful than none. The thread says it, and the next wake tries again. What could not be taken back gets
  a stronger note, because the user relies on it. The list of such VMs, `agentFilesProblems`, is in
  memory, so after a restart of the server the thread says nothing until the next wake that fails.
- Only the source changes a VM when it wakes, or any machine if there is no source. A client therefore
  wakes a VM through the source if that is connected.
- An agreement that cannot be read, a Boat key whose store is locked, or a Boat that gives no answer is
  not a withdrawal. VMs stay as they are until the answer is clear, and the page still shows the machine
  as the source. The thread then goes by the last clear answer when it says what is missing or still
  there. Somebody who never shared anything sees nothing.
- Without a template there is no label. The source is then unclear while this machine has an agreement,
  and nobody once that is gone, so the user can still end the sharing.
- The template's label and the agreement are read and changed under one lock. An answer of Boat from
  before the user turned sharing on would otherwise end the new agreement.
- T3 writes the list on the VM before the files and again after them. The version of the set goes in
  last, so a hand-over that was cut short is repeated. Until then the list keeps the last finished
  checksum of a file next to the pending one, or a repeat could not tell whose change is newer.
- Boat swaps the file system of `/home` about 15 seconds after a VM starts. What was written before
  stays, as real VMs showed, so T3 has no second look. If the swap ever lost the files, it would lose
  T3's list with them, and the next wake would hand over everything. T3 logs once that its ownership lock
  was replaced, which is a false alarm.
- A command line and its output hold no name of a file, because Boat keeps both. Everything goes through
  standard input, which Boat does not keep and which takes 5 MB.
- A development server takes files only from the folder in `T3_BOAT_AGENT_HOME`. Without that it hands
  over nothing, T3's settings included. A server counts as one when it runs from a checkout or has a Vite
  server.
- A later milestone puts a copy of the agent files on the template through the same script. Until then,
  when the starter is not the source, the thread says plainly that the VM has no agent files.
- Setup commands install the user's tools on the template. They are part of the machine's settings, one
  command per line. T3 runs them at each setup, after its own installation and before it stops the VM, as
  the user that agents run as. They never run on the user's machine or on the VMs of existing threads.
- A command runs in an interactive login shell, because that is how T3 on a VM reads the `PATH` that
  agents get. Installers add their folder to `~/.bashrc` or `~/.profile`, and the first of the two does
  nothing in any other shell. Only the `PATH` reaches the agents. Other variables belong in the Boat
  environment. Each command has a shell of its own, so a `cd` does not reach the next one.
- T3 stops at the first command that fails, deletes the new VM and keeps the template from before, so a
  typo never takes cloud threads away. The page shows the command and its last lines. One command gets 4
  minutes, because Boat answers only at its end and Node's fetch gives up after 5. All of them together
  get 20 minutes. They are the ones from the click on "Set up", not what the user types while the VM
  starts.
- The commands can break T3, because they run as its user. A line in `~/.profile` can end every login
  shell, and then the later commands end at once with a code that looks like success. A command therefore
  counts only once its shell said that it ran. After the last one, T3 checks that such a shell still
  works and has Boat's variables, that T3 and its service are there, and that T3 never ran.
- A new template also needs a stop that Boat completed without force, or its disk is from before the
  setup. If Boat does not say who the source of the agent files is, the setup fails too, because a guess
  could end the sharing.
- The template has a label with a checksum of the commands and the machine that ran them, so the page can
  say that they changed since. The commands are in the settings of one machine, so a setup by another one
  builds a template without the tools. That is open until several machines share the setup in milestone 7.
- Setup commands are no place for a secret. They are plain text in T3's settings, and everybody with
  access to the Boat account can read what Boat keeps: the output for 24 hours, and the command line of
  each process that wrote something. T3 sends a command through standard input, but a program that it
  starts can still show up there with its arguments.
- Saving the commands needs the permission to run agents as well as the one to change settings, like a
  project's scripts. They run next to the user's sign-ins on every later VM.
- The text and the output of a failed command go only to clients that may change settings, and never to
  an agent, because an installer can print a variable of the Boat environment. All others see the exit
  code.
- Environment variables go into Boat's environment, which puts them on every VM. T3 never copies
  a variable from the user's machine by itself, because it cannot tell which ones are secrets.
- The check of the tools is an ordinary cloud thread. A button on the Cloud page opens a draft with the
  message in it, for Claude or for Codex, also in "No project". An agent on a fresh VM tries what each
  skill, subagent and MCP server needs and names the setup command for what is missing. T3 does not read
  the answer, and never starts the check by itself, because it uses the user's plan.
- That draft starts no VM before the user sends it, because its text is not theirs. It takes no local work
  along, and stays in Cloud when the user picks another project, because an answer from their own machine
  would say nothing about a VM.
- The message sends the agent to `t3_mcp_servers_read`, which hides the secrets of the MCP servers, and
  away from configuration files. Asked for only the names in such a file, Codex once printed all of it,
  token included, and the output of a command stays in the thread.

## Sending a thread

Proposed:

- The VM starts while the user types, so the prompt is written after the fork request has left. The user's
  machine keeps the message and hands it to the VM once the VM is ready. The app can close as soon as that
  machine has accepted the send. If the files come from another machine, the script must also run there.
  If the user's machine goes off before the VM has the message, it goes on when it next starts.
- The user's machine is an ordinary client of the VM. It uploads the attachments and launches the thread
  with the calls that the app uses. A peer link was rejected because it is a lasting connection with full
  access, and this takes one short visit. `t3 thread start` through exec was rejected because it takes no
  attachments, no modes and no ids to recognise a repeat by.
- The machine gets in with a session that it creates through exec, with the right to read and run threads
  and, only if the VM's settings may have to change, the right to do that. The session is revoked after
  the delivery. If the machine dies in between, it ends by itself, 5 minutes after it was made plus time
  for the uploads. That is short because Boat keeps the output of the exec for 24 hours.
- A pending send is a folder with a manifest, the attachments and the local work, not a table. A
  migration number of this fork would collide with upstream's next one. The folder gets its final name
  in one rename, so a crash leaves a whole send or none.
- The ids of the thread, the command and the message are fixed when the send is accepted. A new thread
  carries its first message from its creation, so a VM that has the new thread has the message. For a
  [move](#moving-a-started-thread) the message comes later. Every delivery checks first for what the VM
  already has, also when the machine died right after the launch left. A refused first message
  gets a new command id. A move keeps the command id and the refusal.
- The same send again joins the first. Another message for the same thread or the same VM is
  refused. A delivered send leaves its manifest without the message for 30 days, so a client that
  repeats a call late does not start a second VM.
- A first message uses manifest version 1, or 2 with a transfer. A move uses version 3 even without
  files, so an older starter cannot deliver it without the conversation.
- The manifest records that the launch is about to leave. From then on the machine only wakes that VM
  and never starts another, and "Try again" cannot move the send to a new one. Before that it can,
  for a VM that is broken or deleted.
- A VM or a Boat that does not answer gets repeated tries for 10 minutes. Then the send fails and
  waits for "Try again" or for the user to take the message back. The 10 minutes start at the first
  failure, because a start alone can take longer. Every other failure shows at once.
- A send that waits for files from another machine is in a state of its own, and the VM says how much has
  arrived. A lost reply from Boat leaves the push running. The send fails after 10 minutes without
  progress, or earlier when a window reports that the machine is gone, and keeps the message. Before launch, "Try again" checks for the pinned commit on the VM.
  Before the first transfer ticket is available, a move can try again on the same VM or another.
  An older VM that failed the clone could not register its ticket and may be replaced. A move
  with a ticket otherwise stays on that VM, including during automatic fallback.
  If the files never arrived, another try takes a fresh snapshot. If those of a move had arrived and
  are gone, it reports `snapshot-lost`, and "Move again" cancels it and asks once more what to take along.
- A VM that sleeps cannot take a push, and Boat does not wake it for one. So the user's machine wakes it
  before it registers the token.
- A delivery does not repair a VM that Boat reports as broken when the VM may have the thread. A repair
  goes back to Boat's last snapshot and can lose the thread's work. The user's "Try again" does it.
- The machine checks the model, its options and the mode against what the VM lists, because the VM
  accepts any model and swaps a mode that it lacks. A thread never runs with a model that the user did
  not pick. A second account of an agent does not exist on the VM, so the thread uses the VM's instance
  of the same agent.
- An agent that reports an error or no sign-in on the VM fails the send with that reason and a link to
  the sign-ins in Boat. A ChatGPT sign-in that Boat can no longer renew shows as Codex with an error and
  without models. The machine first makes the VM look again for 20 seconds, because Boat writes the
  sign-ins a moment after T3 starts. "Try again" takes a new VM, because Boat promises a new sign-in only
  at the start of a VM. "Edit message" keeps the VM because it can have another agent that works,
  except for a project sent as files. Its checkout belongs to the old thread id, so the edited
  message gets a new VM.
- The link to a pull request goes to the VM after the launch, as a command with an id of its own. A
  repeated delivery sends it again and the VM takes it once. A VM that refuses it does not fail the send.
- A send without local work needs a base branch on GitHub if the project is there. One that was pushed
  after the VM's clone is fetched at the delivery.
- Until delivery, the starter lists the send under the thread's final id. A sent one stays in the list
  without its text until Boat no longer has its VM. It shows the thread to a client
  that has not paired with the VM, also while the VM sleeps. The list keeps the newest 100 for at most 30
  days. A send that disappears without having been sent was taken back.
- Taking back a send whose launch may have left asks the VM first. If the VM cannot be asked, the user
  gets the message back anyway, and the thread may still turn up on that VM. The machine then refuses the
  ids of that thread and VM for 30 days, because an edited message under them would find the old thread
  and pass for delivered.
- A message that was taken back stays on the starter for a day, so a lost answer does not lose the
  message. Its attachments come back as new uploads, because the first ones last only a day.
- `boat.subscribe` sends everything at once. A reason or a state that an app does not know therefore reads
  as a general one, and does not cost it the whole list.
- The app opens the thread's final address as soon as the user's machine has accepted the send. On every
  client the thread comes from the list of sends until the VM's own list has it. The client puts it and
  its VM into the lists that all of the app reads, so no page has a second way to show a thread.
- The VM's live list can lack a `sent` thread because it is too new there, or because the user archived,
  settled or deleted it. The client asks the VM once and remembers the answer. An unknown answer shows
  the thread.
- Until the VM lists the thread, a second message stays in the composer and cannot be sent. The machine
  keeps one message for each thread, because a queue would be a second one next to the queue of the VM.
- The row of a pending or failed send stays with the draft's project. Taking the message back puts it
  and its attachments in a new draft there, even when another machine started the VM. The draft gets a
  new thread id and keeps the VM if it works and cannot have the message. The text comes first and what
  the user typed meanwhile below it.
- The client saves that the user wants a message back before it asks the machine, and goes on with it
  after a reload, because the answer can take minutes. The request names the thread, because the VM can
  have another client's edited message by then.
- Every client watches the list of sends for a thread that moves to a new VM or that another client took
  back, and moves what was typed there to the new VM or to a draft in the project.
- Pressing send marks the draft with what it holds. A reload before the answer brings the text back, and
  a draft that still holds only that is dropped once its thread exists, or it would be sent twice. The
  mark keeps the first version while the machine lists it or cannot be asked, so a later version that the
  machine refuses moves to the thread's composer.
- From Send until the agent starts, the timeline has 1 card. It is the card of T3's worktree setup with the
  steps that lead to the VM above its stages, so the VM's own report continues it in place. A step is a
  phase that the starter or the client sees. A time shows only where this client saw the step begin. A move
  has the same card on both of its threads.
- A failure shows on the step where it happened, with the reason and the way out. The composer keeps
  only what the machine refuses before it has the message. Every failure also offers the message or
  the original thread back.
- While the machine packs a message, the card says so and offers to cancel. After a reload the draft
  does that. The draft still has all of the message then, so a crash loses nothing. The machine refuses a
  repeat of the cancelled call too, because a client sends one after its connection drops. Saving the
  message before the packing was rejected, because a refused or interrupted packing would then need a
  state of its own on every client.
- A send that fails notifies like a turn that failed, in each web or desktop client that watched it wait.
  A phone gets nothing, because its notifications come from the machine that has the thread.
- The draft sends its attachments to the starter for delivery. With a repository the thread starts in a
  new worktree, from the branch the user picked, also after the VM started, or from the repository's
  default branch.
- The start while the user types shows no failure. The send repeats the start and says what went wrong.
- A VM signs in to Claude and Codex only. Picking Cloud with another agent chosen switches the draft to
  the user's Claude or Codex model at once, where the user sees it, and the other agents cannot be
  picked. A message never goes to a model that the user did not see.
- A message with a pasted key does not go to a VM. The key is saved on the machine it was pasted on.

### Local work

Proposed:

- A send takes the unpushed commits of its base branch along, and the uncommitted and untracked files if
  the user wants that. Without GitHub, all commits of that branch go. The user's machine saves them when
  it accepts the send, because the user goes on working in that checkout. On another machine that is the
  first thing the script does. The rules below hold for both.
- The changes are those of the checkout that has the base branch checked out. If no checkout has it,
  only the commits go, because the changes in the project's folder belong to another branch.
- The thread then starts from the local branch, also when T3 is set to start new worktrees from
  GitHub's version of it. Without anything local, that setting counts as before.
- For its own projects the starter checks space for changed files and unpushed commits. Before a push
  it also checks the size of the history that it must copy from the checkout. Before accepting the send
  it saves the repository with every object it needs, so it can push after a restart without the checkout.
  The estimate for the upload uses the bundle size, which leaves out history available on GitHub.
- The user's checkout gets no ref, no object and no changed index, also when the machine dies in the
  middle. T3's thread move does not fit, because it always takes the uncommitted changes, packs only the
  branch that is checked out, writes temporary refs into the checkout and refuses changed files in Git
  LFS.
- The bundle may have 50 MiB in Git's compressed form, because T3 takes no larger upload. More than that
  goes as a push, see [Files from another machine](#files-from-another-machine). Git writes the user's
  files into the send's repository without compression and uses its fastest level for the bundle, which
  took 4.5 seconds instead of 7.4 for 60 MB of random data. No compression at all would be faster, but 45
  MB of text would then upload as 45 MB instead of 8.
- On the VM, one command fetches from the bundle or from what was pushed, and sets the base branch, so the
  diff and the pull request compare with the branch the user works on. T3 then makes its normal worktree
  and puts the uncommitted changes into it before the setup script runs. A launch into an existing
  worktree was rejected, because T3 then neither waits for the setup script nor checks out submodules.
- The uncommitted changes stay on the VM under a ref named after the thread. A repeated delivery and a
  setup that starts again both find them. All of them arrive unstaged.
- "GitHub has it" means what the checkout knew at its last fetch, so a send does not wait for the
  network. If a branch was deleted on GitHub since, the VM asks GitHub for the single commit. Only the
  remote that is the project's repository on GitHub counts, whatever its name is.
- Ignored files, the contents of changed Git LFS files, changed submodules and repositories inside the
  Git project stay behind, and the send names them. So does an `.env.local` that Git does not ignore. The send
  also names the first untracked files, because one of them can still hold a secret. A VM has no
  `git lfs`, so such a file is a pointer there.
- The VM's branches outlive a message that was taken back. The next message to that VM first sets the
  branches that all earlier ones brought back to GitHub's version, whatever threads they were for. The
  machine remembers them for 30 days. If GitHub has no such branch and the message starts from it, the
  send is refused, because T3 would start from the default branch.
- During a merge that is not committed or a rebase with unresolved conflicts, only the commits can go.
  The files could arrive with conflict markers, and the next commit on the VM would lose its second
  parent, because Git there knows nothing about the merge. The send says that the user wanted them, so a
  message that is taken back asks for them again.
- The composer mentions local work only when there is some, when it could not be read or when something
  stays that the user may expect to go. The label says what there is and what of it stays. Likely secrets
  mark it as a warning. The tooltip of the machine picker holds the rule about ignored and `.env` files,
  which also counts without local work.
- In the app, everything goes along unless the user switches it off. Unpushed commits have a switch only
  if GitHub has the base, because the thread then can start from GitHub's version. Without them the
  uncommitted changes stay as well, because they were made on top of them. The picker's option to start
  from the remote would contradict this, so a cloud draft hides it.
- The choices last as long as the draft, also while it is meant for another machine in between. A new
  thread starts with everything again, also in a reused empty draft. If the user picks a base that GitHub
  lacks, its commits go along again, and the composer says so.
- A draft in "Current checkout" goes to Cloud with the branch that is checked out as its base, because
  the user's changes are there. A draft in "New worktree" keeps the default branch as on the user's
  machine. The composer then says that changes on the other branch stay.
- A refusal names GitHub's branch as well, because the read before it can have failed. A checkout that
  fetches no branches, such as a bare clone, cannot tell what GitHub has. Its refusal names the base
  itself, so the message can go without local work and the VM finds out.
- The composer's numbers are from the last time the user came to the window, the draft or the base, and a
  return within 10 seconds does not read again. What travels is what the checkout has when the machine
  takes the message. A send waits up to 2 seconds for a read that runs, and reads again after conflicts,
  because nothing tells the app that a merge is resolved.
- Until the first read answers, after a failed one and for a client that may not see files, everything
  goes along that was not switched off, and the composer says so.
- For a GitHub project, `t3_cloud_thread_start` takes local work only when the agent asks for it.
  For other Git projects it takes the selected branch's commits by default. In both cases the agent
  asks for `localWork: "all"` to include uncommitted files, including a repository's first files.
  A plain folder always sends its eligible files. With the user’s agreement the agent can ask
  for `source: "files"` up front for a project on its machine.
  When the starter packs files locally, an agent send or a retry with files can start a VM before
  packing. The starter owns that VM until it saves the send, so a client disconnect cannot
  discard it. A failed attempt drops that VM. The request id still identifies the send, but a retry
  after a packing failure needs a fresh VM id because Boat remembers deleted forks.

### Moving a started thread

Decided:

- Only an idle thread moves. While the starter sends it, the original shows progress and still
  accepts messages. If the starter disconnects, the client remembers the pending move so the user
  cannot start a second one. Both mobile clients also check before starting a move to a linked
  machine, including from an open picker. A failure or cancellation leaves the original usable.
- A starter with `boatThreadMoves` accepts a `conversation` in place of `launch` in `boat.sendThread`.
  It saves the snapshot before answering. For local work the starter looks up the original thread's
  checkout, including a detached one. On another machine the transfer packs the thread's folder as
  it is when packing starts, even if its branch changed while the dialog was open. A starter accepts
  only 1 pending or failed move per original. Other windows show that move.
- `boat.discardMove` leaves the original alone. If delivery lost its reply, the starter asks the VM for
  the continuation id. A confirmed move returns the error `sent` and keeps its link. After launch,
  any other result says `mayHaveArrived` because the VM may still be starting the continuation.
- On the VM `boat.importThread` requires `orchestration:operate` and the session id that the starter
  wrote through Boat for this delivery. It prepares the checkout in the workspace callback of
  `ThreadImportService`. An occupied branch stays with its checkout and the move lands detached.
  A free branch can advance to the starting commit. A divergent one stays put and the move gets a
  new branch. `t3_thread_import` takes only linked machines and refuses a prepared checkout for "No project".
- The VM marks the checkout before Git creates it and clears the marker once the thread exists.
  Another try can rebuild only a checkout still marked for that unfinished import. The VM uses the
  project's submodule settings and leaves setup pending in the requested folder of the restored checkout.
- The import writes the thread first and can report success even when the message that continues it
  failed. The move counts as delivered only when the VM confirms that message by its fixed id.
  Until then a client that lists the original shows progress and retry there, even when the VM
  already lists the new thread.
- The id of the cloud thread comes from the original and the move. A repeat finds that thread, keeps
  the first snapshot and tries the same command again without a second copy. If T3 recorded a refusal,
  it repeats the refusal and the original stays open.
- The starter publishes the original environment, thread, move id and last position with the send.
  After delivery, `moves` in `boat.subscribe` keeps that link until the cloud thread is deleted, even
  when the send is too old to list.
- The app keeps the newest 2,000 messages within 4 MiB, cutting each at 200,000 characters. The
  starter checks these limits. A notice in the cloud thread says that attachments, tool outputs and
  subagent reports stayed behind. The continuation tells the agent that it is now on a cloud VM.
- The dialog that moves a thread to another machine offers Cloud for every project and "No project",
  also with no linked machine and without permission to use them. A missing key, template or agent is
  set up before the move. After provider setup the reminder opens the same thread with Cloud selected.
  The dialog reads the thread's own checkout, including a detached worktree. Ignored files and
  uncommitted changes to .env files stay behind. An unpushed commit travels
  with every file in it. The dialog names unpushed commits without a count on an official server.
  A move uses the same project setup script as a new cloud thread.
- A "No project" move requires `boatFolderMoves` on both the starter and the VM. The source stays
  `empty` so the thread keeps its own folder and the delete question names its files. The app always
  asks for the files. A missing or empty thread folder sends an empty tree, never the shared parent.
  An older window cannot claim that transfer. The VM uses the transfer's index to restore the files
  and a marker to resume an interrupted checkout. Once the thread exists, a retry leaves its files alone.
- Even if someone ran `git init` in a "No project" thread, the move takes the current files as a plain
  folder. This keeps credential files out of the transfer even when committed. Git history, the index
  and ignored files stay behind. The dialog says what stays. A starter with the folder counts files
  and bytes from metadata. On an official server the dialog gives the general rule, because starting a
  terminal just to count files would run a command before the user chose to move.
- Before settling, the app asks the starter to confirm delivery and check with Boat that the VM
  still has its disk. A cached link cannot confirm either. The app then checks the original's last position
  and when it was last reopened, also after a reload. A manual settlement finishes the move even
  if the user reopens the original with Undo. The position is the number of the newest turn that was not
  rewound. If the original went on since the snapshot, both threads stay open and the app says so.
- Otherwise the app settles the original. `thread.settle` refuses to settle a thread if a turn is
  running or a message from the user is in the queue. It can cancel messages that T3 queued by itself.
  Every window uses the same command id for a move, so a second window cannot settle an original that
  the user has reopened.
- Settling needs an app that is connected to the starter and to the original's machine. With none open,
  the next one that connects does it.
- The original's machine may run the official server. It knows only about the settlement. The fork's
  clients use the starter's link to show the same handoff as a move between linked machines. They
  remember delivered links and the last position of each original while the starter is offline.
- The original stays open until the client confirms delivery and checks its last position. It keeps
  a confirmed handoff during a recheck of the same run while it can show the continuation. If the
  check fails or times out, the original is usable again.
- When the original is unchanged and the client lists the continuation, the cloud thread takes the
  original's place. It keeps the title, group and pin. The original machine's setting determines
  whether the group appears. Opening the original follows the move, as does
  an unsent draft. Both mobile clients need the VM in their own list before they can follow it.
- A new turn on the original, deleting the continuation or losing its VM or thread removes the
  handoff. The original is usable again, under Settled if it is still settled.
- If another machine deleted the failed move while the starter was offline, “Move again” on the
  original cancels it on the starter before asking for a new snapshot.
- On cancellation the starter asks Boat to delete the VM when the thread surely did not arrive,
  even if the window closes. If Boat keeps it, the app says why and links to Boat.
  With `mayHaveArrived` it keeps the VM and warns every connected device before
  another move. It lists these cancellations separately so an older app cannot treat them as deliveries.
- Each device remembers the original while the move is pending. Even if another device cancels
  while this one is closed, its draft returns to the original below any text already there.
  The browser saves files in IndexedDB when they join the draft, so a reload before the move
  still leaves the new machine the bytes to upload. For older drafts with only an upload id, the
  browser asks the original machine for the file if connected. Sending or discarding releases it.
  The draft returns on a deletion reported by the VM, even after the starter drops the send.
  If a removal could mean archive or settlement, the client asks the VM before restoring anything.
  If the original composer is occupied and the pending message has attachments, it gets a separate draft.
- The card of `t3_thread_handoff` offers Cloud wherever the move dialog does. An agent can
  suggest it with `environmentId: "Cloud"`. The fork still offers the tool to a thread when policy
  disables links, without looking up any linked machine. An official server decides for itself
  whether to offer the tool. With a Boat key the fork tells the agent how to suggest Cloud.
  Both mobile apps can decline the request even with links off.
- A confirmation during the agent's turn waits in the dialog for that turn. A new message or turn
  cancels the wait, as does moving the thread elsewhere, archiving it or deleting it. Closing the
  dialog or app while it waits leaves the request open. If the remaining work and the notice about
  the VM do not fit together, the dialog asks for shorter instructions before answering the card.
- After reading the conversation, the app declines the request by its id just before sending the
  move. This is the only answer an official server accepts for an unlinked destination. The server
  refuses an already answered card and starts no turn. The card reads "Declined". The app follows
  the move as it does for a move from the menu. If packing fails before the starter saves the move, the
  dialog keeps the instructions for another try. For “Move again” the starter returns them with
  the answer to `boat.discardMove` before it forgets the failed send.

Proposed:

- With `environmentId: "Cloud (files)"`, `t3_thread_handoff` suggests sending the branch from
  this machine. The user sees the choice before confirming the move.
- The original is the way back when the VM is gone, so the question before a delete names it.

T3's own move over a peer link was rejected. It refuses a plain folder and more than 50 MiB before it asks the
VM. To get around that, the app would point the user's thread at an empty folder for a moment, and a crash
right then leaves it there. The link would also be a lasting connection with full access.

## Sleep and wake

A VM is in one of three states.

| State   | Meaning                                                                                        | VM                                                                      |
| ------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Working | A thread on the VM shows as Working in T3, or the VM waits for files or receives them.         | Stays awake, with no cap.                                               |
| Waiting | Nothing runs, but an event such as an answer of the user or of a watched PR restarts a thread. | Stays awake for up to 1 hour.                                           |
| Idle    | Nothing is pending, or only a scheduled task or a usage limit.                                 | Stops after 10 minutes, or after a timer that is due within 15 minutes. |

Decided:

- An idle VM stops 10 minutes after its last run.
- A waiting VM stays awake for up to 1 hour. An hour is longer than a slow CI run and costs
  $0.036 on a `default` VM.
- A scheduled task or the end of a usage limit keeps a VM awake only when it is due within 15 minutes of
  the last use. With an hour, a task of every hour would keep its VM on all month, which is 720 hours. Now
  the VM sleeps between the runs, which is about 160 hours and 24 starts a day. The price is that one of
  the user's machines must be on for each run. The VM publishes the time in any case. A wake for a run
  that T3 skips as too late costs 10 minutes.

Every path that starts a VM:

| What happens                                                           | Starts                                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Draft input or explicit Cloud selection, when enabled                  | 1 per draft or move, never for a restore alone                                           |
| Activity with the spare enabled                                        | 1 unused VM per starter. A claim resumes it and makes room for a replacement             |
| Send, "Try again", moving a thread to Cloud or `t3_cloud_thread_start` | 1 if none runs. Retries for 10 minutes use the same VM                                   |
| Sending the code of a repository that Boat may not read                | 0 additional starts                                                                      |
| Fetching results to the machine the code came from                     | 1 if it sleeps                                                                           |
| An unfinished send after a restart of the server                       | 0 or 1, on the same VM                                                                   |
| "Set up Cloud"                                                         | 1                                                                                        |
| Opening a thread, even with no saved copy                              | 0                                                                                        |
| Typing, sending, answering, archiving, renaming, pinning or "Wake"     | 1 if it sleeps. After a wake that failed, typing starts nothing, and the others still do |
| Taking back a message that may have arrived                            | 1 if it sleeps                                                                           |
| A due timer                                                            | 1 for all machines together, then with growing waits. 6 a minute                         |
| A message or an answer whose connection was lost                       | 2 at most, then it waits for "Try again"                                                 |

Reconnects, thread copies, status checks and deletes start nothing. Nothing caps how many threads an
agent starts with `t3_cloud_thread_start`.

Every rule that stops a VM:

| Situation                                                                                                 | Stops after                                                                                                                       |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Nothing pending, or only a task or a usage limit that is not near                                         | 10 minutes                                                                                                                        |
| A question, a watched PR, one of Claude's cron jobs, a workflow or a message that is blocked in the queue | 1 hour                                                                                                                            |
| A task or a usage limit that is due within 15 minutes of the last use                                     | 1 minute after it, if nothing runs then and the 10 minutes are over. A task that repeats within 15 minutes never lets the VM stop |
| Work without output                                                                                       | 24 hours                                                                                                                          |
| Work with output                                                                                          | Never                                                                                                                             |
| T3 on the VM is dead or cannot reach Boat                                                                 | Up to 1 hour, by Boat's auto-stop, which also cuts off a working agent                                                            |
| A stop fails                                                                                              | Tried again after 1, 2, 4 and 8 minutes, then every 15. The auto-stop ends it within the hour                                     |
| The first start fails                                                                                     | 1 hour by the auto-stop if T3 never comes up. 10 minutes if only the clone of the project fails                                   |
| Files from another machine do not arrive                                                                  | 10 minutes after the send failed                                                                                                  |
| The setup of a template takes too long                                                                    | 45 minutes. A setup that fails deletes its VM                                                                                     |

Open terminals, dev servers and an open app do not keep a VM awake.

Proposed:

- Working covers a turn in progress with its tools and subagents, a working child thread, and a
  command that the agent told T3 it is waiting for.
- A request in progress counts as user activity, as does an open transfer for 10 minutes after
  registration or the last byte. The idle clock starts again after that activity. Waiting for
  project files by itself counts as idle, including when a GitHub clone switched to files.
- A turn that waits for the user's answer is Waiting, and so is a message queued behind it. A
  question that the agent asks while it works on leaves the thread Working.
- A message in the queue of a thread that runs nothing is Waiting. T3 starts such a message within
  seconds, unless a usage limit or the thread's access mode blocks it, and that can last for hours.
- A project's setup script counts as Working until it ends, also after the agent has started. One that
  starts a dev server and never ends keeps the VM awake until the 24-hour limit, because T3 cannot tell
  it from a slow install.
- A timer that Claude set for its own turn counts as Working, as T3 shows it. It lives in Claude's
  process, so a cold wake would lose it. Claude's cron jobs count as Waiting, because one can stay
  for days, and a cold wake loses them. That is also why they count however far away they are.
- A task whose thread is archived or deleted neither keeps the VM awake nor wakes it. T3 refuses its runs
  and leaves the task on, so its times would wake the VM for nothing.
- The limit of 24 hours is there so that a hung command cannot keep the VM awake forever. T3 does not
  record the live text of a long command, so one that only prints for 24 hours counts as silent.
- Idle and Waiting share one clock, which starts at the last work, the last activity of a user or the
  last wake. The 15 minutes of a near timer count from that moment too, so the answer does not change
  while the VM waits. The VM stays up for 1 minute after a timer that it saw, because a usage limit loses
  its time once it ends and its thread starts up to 5 seconds later.
- A user counts as active for about 2 minutes after typing, clicking or scrolling in an app that has a
  thread or a draft of this VM open, so that a stop does not cut off a long message. An app that is only
  open does not count, or a forgotten tab would keep the VM awake. The mobile apps cannot tell the two
  apart, so there an open thread in the foreground counts. An upload to the VM counts while it runs.
- The clocks are in a file next to the id of the boot, so a restart of the server continues them and a
  cold wake starts them over. A server notices a warm wake because Boat says that the stop is over, or
  because the wall clock jumped. A busy VM can also hang for that long, so after a jump the server looks
  at the time of Boat's auto-stop. Every resume sets it again, so only a time that the server did not set
  itself means a wake. If Boat gives no answer for 2 minutes, the jump counts as a wake. Boat's `stop`
  field names only stops that somebody asked for, so it cannot tell.
- The VM stops itself through Boat's HTTP API with the key Boat puts on it, which works for that VM only
  and cannot start or fork one. `boat stop self` was rejected, because the command line cannot change
  labels.
- Boat's auto-stop is the safety net for a VM whose T3 never comes up, is dead or cannot stop it. A start
  sets it to 1 hour, and the server on the VM moves it back to that every 10 minutes, so 5 failed calls
  in a row do no harm and a trial's limit of 2 hours is not reached. Once a stop is due, the server
  leaves it alone. Boat reports its time as `archiveAfter`, which is null while a VM sleeps. A wake sends
  no length, because Boat counts the stored duration from the moment of the wake. When the starter
  sets `T3_BOAT_VM_AUTO_STOP_MINUTES`, the VM renews that duration instead of 1 hour.
- Just before the stop, the server holds new commands from clients and looks once more. The hold lasts
  until Boat reports how the stop ended, at most 10 minutes. A stop takes 11 to 80 seconds, but Boat
  retries a failed save for 5 minutes, and one stop stayed open for more than 7. The server does not
  confirm a command that it holds, so the client sends it again after a cold wake. It does not hold work
  from a timer, a watched PR or an agent's tool call, which a cold wake recovers like a restart of the
  server. A VM cannot take back its own stop.
- `~/.boat/pre-stop` only runs `sync`. Boat gives it 1 minute before every stop, also at its auto-stop,
  and then kills programs without a signal. A commit is in SQLite's log file by then, SQLite reads that
  log when it next opens the database, and an exact stop saves both files from the same moment. A
  checkpoint there would need a second program that writes to the database of a running server. The file
  must not stop the T3 service, because nothing would start it again after a warm wake.
- The template turns on Boat's exact stop with `/etc/boat-exact-stop`, which every fork inherits. A plain
  stop saves only files whose size or time changed, and Boat's docs name SQLite as a database that this
  can corrupt.
- A wake within 10 minutes of the stop usually returns the same machine with its processes. That is a warm
  wake, and T3 answers after about 3 seconds. A cold wake boots a new machine from the disk, and T3 answers
  after 20 to 40 seconds. Boat promises neither, so T3 handles a cold wake every time.
- Claude and Codex run on a VM through small wrappers in the template that load Boat's variables from
  `/run/ascii-secrets/env.sh`, which a service does not get by itself. Boat writes new sign-ins at every
  wake, and each agent session so starts with the current ones. A server that read them once at its start
  would keep the old ones after a warm wake.
- T3 on a VM writes titles and branch names with Claude. T3's own default is Codex, and with an expired
  ChatGPT sign-in every thread would show an error for its branch name. Without a sign-in for Claude, T3
  turns to Codex by itself. With an expired one it does not. The user's own choice of this model does not
  travel.
- A sleeping VM lets a request hang. So a client asks a machine with the key, and that machine asks Boat.
  One list of all thread VMs answers for every VM, and calls within 3 seconds share it. When Boat cannot
  be asked, the call fails, so nobody takes that for a sleeping VM. Any machine with the key wakes the VM
  as well, and the client then reconnects on the same address.
- The app wakes a VM only for something the user did. An open tab, a reconnect or a timer would start the
  VM again after every idle stop. A new draft starts its VM for the input, and not because it holds text,
  or looking at an old draft would start one. A picture that a reload puts back into the composer waits
  until the VM is awake.
- Opening a Cloud thread only connects to an awake VM. The app shows saved messages or a copy.
  Without either the user can choose Wake to load the conversation.
- A VM in `failed` wakes only from the Wake button, after the thread has said what that can lose. A
  message to it goes back to the composer.
- A request that finds the VM already on still calls the wake, because Boat also counts a booting VM as
  on. The thread says "Waking" until the client is connected, for up to 30 seconds.
- Only a connected VM can say what this client may do. On a fresh page the app lets the user write to a
  sleeping VM unless it has refused before, and the server decides after the wake.
- The app asks 1 second after a VM's connection is gone, once for all of them, and then less and less
  often, down to once a minute. It asks only while the app is visible or the user waits for a VM, and
  never while all VMs are connected. It does not try to connect to a VM that rests.
- A stopping VM holds a message without an answer, so the app waits up to 12 minutes for it instead of 1.
  When the connection ends, the app wakes the VM and sends the message again with the same command id,
  and does the same for answers and approvals. It does that twice for each message, because a VM that
  never answers would cost start after start. Then the message waits for "Try again". A message that was
  never sent goes back to the composer when the wake fails. The draft of one that may have arrived stays
  saved until the VM confirms.
- A VM that no reachable machine finds in Boat's list counts as gone, until another of the user's
  machines connects and is asked too. This assumes that all of them use one Boat account.
- In the sidebar, "Asleep" stands in for Working and the connection states only. A thread that needs
  the user, failed or finished says so while its VM sleeps.
- A wake that comes during a stop asks Boat at once, because Boat gives the machine back in the middle of
  a stop if it can. If it refuses, with the code `sandbox_stopping`, the machine asks again until the
  stop is over, for up to 8 minutes.
- Boat's state `error` means that it lost contact with a VM or could not start it. A resume then goes
  back to the last snapshot and loses what was written since. So neither a timer nor the opening of a
  thread gets that wake. The machine that wakes a VM decides on that with the state it finds then,
  because a VM can fail after the list said that it sleeps.
- Boat can also stop a VM by force, without saving what came after its last snapshot. The app says that
  on the thread once for each such stop, because nobody else would notice. Boat's docs name stops that
  fall back to an older snapshot without saying whether they count as forced. So a stop also counts when
  it ended more than 1 minute after the snapshot, which is normally at most 60 milliseconds. The user's
  machine remembers the newest such stop, because the next one hides it on Boat. A machine that was off
  in between misses it.
- A disk that goes back to before the thread's first snapshot has no thread. The send at home proves that
  there was one, so its row stays and says that the machine lost it. Only a connected VM can tell a lost
  thread from a deleted one, for which it keeps a row, and each client remembers the answer. For a
  deleted thread, the client also has the user's machines drop the message and the copy. A machine keeps
  a copy with work that GitHub lacks, because nobody asked the user about losing that.
- Before it sleeps, a VM publishes what it waits for as labels in Boat, `t3.waiting-for` and
  `t3.wake-at`. Setting them replaces all labels, so T3 always sends the full set. Boat allows 20 labels,
  256 bytes per value and 63 characters per key. Waking for a PR event comes later, because the machine
  that wakes the VM has to poll GitHub for it.
- Every server with the key looks for due timers once in 5 minutes with one list, and again at the exact
  time of the next one it saw. T3 skips a run at a fixed time that comes over 10 minutes late. So a look
  must not be rarer, and a server looks again after 1 minute when Boat or the wake failed, or while a VM
  stops. Boat ignores a second resume, so several machines do no harm. A server wakes at most 6 VMs a
  minute. The $20 plan allows 12 starts, so a user can still start a thread. A trial allows only 5.
- A label can be old, because only a VM that stops itself writes a new one. So a wake that finds nothing
  due has to be harmless. If Boat says that a VM stopped over 10 minutes after the timer was due, the VM
  was awake and handled it, and nobody wakes it for that label. Otherwise the wait before the next wake
  for the same time doubles, and so it does for a VM that does not wake.
- A pending approval does not survive a cold wake, because the agent's process that asked is gone. The
  approval card goes away, the turn counts as cancelled, and the thread says that the server restarted. A
  new message continues the conversation, and the agent asks again. This is how T3 treats any server
  restart, and it stays.
- A question does survive a cold wake. T3 marks the run as cancelled and keeps the question, and the answer
  starts a new run that continues with the conversation. A client therefore tells that a thread waits on a
  question by its count of pending requests, not by its status.
- A caller retries when the server answers 503 or the command line reports no running server. A
  fork or a cold wake needs about 20 seconds before T3 answers.
- A client can lose its pairing, because a stop that goes wrong loses what the VM wrote last. When the VM
  refuses the sign-in, the client pairs again through any connected machine with the key, once, and the
  messages that wait stay. Pairing wakes a VM, so the client does this only while the VM is on. After that
  only a wake by the user or another machine that connects tries again. A
  session that someone revoked is not renewed.
- The client reconnects as soon as it knows the VM is ready. Left alone, it waits longer between tries the
  longer a machine is away, up to 5 minutes.

## Manager

Decided:

- A manager is optional. Setup asks whether the user has an always-on machine, wants one from
  Boat, or neither.
- A manager from Boat is the smallest VM, always on, for about $13 a month. It is a separate VM
  from the template. A fork copies the whole disk and starts its services, so a thread VM forked
  from the manager would boot with the Boat key, the manager's T3 identity and its collected
  threads. A stopped template costs nothing, so sharing the VM would save nothing.

Proposed:

- The manager stores nothing that exists only there. Boat holds the VM list and the labels, so any
  machine with the key can do the manager's jobs, and two that do the same job do no harm.
- The manager wakes VMs on timers, keeps the template's tools and agent files fresh, serves
  clients that have no server of their own such as a phone, takes pending uploads and collects
  finished threads.
- The machine that sends a thread forks its VM directly. It does not go through the manager.

With no manager and every machine off, running threads finish and sleep, and waits under the cap
still work. A wake after the cap waits until a machine is back.

## Finished threads

Decided:

- The output of a cloud thread reaches a machine of the user's, so reading a finished thread does
  not need its VM awake.
- The copy is a mirror and not an import. The thread keeps the environment id and the thread id of
  its VM, so a client that knows the VM shows one row and not two. An import would make a second
  thread with a new id in a local project, and the user could go on in either of them.
- The VM writes the copy to its own disk just before it stops, and the user's server reads it from
  that disk through Boat's snapshot calls. Nothing wakes for it, no session on the VM is needed, and it
  also works when every machine of the user's was off during the stop.
- The conversation is in the format in which linked environments read each other's threads. Clients
  can show it already, and versions of T3 Code already have to understand each other there. A small
  manifest of our own goes with it.
- A copy counts as current only when the disk and Boat's own record of the stop agree that the VM did
  not run after it. Otherwise the client says when it was saved and that the thread may have gone on.
- Nothing ever deletes a VM because of a copy. A VM goes only when the user deletes its thread, and T3
  then says what exists only there. So "current" is one fact for the page, that this is how the thread
  ended, and nothing destructive relies on it. A VM that lies about its own thread misleads only the
  reader of that thread.
- What must hold is that a copy cannot touch another thread, another machine or the health of the
  user's server, that an honest VM is not called current wrongly in normal use, that a readable copy is
  not lost, and that nothing wakes a VM. More proof than that is not worth its code.
- Copies stay when Boat deletes the disk or someone deletes the VM. They go when the user deletes the
  thread through that server. Nothing else deletes them.
- A thread is one row in the app, whether the client knows it from the VM, from the list of sends or
  from a copy. The VM's data wins while the client is connected to it. Without a connection the newer of
  the client's saved data and the copy counts. For the messages the thread's last event decides, and for
  the row the time of the copy. A client often saves only the last turns. When both know the same last
  event and the client lacks a part, the page shows the copy.
- Settling, snoozing or undoing it wakes no VM. The change waits on the client and shows at once, also when
  the client knows the thread only from its copy. The VM gets it at its next connection, unless the
  thread did something after the time of the copy. A thread with an open question wakes its VM for it,
  because only the VM can close the question. Only one change can wait, so a second one that cannot take
  its place, such as a snooze after an unsettle, wakes the VM. The VM then gets both in order.
- The page of such a thread is the normal one with its composer. It says nothing about the copy unless
  the copy may be old or lacks something that the reader would look for. What only the VM has says so
  where it would be, with the way to wake the VM.
- Without a VM the user can read, settle, reopen, delete or mark the thread as unread. In place of the composer the
  page offers a new thread in the same project.
- Moving a whole thread to one of the user's machines is an extra that runs in the background for
  users with an always-on machine. It is not the default.
- There is no guarantee for work on a VM when none of the user's machines is online for 14 days.
  An encrypted backup in the user's GitHub repository was considered and dropped.

Proposed:

- Cloud settings on the starter choose a storage machine by environment id. The default is the
  starter itself. The choice is independent of the project and branch destination. Offer connected
  servers of this fork with a Boat key and the storage capability. Each reads only the stopped
  disks its own key can see. An explicit selection also lets a client with full access to both
  machines relay a missing copy after the disk expires. The machines must independently prove
  ownership of the same Boat template and access to snapshots. Never send a Boat key to another
  machine. Without proof that a copy belongs to that account, leave it where it is. This includes
  a pre-upgrade copy after VM loss, and a copy whose template was replaced after the VM vanished.
  A verified listing of the original sandbox can establish ownership again.
- Prefer the snapshot on Boat. For a missed disk, relay bounded chunks between already authenticated
  connections. Recheck the copy identity, the account and any deletion before publishing a receipt.
  The selected server validates the conversation and work in temporary files and commits the record
  last. Retry from a keeper on reconnect until the target reports readable files with the matching
  checksums and save times. Compare each file across current and earlier versions independently,
  since another machine can still have a complete version that this one missed.
  Check stored files on demand at sync and read time. Reuse a checksum only while the file
  is unchanged. A temporary read error delays that thread's receipt on that machine and leaves
  every recorded file in place. Other threads still sync and each file can be read independently.
  Verify the conversation before serving it, even when the VM is gone. Earlier bytes can
  repair a newer record with the same checksum. Keep the newer metadata and complete files
  if Boat returns an older disk, and report a failed sync if no matching conversation is available.
- Keep the last complete conversation and work independently alongside any newer partial result.
  Git must be able to restore a standalone bundle into an empty repository before it replaces a
  saved version. A partial conversation or bundle is available as well as the complete version.
  Standalone bundles for file projects and scratch can use the full 200 MiB stop budget, with
  the same time and file-count limits. A larger checkout still needs a direct fetch while the
  VM exists. Recover a bundle with `git fetch ./cloud-work.bundle "refs/t3code/boat/*:refs/heads/recovered/*"`.
  The branch is `recovered/head` or `recovered/unborn` for a GitHub fallback before the first
  commit. Git checks an incremental pack on arrival. A thin pack can
  have unresolved deltas until the branch is created with the original base commits.
- When the storage machine reconnects, check Boat for stopped VMs through the existing collector.
  The normal background checks and the record of an unfinished download cover failures and restarts.
  Keep a selection that goes offline, show that it is unavailable, and use other readable copies
  until it returns. Prefer the selected machine among equally recent copies. Other servers with
  access still keep their own copies, because the selected one can miss the whole retention period.
- A missing VM says nothing about a delete. Only an explicit delete adds the VM and thread ids
  to the deletion notices in the copy subscription. Clients suppress stale rows for that pair.
  Reconcile a notice only against another copy of that same thread in the same account, without
  asking Boat to delete a VM. Settle and reopen persist in the existing record while the VM sleeps
  or is gone. Each change names the conversation the user saw, even when the starter has
  only the send. A later conversation or VM activity after the change takes precedence.
  If the starter and selected machine are offline, a single writable keeper of that conversation
  in the same verified account can record the change until they reconnect.
- A saved conversation and its work have separate checksums and can arrive separately. Keep the
  last readable bundle when packing or downloading fails and say when it predates the conversation.
  Ask before deleting retained work even when the VM now reports an empty folder.
  The copy is limited to the conversation and checkout described below. Running provider sessions,
  automatic stops without a manifest, and restoring a replacement VM need separate work. A copy
  never authorizes deleting a VM, changing a project or starting a replacement.

- The manifest says that nothing ran after the copy. The VM takes that back when its stop fails, when it
  wakes and when its server starts, or deletes the manifest if it cannot change it, as on a full disk. It
  also looks at its threads right before it asks Boat to stop, and again and again until Boat freezes it.
  A copy that counts as current can lack an event between the last look and the freeze. That is usually 2
  seconds, up to 6.5 when Boat answers slowly, and 21 when Boat takes 19 to accept the stop.
- Only a VM that stops itself writes a copy. After Boat's auto-stop, or a stop in Boat's dashboard, there is
  none or an older one. The user can choose Wake if the client has nothing saved either.
- Boat must report the stop as completed and not forced, and the snapshot must be no older than the
  request for that stop. Both times come from Boat's clock. The stop that comes with the sandbox has null
  for the time of the request, so it has to come from `GET /sandboxes/{id}/stops/{stopId}`. The copy must
  also be from before the end of the stop and at most 15 minutes older, which finds a VM that something
  else stopped later. Without an answer about such a stop, or from a VM whose clock is ahead, the copy
  still comes and counts as unknown.
- The copy keeps the project and its machine, also for a plain folder or "No project". Only a project
  that came from GitHub gets a GitHub address.
- The checksum of the conversation is the id of the copy, so a VM cannot give two conversations one id.
- A server without an answer from Boat cannot know whether a VM woke. It sends clients the time of Boat's
  last list, without the list, so that the sidebar does not render again every 5 minutes. After a restart
  it sends none until the next list.
- Writing the copy takes at most 20 seconds of the stop. A thread with 105,000 characters of answers did
  not make its stop longer. After 15 seconds the VM adds no more history, and the manifest says that
  earlier turns are missing. If the copy fails, the VM stops all the same and the manifest says why. An
  older copy on the disk stays and counts as older. A failed try leaves no file, because Boat cannot save
  a disk that is 95% full.
- A copy has all turns of the VM's first thread, up to 64 MB. The output of tools, diffs, attachments
  and child threads stay on the VM, and reading one of those says that. Other threads that the user
  started on the VM are not in it either. Each copy lists what it lacks.
- The server reads the newest finished snapshot, which neither contacts the VM nor costs anything. A
  sandbox is `archived` only after its last save, so the snapshot is there right then. The server asks
  for files by their path and never for the list of files, which Boat cuts at 600,000 entries.
- A VM can write anything into its copy, so the user's server reads all of it before it replaces an older
  one. It refuses a line above 8 MB without parsing it, because parsing blocks the server. The file has
  no table of ids, unlike what a socket sends, because 0.1 MB with such a table became 400 MB for a
  client. A copy that the server cannot show counts as unknown, and the older one stays.
- If the server cannot read its own file of a copy, the row says so and the next look brings the file
  again, as long as Boat has the disk. Without the disk the server tries its own file again, because a
  read can fail once.
- A record that a newer version of T3 Code wrote stays as it is until the user deletes that thread.
- A VM can also claim the id of any environment. A server collects nothing for its own id and nothing for
  an id that two VMs have. If it has a link to the id, the link goes first, unless Boat says that the VM
  sleeps. The copy answers only while the link reaches nobody. A link that leads elsewhere than to the
  address that Boat gives for that VM belongs to another machine. The copy then neither answers nor is in
  the list. The server asks again before each newer copy goes to an open page.
- While the VM is on and its link does not answer yet, the page stays on the copy. The server tries the
  link every 10 seconds, and the page goes on with the VM once it answers.
- The server looks when Boat's list arrives, which is at its start and every 5 minutes, and at once when
  a client opens such a thread. It takes 3 at a time, first those whose disk Boat may delete within 4
  days, then the newest. A restart does not repeat a look. A disk without a readable copy gets another
  look after a day.
- After a failure a client that opens the thread waits up to 5 minutes for the next try, or for as long
  as Boat asks. Without a client the pause grows to 6 hours.
- Without `snapshot.read` the server asks once, and again after an hour or at once with another key.
  The Cloud page gets the missing action, and the key does not count as broken.
- Each machine with the key keeps its own copies. The app deletes a thread on every machine it is
  connected to. It also remembers the thread, because a machine that was away still lists it later. Other
  devices learn of the deletion from a connected machine with the note. An offline machine can
  still hold a copy, so the app warns when it could not delete one. A client with both machines
  connected retries the deletion using the issuing server's notice and the original sandbox id.
  A browser's cached list of hidden rows can never cause a deletion.
- With copies on several machines the newest counts. Among machines with the same conversation,
  use the selected machine when available, then keep the current reader to avoid reloading the page.
- An archived thread keeps a row with its date in the client's list of the VM, from the copy. The lists
  leave such rows out, and "Unarchive" shows it at once by taking the date away.
- While a VM is away, the client itself remembers what the user has read there, because telling the VM
  would wake it. The VM learns it at the next connection.
- A client says that a thread may have gone on when the machine's last answer from Boat is over 15
  minutes old, which is 3 looks.
- A VM that Boat no longer lists was deleted, or the key belongs to another account now. T3 cannot
  tell which, so it only says that the VM was not found.

### Deleting a thread

Decided:

- The thread that a VM was made for owns the VM. Deleting it deletes the whole VM without a wake, also
  other threads on it. Deleting one of those is an ordinary delete on the VM.
- T3 never deletes a sandbox that could be something else. When it is not sure, the VM stays in the
  user's Boat account and the thread still goes from T3.
- A key with the actions that T3 asks for can delete only the sandboxes it created. A VM that another key
  started stays too, and T3 says so.
- Boat's delete comes first. If it fails, nothing has changed and the user can try again.
- When the user deletes a moved thread, the app returns its unsent draft to the original before
  forgetting the VM. It handles an occupied composer as on cancellation. It remembers the original
  with the draft because the starter can forget the move when the VM is lost. A device that learns
  of the deletion from the VM returns its own draft too. A missing subscription proves no deletion.
- Before that the app says what exists only on the VM. For a VM that sleeps, the copy has it. One that
  runs is asked, for at most 10 seconds. If neither can tell, the app says that. The same when the VM can
  have run since the copy, or can have the message although nobody confirmed it.
- A thread counts as deleted without its VM only when no machine of the user can still have the VM in its
  Boat account. One that is off or has no key can. The user can then delete the thread in T3 only.

Proposed:

- The variable that proves the environment id of a VM decides here as well. T3 deletes the one sandbox
  that has it, the role of a thread and this environment's label. When a sandbox has only the variable,
  as a copy that the user makes by hand, or two have all of it, T3 is not sure.
- The threads of a VM that is gone go one by one, because the client can still show the others.
- A delete ends a start, a delivery, a transfer of files, a wake or a download of the copy that is under
  way on that server. It waits for a fork that Boat is just making, and then deletes that VM. If Boat's
  answer to the fork gets lost, the server deletes the VM once Boat's list has it, for at least 30 days.
- Boat gives the same refusal to a key without `sandbox.delete-own` and for a VM of another key. After a
  change of the key, the old template and VMs therefore stay until the user deletes them in Boat.
- A crash of the server between Boat's answer and the note that follows can start a thread again that was
  not sent yet. The user can delete that one again.
- After the delete no server of the user's shows, wakes or changes the VM, also when Boat still has it. Each
  one needs a call for that, because they do not know of each other. One that was off at the time shows
  its copy until the user deletes the thread again.
- "Try again" on a new VM leaves a VM that never got the message. The send remembers it, and the server
  deletes it once the message is sent, taken back or deleted. Until then it stays, because the new VM
  can fail as well.
- The server says which thread owns a VM, and the app asks it before the question. It is the thread of
  the copy, or else of the send, or else the oldest thread that the client saw there.
- When a server still takes a thread for the owner that somebody deleted on the VM, the VM stays after the
  user deletes the others, because a stopped VM costs nothing and Boat drops its disk after 14 days.
- The thread leaves every list of this client as soon as the user confirms, because Boat's answer can
  take a minute. It comes back with the reason when no machine could delete the VM.
- The app always asks when something would be lost, also when the user turned the question off or
  deletes several threads at once. For work that is at home, the question offers the branch.
- For code that is not on GitHub, the question says that the work is only on the VM and offers to fetch it.
  For a "No project" thread it names the files in its folder.
- With several machines the app first asks each one whether its Boat account has the VM, because a delete
  makes the server forget the thread also when it finds no VM. Then it asks those that have it, one after
  the other, because a key may only delete what it made. If none may and one could not be asked, that one
  can have the right key, so the thread stays.
- "Try again" looks again for what would be lost, and asks again when that has changed or is uncertain.
- Dropping a draft or moving it to another machine deletes the VM that it started, once the user can no
  longer undo it. The client saves which VMs have to go, because the machine can be away. It leaves out a
  VM that any thread, message or other draft uses.
- After a take-back the old VM goes only when the message cannot be there. Otherwise the agent may be at
  work on it.
- What T3 keeps about cloud threads on the user's disk ends as follows:
  - The copy and the work with it end when the user deletes the thread, and so does a link to the VM.
  - An explicit deletion leaves a note so that a device offline for more than 30 days still learns
    about it. Older notes without an explicit deletion expire after 30 days once Boat no longer lists
    the VM. A missing VM alone never creates a note.
  - The message and its attachments end at delivery, a day after the user took the message back, or with
    the thread. So does the conversation of a move. What is left recognises a repeated call for 30 days.
  - The note about which original a cloud thread continues ends when the user deletes the cloud thread.
    The note about the machine and project that its work belongs to is in the same record.
  - A send that failed waits for the user. One that this version cannot read goes after 30 days, because
    no client can show it.

### Work that GitHub lacks

This is about projects on GitHub. For all other code see [Results](#results).

Proposed:

- The VM packs it at its stop as a Git bundle, and only once the conversation is safe on the disk,
  because a large checkout can fill the disk or take all the time. The commits that no branch on GitHub
  has keep their form. Uncommitted and new files become one more commit on top, because a branch is the
  only thing that Git can hand over without touching the user's files.
- "GitHub has it" means at the VM's last fetch. Somebody can have deleted that branch since, and a
  fetch at every stop would cost time just when the VM must stop.
- Nothing changes in the VM's checkout, and none of its hooks or filters run. A file that a filter
  converts stays on the VM, because its raw content could be a secret that git-crypt was to hide. Ignored
  files such as `.env` never travel. The summary names them, and the app shows that quietly, because
  almost every VM has some.
- If the agent renames or removes the selected subfolder, the saved copy, the warning before
  deletion and Create branch read the work from the nearest remaining parent in the thread's
  checkout. If the checkout itself is gone, the VM reports that it cannot read the work.
- Only the checkout of the VM's thread travels. Other branches, stashes, submodules, changes in other
  worktrees and staged versions of files that changed again stay there, and the summary names them. It
  does not know of repositories that the agent cloned elsewhere on the VM.
- A file that stays is in the branch as GitHub has it, also when the agent had staged it.
- The bundle may have 50 MB, like one on its way out, and an uncommitted file 25 MB. Packing may
  take 15 seconds. Beyond these limits the work stays on the VM, and the summary says so. With 41,700 files
  and 2 changed ones it took 0.6 seconds. The conversation comes home in any case. These limits are only for
  the stop. A fetch that the user asks for has none, see [Results](#results).
- The commit of the files of an unfinished merge has only the thread's own commit as its parent. With the
  other one as a second parent, a half resolved merge would look finished. The summary names the merge.
- "None" and "could not be read" are different answers, because only the first one means that nothing is
  lost with the VM. A process that writes files during the stop can still add something after the read.
- The user's server takes the bundle by itself, whatever its size, because it has the disk of a stopped
  VM for 14 days only. An older version stays until a newer one arrived whole.
- When GitHub has all of the checkout, an older version goes, unless the summary names something else
  than ignored files. The version at home can be that work, for example after the agent switched branches
  or a file grew too large to travel. New work on a second branch still takes its place, and the first
  branch is then only on the VM. The summary names it.
- The user asks for a branch, and it gets a name of its own, `t3code/cloud/` and the thread's title. T3
  never moves a branch, also not one it made, because the user can have it checked out. The same work
  gives the same branch again, also after the user added commits to it or renamed the thread, because the
  first entry of the branch's log says what it was made of. Any other work gets another branch, also work that an earlier
  branch contains.
- Newer work is never replaced by older, so a VM that goes back to an older disk changes nothing here.
- When GitHub denied access, the VM has no remote branches. Its saved bundle starts above the
  commit supplied by the project machine, so that machine can verify and import the work after stop.
  A project with no commits has no such base at home. Its bundle uses a distinct ref and includes
  the first commit that the transfer created. Git checks the entire history before import.
- The bundle comes from a VM, so Git reads it next to the checkout first. T3 accepts one ref with a fixed
  name, checks the objects as strictly as a Git server checks a push, and refuses more than 1 GB or
  200,000 objects after unpacking. The same limits hold for the files that a checkout would add. Only
  then do the commits go into the user's repository, so a refusal leaves nothing there. T3 never checks
  them out.
- A checkout that lacks the commit below the work gets it from GitHub, without a ref. The VM names that
  commit, and GitHub also gives commits of anybody's fork, so it goes the same way as the bundle. A
  checkout that is too far behind GitHub's own branches for that must fetch first, and the answer says
  so.
- One line under the last message names the work that GitHub lacks. While the VM is connected and no turn
  runs, the app asks the VM for the numbers, because those of its last stop can be old.
- The numbers count the work of the cloud thread. Uncommitted files that the user sent along are in the
  branch and not in the count, unless the agent changed them.
- The button makes the branch in the project that the thread was sent from, or in another checkout of the
  same repository on a connected machine. It gets the work from the VM, see [Results](#results), or from the
  saved copy on the chosen machine if it matches the work and leaves no large files behind. If the
  machine refuses the bundle, the next try fetches from the VM. The panel names the project, its
  machine and the repository, because the VM names that one, and says that nobody checked the work.
- After that the line and the delete question name the branch while the commits and file tree match.
  To compare a full fetch with a stop without rereading large files, both fingerprint the commits and
  smaller changes with each large file’s path, size, mode and nanosecond modification and change times.
  If that comparison is missing or uncertain, the app keeps the warning. T3 does not
  look whether the user pushed or deleted it, so the panel can always make it again. The panel also
  offers work of an earlier branch that is at home when the VM's own branch has nothing new.
- When only the VM has the work, making the branch wakes it, and the panel says so first. For a failed
  VM, which can lose work on a wake, the notice above the message box offers the restart instead.
- After a failure on the VM's side the panel gives the reason. If the chosen machine has a copy,
  the panel offers it with the time of the work that arrived there.
  A failure of the project's machine, such as a full disk, offers nothing, because the copy has the same
  problem.
- Where 2 checkouts have the same name on the same machine, the panel adds the end of their paths. It says
  when the project that the thread came from is gone and the branch goes into another checkout.

### Results

Decided:

- Work on code that is not on GitHub can come back to the machine it came from.

Proposed:

- The starter remembers which machine and project the work belongs to until the user deletes the thread,
  even after the 30 days of a send. Fetching works with the VM connected and without a copy at home,
  also with a key that lacks `snapshot.read`.
- `boat.getThreadWork` asks the starter for the work, and the starter asks the VM with
  `boat.serveThreadWork`. The VM packs it by the rules of the stop and without its limits. The answer is a
  ticket for the script on another machine. If the project is on the starter, `boat.takeThreadWork` has the
  starter use that ticket itself. The `mode` is `branch` for a repository and `folder` for plain files.
- No fixed limit stops a user who asks for the work. The VM measures it after packing and puts the number
  on the ticket. The number is the download and what the files add to a checkout. Above 1 GB the app shows
  it and asks before the download.
- A ticket counts for one try and gives access to `refs/t3b/result` only. The script closes it at the end,
  and 10 minutes without traffic close it as well. Until then the VM counts as working and stays awake.
- The starter runs the same script as other machines, so the limits and the names are the same. A
  terminal takes at most 8,192 characters in one variable, so the scripts travel in several parts.
- The VM dates the commit of uncommitted files like the commit below it. So the same files give the same
  commit, and the script finds the branch that already has them.
- A repository gets a new branch, named as above, and T3 never moves a branch. That also holds for a project
  on GitHub that only a machine with the official server has.
- The files of a plain folder come back into a new folder next to the original. Those of a "No project"
  thread go into the home folder on the connected machine the user picks. The name is `t3code-`,
  the thread title as for a branch and the first 8 characters of the try id, so another download
  gets its own folder. The app shows the path and offers to copy it.
- A folder download takes the current files by the plain folder rules above, even if the agent
  started a repository there. Inside a plain folder or a "No project" thread, repositories contribute
  their files even before the first commit. The panel and delete question name the folders whose Git
  history stays on the VM. This includes the thread's own folder once it has a commit of its own.
  The snapshot that T3 made for a plain folder does not count. In a Git project a nested repository
  still stays behind.
- The VM names files and folders it cannot read and sends the rest. The row still warns about those
  paths. The delete question uses its own fresh count, even during a turn. It also asks when a plain
  folder has only ignored files or Git history. After each download the panel says to keep the original
  folder, because the VM never received files such as `.env`.
- The VM lists the files and what stays at a stop
  too. Both reads compare names, modes, sizes and nanosecond modification and change times, so an
  edit with the same file count brings the warning back without reading every file at each stop.
- Editor and agent settings travel like other files, including `.envrc`. The receiving machine checks
  link targets itself. A link may point up only at the start of its relative target and at most as
  many times as the depth of its folder. Otherwise a chain could climb out through an earlier link.
  The script creates links last, so no file is ever written through a link.
- The script reserves names on the destination disk. When two names coincide there it keeps the
  first, without combining directories. It skips names the disk cannot store and links it cannot
  safely create. The panel names the first few and the row and delete question still warn about
  the skipped files. A newer edit brings back the warning for the whole folder.
- An invalid tree, control characters or excluded names in the download stop the transfer.
  The script works in a temporary folder on the destination disk and moves the finished folder
  into place without replacing anything. A conflict leaves the work on the VM.
- For Git without GitHub, Create branch targets only the original project on the machine that sent it.
  The project machine checks that it already has the sent commit and that the result descends
  from it. A shallow checkout lends the download its history boundary along with its objects.
  When the send made a first commit, only the original project folder can receive the branch.
  If the user made a first local commit meanwhile, the two branches have no common history.
  The VM counts the whole checkout for a repository sent without a commit, even with a GitHub
  remote, because the project lacks the first commit. A plain folder has no branch to receive.
- File projects and scratch folders use the same stop budget and mirror as GitHub projects.
  A plain folder gets a bundle with a single commit of the same files that a direct download
  would include, without Git history. A Git project sent as files keeps its commits and a commit
  of the working tree. Git bundles cannot carry shallow boundaries, so a shallow checkout
  saves the filtered tree as a single commit and reports the missing history. A saved bundle
  can be downloaded even after the project or VM disappears.
  Direct retrieval from a live VM still works for newer or larger results.
- The files come through the same route as on the way out. On a machine with the official server a script
  fetches them, and the machine that started the VM does it itself, under the same rules. The VM can
  answer with anything, so there is a limit for the size. Git follows no redirect, which could
  lead into the user's network, and fetches no submodule. The temporary repository
  checks every object and runs no hook, by its own settings, so that Git's follow-up fetches obey
  them too.
- The script holds the VM to the number on the ticket, plus 10% and 64 MiB. It also stops when only a
  tenth of the disk space that was free at the start is left. It looks every second while Git downloads, and stops Git's helpers together
  with Git. With the older Git protocol, which the VM can choose, they otherwise go on without it. Then
  it adds up the files of the result before it creates a branch or writes a file, because a few bytes can
  unpack into any size. In a repository only what the work adds counts, so a large project is no
  problem. The script does all of that without the settings and sign-ins of the checkout.
- Nothing goes to the VM on the way back. A push of the folder's current state would hand over files that the
  user added after the send.

## When something fails

These cases could cost a message, work or the original of a thread.

| What happens                                                | What the user still has                                                                                      |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| The user presses send while a setup step is missing         | The text in the draft. Nothing counts as sent                                                                |
| The app closes before the script runs, or the terminal ends | The message on the starter, or the original of a move. The send fails after some minutes                     |
| The connection breaks during a push                         | The files at home. If the push arrived after all, T3 uses it. Otherwise the next try starts the push over    |
| A second window or a late repeat pushes again               | The files of the first push. The VM refuses a transfer that is closed                                        |
| Boat may not read the repository                            | The same VM takes files from the original checkout. If unavailable, the starter keeps the send.              |
| The conversation of a move gets lost on its way             | The original, unchanged. The send was never accepted                                                         |
| The files do not fit on the VM                              | Everything at home. The VM keeps space for the checkout and for a later wake                                 |
| The snapshot does not fit on the user's machine             | Everything as before. The script checks that first and says so                                               |
| Fewer files arrive than the script counted                  | The message. The VM compares the 2 and the send fails                                                        |
| The checkout is in a merge or a rebase                      | The commits go. The files stay at home, and the send says so                                                 |
| The VM has the thread but has not confirmed the message     | The original stays on its machine. Another try repeats the same command                                      |
| The original goes on after the snapshot                     | Both threads open. The app says so and never copies again for this move                                      |
| The original cannot be settled                              | The app follows the move only if it can check the original and list the continuation                         |
| The VM of a moved thread is gone                            | The original. A new message brings it back. The cloud conversation is at home only if a copy came home first |
| Boat drops the disk of a stopped VM                         | Only a copy that came home before the loss. Work outside GitHub is lost unless it came home too              |
| The result is larger than the VM said                       | The work on the VM. Nothing is written at home                                                               |
| Upstream closes the way through the terminal                | Threads without a project and clones from GitHub still work. That machine cannot send files                  |

## Not in the first version

- Phone and web without a machine that is on. They reach cloud threads through a machine or a
  manager.
- Notifications while every machine is off.
- VMs that start more VMs.
- Moving a cloud thread back to a machine as a thread. Only its work comes back.
- A hosted wake service. It would hold a grant that can only resume VMs, and it is the one place
  where a paid feature could fit later.
- A "Sign in with Boat" button.

## Upstream

Any sandbox that sleeps needs two small changes in T3 Code, and both are planned as PRs to upstream. A
machine can be asleep, where upstream says that it "is reconnecting" and then "did not answer" while the
thread's working timer keeps counting. A machine can also say how to wake it, and T3 does that before it
sends a message. This fork has both in `packages/client-runtime/src/connection/machineSleep.ts`, without
Boat in them.

Upstream closes feature PRs from outside its team unless a maintainer asks for one, so each change needs a
yes in a discussion first. That discussion is drafted and not posted.

## Open design points

- How the key travels between the user's machines.

## Evidence

### On an official server

- A terminal on macOS lost the first command in 18 of 300 tries. Waiting for the first output before
  typing lost none. The script runs through a Git alias so even on Windows it can use Git's own shell.
- On Windows a Git download in the background swallows the `exit` that waits as input, so the terminal
  stays open after the script. The app stops at the script's last line and closes the terminal itself.
- The script counts the blobs in the same snapshot it would send. The Windows nightly check read the
  file count and byte count from a short marker after removing console cursor sequences. A missing
  marker is a failed count. A send still needs the answer on the VM.

### Measured on Boat

- On 2026-12-29, setting up Cloud in a draft took 53 seconds with rc.9. On a new `small` VM for
  the starter's GitHub project, sending just after picking Cloud took 40 seconds to the first visible
  output from Claude Haiku 4.5 and 45 seconds to the answer. A "No project" thread kept its file
  through sleep and answered 14 seconds after the next send. These are single runs.
- On 2027-01-02, these were the seconds from Send to a message that the VM had accepted. They come from
  `small` VMs, with the median first and then the range.

  | Start                       | Before           | After            |
  | --------------------------- | ---------------- | ---------------- |
  | Claimed spare, "No project" | 33.2 (30.7-34.5) | 8.7 (5.5-16.4)   |
  | New VM, "No project"        | 28.4 (25.9-36.0) | 25.6 (23.3-28.1) |
  | New VM, GitHub project      | 28.1 (27.6-29.4) | 23.6 (19.2-26.4) |
  | VM started while composing  | 5.5 (5.2-6.2)    | 2.9 (2.3-3.6)    |

- The spares in that table were at most a few minutes old, except for the slowest at about 10 minutes.
  A spare that had waited 7 minutes took 12.7 seconds and one that had waited 8 took 17.1, in single
  runs. The machine was the same one, but T3 started slower on it.
- A plain resume within 10 minutes of a stop returned the same machine with its memory in 0.5 to 2
  seconds. A resume with `env` booted another machine every time, and Boat refused it while the stop
  was still saving. T3 then needed about 13 seconds to start, as on a new fork.
- T3 started in 3 seconds with its files in memory and in 10 to 14 seconds on a new fork. Most of the
  difference is Boat fetching files when they are first read, while the machine still boots. Reading
  all of T3's files ahead or stopping Boat's desktop services did not make a new fork faster.
- A `small` VM has 3.9 GB of memory. T3 uses about 400 MB of it, and the whole VM 1.2 GB. 2 VMs ran 8
  threads of Claude and Codex at the same time.
- `freshMachine` on a resume forces a cold wake, so a test does not have to wait 10 minutes.
- A delete needs the header `X-Ascii-Confirm-Delete` with the sandbox's id. Boat answers with an operation
  in the state `pending`, and the VM left the list 1 to 6 seconds later.
- A stop that a wake interrupts ends as `superseded`.
- Boat's list has the names of a new sandbox's variables at once, also while it is provisioning, and `[]`
  for one without any. A fork whose call has no variables inherits all names of its source. Labels are
  never inherited.
- T3 rejects an environment link through a proxy that rewrites the address. Boat's proxy keeps it. A link
  to a VM's public address and 2 thread moves over it worked.
- Boat's proxy passed 1,200 MiB in one request, 10 minutes of silence before an answer and an upload of 195
  seconds at 5 KB/s. It showed no limit.
- Files went from an official Linux server to a `small` VM with `git push`. A repository of 330 MB took
  112 seconds, and a second push without changes 1.3. A plain folder of 220 MB took 81 seconds. A result
  of 120 MB came back in 31 seconds. The line at home was probably what limited this.
- A shallow sender behind GitHub added a one-line file to a repository with 332 MB of objects
  on a small VM. With the clone's recent commits advertised, the 4 pushes took 15.72 seconds and
  sent 17,130 bytes. Git counted 15,958 bytes of new objects on both machines.
- With the route in T3's server, a push of 1.3 GB took 279 seconds and a push at 60 KB/s lasted 413
  seconds. T3 used 473 to 484 MB during the larger push. Without the long upload exception, a local
  transfer ended after 325 seconds. Git used 401 MB for one 400 MB file before the large file threshold
  was set to 32 MiB.
- Boat cut a stalled upload about 10 seconds after the last byte. An interrupted push left up to 576 MB
  of temporary objects and no ref. A sleeping VM left Git waiting 111 seconds for a push and more than
  13 minutes for a fetch. Boat returned 409 for registration during a stop. Its record showed the hash
  alone. With a 60 second idle limit, a VM waited 240 seconds and then received a 168 second push.
- Git refused a pack over its limit, but the sender sometimes got only a connection error. Boat saved
  even a full disk. A cold wake on a small machine worked at 75 GB used and failed at 80.3 GB.
- On a real VM, `ThreadImportService` took a prepared checkout with local commits and uncommitted files.
  Repeated and concurrent calls created one thread. The import needs a dedicated call with permission
  to operate threads. It can prepare the checkout once inside the service's workspace callback.

### From Boat's docs, not tested

- An update of a sandbox takes no variables. A VM's own key cannot replace them with a resume either.
- A create, a fork and a resume each count as a start. A resume that takes back the kept machine does
  not. A trial has 75 starts a day and 2 running sandboxes, and the $20 plan has 200 and 100. `small`
  costs $0.018 an hour and `default` $0.036.
- An idempotency key counts for 24 hours. The same key with another request is refused.
- A fork request takes up to 100 variables and 64 KB in total. It takes no file and no setup script. A
  fork can pick a VM size, and a resume can change it.
- Boat has no idle timer, no scheduled resume and no wake on request.
- A fork of a running VM uses a background snapshot that can miss the last minute of writes.
- Boat renews a Claude login every few hours, and the old token then stops. It writes the new one into
  Claude's login file on every running VM. Only a Claude that started with Boat's own `claude` command
  follows that file, so the wrapper in the template starts that one.
- Boat writes the ChatGPT sign-in anew at each start of a VM, so VMs do not log each other out. A sign-in
  file that is only copied stops working once another copy renews it, because a refresh token works once.

### Not tested yet

- A stop that Boat cannot finish within 10 minutes. The VM's server then takes new work, and Boat may
  still freeze it.
- Closing the agent's card on an official server. In the code, declining it only records the answer.
- The oldest Git that works. By its release notes that is 2.31 for sending.
