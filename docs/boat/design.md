# Cloud threads on Boat

This fork adds cloud threads to T3 Code. You pick Cloud as the machine, the thread runs on a VM in
your own [Boat](https://boat.dev) account, and the result is there when you come back. It has to
work for someone who has no always-on machine.

[plan.md](plan.md) says what is built. Each section lists what the maintainer decided and what was
proposed and not objected to. A proposal can still change. [Evidence](#evidence) says what was
measured, what comes from Boat's docs and what nobody has tested. Rewrite the affected text when a
decision changes.

[building.md](building.md) holds the rules for working in this fork, and [plan.md](plan.md) the
order of work.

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

- All Boat code sits in its own folder, so a rebase on upstream only conflicts where that code is
  called.
- A version is upstream's plus `-boat.N`, such as `0.1.18-boat.1`. `N` counts up and compares as a
  number. A test build adds a name and a number after a dot, such as `0.1.18-boat.1.rc.1`, which
  sorts between `boat.1` and `boat.2`. With a dash it would sort above every `boat.N`, so the
  release workflow refuses that form.
- A fork build counts as the stable channel, because T3's channel check knows only upstream's
  nightly and preview names. `t3 update` skips a pre-release, so a test build reaches a server only
  when someone names its version.
- An always-on server of the fork does not download a release ahead of time, as upstream's does every
  hour. That download also runs the release for a check, and an agent on a VM may be able to publish
  one, because Boat puts the user's GitHub sign-in there.
- A fork build refuses an upstream version that a client, an update mirror or a lookup offers. A
  stock app asks every server for the app's own version, and upstream's build has no Boat code.
  `t3 update <version>` with `T3CODE_RELEASE_BASE_URL` set to upstream's releases still installs
  upstream's build, because then the user asked for it.
- The fork's server does not offer npm lookups to clients. npm's `t3` package is upstream's, so its
  version and migration number say nothing about a fork build.
- Release builds carry the public T3 Connect values from upstream's `.env.example`, so that a home
  server keeps its link when it moves to the fork. They are for home servers only. A thread VM runs the
  same build. The template therefore has a policy file that turns T3 Connect off for the server and the
  command line, as an administrator's would. An agent with `sudo` can remove it. The builds report
  telemetry as `dev`.
- Semver puts `0.1.18-boat.1` below upstream's `0.1.18` and below `0.1.18-nightly.*`. Moving a
  machine from stock 0.1.18 to a fork build of 0.1.18 therefore needs `--allow-downgrade`. A new VM
  is not affected.

## Boat access

Decided:

- The user pastes one Boat API key, and T3 copies it to the user's linked machines. Any of those
  machines can then start and wake VMs.
- The key stays off thread VMs for now. An agent in a cloud thread cannot start another VM, and its
  subagents share its VM. Letting VMs start more VMs when one runs out of compute is a topic for
  later.
- The key is not limited to one Boat environment.

Proposed:

- The key carries ten actions: `sandbox.create`, `sandbox.read`, `sandbox.fork`, `sandbox.resume`,
  `sandbox.stop`, `sandbox.update`, `sandbox.delete-own`, `exec`, `account.read` and
  `snapshot.read`. The last one is for the copies of finished threads. A key from before it was
  asked for lacks it, and then only those copies are missing. A fork needs both `sandbox.create` and
  `sandbox.fork`. `account.read` lets the Cloud page show the account's limits. It also lists the
  names of the account's keys, never a secret.
- The Cloud page asks Boat about a new key before it saves it, and saves only a key that Boat
  accepts. A mistyped key then never replaces one that works. The check reads the account, so it
  proves `account.read` and none of the other nine actions. Proving those would start a VM, so a
  missing one shows when a call first needs it. Boat's answer does not name the missing action.
  The error lists what the call needs.
- Reading the account needs the permission to change settings. It shows billing details of the person
  who owns the key. Saving the key also needs the one to manage providers, because another key sends
  later messages and local work to another account.
- A server announces the feature with a capability named `boat`. The Cloud page says so when a
  machine runs a T3 Code without it.
- An error from the Boat client carries Boat's code and drops the original failure. The original
  holds the request, with the key in a header and a VM's variables in the body.
- The client sends a call again only if a second one does no more than the first, at most 3 times.
  Create and fork qualify because they carry an idempotency key. A resume and a command do not, so
  the client repeats them only when Boat says it did not run them. A wait of more than 10 seconds
  goes to the caller, who can show it.

A key limited to one environment cannot reach the user's other sandboxes, but the test found
three costs. The template has to sit inside that environment. A new environment withholds every
sign-in and the VM's own Boat key until its "safe for third parties" setting is turned off. A
fork or a resume has to name the environment to pick up a changed setting. Without the limit,
the template and the VMs stay in the default environment, which has none of these costs.

"Sign in with Boat" lost against the key for two reasons. Two places that renew the same sign-in
end it, so it cannot be copied between machines. An app signed in this way can never create API
keys, so one machine cannot hand a credential to another. A sign-in button can be added later as
a second way to get a credential.

## VMs and the template

Decided:

- Each top-level thread gets one VM, forked from a stopped template. A top-level thread is one the
  user starts. Its subagents and child threads run on its VM.
- The VM starts booting when the user opens a cloud thread and starts typing.
- The template holds only what cannot be downloaded: T3, the tools the user installed and the
  user's agent files. It holds no repositories and no dependencies.

Proposed:

- T3 starts on a VM only when the fork request names it a thread VM. The template has the T3
  service, and a systemd `ExecCondition` skips it when the request is missing. A template that
  boots for an update therefore starts nothing, and each fork gets its own identity. A fork would
  copy the template's T3 identity if the template ever ran T3.
- The condition fails at once on the template itself, by a mark in memory that is gone after the next
  boot. Elsewhere it waits up to 20 seconds for Boat's variables. It sits in a drop-in next to the
  service, because T3 writes the service file itself anew at each update.
- The template carries the version of the server that built it, and only a server of that version
  forks it. Setup installs that version from this fork's releases, so a version without a release
  cannot be set up.
- A label with the server's environment id marks a template that is not finished. After a restart
  during a build, the server deletes its half-built VM the next time somebody looks, and the user
  starts the setup again. A read never creates a VM. The server leaves the unfinished VM of another
  server alone. A build that failed deletes its VM.
- A new template replaces the old one only once it is stopped and complete. It deletes only templates
  that are older than itself and whose version is not higher. Two servers that finish together then
  keep the newer one, and two machines on different versions can each keep a template. A server
  takes the newest template of its own version, or else shows the newest one as outdated.
- The user can set up again at any time, which replaces a template that works.
- A server counts only templates of the person behind the key. In a Boat organization the list also
  holds the sandboxes of teammates.
- Only a sandbox that was created with `T3_BOAT_TEMPLATE` is the template, and one that was forked with
  `T3_BOAT_VM` never is, whatever their labels say. A sandbox can change its own labels but not its
  variables, and an agent on any sandbox of the account could otherwise offer its disk for every later
  thread. Boat lists the variables' names only. A template without the variable counts as outdated. The
  label `t3.role` has to be there as well, because a fork that the user makes of the template by hand
  inherits its variables and not its labels.
- For the same reason, a sandbox counts as the VM of a thread only when one of its variables names the
  environment id in its label.
- A fork names the template's Boat environment, so a new thread gets the variables and sign-ins that
  the user has in Boat now. A fork that names none gets the version the template was built with. When
  Boat no longer knows the name, the fork takes that version.
- A server ignores a template with a label that is neither T3's nor in its own `T3_BOAT_LABELS`. A
  dev server and an install can then share an account.
- The server asks Boat for the template only when somebody looks at it or needs it, never at its
  start.
- Setup shows the user one sentence for each thing that can go wrong on the VM. The sentence comes
  from the setup script and is in English.
- An agent can read the state of the setup. Starting it needs full access, like a change to the
  settings, because it creates a VM in the user's account.
- Everything the VM has to know travels in one variable of the fork request, `T3_BOAT_VM`, as
  versioned JSON. The VM keeps a copy in its state folder. One schema serves both sides, so a new
  field changes one file.
- The request counts only on a server whose own environment marks it as a thread VM, with
  `T3_BOAT_THREAD_VM=1` and the machine kind `cloud` from the service's settings. Every shell on a
  VM has `T3_BOAT_VM`, so an agent that starts a T3 dev server there would otherwise get a second
  server with the VM's identity. The server removes both variables from the environment that its
  agents and terminals inherit.
- A marked server that finds no request, or already has another identity, exits with the reason. A
  start under a new identity would leave the user's machine waiting for a server that never comes.
- The VM records on disk how far it got with preparing the project. A clone that a restart cut
  short is then started again and never taken for a finished one. T3's own clone tracker keeps
  its state in memory and forgets it.
- Nothing deletes a VM on its own. Only the user does, with its thread. A stopped VM costs nothing,
  and a label that says "unused" can be wrong when a crash came between a message and its label.
- A machine wakes the template for a moment at least every two weeks. Boat keeps a stopped disk
  for at least 14 days, and a permanent snapshot needs Boat's $100 plan.

One VM per thread was chosen over one shared cloud machine because every thread gets its own CPU
and memory, the cost follows use, and one thread cannot disturb another's checkout or processes.

## Reaching a VM

Proposed:

- T3's port on a VM is hosted without Boat's access token. Boat's protected link refuses a write
  or a WebSocket that comes from another site, so an app that is served from anywhere but the VM
  could not use it. T3's pairing and sessions stay the only lock, as the ground rules say.
- The app makes up the environment id of a VM when the user picks Cloud, and the VM takes that id
  before T3 first starts there. The app and the user's machine then know which server to expect. The
  id is also Boat's idempotency key, so a repeated request finds the same VM with nothing stored on
  the machine. The app derives the id from the draft and its project, so a second window asks for
  the same VM without having seen the first one. Only a VM that broke gets a new id, because Boat
  would answer the old id with the broken VM.
- Starting a VM, watching it and pairing with it are separate calls to the user's machine. A start
  returns at once and a subscription reports the progress, so a dropped connection loses nothing.
  A pairing link is made only when a client asks for one. The same call later serves a second
  device.
- Every VM has the display name "Cloud". The name stays fixed when the hostname changes, and the
  app shows it on the thread's row.
- A machine with the Boat key creates a one-time pairing code on the VM through Boat's exec, with
  the public address as the code's base URL. The client checks the environment id and redeems the
  code without asking the user. T3 Code's desktop app pairs with an SSH host in the same way.
- Boat is the directory. Any machine with the key lists the user's VMs from Boat and creates a
  code for a client that is connected to it. A second device learns of a VM through one of those
  machines.
- With no such machine reachable, a paired client can still create a code for another device on
  the VM itself. T3 Code has this today.
- A VM is not listed as a machine. The client shows cloud threads and keeps their VMs out of the
  machine list, where one entry per thread would bury the user's own machines. The client remembers
  it from the pairing, so a VM that sleeps stays hidden after a reload. A client that pairs through the
  user's machine knows it from there. One that got a code from the VM itself goes by a capability that
  the VM announces. No new thread, load balancing or settings change for all machines picks a VM either.
- A VM's project belongs to the user's project it was started from, which has the same id, in every
  grouping mode. A VM whose project is gone from the user's machines keeps a group of its own, so
  its thread stays reachable.
- The Usage page leaves out the tokens that threads used on VMs, because it adds up machines.
- Every client connected to the machine that started a VM pairs with it by itself once it is ready,
  also when an agent or another client started it. Pairing wakes a VM, so a client pairs only with
  one that is awake, or a new device would start every VM the user has. It asks once a minute while
  the app is visible. A VM that sleeps when a client first sees it still has its thread there, from
  the list of sends that the user's machine keeps, and later from its copy. Changing that thread, for
  example with Archive or Rename, pairs and wakes the VM. `useOrchestrationCommand` waits for the VM for
  all of them. Settle and Snooze only need the pairing, because the client keeps those until later.
- An agent that starts a cloud thread gets the thread, never the pairing code. A pairing code
  gives its holder a terminal on the VM.
- Only an agent with full access can start a cloud thread, also when an administrator allows less
  on the user's machine. The thread runs under the VM's own settings, which no limit from that
  machine reaches.
- Such a thread reaches the VM the way a user's does, see [Sending a thread](#sending-a-thread).
- T3 gets 3 minutes to answer on a VM and 15 minutes to clone the project. A start that takes
  longer fails and can be repeated on the same VM. When T3 stays silent, the user's machine hosts
  the port once after 15 seconds and starts the service once after 40 seconds. That start does
  nothing to a service that runs. A silent server can be busy or cut off, and a restart would end
  its turns. Only a VM whose project failed gets a restart, because it has no turns.
- A VM keeps the repository and the branch of its first start, and its labels name them. A start
  that names others fails and says so. For an agent's thread the branch and the project are part of
  the environment id, so a corrected branch gets a new VM.
- A VM can change its own labels and writes its pairing link itself. Two VMs with one environment
  id therefore fail, and T3 takes only the code from the link and puts the VM's address from Boat in
  front of it.
- Whoever asks for a pairing link needs every permission of a standard client, because the link gives
  them all on the VM.
- What a VM says about a failed start is cut at 500 characters. An agent that started the thread gets it
  marked as data, because it runs on the user's machine and the VM may not be trustworthy.
- A pairing code from exec lasts 1 minute instead of 5. Boat keeps what a command printed for 24
  hours, so an unused code can be read there while it lasts. A client redeems its code at once.
- A start sets Boat's auto-stop to 1 hour. It ends a VM whose T3 never comes up. After that the VM
  looks after its own stop.

Two other routes were rejected. Working through the user's own server over a peer link stops
everything when that machine is off, and that relay only reads today. A credential planted in
the fork request passes a secret through Boat and does not help a second device.

## The official phone app

The fork ships no phone app. Upstream's app works with a home server of the fork, and only the server
can adapt to it.

- The app shows the home machine and its threads. It has no list of cloud threads.
- A link to a cloud thread opens read-only through the home machine, without waking the VM. The home
  machine answers from its copy. For that, `peerLinks.names` gives every thread VM the name "Cloud". The
  app opens such a link only when that list has the machine. A thread that runs and has no copy yet shows
  only after "Connect to interact".
- "Connect to interact" wakes the VM and pairs the phone with it. The home machine answers
  `peerLinks.pairClient` with the pairing that `boat.pairThreadVm` gives, for the same permissions. The
  VM then shows as "Cloud" with the cloud icon, and its thread can be answered. After the VM has slept,
  the same link and button wake it again. The app cannot wake it from its own thread list. When the wake
  fails, the app opens its form for adding a machine by hand, which does not help here.
- Cloud threads send no notifications to the phone, because VMs do not use T3 Connect.
- Deleting a cloud thread on the phone deletes it on the VM only. The VM stays in Boat until the thread
  is deleted in the fork's app.
- The app's Update button asks for upstream's version. The home machine refuses, and the app hides the
  button for that version until the server restarts.

The names list also feeds the app's `@` menu. Typing `@cl` there offers one "Cloud" machine per VM, which
the server cannot prevent without losing the links. An agent that gets such a mention finds no link to
that machine and cannot work there. The machine pickers, handoff and the agents' tools read
`peerLinks.list`, which has no VMs. The names carry a mark, by which the fork's own app leaves them out.

## Getting code onto a VM

Decided:

- Every new thread clones its repository from GitHub. Whatever GitHub does not have travels
  separately. A project has to be on GitHub to run in the cloud.

Proposed:

- The clone starts as soon as the VM boots, before the user sends. It is a full clone. Fetching
  file contents on demand saved 0.7 seconds on a large monorepo, which does not pay for a change
  to T3's clone code.
- The clone happens in a folder of its own in T3's state folder, and one rename moves it into place
  with the right branch checked out. The project's folder therefore exists only for a finished
  checkout, and T3 never clones over it or changes it.
- The VM clones the repository that the checkout has as `origin`. In a checkout of a fork that is
  the fork, where the user can push. T3 itself shows such a project under the repository it came
  from.
- A request names a branch on GitHub or nothing, which means the default branch. A thread starts
  from the branch the project has checked out, and a tag or a commit leaves it without one.
- A failed clone is tried 3 more times within about 15 seconds, also when GitHub refuses the VM.
  Boat writes the VM's GitHub sign-in about a second after it starts T3, so the first try of a
  private repository can come too early.
- The clone goes to `projects/<repository>` in T3's own folder, where T3 puts the projects it
  creates.
- The clone does not wait for Boat's `host` command when that fails. T3 keeps trying to host the
  port, and the record says whether it did, so the user's machine can do it through exec instead.
- T3 runs `host` through a login shell. The command needs `ASCII_API_URL`, which Boat sets in
  `~/.bashrc` and not for services. Hosting through Boat's API instead would take one more
  permission on the user's key.
- The app gets the VM once the clone is done. T3 refuses a thread during a clone, and one started
  on a half-finished checkout would work on the wrong files.
- A cloud thread uses T3's normal worktree. That names the branch, runs the project's setup
  script and feeds the pull request flow without new code. The setup therefore starts with the
  send. Measure that delay before running setup earlier.
- A Git bundle carries what GitHub does not have: unpushed commits, uncommitted changes and
  untracked files, up to 50 MB. "Local work" below has the details.
- Ignored files such as `.env` do not travel, as in a new worktree on the user's own machine.
  Their values belong in Boat's environment variables.

A template per project and one template holding every project were both rejected. They store
gigabytes that GitHub and the package registry already hold. The download is cheap: a large
monorepo with 1,077 packages went from nothing to installed dependencies in about 25 seconds on
a `small` VM.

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
  also when the key is a reference to a secret store and only the secret behind it changed. It also ends
  once another machine became the source, even if the label names this one again by the time this one
  looks. A random value for each agreement, in a second label and in the file, tells those apart. The
  file then keeps the reason, so the page can say why it is off. Removing the key ends the agreement
  too, without a reason to show, so the same key later does not turn the sharing on again. That takes a
  change that someone saves in T3, because a broken `settings.json` looks like a missing key as well.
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
  leaves every VM the next time it wakes. A server that somebody added on the VM stays.
- What travels is a list of folders in the agents' homes and of keys. Whatever else is there stays
  behind, also a kind of file that a later version of an agent adds. A skill is a folder with anything
  in it, so in a skill everything goes except what looks private. That is a guess from names and text, and no
  promise. Holding back a harmless file is cheap, and a leaked secret is not.
- An agent's own config file never travels. Neither do its sign-ins, history, sessions, memories and
  the variables in its config.
- From Claude's `settings.json` a few plain settings go into a new file, such as the language and the
  attribution of commits. That file is like every other one, so a file that a VM has already wins.
- Its `deny` and `ask` rules count in every permission mode, and cloud threads run with full access.
  Without them, a rule such as "never push" would be gone there and nobody would notice. So they do not go
  into that file, which an installer or the agent itself can replace. The hand-over writes them to
  `claude-rules.json` in T3's folder, and T3 on the VM passes them to each session of Claude. Every
  wake compares that file. A Claude that somebody starts in a terminal there has no such rules.
- The rules go through the SDK's `settings`, not its `managedSettings`. Claude drops the latter without a
  word if the user's organization has settings of its own. An organization that allows only its own rules
  switches the user's off in both cases, as it does at home. The rules are in the command line of Claude,
  which Boat's process records can have for up to 7 days.
- Changed rules start Claude again at the next turn, like changed skills. If Claude still has background work
  then, the message fails and asks the user to wait or to press Stop. The SDK's `applyFlagSettings` can
  change the rules of a running process, but not in every case. With Claude 2.1.322 it never lifted a rule
  that the process had started with. With `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set it changed nothing,
  and the call still succeeded.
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

- In skills and in the other folders, every file and folder whose name starts with a dot stays behind,
  also below a link. That covers `.claude`, `.mcp.json`, `.aws` and the ones that nobody thought of. So
  do files and folders with the usual names of secrets, databases, logs, `.jsonl`, histories, cookies
  and a copy of an agent's home folder. Code and Markdown can have a word such as `token` in their name.
- Those rules count for what a link leads to as well, because the name of a link can hide it. Inside a
  skill or a linked folder they count for every part of the target below that folder. Outside of them
  only the last part counts, or a skill in `~/.dotfiles` would never travel, and any part with the name
  of a secret.
- People keep their agents' files in a dotfiles folder and link them one by one. So T3 looks where the
  links in an agent's home lead, and what is not the user's own there is the agent's at the other end too.
- A scan of the content holds back a file with something like a key, a token or a password, a database
  and exported cookies. It cannot know every kind, such as a password in a sentence. For each skill the
  report names some of its files and says where a link leads, so that the user can spot what does not belong.
- A skill whose `SKILL.md` stays behind does so as a whole. One that loses another file travels, and the
  report counts what is missing.
- A link in a skill is followed only within that skill and to other skills. In the other folders a link
  can lead anywhere except to a folder that holds the home folder, and below it only links that stay
  inside count. A link to a folder with more than 300 files stays behind, without the user's other files.
- What cannot be read at home, such as a dead link, stays on the VM as it is. Only what is gone at home
  goes away on the VM.
- Codex's `rules` stay behind. Codex writes each command into them that the user allows, with any
  password in it.
- The files are the global instructions with the files they import, rules, skills, subagents, commands,
  output styles and workflows of Claude Code, and the instructions, skills, subagents and prompts of
  Codex. A subagent travels with the keys that T3 knows, because its file can hold MCP
  servers and hooks. The front matter of a skill travels as it is, with any hooks in it.
- An import outside Claude's folder travels to the same place under the VM's home folder if it is a text
  file. Other files that the instructions only mention stay behind.
- Absolute paths of the source's home folder become those of the VM. On Windows that covers both
  separators and the `/c/Users` of Git Bash.
- A skill that somebody else put on the VM stays whole. Boat has one of its own, and half a skill from
  each side would be worse than either. A folder without a `SKILL.md` is what a deleted skill left behind.
- If the source and the VM both changed a file, the source wins. If only the VM did, the VM keeps it. A
  deletion on the VM counts as a change.
- A file that was on the VM before is never T3's, also when the source has the same one.
- T3's own settings go over the connection that delivers the thread: the MCP servers with their secrets,
  disabled skills and servers, the names of custom models, the instruction texts and the project's
  override. An MCP server that is a command goes with its command, arguments and variables. Nothing of
  the agents' own settings goes except the custom models: no program path, home folder, variable or key. The VM
  gets the servers that count for the thread's project as its own. MCP servers at a local or private
  address stay behind. A sign-in to an MCP server through the browser does not travel either.
- A wake brings those settings through a session, with the same calls as a delivery. Writing them
  through exec's standard input was rejected. T3 on the VM runs by then and writes the same settings
  file, and it keeps the secrets of MCP servers in a store of its own, so a script would have to repeat
  how it does both. The session costs a sign-in, so T3 first asks a small list on the VM through exec
  whether anything differs.
- That list has the names of the MCP servers that T3 brought, each with a checksum of the version that
  arrived. As long as the source does not change a server, an edit on the VM stays. Once the source
  changes or removes it, or sharing ends, T3 replaces or removes it, edited or not. Otherwise an old
  secret could stay on a VM for good. A server that was on the VM before one of that name came from the
  source is never touched.
- T3 writes a name into the list before the settings change, so a change that was cut short is repeated
  and leaves no server without an owner. The price is a rare case. If a new server did not arrive and
  somebody adds one of the same name on that VM before the next wake, T3 takes it for its own. To
  tell the two apart it would have to compare what they look like.
- One lock for each VM covers every change of it, of the files and of the settings, by a delivery and by
  a wake. Whoever has the lock asks for the source only then. So the last change that runs follows
  the user's last decision, and an older one cannot overwrite it.
- The list on the VM decides only what T3 replaces or removes there. An agent on the VM can change it, so
  it never decides what the source sends. That is also why nobody believes the VM about its project, whose MCP servers can have secrets. The fork request has a variable whose name stands for the
  project, and Boat lists the names of variables, which a VM cannot change. A VM from before that
  variable gets the files when it wakes, and no settings, which the thread says. A delivery asks for the
  same proof before it signs in, because the VM could also claim the id of a thread that has no VM yet.
  Taking back needs no such proof.
- Apart from MCP servers, the settings of the source replace what somebody changed on the VM, once
  they differ from the last ones that arrived.
- A hand-over that fails does not stop the thread, because an agent without the user's files is more
  useful than none. The cloud state has a list `agentFilesProblems` with those VMs, the thread says it,
  and the next wake tries again. What could not be taken back is a case of its own with a stronger note,
  because the user relies on it. The list is in memory. After a restart of the server, the thread says
  nothing until the next wake that fails.
- Only the source changes a VM when it wakes, or any machine if there is no source. A client therefore
  wakes a VM through the source if that is connected. Otherwise it takes any machine with the key, and
  nothing changes on that wake.
- An agreement that cannot be read, or a Boat key whose store is locked, is not a withdrawal. VMs stay as
  they are until the answer is clear, and the page still shows the machine as the source. The same goes
  for a Boat that gives no answer. The thread then says that something is missing or still there, going by
  the last clear answer. Somebody who never shared anything sees nothing.
- Without a template there is no label. The source is then unclear while this machine has an agreement,
  and nobody once that is gone, so the user can still end the sharing.
- The template's label and the agreement are read and changed under one lock. An answer of Boat from
  before the user turned sharing on would otherwise end the new agreement.
- A VM that is awake keeps what it has until it sleeps and wakes. Nothing runs on a timer for this.
- The list on the VM is written before the files and again after them. The version of the set goes in
  last, so a hand-over that was cut short is repeated. Until then the list keeps the last finished
  checksum of a file apart from the pending one, or a repeat could not tell whose change is newer.
- Boat swaps the file system of `/home` about 15 seconds after a VM starts. T3 trusts Boat's promise
  that whatever was written before stays, and has no second look. The eighth to tenth round agree with
  it: T3's identity, the clone and a take-back were done before the swap and still true afterwards. If the swap
  lost the files, it would lose T3's list with them, and the next wake would hand over everything.
- A command line and its output hold no name of a file, because Boat keeps both. Everything goes through
  standard input.
- A development server takes files only from the folder in `T3_BOAT_AGENT_HOME`. Without that it hands
  over nothing, T3's settings included. It is one if it runs from a checkout or has a Vite server, as the
  desktop app in development does.
- The template gets a copy later, through the same script, for threads that another machine starts. It
  needs no label with a hash, because the script on the VM says what it has.
- Setup commands install the user's tools on the template. They are part of the machine's settings, one
  command per line. T3 runs them at each setup, after its own installation and before it stops the VM,
  as the user that agents run as. They never run on the user's machine. Threads that exist keep what they
  have.
- A command runs in an interactive login shell, because that is how T3 on a VM reads the `PATH` that
  agents get. Installers add their folder to `~/.bashrc` or `~/.profile`, and the first of the two does
  nothing in any other shell. Only the `PATH` gets through this way. Other variables belong in the Boat
  environment. Each command has a shell of its own, so a `cd` does not reach the next one.
- T3 stops at the first command that fails, and then deletes the new VM and keeps the template from
  before. A typo so never takes cloud threads away. The page shows the command and its last lines. One
  command gets 4 minutes, because Boat answers only at its end and Node's fetch gives up after 5.
  All of them together get 20 minutes. They are the ones from the click on "Set up", not what the user
  types while the VM starts.
- The commands run as the user that T3 runs as, so they can break it. A line in `~/.profile` can end every
  login shell, and then the commands after it end at once with a code that looks like success. A
  command therefore counts only once its shell said that it ran. After the last one, T3 checks that such
  a shell still works and has Boat's variables, that T3 and its service are there, and that T3 has no
  identity, which every fork would share.
- A new template also needs a stop that Boat completed without force. After a forced one, the disk is
  from before the setup. If Boat does not say who the source of the agent files is, the setup fails
  too, because a guess could end the sharing.
- The template has a label with a checksum of the commands and the machine that ran them, so the page can
  say that they changed since. A machine without commands says nothing about a template that another
  one built. If that one sets up again, the tools are gone, because the commands are in the
  settings of one machine. That is open until several machines share the setup in milestone 6.
- Setup commands are no place for a secret. Boat keeps the output of a command for 24 hours, and also the
  command line of each process that wrote something. T3 sends the user's command through standard
  input, which Boat does not keep, but a program that the command starts can still show up there with its
  arguments. Everybody with access to the Boat account can read that. The commands are also plain text
  in T3's settings.
- Saving the commands needs the permission to run agents as well as the one to change settings, like a
  project's scripts. They run next to the user's sign-ins on every later VM.
- The text and the output of a command that failed go only to clients that may change settings, and never
  to an agent. An installer can print a variable of the Boat environment that no command names. All others
  see the exit code.
- Environment variables go into Boat's environment, which puts them on every VM. T3 never copies
  a variable from the user's machine by itself, because it cannot tell which ones are secrets.
- The check of the tools is an ordinary cloud thread. A button on the Cloud page opens a draft with the
  message in it, and an agent on a fresh VM tries what each skill, subagent and MCP server needs and names
  the setup command for what is missing. T3 does not read the answer. The user sees the cost before it
  starts, can check Claude and Codex each with its own files, and can go on asking in the thread.
- That draft starts no VM before the user sends it, because its text is not theirs. It takes no local
  work along, and stays in Cloud when the user picks another project that can run there. On their own
  machine the answer would say nothing about a VM.
- T3 never starts the check by itself, also not after a setup, because it uses the user's plan.
- The message sends the agent to `t3_mcp_servers_read` for the MCP servers, which hides their secrets, and
  away from configuration files. Asked to print only the names in such a file, Codex once printed all of
  it, token included, and the output of a command stays in the thread. On a VM, the secret of a server
  from home is only in T3's secret store.

## Sending a thread

Proposed:

- The VM starts while the user types, so the prompt is written after the fork request has left. The
  user's machine keeps the message and hands it to the VM once the VM is ready. The app can close as
  soon as that machine has accepted the send. The machine has to stay on until the VM has the
  message, or it goes on when it next starts.
- The user's machine is an ordinary client of the VM. It uploads the attachments and launches the
  thread with the calls that the app uses. Only uncommitted changes need code on the VM. A peer link was
  rejected because it is a lasting connection with full access, and this takes one short visit.
  `t3 thread start` through exec was rejected because it takes no attachments, no modes and no ids
  to recognise a repeat by.
- It gets in with a session that it creates through exec, with the right to read and run threads
  and nothing else. If the VM's settings may have to change, it also gets the right to do that. The session
  stays in memory and is revoked after the delivery. If the machine dies in between, the session ends
  by itself, 5 minutes after it was made plus time for the uploads. Boat keeps what a command printed
  for 24 hours, so the short life matters.
- A pending send is a folder with a manifest and copies of the attachments, not a table. A migration
  number of this fork would collide with upstream's next one. The folder gets its final name in one
  rename, so a crash leaves a whole send or none. The manifest has a version, and local work that
  GitHub lacks can become another file next to the attachments.
- The ids of the thread, the command and the message are fixed when the send is accepted. A new
  thread carries its first message from its creation, so a VM that has the thread has the message.
  Every delivery asks for that first. This is what keeps a repeat from sending twice, also when the
  machine died right after the launch left. A command that the VM refused gets a new id, because the
  VM repeats its refusal for the old one.
- The same send again joins the first. Another message for the same thread or the same VM is
  refused. A delivered send leaves its manifest without the message for 30 days, so a client that
  repeats a call late does not start a second VM.
- The manifest records that the launch is about to leave. From then on the machine only wakes that VM
  and never starts another, and "Try again" cannot move the send to a new one. Before that it can,
  for a VM that is broken or deleted.
- A VM or a Boat that does not answer gets repeated tries for 10 minutes. Then the send fails and
  waits for "Try again" or for the user to take the message back. The 10 minutes start at the first
  failure, because a start alone can take longer. Every other failure shows at once.
- A delivery does not repair a VM that Boat reports as broken when the VM may have the thread. A
  repair goes back to Boat's last snapshot and can lose the thread's work. The user's "Try again"
  does repair it.
- The machine checks the model, its options and the mode against what the VM lists, because the VM
  accepts any model and swaps a mode that it lacks. A thread never runs with a model that the user
  did not pick. A second account of an agent has no instance on the VM, so the thread uses the VM's
  instance of the same agent.
- An agent that the VM has, but that reports an error or no sign-in there, fails the send with that
  reason and a link to the sign-ins in Boat. The machine first makes the VM look at that agent again
  for 20 seconds, because Boat writes the sign-ins a moment after T3 starts. "Try again" takes a new VM.
  "Edit message" keeps the VM, because it can have another agent that works. Boat says that it writes the ChatGPT sign-in at each start of a VM, and nothing about a VM that runs,
  which can therefore keep the old one.
- The link to a pull request goes to the VM after the launch, as a command with an id of its own. A
  repeated delivery sends it again and the VM takes it once. A VM that refuses it does not fail the send.
- A send without local work needs a base branch on GitHub. One that was pushed after the VM's clone is
  fetched at the delivery.
- Until the VM has the thread, the user's machine lists the send under the thread's final id. A sent
  one stays in the list, without its text, until Boat no longer has its VM. It shows the thread to a
  client that has not paired with the VM, also while the VM sleeps. The list keeps the newest 100 for
  at most 30 days. A send that disappears without having been sent was taken back.
- Taking back a send whose launch may have left asks the VM first. If the VM cannot be asked, the
  user gets the message back anyway, and the thread may still turn up on that VM. The ids of that
  thread and VM are then refused for 30 days. An edited message under the same ids would find the old
  thread there and pass for delivered.
- A message that was taken back stays on the machine for a day, so a lost answer does not lose the
  message. Its attachments come back as new uploads, because the first ones last only a day.
- `boat.subscribe` sends everything at once. A reason or a state that only a newer server knows
  therefore reads as a general one, and does not take the whole list from an older app.
- The app opens the thread's final address as soon as the user's machine has accepted the send. On
  every client the thread comes from the list of sends until the VM's own list has it. The client
  puts such a thread and its VM into the lists that all of the app reads, so no page has a second
  way to show a thread.
- A `sent` thread that the VM's live list lacks can be one that the list does not have yet, or one
  that the user has archived, settled or deleted. The client asks the VM once and remembers the
  answer, also after a reload. An unknown answer shows the thread.
- Until the VM lists the thread, a second message stays in the composer and cannot be sent. The
  machine keeps one message for each thread. A queue would be a second one next to the queue that
  the VM has.
- Taking a message back opens a new draft with a new thread id, on the same VM if that VM works and
  cannot have the message. The text comes first and what the user typed meanwhile below it. "Try
  again" takes a new VM only when the old one is broken and cannot have the message.
- The client saves that the user wants a message back before it asks the machine, and goes on with it
  after a reload. The machine can need minutes for its answer. The request names the thread, because the
  VM can wait for the edited message of another client by then.
- Every client watches the list of sends for a thread that moves to a new VM or that another client
  took back. It moves what was typed there to the new VM, or to a draft in the project.
- Pressing send marks the draft with what it holds. A reload before the answer brings the text back,
  and a draft that still holds only that is dropped once its thread exists, or it would be sent twice.
  The mark keeps the first version while the machine lists it or cannot be asked. A later version that
  the machine refuses therefore moves to the thread's composer.
- The machine lists the VMs of the messages that it packs, and a draft for such a VM says so and offers
  to cancel. The list is only in memory. Until the machine has saved the message, the draft still has all
  of it, so a crash loses nothing. A repeat of the cancelled call is refused too, because a client sends
  one after its connection drops. The rejected way was to save the message before the packing. A refused
  or interrupted packing would then need a state of its own on every client.
- A send that fails notifies through the same code and settings as a turn that failed, in each web or
  desktop client that watched it wait. A phone gets nothing, because its notifications come from the
  machine that has the thread, and no machine has it yet.
- The app sends to Cloud only through a machine that can keep the message. An older server gets the
  hint to update instead of a second way to send.
- A cloud draft stays on the user's machine, so writing, attaching and picking another machine work
  as before. It always starts in a new worktree. Its base is the branch the user picked, or the
  repository's default branch. A branch that the user picks after the VM started becomes the base
  on the same VM.
- The start while the user types is a head start and shows no failure. The send repeats the start and
  says what went wrong.
- A VM signs in to Claude and Codex only. Picking Cloud with another agent chosen switches the draft
  to the user's Claude or Codex model at once, where the user sees it, and the other agents cannot
  be picked. If the VM lacks the exact model, the send fails and says so. A message never goes to a
  model that the user did not see.
- A message with a pasted key does not go to a VM. The key is saved on the machine it was pasted on.

### Local work

Proposed:

- A send takes the unpushed commits of its base branch along, and the uncommitted and untracked files
  if the user wants that. They are saved when the machine accepts the send, because the user goes on
  working in that checkout.
- The changes are those of the checkout that has the base branch checked out. If no checkout has it,
  only the commits go, because the changes in the project's folder belong to another branch.
- The thread then starts from the local branch, also when T3 is set to start new worktrees from
  GitHub's version of it. Without anything local, that setting counts as before.
- The bundle is made in a repository of its own in the send's folder, which reads the checkout's
  objects. The user's checkout gets no ref, no object and no changed index, also when the machine dies
  in the middle. T3's thread move could not be used for this. It always takes the uncommitted changes,
  packs only the branch that is checked out, writes temporary refs into the checkout and refuses
  changed files in Git LFS.
- The bundle may have 50 MB, which counts Git's compressed form, because a VM takes no larger upload.
  Git writes the user's files into the temporary repository without compression and uses its fastest
  level for the bundle. For 60 MB of random data that took 4.5 seconds instead of 7.4. Without any
  compression it would be 2.4, but 45 MB of text would count and upload as 45 MB instead of 8.
- On the VM, one command through the session that already exists fetches the bundle and sets the base
  branch, so the diff and the pull request compare with the branch the user works on. T3 then makes its
  normal worktree and puts the uncommitted changes into it before the setup script runs. A launch into
  an existing worktree was rejected, because T3 does not wait for the setup script there and does not
  check out submodules.
- The uncommitted changes stay on the VM under a ref named after the thread. A repeated delivery and a
  setup that starts again both find them. All of them arrive unstaged.
- "GitHub has it" means what the checkout knew at its last fetch, so a send does not wait for the
  network. If a branch was deleted on GitHub since, the VM asks GitHub for the single commit. Only the
  remote that is the project's repository on GitHub counts, whatever its name is.
- Ignored files, the contents of changed Git LFS files, changed submodules and repositories inside the
  project stay behind, and the send names them. It also names the first untracked files, because an
  `.env.local` that Git does not ignore goes along.
- The VM's branches outlive a message that was taken back. The next message to that VM first sets the
  branches that all earlier ones brought back to GitHub's version, whatever threads they were for. The
  machine remembers those branches for 30 days. If GitHub has no such branch and the
  message starts from it, the send is refused, because T3 would start from the default branch.
- A VM whose T3 is older than this feature takes unpushed commits, but not uncommitted changes. Such a
  send is refused, because the thread would start without them and nobody would notice.
- During a merge that is not committed or a rebase with unresolved conflicts, only the commits can go.
  The files could arrive with conflict markers, and Git on the VM would know nothing about the merge. The
  next commit there would lose its second parent. The send says that the
  user wanted them, so a message that is taken back asks for them again.
- In the app, everything goes along unless the user switches it off. Unpushed commits have a switch only
  if GitHub has the base, because the thread then can start from GitHub's version. Without the commits
  the uncommitted changes stay as well, because they were made on top of them. The picker's option
  to start from the remote is hidden for a cloud draft, because it would contradict this.
- The choices last as long as the draft, also while it is meant for another machine in between. A new
  thread starts with everything again, also when T3 reuses an empty draft for it. If the user picks a
  base that GitHub lacks, its commits go along again, and the composer says so.
- A draft in "Current checkout" goes to Cloud with the branch that is checked out as its base, not with
  the default branch, because the user's changes are there. A draft in "New worktree" keeps the default
  branch as on the user's machine. The composer then says that changes on the other branch stay.
- A refusal names GitHub's branch as well, because the read before it can have failed. A checkout that
  fetches no branches, such as a bare clone, cannot tell what GitHub has. Its refusal names the base
  itself, so the message can go without local work, and the VM finds out whether GitHub has the branch.
- The composer's numbers are from the last time the user came to the window, the draft or the base. A
  return within 10 seconds does not read again. What travels is what the checkout has when the machine
  takes the message. A send waits up to 2 seconds for a read that runs, and reads again after
  conflicts, because nothing tells the app that a merge is resolved.
- Until the first read answers, after a failed one and for a client that may not see files, everything
  goes along that was not switched off, and the composer says so.
- With a machine that takes local work, a draft's VM always starts with the default branch, so the user
  can change the base while it starts.
- An agent's `t3_cloud_thread_start` takes local work only when it asks for it. An agent often runs in
  a checkout with half-finished work, and it can say which part it means. By default it takes the
  branch of its own thread.

## Sleep and wake

A VM is in one of three states.

| State   | Meaning                                                                                        | VM                            |
| ------- | ---------------------------------------------------------------------------------------------- | ----------------------------- |
| Working | A thread on the VM shows as Working in T3.                                                     | Stays awake, with no cap.     |
| Waiting | Nothing runs, but a watched PR, a near timer or a question for the user will restart a thread. | Stays awake for up to 1 hour. |
| Idle    | Nothing is pending.                                                                            | Stops after 10 minutes.       |

Decided:

- An idle VM stops 10 minutes after its last run.
- A waiting VM stays awake for up to 1 hour. An hour is longer than a slow CI run and costs
  $0.018 on a `small` VM.
- A scheduled task or the end of a usage limit keeps a VM awake only when it is due within 15 minutes of
  the last use. With an hour, a task of every hour would keep its VM on all month, which is 720 hours. Now
  the VM sleeps between the runs, which is about 160 hours and 24 starts a day. The price is that one of
  the user's machines must be on for each run. The VM publishes the time in any case. A wake for a run
  that T3 skips as too late costs 10 minutes.

Every path that starts a VM:

| What happens                                                            | Starts                                                                                   |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Typing, pasting or adding a file in a new cloud draft, or picking Cloud | 1 for each draft, also after a reload                                                    |
| Send, "Try again" or `t3_cloud_thread_start`                            | 1 if none runs. Retries for 10 minutes use the same VM                                   |
| An unfinished send after a restart of the server                        | 0 or 1, on the same VM                                                                   |
| "Set up Cloud"                                                          | 1                                                                                        |
| Opening a thread that has nothing saved to read                         | 1 for each time it is opened, and only while the page is visible                         |
| Typing, sending, answering, archiving, renaming, pinning or "Wake"      | 1 if it sleeps. After a wake that failed, typing starts nothing, and the others still do |
| Taking back a message that may have arrived                             | 1 if it sleeps                                                                           |
| A due timer                                                             | 1 for all machines together, then with growing waits. 6 a minute                         |
| A message or an answer whose connection was lost                        | 2 at most, then it waits for "Try again"                                                 |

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
| The setup of a template takes too long                                                                    | 45 minutes. A setup that fails deletes its VM                                                                                     |

Open terminals, dev servers and an open app do not keep a VM awake.

Proposed:

- Working covers a turn in progress with its tools and subagents, a working child thread, and a
  command that the agent told T3 it is waiting for. A dev server left running, an open terminal
  and a connected app do not count.
- A turn that waits for the user's answer is Waiting, and so is a message queued behind it. A
  question that the agent asks while it works on leaves the thread Working.
- A message in the queue of a thread that runs nothing is Waiting. T3 starts such a message within
  seconds, unless a usage limit or the thread's access mode blocks it, and that can last for hours.
- A project's setup script counts as Working until it ends, also after the agent has started. A setup
  script that starts a dev server and never ends therefore keeps the VM awake until the 24-hour
  limit. T3 cannot tell it from a slow install.
- A timer that Claude set for its own turn counts as Working, as T3 shows it. It lives in Claude's
  process, so a cold wake would lose it. Claude's cron jobs count as Waiting, because one can stay
  for days, and a cold wake loses them. That is also why they count however far away they are.
- A task whose thread is archived or deleted neither keeps the VM awake nor wakes it. T3 refuses its runs
  and leaves the task on, so its times would wake the VM for nothing.
- A working VM with no output for 24 hours is stopped, so a hung command cannot keep it awake
  forever. Output is what T3 records for a thread. The live text of a long command is not recorded,
  so a command that only prints for 24 hours counts as silent.
- Idle and Waiting share one clock, which starts at the last work, the last activity of a user or
  the last wake. The 15 minutes of a near timer count from that moment too, so the answer does not change
  while the VM waits. A VM stays up for 1 minute after a timer that it saw. The time of a usage limit is
  gone once the limit ends, and its thread starts up to 5 seconds later. A stop in between would leave the
  VM asleep without a time to wake. A user who answers in the last minute therefore gets the full time again, and so
  does a user whose visit woke the VM.
- A user counts as active for about 2 minutes after typing, clicking or scrolling in an app that has
  a thread or a draft of this VM open. T3's clients already report that. Without it, a long message
  would be cut off in the middle. An app that is only open does not count, or a forgotten tab would
  keep the VM awake. An upload to the VM counts as use while it runs. The mobile apps cannot tell the two apart, so there a thread that is open in the
  foreground counts.
- The clocks are kept in a file next to the id of the boot. A restart of the server continues them,
  and a cold wake starts them over. A server notices a warm wake because Boat says that the stop is
  over, or because the wall clock jumped while it slept. A busy VM can also hang for that long, so after
  a jump the server compares Boat's time for the auto-stop with the one that it set itself. Every resume
  sets that time again, so another one means a wake, and the same one means a hang. If Boat gives no
  answer for 2 minutes, the jump counts as a wake. Boat's `stop` field cannot tell, because it names only
  stops that somebody asked for.
- The VM stops itself through Boat's HTTP API with the key Boat puts on it. `boat stop self` does
  the same, but the command line cannot change labels, and one way to reach Boat is enough.
- The server keeps Boat's auto-stop 1 hour ahead and moves it every 10 minutes, so 5 failed calls
  in a row do no harm and a trial's limit of 2 hours is not reached. Once a stop is due, the server
  leaves the auto-stop alone. It then ends a VM that cannot stop itself, and a VM whose server is
  dead.
- Just before the stop, the server holds new commands from clients and looks once more. The hold
  lasts until Boat reports how the stop ended, at most 10 minutes. Boat allows 1 minute for the
  pre-stop file and says that it retries a failed save for 5. Its storage failed once, and stops
  then stayed open for more than 7 minutes. A command that it holds is not confirmed, so the client
  sends it again after a cold wake. Work from a timer, a watched PR or an agent's tool call is not
  held. If it starts in the last second, the stop freezes it, and after a cold wake it is recovered
  as after a restart of the server. Boat has no way to take back a stop from inside the VM.
- `~/.boat/pre-stop` only runs `sync`. A commit is in SQLite's log file by then, SQLite reads that
  log when it next opens the database, and an exact stop saves both files from the same moment. A
  checkpoint there would need a second program that writes to the database of a running server. The
  file must not stop the T3 service, because a warm wake continues the frozen process and nothing
  would start the service again.
- Claude and Codex run on a VM through small wrappers in the template that load Boat's variables
  first. Each agent session then uses the current sign-in and the variables the user set in Boat.
  Boat writes new sign-ins at every wake, and a server that read them once at its start would keep
  the old ones after a warm wake.
- A sleeping VM does not answer, so a client asks a machine with the key, and that machine asks
  Boat. One list of all thread VMs answers for every VM, and calls within 3 seconds share it. When
  Boat cannot be asked, the call fails, so nobody takes that for a sleeping VM.
- Opening a thread wakes its VM only if there is nothing to read without it. The app shows the messages
  it has saved or the copy on the user's machine, and typing wakes the VM. Before there were copies,
  opening a thread always woke its VM. A user who only looks through finished threads would start one VM
  after the other.
- A picture that a reload puts back into the composer uploads once the VM is awake, and does not wake it.
- The app wakes a VM only for something the user did: opening a thread that it cannot show, typing
  in the composer, sending, answering, or the Wake button. An open tab, a reconnect or a timer would
  start the VM again after every idle stop. A new draft starts its VM for the same input, and not
  because it holds text. An old draft would otherwise start one each time somebody looks at it.
- A VM in `failed` wakes only from the Wake button, after the thread has said what that can lose. A
  message to it goes back to the composer.
- A request that finds the VM already on still calls the wake, because Boat also counts a VM as on
  while it boots. The thread says "Waking" until the client is connected, for up to 30 seconds after
  the wake.
- A VM's answer on what this client may do needs a connection. On a fresh page the app lets the user
  write to a sleeping VM unless it has refused before, and the server decides after the wake.
- The app asks 1 second after a VM's connection is gone, once for all of them, and then less and
  less often, down to once a minute. It asks only while the app is visible or the user waits for a
  VM, and never while all VMs are connected. It does not try to connect to a VM that rests.
- A stopping VM holds a message without an answer, so the app waits up to 12 minutes for it instead
  of 1. When the connection ends, the app wakes the VM and sends the message again with the same
  command id. Answers and approvals do the same, but a cold wake ends an approval. The app does that
  twice for each message. If the VM falls asleep again without an answer, the thread says so and the
  message waits for "Try again", because a VM that never answers would cost start after start. A message that
  was never sent goes back to the composer when the wake fails. One that may have arrived waits for
  the user to try again. Its draft stays saved until the VM confirms, so a reload keeps the text.
- A VM that no reachable machine finds in Boat's list counts as gone, until another of the user's
  machines connects and is asked too. This assumes that all of the user's machines use one Boat
  account.
- In the sidebar, "Asleep" stands in for Working and the connection states only. A thread that needs
  the user, failed or finished says so while its VM sleeps.
- Any machine with the key wakes the VM through Boat, and the client then reconnects on the same
  address. Opening a pairing link and repeating a start wake the VM in the same way.
- A wake sends no length for the auto-stop. Boat then counts the length it has stored, which is the
  hour that the VM asked for, from the moment of the wake. A deadline that has passed plays no part.
- A wake that comes during a stop asks Boat at once. Boat gives the machine back in the middle of a
  stop if it can. If it refuses, the machine asks again until the stop is over, for up to 8 minutes.
- Boat's state `error` means that it lost contact with a VM or could not start it. A resume then goes
  back to the last snapshot and loses what was written since. Only a user who asks for it gets that
  wake. No timer resumes such a VM, and opening its thread must not either. The machine that wakes a VM
  decides on that with the state it finds then, because a VM can fail after the list said that it sleeps.
- Boat can also stop a VM by force, without saving what came after its last snapshot. The app says that
  on the thread once for each such stop, because nobody else would notice what is missing. Boat's docs
  name stops that fall back to an older snapshot without saying whether they count as forced. So a stop
  also counts when it ended more than 1 minute after the snapshot. On 9 real VMs that was at most 60
  milliseconds. The user's machine remembers the newest such stop, because the next one hides it on Boat.
  A machine that was off from before the forced stop until after the next one misses it.
- A disk that goes back to before the thread's first snapshot has no thread. The send at home proves
  that there was one, so its row stays and says that the machine lost it. Only a VM that is connected
  can tell. It keeps a row for a deleted thread, so it knows that one from a lost one. Each client
  remembers the answer until the VM has the thread again. For a deleted thread, the client also has the
  user's machines drop the message and the copy, because they were not there for the delete. Each
  machine keeps a copy with work that GitHub lacks, because nobody asked the user about losing that.
  A VM with an older T3 Code cannot tell, and then the row goes. The page still shows what that client
  had saved. The user's machine keeps no text of a message that was sent, so another client shows none.
- Every server with the key looks for due timers once in 5 minutes with one list, and again at the
  exact time of the next one it saw. T3 skips a run at a fixed time that comes over 10 minutes late,
  so a look must not be rarer. For the same reason a server looks again after 1 minute when Boat or
  the wake failed, or while a VM stops. Boat ignores a second resume, so several machines do no harm.
  A server wakes 6 VMs a minute at most. Boat allows 12 starts a minute for the account, and a user must
  still be able to start a thread when many timers are due.
- A label can be old, because only a VM that stops itself writes a new one. Boat says when a VM
  stopped. If that is over 10 minutes after the timer was due, the VM was awake and handled it, and
  nobody wakes it for that label. A VM that ends sooner keeps a label that counts. Then the wait
  before the next wake for the same time doubles, and so it does for a VM that does not wake.
- Before it sleeps, a waiting VM publishes what it waits for as labels in Boat, `t3.waiting-for` and
  `t3.wake-at`. A machine wakes it when a timer is due. A VM that something else stopped can carry
  the labels of an earlier sleep, so a wake that finds nothing due has to be harmless. Waking for a PR event comes later, because that machine has to poll GitHub.
- A VM sets its labels with the key Boat puts on it. Setting labels replaces all of them, so T3
  always sends the full set. Boat allows 20 labels, 256 bytes per value and 63 characters per key.
- A pending approval does not survive a cold wake, because the agent's process that asked is gone.
  The approval card goes away, the turn counts as cancelled, and the thread says "Cancelled because
  the server restarted before the provider work completed." The turn does not continue by itself. A
  new message continues the conversation, and the agent asks again. This is how T3 treats any server
  restart, and it stays.
- A client tells that a thread waits on a question by its count of pending requests, not by its
  status. After a cold wake T3 marks the run as cancelled and keeps the question. The answer then
  starts a new run that continues with the conversation.
- A caller retries when the server answers 503 or the command line reports no running server. A
  fork or a cold wake needs about 20 seconds before T3 answers.
- A client can lose its pairing, because a stop that goes wrong loses what the VM wrote last. When the VM
  refuses the sign-in, the client pairs again through the machine that started it, once, and the messages
  that wait stay. If that does not help, the next wake by the user tries again. A session that someone
  revoked is not renewed. Pairing wakes a VM that is off, so the client pairs only when Boat says that
  the VM is on. If no machine could pair, the client tries again once one connects.
- The client reconnects as soon as it knows the VM is ready. Left alone, the app waits longer
  between tries the longer a machine is away, and it reconnected 4.5 minutes after a VM was ready.
- A cloud machine gets a fixed display name, because its hostname changes on a cold wake.
- The template turns on Boat's exact stop with `/etc/boat-exact-stop`. A plain stop saves only
  files whose size or time changed, and Boat's docs name SQLite as a database that this can
  corrupt. The file is on the disk, so every fork has it.

A thread that sets a new timer after every run never reaches the cap. It stays awake while it
loops.

## Manager

Decided:

- A manager is optional. Setup asks whether the user has an always-on machine, wants one from
  Boat, or neither.
- A manager from Boat is the smallest VM, always on, for about $13 a month. It is a separate VM
  from the template. A fork copies the whole disk and starts its services, so a thread VM forked
  from the manager would boot with the Boat key, the manager's T3 identity and its collected
  threads. A stopped template costs nothing, so sharing the VM would save nothing.

Proposed:

- The manager stores nothing that exists only there. Boat holds the VM list and the labels, so
  any machine with the key can do the manager's jobs. Two machines doing the same job do no harm,
  because Boat's fork takes an idempotency key.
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
- Without a VM the thread can only be read, deleted or marked as unread. In place of the composer the
  page offers a new thread in the same project.
- Moving a whole thread to one of the user's machines is an extra that runs in the background for
  users with an always-on machine. It is not the default.
- There is no guarantee for work on a VM when none of the user's machines is online for 14 days.
  An encrypted backup in the user's GitHub repository was considered and dropped.

Proposed:

- The manifest says that nothing ran after the copy. The VM takes that back when its stop fails, when
  it wakes and when its server starts. It also looks at its threads once more right before it asks Boat
  to stop, and again and again until Boat freezes it. An event between the last look and the freeze can
  be missing from a copy that counts as current. That is usually 2 seconds, up to 6.5 when Boat answers
  slowly, and 21 when Boat takes 19 to accept the stop. If the manifest cannot be changed, as on a full
  disk, the VM deletes it.
- Boat must report the stop as completed and not forced, and the snapshot must be no older than the
  request for that stop. Both times come from Boat's clock. The copy must also be from before the end of
  the stop and at most 15 minutes older, which finds a VM that something else stopped later. Without a
  stop for this end, or without an answer about it, the copy counts as unknown and still comes. So does
  a copy from a VM whose clock is ahead.
- The checksum of the conversation is the id of the copy, so a VM cannot give two conversations one id.
- A server without an answer from Boat cannot know whether a VM woke. It sends clients the time of
  Boat's last list, and none after a restart until the next list.
- Writing the copy takes at most 20 seconds of the stop. After 15 seconds it adds no more history, and
  the manifest says that earlier turns are missing. If it fails, the VM stops all the same and the
  manifest says why. An older copy on the disk stays and counts as older. A failed try leaves no file,
  because Boat cannot save a disk that is 95% full.
- A copy has all turns of the VM's first thread, up to 64 MB. The output of tools, diffs, attachments
  and child threads stay on the VM, and reading one of those says that. Other threads that the user
  started on the VM are not in it either. Each copy lists what it lacks.
- A VM can write anything into its copy, so the user's server reads all of it before it replaces an
  older one. It refuses a line above 8 MB before it parses it, because parsing blocks the server. The
  file has no table of ids, unlike what a socket sends, because 0.1 MB with such a table became 400 MB
  for a client. A copy that the server cannot show counts as unknown, and the older one stays.
- If the server cannot read its own file of a copy, the row says so and the next look brings the file
  again, as long as Boat has the disk. Without the disk it tries its own file again, because a read can
  fail once. The server checks only the size at its start, not the content.
- A record that a newer version of T3 Code wrote stays as it is until the user deletes that thread.
- A VM can also claim the id of any environment. A server collects nothing for its own id and nothing
  for an id that two VMs claim. If it has a link to the id, the link goes first, unless Boat says that
  the VM sleeps. A copy answers only while the link reaches nobody and leads to the address that Boat
  gives for that VM. Otherwise the
  list leaves the copy out too. The label with the environment id proves nothing, because a VM can
  change its own labels. So the list of VMs has only those whose variable holds the id. The server asks
  again before each newer copy goes to an open page.
- While the VM is on and its link does not answer yet, the page stays on the copy. The server tries the
  link every 10 seconds, and the page goes on with the VM once it answers.
- The server looks when Boat's list arrives, which is at its start and every 5 minutes, and at once
  when a client opens such a thread. It takes 3 at a time, first those whose disk Boat may delete
  within 4 days, then the newest. A restart does not repeat a look. A disk without a readable copy is
  looked at again after a day, because Boat's answer can have been a passing one.
- After a failure a client that opens the thread waits up to 5 minutes for the next try, or for as long
  as Boat asks. Without a client the pause grows to 6 hours.
- Without `snapshot.read` it asks once and then again after an hour or with another key. The Cloud page
  gets the missing action, and the key does not count as broken.
- Each machine with the key keeps its own copies. They do not know of each other. The app deletes a
  thread on every machine it is connected to. It also remembers the thread, because a machine that was
  away still lists it later. Other devices do not know that, so the app says when a machine could not
  delete its copy. Deleting a thread that shares its VM with others leaves the VM in the client's list.
- With copies on several machines the newest counts. The page stays with the machine it reads from as
  long as that one is connected and has no older copy than the others, because a change reloads it.
- An archived thread keeps a row with its date in the client's list of the VM, from the copy. The lists
  leave such rows out, and "Unarchive" shows it at once by taking the date away.
- The time of Boat's last list changes at least every 5 minutes. The server sends it without the list, so that
  nothing in the sidebar renders again for it.
- While a VM is away, the client itself remembers what the user has read there. The VM keeps the last
  visit of its threads otherwise, and telling it would wake it. The client starts with the visit that the
  VM or the copy knew, and tells the VM once it is connected again.
- A client says that a thread may have gone on when the machine's last answer from Boat is over 15
  minutes old, which is 3 looks. For a VM that Boat no longer lists it says only that.
- A VM that Boat no longer lists was deleted, or the key belongs to another account now. T3 cannot
  tell which, so it only says that the VM was not found.
- A delete of the thread ends a download of that VM's copy.
- T3 can replace an expired VM from that copy.

### Deleting a thread

Decided:

- The thread that a VM was made for owns the VM. Deleting it deletes the whole VM without a wake, also
  other threads on it. Deleting one of those is an ordinary delete on the VM.
- T3 never deletes a sandbox that could be something else. When it is not sure, the VM stays in the
  user's Boat account and the thread still goes from T3.
- A key with the actions that T3 asks for can delete only the sandboxes it created. A VM that another key
  started stays too, and T3 says so.
- Boat's delete comes first. If it fails, nothing has changed and the user can try again.
- Before that the app says what exists only on the VM. For a VM that sleeps, the copy has it. One that
  runs is asked, for at most 10 seconds. If neither can tell, the app says that. The same when the VM can
  have run since the copy, or can have the message although nobody confirmed it.
- A thread counts as deleted without its VM only when no machine of the user can still have the VM in its
  Boat account. One that is off or has no key can. The user can then delete the thread in T3 only.

Proposed:

- Each VM starts with a variable whose name is a hash of its environment id. Boat lists the names, and the
  key on a VM cannot change them, unlike the VM's labels. A copy that the user makes by hand has that
  variable too, but not the labels. So T3 deletes the one sandbox that has the variable, the role of a
  thread and this environment's label. When a sandbox has only the variable, or two have all of it, T3
  is not sure.
- A VM from before that variable goes only if it has T3's request variable and the role of a thread, and
  no other sandbox claims its environment id.
- A delete ends a start, a delivery or a wake that is under way on that server. It waits for a fork that
  Boat is just making, and then deletes that VM. If Boat's answer to the fork gets lost, the server
  deletes the VM once Boat's list has it, for at least 30 days.
- A crash of the server between Boat's answer and the note that follows can start a thread again that was
  not sent yet. That is one unwanted run in a very short window, and the user can delete it again.
- An app from before this deletes a thread through the server without saying that its VM goes. The server
  then keeps the VM and its other threads.
- After that no server of the user's shows, wakes or changes the VM, also when Boat still has it. Each
  one needs a call for that, because they do not know of each other. One that was off at the time shows
  its copy until the user deletes the thread again.
- "Try again" on a new VM leaves a VM that never got the message. It has an environment id of its own, so
  it does not make the new one uncertain. The send remembers it, and the server deletes it once the
  message is sent, taken back or deleted. Until then it stays, because the new VM can fail as well.
- The server says which thread owns a VM, and the app asks it before the question. It is the thread of the
  copy, or else of the send. If the server has neither, it is the oldest thread that the client saw there.
- When a server still takes a thread for the owner that somebody deleted on the VM, the VM stays after the
  user deletes the others, because a stopped VM costs nothing and Boat drops its disk after 14 days.
- The thread leaves every list of this client as soon as the user confirms, because Boat's answer can take
  a minute. It comes back with the reason when no machine could delete the VM. Without a key that Boat
  takes, the user can delete the thread in T3 only.
- The app always asks when something would be lost, also when the user turned the question off or
  deletes several threads at once. For work that is at home, the question offers the branch.
- With several machines the app first asks each one whether its Boat account has the VM, because a delete
  makes the server forget the thread also when it finds no VM. Then it asks those that have it, one after
  the other, because a key may only delete what it made. If none may and another machine could not be
  asked, that one can have the right key, so the thread stays.
- "Try again" looks again for what would be lost, and asks again when that has changed or is uncertain.
- Threads of a VM that is gone go one by one, because the client can still show the others.
- A draft starts its VM when the user begins to type, so dropping the draft deletes that VM, once the user can
  no longer undo it. The same goes for a draft that moves to another machine. The client saves which
  VMs have to go, because the machine can be away. It leaves out a VM that any thread, message or other
  draft uses.
- After a take-back the old VM goes only when the message cannot be there. Otherwise the agent may be at
  work on it.
- What T3 keeps about cloud threads on the user's disk ends as follows:
  - The copy and the work with it end when the user deletes the thread, and never on their own.
  - The note about a deleted thread ends after 30 days, once Boat's list no longer has the VM. One list
    without it proves nothing, because the key can belong to another account for a while.
  - The message of a send and its attachments end when the VM has the thread, a day after the user took
    the message back, or with the thread. What is left recognises a repeated call for 30 days.
  - A send that failed waits for the user. One that this version cannot read goes after 30 days, because
    no client can show it.
  - A link to the VM ends with the thread.
  - The user's consent to share agent files is one small file for the machine. It is not about a thread.

### Work that GitHub lacks

Proposed:

- The VM packs it at its stop as a Git bundle next to the conversation, and only once that is safe on
  the disk. A large checkout can fill the disk or take all the time, and then costs only itself. The
  commits that no branch on GitHub has keep their form. Uncommitted and new files become one more commit
  on top, because a branch is the only thing that Git can hand over without touching the user's files.
- "GitHub has it" means at the VM's last fetch. Somebody can have deleted that branch since, and a
  fetch at every stop would cost time just when the VM must stop.
- Nothing changes in the VM's checkout, and none of its hooks or filters run. A file that a filter
  converts stays on the VM, because its raw content could be a secret that git-crypt was to hide.
  Ignored files never travel, so an `.env` stays there. The summary names them, and the app shows that
  quietly, because almost every VM has some.
- Only the checkout of the VM's thread travels. Other branches, stashes, submodules, changes in other
  worktrees and staged versions of files that changed again stay there, and the summary names them. It
  does not know of repositories that the agent cloned elsewhere on the VM.
- A file that stays is in the branch as GitHub has it, also when the agent had staged it.
- The bundle may have 50 MB, like local work on its way out, and an uncommitted file 25 MB. Packing may
  take 15 seconds. Beyond that the work stays on the VM, and the summary says so. The conversation comes
  home in any case.
- "None" and "could not be read" are different answers, because only the first one means that nothing is
  lost with the VM. A process on the VM that writes files during the stop can still add something after
  the read.
- The user's server takes the bundle by itself, whatever its size, because it has the disk of a stopped
  VM for 14 days only. An older version stays until a newer one arrived whole.
- When GitHub has all of the checkout, an older version goes, unless the summary names something else
  than ignored files. The agent can have switched branches or worktrees, or a file can have grown too
  large to travel, and the version at home can be that work.
  New work on the second branch still takes the place of the older version, and the first branch is then
  only on the VM. The summary names it.
- The user asks for a branch, and it gets a name of its own, `t3code/cloud/` and the thread's title. T3
  never moves a branch, also not one it made, because the user can have it checked out. The same work
  gives the same branch again, also after the user added commits to it. The first entry of the branch's
  log says what it was made of. Any other work gets another branch, also work that an earlier branch
  contains, because that one has more than the work.
- Newer work is never replaced by older, so a VM that goes back to an older disk changes nothing here.
  T3 calls work the newest only when Boat answered during the call.
- The bundle comes from a VM, so Git reads it next to the checkout first. T3 accepts one ref with a fixed
  name, checks the objects as strictly as a Git server checks a push, and refuses more than 1 GB or
  200,000 objects after unpacking. The same limits hold for the files that a checkout would add. Only
  then do the commits go into the user's repository, so a refusal leaves nothing there. T3 never checks
  them out.
- A checkout that lacks the commit below the work gets it from GitHub, without a ref. The VM names that
  commit, and GitHub also gives commits of anybody's fork, so it goes the same way as the bundle. T3
  measures from what the checkout knows of GitHub's own branches. A checkout that is too far behind for
  that must fetch first, and the answer says so.
- The app says it in one line under the last message, and says nothing when GitHub has everything or
  the VM's T3 Code is too old to tell. The line hides while the VM is connected, because the numbers are
  from its last stop.
- The button makes the branch in the project that the thread was sent from. With other checkouts of the
  same repository on connected machines, the user can pick one. The panel names the project and its
  machine. It shows the repository too, because
  the VM names it, and says that nobody checked the work.
- After that the line names the branch, on the client that made it, until newer work arrives. T3 does not
  look whether the user pushed or deleted it, so the panel can always make it again.
- When the VM's own branch has nothing new, but work of an earlier one is at home, the panel offers that.
  It cannot tell whether this is what it lists as left on the VM, so its text claims neither.
- When only the VM has the work, the line offers to wake it instead. A failed VM can lose work on a wake,
  so there the notice above the message box offers the restart. When the VM is gone, the line says what
  was only there.

## Not in the first version

- Phone and web without a machine that is on. They reach cloud threads through a machine or a
  manager.
- Notifications while every machine is off.
- VMs that start more VMs.
- A hosted wake service. It would hold a grant that can only resume VMs, and it is the one place
  where a paid feature could fit later.
- A "Sign in with Boat" button.

## Upstream

Any sandbox that sleeps needs two small changes in T3 Code, and both are planned as PRs to
upstream. A machine can be asleep. Upstream says a stopped machine "is reconnecting" and
then that it "did not answer", with a "Retry now" button, while the thread's working timer keeps
counting. A machine can say how to wake it, and T3 does that before it sends a message. This fork
has both in `packages/client-runtime/src/connection/machineSleep.ts`, without Boat in them.

Upstream closes feature PRs from outside its team unless a maintainer asks for one, so a PR for
either change needs a yes in a discussion first. That discussion is drafted and not posted.

## Open design points

- How the key travels between the user's machines.

## Evidence

### Measured

Measured on 2026-12-25 with `small` Boat VMs and stock T3 Code 0.1.17.

| Step                                              | Time            |
| ------------------------------------------------- | --------------- |
| New empty VM is ready                             | 3 s             |
| T3 install and service setup                      | 6 s             |
| Fork of the stopped template is ready             | 11 to 14 s      |
| Fork answers as a T3 server                       | 22 s            |
| Wake within 10 minutes of the stop                | 3 s             |
| Wake 13 minutes after the stop                    | 24 s            |
| Fork request with the task inside returns         | 0.4 s           |
| That thread starts, then finishes, with no client | 28 s, then 33 s |

- The T3 server uses about 400 MB. The whole VM uses 1.2 GB of 3.9 GB.
- A VM can stop itself, which took 11 seconds, and can extend its own deadline. The key inside a
  VM cannot start or fork VMs.
- A VM keeps its address and token across a stop and a wake. Its hostname changes on a cold wake.
- A sleeping VM does not answer at all. A request to it hangs.
- Codex works through the T3 service unchanged. Boat writes a fresh sign-in file at each VM start,
  so VMs cannot log each other out.
- Claude fails through the T3 service unchanged. Boat puts the token in a file that only shells
  load, and T3's server reads only `PATH` from the login shell. A small wrapper that passes Boat's
  variables to the service fixes it.
- Two VMs ran Claude and Codex at the same time, 8 threads, and all completed.
- T3's thread move works from VM to VM and from a VM to a desktop T3 Code one version newer,
  including an uncommitted file, and the agent continued on the destination. The move needs a
  click on a confirmation card in a client, and the source server connects to the destination.
- T3 rejects an environment link through a proxy that rewrites the address.

A second round on the same day covered labels, a limited key, a cold start of a project and a
question pending across a sleep.

| Step                                       | Time   |
| ------------------------------------------ | ------ |
| Clone that fetches file contents on demand | 6.2 s  |
| Full clone of the same repository          | 6.9 s  |
| Node and pnpm install                      | 6.2 s  |
| Cold `pnpm install` of 1,077 packages      | 12.9 s |
| Wake 60 seconds after the stop             | 2.6 s  |
| Wake 13 minutes after the stop             | 11.6 s |
| T3 answers after that cold wake            | 19 s   |

- A VM set labels on itself with the key Boat put on it, and the labels stayed readable from
  outside after the VM stopped. The same key was refused on another sandbox.
- A key limited to one environment listed, forked, labelled, stopped, resumed and deleted VMs in
  that environment. It was refused on a sandbox in the default environment, and it could not
  delete a sandbox it had not created.
- A fork whose call has variables gets only those. A fork without any gets all of its source, and
  T3 always passes some. A fork never gets the labels of its source. The list shows the names of a new
  sandbox at once, also while it is provisioning, and `[]` for one without variables.
- Boat answers a delete with an operation in the state `pending`. The VM was gone from the list 4
  seconds later.
- A VM in a new environment had no Claude sign-in, no Codex sign-in, no GitHub token and no Boat
  key. All four appeared once the environment's "safe for third parties" setting was off and the
  fork named the environment.
- The checkout used 154 MB and `node_modules` 1.5 GB.
- After the warm wake the VM had the same boot and the same Claude process. The question was
  still pending, and the answer continued the same run.
- After the cold wake T3 showed the run as cancelled with the question still pending. An answer
  sent with `t3 thread send` started a second run that finished the task with facts from the
  first prompt.

A third round used the T3 web app in a browser, on a VM in an environment other than the default.

- A Claude thread ran to completion there, the same as in the default environment.
- While the VM slept, the app kept the question card open and showed the banners quoted under
  [Upstream](#upstream). A request to the VM's address hung for 5 minutes.
- After a cold wake the app reconnected without a click, but only 4.5 minutes after the VM was
  ready. Its tries were 70, 132, 221 and about 300 seconds apart. "Retry now" reconnected in 1.5
  seconds after a short stop.
- The question card was still open after the cold wake, under a notice that the run was cancelled
  because the server restarted. One click on an option answered it, and the agent finished the
  task with facts from the first prompt.
- The machine's name in the app changed after the cold wake. The environment id stayed the same.
- On one fork the T3 service stopped once with a configuration error 9 seconds after its start
  and came back 6 seconds later. The cause is unknown. In that gap `t3 project add` reported
  success although no server was running.

A fourth round on 2026-12-26 used stock T3 Code 0.1.18 on a VM and the web app of a dev server on
another machine. It took 3 minutes of VM time.

- The app paired with the VM on Boat's public address, without Boat's token. The VM lists the
  session as `dpop-access-token`, so it is bound to a device key. The VM's thread appeared in the
  app over the WebSocket.
- Boat's proxy passes `Host` on unchanged and sets `X-Forwarded-Proto: https`. T3 needs no setting
  for its public address.
- A thread with Claude Haiku finished 3 seconds after `t3 thread start`, on a server started from
  a shell that had Boat's variables.
- Boat keeps its variables in `/run/ascii-secrets/env.sh`. `~/.bashrc` loads it before its check
  for an interactive shell, and `~/.profile` loads `~/.bashrc`.
- The key with nine actions and no environment limit read the account's limits and listed every
  sandbox. Boat refused it the environments. The next round used it to create, fork, stop, resume
  and delete VMs and to run commands on them.
- Boat's GitHub sign-in on the VM could read public repositories. It saw no private one, because
  the user chooses in Boat which repositories it may use.
- A `small` VM uses the trial's compute at half rate. 3 minutes counted as 88 seconds.

A fifth round on 2026-12-26 looked at how a VM boots. It used the key with nine actions and took
about 5 minutes of VM time.

| Step                                  | Time       |
| ------------------------------------- | ---------- |
| Fork request returns                  | 0.4 s      |
| Fork of a stopped template is ready   | 12 s       |
| Stop of a VM with exact stops on      | 12 to 20 s |
| Warm wake 5 seconds after the stop    | 1.5 s      |
| Cold wake, forced with `freshMachine` | 12 s       |

- On a fork and on a cold wake, Boat wrote its variables, the fork request's included, 1 second
  before the user's services started. About 1 second after that it wrote them again, together with
  the sign-in files of Codex and `gh`.
- A warm wake kept the processes and wrote the variables again. A program that reads them from the
  file gets the current sign-ins, and a program that copied them at its start does not.
- The fork request's variables were there again after the cold wake.
- A second fork request with the same idempotency key returned the same VM. Once that VM was deleted, the
  same key made a new one. The server that deleted a VM therefore refuses to start its environment id again.
- A port that the VM hosted with `--public` kept its address across both wakes, although the
  hostname changed. It answered as soon as the VM was ready.
- `/etc/boat-exact-stop` carried over to the fork.
- A systemd unit whose `ExecCondition` fails is skipped. It counts as inactive and not as failed,
  also with `Restart=always`.
- `freshMachine` on a resume forces a cold wake, so a test does not have to wait 10 minutes.
- A delete needs the header `X-Ascii-Confirm-Delete` with the sandbox's id.

A sixth round on 2026-12-26 used no VM. The setup script ran on a Linux machine in a sandbox with
its own home folder and its own systemd user session, with the files of release
`0.1.18-boat.1.rc.1`.

- The script took about 10 seconds with the archive already downloaded, and a second run on the same
  home folder passed too.
- `t3 service install` started the service, systemd skipped it with the result `exec-condition`, and
  the state folder held no `environment-id`.
- Two copies of that home folder, whose variables came 1 second after the services started, ran T3
  under the environment ids of their requests. A copy without `T3_BOAT_VM` skipped the service after
  20 seconds.
- The condition reads Boat's variables from their file and the server reads them through a login
  shell. Without Boat's lines in `~/.profile` and `~/.bashrc`, the service starts and T3 exits with
  the reason.
- With the condition taken out, the script refused the template because T3 had run on it.

A seventh round on 2026-12-26 set up a template from T3 Code's Cloud page on Boat, with release
`0.1.18-boat.1.rc.1`, and forked it 3 times.

- The template was ready 93 seconds after the click. The VM took 3 seconds to start, the script 27
  and the stop that saves the disk 64. A second click during the setup started no second VM.
- `sudo` asked for no password, and `claude` and `codex` started through T3's wrappers.
- 2 forks with a request ran T3 under the environment ids of their requests, each with the display
  name "Cloud". A small public repository was cloned 17 seconds after the service started.
- A thread on Haiku ran to its end on a fork in its own worktree. Nobody had signed in on the VM.
- `host` failed when the T3 service ran it, because `ASCII_API_URL` was missing. It worked in a
  login shell and through Boat's exec, and both forks then answered on their public addresses.
- That address is the VM's own address with `-3773` added to its first label.
- Boat's API refused to host a port with the user's key, because the key lacks that permission.
- With the sign-in that Boat puts on a VM, a fork could read its own sandbox and move its auto-stop.
- A fork without a request skipped the service with the result `exec-condition` and had no
  `environment-id`.

An eighth round on 2026-12-27 ran the whole flow from the web app on Boat 3 times, with release
`0.1.18-boat.1.rc.2`, a small public repository and Haiku. It used 14 minutes of `small` VM time.

- "Set up again" on the Cloud page replaced the template in 47 seconds. The old one was deleted only
  after the new one was ready.
- The VM starts at the first letter of the message. With the send 6 seconds later, the message went
  out 22 seconds after the send, and the agent had committed its change after 56.
- The service had been skipped on each fork, and exec started it. T3 answered 5 seconds later, and
  the clone was done after 10.
- In the first run the message stayed in the composer. The app did not know yet what it may do on
  the VM, and T3's composer then drops a send without a word. The fake answers too fast to show it.
- A thread VM has no Git name and address, so the agent commits as itself.
- Boat serves `/home` through a file system of its own while it restores a disk, and swaps in the
  real one about 15 seconds after the start. T3 logs once that its ownership lock was replaced. That
  is a false alarm. Boat keeps SQLite's database files on the first file system for programs that
  have them open and for new ones alike, so 2 programs see the same database.

A ninth round on 2026-12-27 checked sleep and wake from the web app, with release
`0.1.18-boat.1.rc.3` on the VMs and Haiku. The VMs stopped after 1 minute of Idle and 2 of Waiting. It
used about 35 minutes of `small` VM time on 2 VMs.

| Step                                       | Time       |
| ------------------------------------------ | ---------- |
| Stop, without the slow ones below          | 10 to 13 s |
| Warm wake by opening the thread, connected | 7 s        |
| Cold wake by opening the thread, connected | 30 to 34 s |
| Open the thread while the VM stops, usable | 5 s        |
| Scheduled task due, then its run finished  | 29 s       |

- A warm wake kept the boot id and the T3 process. A cold wake 12 minutes after the stop had a new
  boot id, and T3 started by itself. The auto-stop was 1 hour ahead after both.
- A question stayed open across a cold wake under "Cancelled because the server restarted before the
  provider work completed." An answer given after the wake started a run that knew the conversation.
- A pending approval was gone after a cold wake, with the same notice. A click on "Approve" during the
  wake did nothing, and only that notice told the user. "Try that command again." brought the approval
  back.
- A message typed and sent during a warm wake arrived once.
- A VM slept with a task scheduled for 02:03:00. The user's server woke it at 02:03:02, after 16
  minutes of sleep, and the task ran once.
- A wake during a stop got the same machine back, twice. Boat then reports the stop as `superseded`,
  and T3 on the VM noticed the wake.
- Boat's storage answered 503 for about 10 minutes. One stop was still `pending` after 7 minutes, when
  a wake ended it, and the next one was done after 5.5. A later stop took 2 minutes for no visible
  reason. Nothing was lost.
- An agent's `t3_cloud_thread_start` kept quotes, backticks, backslashes, umlauts and line breaks. This
  was the first version of the tool, which used `t3 thread start`.
- After a warm wake the connection dropped once for 5 seconds.

A tenth round on 2026-12-27 checked sending and the hand-over of agent files, with release
`0.1.18-boat.1.rc.4`, a small public repository, Haiku and one run on Codex. It used about 10 minutes of
`small` VM time on a template and 4 VMs.

| Step                                                        | Time          |
| ----------------------------------------------------------- | ------------- |
| Set up the template, of which 31 s save the disk            | 59 s          |
| Send, with the user's server off for 23 s, until it arrived | 41 s          |
| Send to a VM that slept, on a fresh machine                 | 27 s          |
| Pack 45 MB of local work, before the send returns           | 7 s           |
| Boot, clone, upload and apply that work, until it arrived   | 43 s          |
| The upload and the apply alone                              | 17 s          |
| Warm wake, then new agent files, then new T3 settings       | 9 s, 2 s, 5 s |
| Wake on a fresh machine                                     | 28 s          |

- The app was closed 5 seconds after a send with a picture, and the user's server was stopped right
  after. When that server came back, it handed over the agent files and delivered the message once. The
  agent saw the picture and followed an instruction that the user's `CLAUDE.md` only imports.
- No session named "T3 Code send" was left on any VM.
- A VM started from a named branch had that branch checked out. Codex named the code word from the user's
  `AGENTS.md` and found the user's skill.
- A branch whose last commit GitHub has only in a pull request arrived with its local commit, a changed
  file and 2 new files. Checksums of the large one matched. GitHub gives such a commit by its id.
- `git lfs` is not on a VM. A pointer file in the local work arrived as it was, and the checkout worked.
- With a changed instruction, a new secret and a removed MCP server at home, a wake brought all 3. A
  server that was added on the VM stayed.
- After the user turned sharing off, a wake on a fresh machine took back the files, the servers and their
  secrets. That wake was begun through Boat, as another machine would. The added server stayed. The empty
  folder of an imported file stayed too, which T3 has removed since.
- What T3 took back before Boat swapped `/home` was still gone after the swap.
- Boat's command history had no name of a skill or a server, no text of the user's files and no secret.
  Boat's docs call it account data. A key needs its own permission to read it.
- The uptime of a VM starts before the VM is asked for. It was at 112 seconds 11 seconds after a fork.
- An agent's `t3_cloud_thread_start` kept quotes, backticks, `$HOME`, `\n`, umlauts and a line break.

Measured on 2026-12-27 with Boat's snapshot calls:

- The list of a snapshot's files came in 3.5 seconds for a disk with 300,000 files and in 7 seconds for
  one with 1.2 million. Boat cuts that list at 600,000 entries, so T3 asks for its files by their path
  and never for the list. The error `inventory_too_large` did not appear.
- A stop took between 11 and 80 seconds. A sandbox is `archived` only after its last save, and its
  newest snapshot can be asked for right after that.
- A fork without variables of its own has the names of all variables of its source.
- A key with `sandbox.delete-own` cannot delete what an earlier key of the same account made. After
  another key, the old template and VMs therefore stay until the user deletes them in Boat.
- A key without `snapshot.read` gets 403 with the code `api_key_action_forbidden`.
- `GET /sandboxes/{id}/stops/{stopId}` works with `sandbox.read`. It has the time of the request, which
  is null in the same stop of `GET /sandboxes/{id}`. One stop took 24 seconds from the request to the
  end.
- A stopped sandbox has no `url`. T3 remembers the one it had while it ran, and otherwise makes it from
  `subdomain`, which Boat's docs call stable. Every stopped sandbox in the account still had it.

### From Boat's docs, not tested

- `GET /sandboxes/{id}/snapshots/latest` names the newest finished snapshot, and
  `GET /snapshots/{id}/files?path=` returns one file of it, with the path relative to the home folder.
  Neither contacts the sandbox or costs anything. A file that Boat cannot give gets 409 with
  `legacy_snapshot`, `snapshot_not_indexed`, `base_image_file`, `inventory_too_large` or `is_symlink`.

- A sandbox keeps the version of its Boat environment for life. A fork gets the version of its
  source, or the current one when it names the environment.
- `include=variables` on the sandbox list adds the names of the variables that each sandbox was
  created or forked with. An update of a sandbox takes no variables. The owner of the account can
  replace them with `boat resume ID -e`, and a VM's own key cannot.
- `access` on a sandbox is `owner` for the person who created it, and `use` or `view` for a
  teammate's sandbox.
- A sandbox has the address `https://<name>.on.boat.dev`, and a hosted port
  `https://<name>-<port>.on.boat.dev`.
- A command takes up to 5 MB on standard input. Boat keeps that and the command's variables out of
  its command history. It keeps the output for 24 hours.
- A resume without `ttlSeconds` keeps the stored length and sets the deadline to that long from the
  resume. Checked on a real VM: `archiveAfter` is null while the VM sleeps and has the new time after.
- If Boat cannot take the machine back during a stop, a resume gets `409` with the code
  `sandbox_stopping`.
- A create, a fork and a resume each count as a start. A resume that takes back the kept machine does
  not. A trial has 75 starts a day.
- An idempotency key counts for 24 hours. The same key with another request is refused.
- A fork request takes up to 100 variables and 64 KB in total, plus an idempotency key. It takes
  no file and no setup script. A fork can pick a VM size, and a resume can change it.
- Boat has no idle timer, no scheduled resume and no wake on request.
- A stopped disk is kept for at least 14 days. Boat's cleanup job does not delete anything yet.
- A stop kills programs without a signal. Before it saves the disk, it runs `~/.boat/pre-stop` for
  up to 60 seconds, also when the auto-stop ends the VM.
- On the free trial, an auto-stop lies at most 2 hours ahead and only 2 sandboxes run at once.
- A port on loopback can be hosted with a relay that Boat runs on the VM. A fork does not keep
  the relay.
- A resume within 10 minutes of a stop usually returns the same machine with its processes alive,
  and does not count as a start.
- The $20 plan includes $20 of VM time, 100 running sandboxes and 200 starts a day. `small` costs
  $0.018 an hour and `default` $0.036.
- A fork is ready in seconds whatever the disk size, because Boat loads file contents in the
  background. A fork of a running VM uses a background snapshot that can miss the last minute of
  writes.
- Boat refreshes the Claude token before every VM start.
- A hosted port is protected by default. The link carries a token that Boat turns into a cookie.
  With the cookie, Boat refuses a write or a WebSocket whose `Origin` is another site.

### From T3 Code's source, not tested

Read on 2026-12-26 in T3 Code's main branch.

- `t3 auth pairing create --base-url <url> --json` creates a pairing code for a given public
  address and does not need a running server. `t3 pair` picks the machine's first network address
  instead, which is why it printed a private one.
- A pairing code works once and lasts 5 minutes by default. A session that is bound to a device
  key renews itself and ends after 30 days without use.
- The server takes its environment id from a file in its state folder and creates the file on
  first start only if it is missing. The display name comes from a setting, then from
  `T3CODE_ENVIRONMENT_LABEL`, then from the hostname. `T3CODE_ENVIRONMENT_MACHINE_KIND=cloud`
  marks the machine as a cloud machine.
- A client adds a machine in code through one registration call. Asking the user first happens
  only in the interface.
- A server cannot tell a connected client to add another machine. Saved machines sync between
  devices only through T3 Connect.
- A paired client can ask the server it is paired with for a pairing code for another device.
- The client can reconnect at once in code. It already does this while a server updates.
- The server checks a device-bound session against the address of the request. It accepts a
  forwarded protocol and no forwarded host.

### Not tested yet

- Reading a file from a real snapshot. The key at hand lacked `snapshot.read`, so the copies of
  finished threads ran against the fake Boat only.
- How long the copy of a long thread takes on a `small` VM.
- A stop that Boat cannot finish within 10 minutes. The VM's server then takes new work, and Boat may
  still freeze it.
- Why the T3 service restarted once right after a fork.
- A wake within 10 minutes that lands on a different machine. Boat says it usually returns the
  same one, so T3 has to handle the cold case every time.
- The lifetime of the Claude token. The server should read it when each agent session starts, not
  once when the service starts.
