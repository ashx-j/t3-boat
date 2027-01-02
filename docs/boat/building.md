# Building in this fork

This fork adds cloud threads on Boat to T3 Code. [design.md](design.md) says what gets built and
why. [plan.md](plan.md) lists the steps in order while the build is running. This page holds the
rules for working here. Where it disagrees with [AGENTS.md](../../AGENTS.md), this page wins.

## Branches

- `main` is upstream's main plus this fork's merged work. It changes in two ways: a merge from
  upstream, and a merge of the build branch that the maintainer asked for.
- `cloud-threads` is the build branch. Every step of the plan is a pull request against it.
- Open pull requests in this repository only. In a fork, `gh pr create` targets upstream unless
  told otherwise, so always pass `--repo` with the repository of `origin` and
  `--base cloud-threads`.
- Merge your own pull request into `cloud-threads` once CI passes and a review by a second agent
  has no finding that matters. Squash it.
- Nothing reaches upstream's repository without the maintainer's word: no pull request, issue,
  discussion or comment.

## Staying close to upstream

- Sync before each step. Merge `upstream/main` into `main`, push, then merge `main` into
  `cloud-threads`. Use a merge commit. A squash or a rebase of a sync turns upstream's history
  into one commit and breaks every later sync.
- After a sync, check that CI names no runner the fork lacks. This command must print no
  `runs-on` line:
  `grep -n blacksmith .github/workflows/ci.yml .github/workflows/mobile-fingerprint-check.yml`
- These files equal upstream's, so a sync takes upstream's version of them and this must print
  nothing: `git diff origin/main -- scripts/install.sh scripts/install.ps1 scripts/install.test.ts
  scripts/npm-launcher apps/server/src/provider/agentContextBudget.json`. The context budget leaves
  out tools whose name starts with `t3_cloud_`, so name a new Boat tool that way.
- Boat code lives in folders of its own, starting with `apps/server/src/boat/`. An upstream file
  gets the smallest hook that calls into them.
- T3's internal names stay: `~/.t3`, `T3CODE_`, the `t3` command and `t3code://`.
- Never change `ORCHESTRATION_PROTOCOL_VERSION`. A client and a server need the same number, so
  a change cuts the fork off from stock apps and from every VM that has not updated. Announce a
  new ability with a capability on the environment.

## Translations

Upstream adds a text at the end of its catalogs almost every day, so a text of this fork at the end
conflicts in every language at the next sync.

- Boat's texts on the web have catalogs of their own, `boat.<locale>.json`. `gt.boat.config.json` lists
  the files they come from, and `gt.config.json` leaves the same files out. A text in one of the
  `boat` folders lands there by itself. `vp run i18n:generate` in `apps/web` writes both. Add a new
  file outside of those folders to both lists, and to the list of `apps/mobile/gt.config.json` if it
  is in `client-runtime`. When upstream adds a language, add it to `gt.boat.config.json` too.
  `vp run i18n:check` fails while a list lacks an entry.
- `gt` does not carry a translation from one catalog to the other, and the check does not notice. Copy
  the translations over by key, in every language, in 2 cases. A Boat text moves to a file on the
  other side. Or a file of upstream starts to use a text that so far only Boat had, because the
  English placeholder in the shared catalog then replaces Boat's translation.
- A text in one of upstream's files stays in the shared catalogs, after the text before it in the
  source. If it lands at the end of `en.json`, move its line up in every language. `gt` keeps the
  order it finds.
- If a sync still conflicts in a catalog, take upstream's version, run `vp run i18n:generate` and
  translate the keys that it adds again from the version before the sync.
- The mobile catalogs leave Boat's texts out. `vp run i18n:check` fails once a file of a mobile app
  imports Boat code. Then remove all Boat lines from `apps/mobile/gt.config.json`, regenerate and
  translate. The check sees only direct imports. If shared code that mobile shows starts to return a
  Boat text, do the same without waiting for it.

## Which of upstream's rules apply

`AGENTS.md` and the internal docs apply, with these differences.

- **Clients.** Web and desktop get the feature. The two mobile apps get no Boat screens in the
  first version. Logic that does not render still goes in `packages/client-runtime`, and the
  mobile apps must keep building.
- **Pull requests.** A pull request against `cloud-threads` is the normal way to land a step.
  Keep the body short: what changed, why, and what you ran.
- **Plans.** `plan.md` is committed on purpose. Delete it in the change that finishes the last
  step.

## Cutting a build

The workflow `.github/workflows/boat-release.yml` builds the Linux x64 archive on GitHub and
publishes a release. A pushed tag starts it from any commit, so it needs nothing on `main`:

```sh
git tag v0.1.18-boat.1.rc.1 origin/cloud-threads
git push origin v0.1.18-boat.1.rc.1
```

