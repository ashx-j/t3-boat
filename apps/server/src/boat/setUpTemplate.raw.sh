#!/usr/bin/env bash
# Turns a new Boat VM into the template that every cloud thread's VM is a fork of.
#
# BoatTemplateVm.ts runs this on the VM through Boat's exec. A failure ends with exit code 1 and a
# last line on stderr that the user can read, or with exit code 3 when the version has no release.
# Running it a second time on the same VM is safe.
#
#   T3_VERSION         release to install, such as 0.1.18-boat.1
#   T3_CHECKSUMS_URL   a file that exists only when the release does
#   T3_INSTALL_URL     the installer of that release
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  exit "${2:-1}"
}
trap 'fail "The setup stopped at line $LINENO of its script."' ERR

# run <sentence> <command...>: a failure adds the last line the command printed to the sentence.
run() {
  local sentence="$1" log
  shift
  log="$(mktemp)"
  "$@" </dev/null >"$log" 2>&1 || fail "$sentence $(grep -v '^[[:space:]]*$' "$log" | tail -n 1)"
  cat "$log"
  rm "$log"
}

t3_home="$HOME/.t3"
state_dir="$t3_home/userdata"
boat_dir="$t3_home/boat"
service=t3code.service
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
mkdir -p "$boat_dir" "$state_dir"

# --- Boat ---

# A plain stop can save a database that was being written to in a broken state.
sudo -n touch /etc/boat-exact-stop || fail "The VM did not allow a change to its stop setting."
# The user's services then start at boot, before anybody signs in.
sudo -n loginctl enable-linger "$(id -un)" || fail "The VM could not turn on background services."

# --- The service starts only on a fork that was made for a thread ---

# The user's services were turned on a moment ago and may still be starting.
for _ in {1..20}; do
  ! systemctl --user show-environment >/dev/null 2>&1 || break
  sleep 0.5
done
# This folder is in memory. The mark is gone at the next boot, so no fork has it.
template_mark="$XDG_RUNTIME_DIR/t3-template"
touch "$template_mark" || fail "The VM has no running systemd user session."

cat >"$boat_dir/start-condition" <<'CONDITION'
#!/usr/bin/env bash
# systemd skips the T3 service when this fails. A server that starts on the template would give
# every fork the same identity, so it starts only where Boat was given a thread to run.
[ ! -e "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/t3-template" ] || exit 1
# Boat writes the file at every boot, close to the moment this runs. The agents need it too.
for _ in {1..40}; do
  if [ -r /run/ascii-secrets/env.sh ]; then
    request="$(. /run/ascii-secrets/env.sh >/dev/null 2>&1; printf '%s' "${T3_BOAT_VM:-}")"
    [ -z "$request" ] || exit 0
  fi
  sleep 0.5
done
# The server keeps a copy of the request it once started with.
[ -s "$HOME/.t3/userdata/boat-thread-vm-request" ] || exit 1
CONDITION
chmod 700 "$boat_dir/start-condition"

# A drop-in, because T3 writes the unit itself anew when it updates.
drop_in_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$service.d"
mkdir -p "$drop_in_dir"
cat >"$drop_in_dir/boat.conf" <<'DROP_IN'
[Service]
ExecCondition=%h/.t3/boat/start-condition
DROP_IN

cat >"$t3_home/service.env" <<'SERVICE_ENV'
T3CODE_ENVIRONMENT_MACHINE_KIND=cloud
T3CODE_ENVIRONMENT_LABEL=Cloud
T3CODE_HOST=0.0.0.0
T3_BOAT_THREAD_VM=1
SERVICE_ENV

# --- Claude and Codex see Boat's sign-ins and the user's variables ---

# Boat writes new sign-ins at every wake, and a running server would keep the ones it started with.
for agent in claude codex; do
  agent_path="$(command -v "$agent")" || fail "Boat's VM has no $agent command."
  cat >"$boat_dir/$agent" <<WRAPPER
#!/usr/bin/env bash
set -a
[ ! -r /run/ascii-secrets/env.sh ] || . /run/ascii-secrets/env.sh >/dev/null
set +a
PATH="\$PATH:$(dirname "$agent_path")"
exec $agent "\$@"
WRAPPER
  chmod 700 "$boat_dir/$agent"
done

cat >"$state_dir/settings.json" <<SETTINGS
{
  "providerInstances": {
    "claudeAgent": { "driver": "claudeAgent", "config": { "binaryPath": "$boat_dir/claude" } },
    "codex": { "driver": "codex", "config": { "binaryPath": "$boat_dir/codex" } }
  }
}
SETTINGS

# --- T3 Code ---

# The tag of a version can exist without a release of this fork.
status="$(curl -sSL --retry 3 --max-time 60 -o /dev/null -w '%{http_code}' "$T3_CHECKSUMS_URL")" ||
  fail "The VM could not reach GitHub to download T3 Code."
case "$status" in
  200) ;;
  404) fail "T3 Code $T3_VERSION has no release." 3 ;;
  *) fail "GitHub answered with HTTP $status to the download of T3 Code." ;;
esac

installer="$(mktemp)"
curl -fsSL --retry 3 --max-time 60 "$T3_INSTALL_URL" -o "$installer" ||
  fail "The VM could not download the installer of T3 Code $T3_VERSION."
run "T3 Code $T3_VERSION could not be installed." env T3CODE_VERSION="$T3_VERSION" sh "$installer"
rm "$installer"
run "T3 Code could not set up its service." "$HOME/.local/bin/t3" service install

# --- The template must never have run T3 ---

[ "$(systemctl --user is-enabled "$service")" = enabled ] ||
  fail "The T3 Code service would not start on a new VM."
[ "$(systemctl --user show "$service" --property=Result --value)" = exec-condition ] ||
  fail "The T3 Code service ran on the template."
for identity in "$state_dir"/environment-id* "$state_dir/boat-thread-vm-request"; do
  [ ! -e "$identity" ] || fail "T3 Code already has an identity on the template."
done

sync