- The number before `-boat` is the version in `apps/server/package.json`. Never reuse a version. A
  machine that has it installed does not download it again.
- `-boat.N` publishes a full release, which servers of this fork install once the user updates.
  `-boat.N.rc.M` publishes a pre-release, which only a named version installs, such as with
  `t3 update 0.1.18-boat.1.rc.7` on a machine that already runs this fork. `-boat.N` sorts below
  `-boat.N.rc.M`, so the full release after `-boat.1.rc.7` is `-boat.2`.
- Once the workflow file is on `main`, `gh workflow run boat-release.yml` with `--repo`, `--ref`
  and `-f version=` also starts it. It then makes the tag and always publishes a pre-release.

Install a build by its version. The installer finds no fork version by itself:

```sh
version=0.1.18-boat.1.rc.7
curl -fsSL "https://raw.githubusercontent.com/ashx-j/t3-boat/v$version/scripts/install.sh" |
  T3CODE_RELEASE_BASE_URL=https://github.com/ashx-j/t3-boat/releases/download \
  T3CODE_VERSION="$version" sh
```

`install.sh` and `install.ps1` are upstream's files, unchanged, so they need both variables.
Without `T3CODE_VERSION` and the address they install upstream's official build, also over a build of
this fork. With only the version of a fork build they fail with a 404. Code that prints an install
command takes it from `cliInstallCommand`. `t3 update`, the update of a running server and
`t3 service install` don't use these scripts and know this fork's releases by themselves.

To move a user's machine from upstream's build to this fork, install the build as above, in a terminal
outside T3 Code. Then:

```sh
t3 --version  # must print the fork's version, because another t3 can come first on the PATH
systemctl --user stop t3code.service
cp -a ~/.t3/userdata ~/t3-userdata-before-fork
t3 service install --allow-downgrade
```

- The flag is needed because a fork version counts as older than upstream's. The projects and the
  environment id stay.
- The new build changes the database at its first start and makes no copy of its own. A build that
  lacks one of the changes then refuses the database, and the fork's server keeps running.
- The way back is `curl -fsSL https://t3.codes/install.sh | T3CODE_CHANNEL=nightly sh` and
  `t3 service install`. An older upstream build needs the copied folder back in its place first.
- While the service is stopped, no desktop app may open that machine. It would start upstream's server
  on the same data.

## The live T3 Code on the build machine

The machine you build on usually runs a real T3 Code, and that T3 Code started your shell. This
fork uses the same names, so a careless command acts on that install.

- Work in a linked git worktree next to the main checkout. A dev server in a linked worktree
  keeps its state in `<worktree>/.t3/userdata`.
- Clear the inherited variables first:
  `unset T3CODE_HOME T3_BOOT_SERVICE_UNIT T3_SERVICE_LAUNCHER_CONTEXT T3CODE_THREAD_ID`
- Start dev with `vp run dev --home-dir "$PWD/.t3" --no-seed`. Without `--no-seed`, the first
  start copies the live database into your worktree. `--dry-run` prints the folders and ports it
  would use.
- Call the server and the command line as `node apps/server/src/bin.ts` with
  `--base-dir "$PWD/.t3"`.
- Never run the installed `t3` command there. It talks to the live server.
- Never run `t3 service` there. A user has one service unit, so an install replaces the live
  one. Test the service on a VM.

## Testing

Use the cheapest test that can show the behaviour.

1. A unit test against a fake Boat API. Most of the feature is a decision about one of Boat's
   answers.
2. A local run with no VM and no model. `vp run dev` registers the Replay provider, which plays
   recorded agent turns. `scripts/scenarios/second-server.ts` starts a second paired server,
   which can stand in for a VM.
   For cloud threads, run `node scripts/dev-boat.ts <new folder>` and open the pairing URL it prints in a
   browser on the same machine. It starts a fake Boat that already has a finished template, and a
   dev server with a key and a public GitHub project. Each thread VM is a second T3 server from this
   checkout with the Replay provider. Ctrl-C stops all of it. The same folder goes on where it
   stopped, and `--help` lists the options, such as another repository or an outdated template.
   With `--without-setup` a new starter has no key or template. Pick Cloud to set both up in the draft.
   With `--without-project` a new starter has no project and clones nothing.
   Start it with `T3CODE_BOAT_DELEGATION=1` to let agents use `delegate_task` with Cloud. A server
   without that variable refuses Cloud as a target and does not tell agents about it.
   With `--idle-seconds 30` a VM goes to sleep half a minute after its last work. After
   `touch <folder>/boat/break-next-start` the next VM breaks while it starts.
   Its `agent-home` folder stands in for your home folder. The dev server is the source of the agent
   files, so what you change there reaches a new VM and one that wakes. Files that must stay behind are
   in it too. Any other dev server packs nothing unless `T3_BOAT_AGENT_HOME` names a folder. Never name
   your own home folder.
   To see other answers from Boat, run `vp run dev:fake-boat <state folder>` and start dev with
   `T3CODE_BOAT_API_URL` set to the address it prints. The key you save picks how it answers, and
   it prints the keys. One of them lacks only `snapshot.read`, and with another no file of a snapshot
   can be read. The fake takes one snapshot at each stop and none while a sandbox runs. After
   `touch <state folder>/force-next-stop` or `lose-next-snapshot` the next stop keeps the snapshot of
   the stop before it. Boat reports the first as forced and does not report the second.
   A sandbox is a folder that acts as HOME. An executable `.boat-fake/boot` in it runs while the
   sandbox does and gets the port of the sandbox's `url` in `PORT`, so a script there can start a second T3 server in place of a VM. The fake has no systemd, no `boat` command
   and no variables file, it does not run `~/.boat/pre-stop`, and a stop ends every process, so it
   shows no warm wake. `scripts/lib/fake-boat-vm.ts` puts stand-ins for `systemctl`, `curl` and the
   like first on a sandbox's `PATH`, so "Set up cloud" runs the real setup script there and installs
   this checkout's server. A new command in that script needs a stand-in if it could reach the
   machine you work on.
   Setup commands also run there, as your own user on the machine you work on. HOME is the sandbox's
   folder and `sudo` does nothing, but nothing else holds them back. Try only harmless ones.
3. A real VM, for what the first two cannot show: Boat's own behaviour, the service, sign-ins,
   sleep and wake.

The test setup removes every `T3CODE_` variable. A test that builds the real `BoatApi` layer
calls boat.dev unless it replaces the HTTP client or sets the address itself.

Before a push, run `vp run check:changed` and the test files you touched. CI runs the full
suite. Give a visible change one pass in a real client with the `test-t3-app` skill.

CI runs on GitHub's free runners, which are slower than upstream's. A benchmark in
`packages/client-runtime/benchmarks` has run out of time there. Rerun such a failure. The fork skips
the `Mobile Native Static Analysis` job, because at busy hours no Mac runner takes it.

## Real VMs

- Give every sandbox you create the label `t3boat=dev`, the `small` size and an auto-stop of 30
  minutes or less. Delete it when the check ends. List sandboxes by that label, and never touch
  one without it.
- Start your dev server with `T3_BOAT_LABELS=t3boat=dev`, which puts that label on every sandbox it
  creates. It then ignores templates and VMs without the label, and an install without it ignores
  yours. An install from before that rule lists your VMs in its user's sidebar, wakes them and keeps
  copies after you delete them, so use another Boat account until each install on it is updated. Never
  change `t3boat` for a state folder with threads, because the server then loses their VMs. Set your
  server's machine size in Settings > Cloud to the small one before you start a thread.
- A dev server's own version has no release. `T3_BOAT_SERVER_VERSION=0.1.18-boat.1.rc.7` names the
  one to put on the template, and the server then compares templates with that version.
- Fork a template, never resume one. If a template has to boot for an update, T3 must not start
  on it, because a template that ran T3 once gives every fork the same identity. Check that the
  state folder holds no `environment-id` before you stop a template.
- The maintainer has allowed hosting T3's port on a test VM without Boat's access token,
  because the design needs it. Host nothing else that way, and only on sandboxes with the label
  above.
- The feature takes a Boat API key. Ask the maintainer for one when a step first needs a real
  key, through the harness's secret request and never in chat. Copies of finished threads need
  `snapshot.read`, which keys from before milestone 4 lack.
- Test threads run on the maintainer's own subscriptions. Use the cheapest Claude model and
  short prompts.
- Write the VM time that each check used into its pull request.
- Keep the Boat key, sign-in tokens and the pairing code of a VM that still exists out of logs,
  pull requests and docs.
- Boat's docs for agents start at <https://docs.boat.dev/llms.txt>.

## A public repository

- Keep machine names, network addresses, home folder paths, account names and private
  repositories out of code, docs, commit messages, pull requests, screenshots and recordings.
- Upstream's [TRADEMARK.md](../../TRADEMARK.md) asks a published fork to use its own branding
  and to say plainly that it is unofficial. The README says so. A build that other people install
  needs its own name and icons first.

## When to ask the maintainer

Ask only for these. For everything else, decide, write the decision under Proposed in
`design.md` with its reason, and go on.

- A change to anything that `design.md` lists under Decided.
- The end of a milestone. Show it working, then wait for the word to merge `cloud-threads` into
  `main`.
- A Boat API key, when a step first needs a real one.
- Boat refuses to start a VM because the account is out of compute.
- A cost that keeps running, such as an always-on VM.
- How the Boat key gets from one machine to another, before that is built.
- A name and icons, before a build is published for other people.
- Anything on upstream's repository.
- Anything that deletes or changes what you did not create.
