import {
  THREAD_VM_MARKER_VARIABLE,
  THREAD_VM_REQUEST_VARIABLE,
} from "../../apps/server/src/boat/ThreadVmRequest.ts";
import { CLI_RELEASE_REPOSITORY } from "../../packages/shared/src/cliRelease.ts";

const RELEASE_FILES = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download/*`;
const TAG_FILES = `https://raw.githubusercontent.com/${CLI_RELEASE_REPOSITORY}/*`;

/** Stands in for the T3 service. Like the real one, it starts T3 only on a fork for a thread. */
const BOOT = `#!/bin/bash
[ -n "$${THREAD_VM_REQUEST_VARIABLE}" ] || exit 0
set -a; . "$HOME/.t3/service.env"; set +a
export ${THREAD_VM_MARKER_VARIABLE} T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=0
exec "$HOME/.local/bin/t3" serve --base-dir "$HOME/.t3" --host 127.0.0.1 --port "$PORT"
`;

/**
 * Commands that come first on a fake VM's PATH. `setUpTemplate.raw.sh` runs there on this machine,
 * so nothing may reach its systemd, its root or its T3 Code. Every release of this fork exists, and
 * installing one gives the VM this checkout's server.
 */
export const fakeVmCommands = (node: string, serverEntry: string) => ({
  sudo: "#!/bin/sh\nexit 0\n",
  loginctl: "#!/bin/sh\nexit 0\n",
  busctl: "#!/bin/sh\nexit 1\n",
  systemctl: `#!/bin/sh
case "$*" in
  *is-enabled*) echo enabled ;;
  *Result*) echo exec-condition ;;
esac
`,
  curl: `#!/bin/bash
for argument; do
  case "$argument" in
    ${RELEASE_FILES}) printf 200; exit ;;
    ${TAG_FILES}) installer=1 ;;
  esac
done
if [ -z "$installer" ]; then
  PATH="\${PATH#*:}"
  exec curl "$@"
fi
while [ "$1" != -o ]; do shift; done
echo 'mkdir -p "$HOME/.local/bin" && cp "$(command -v fake-t3)" "$HOME/.local/bin/t3"' >"$2"
`,
  "fake-t3": `#!/bin/bash
[ "$1" = service ] || exec "${node}" "${serverEntry}" "$@"
[ "$2" = install ] || exit 0
mkdir -p "$HOME/.boat-fake" "$HOME/.ascii"
cat >"$HOME/.boat-fake/boot" <<'BOOT'
${BOOT}BOOT
printf '#!/bin/sh\\n[ -n "$ASCII_API_URL" ] || exit 1\\necho "http://127.0.0.1:$PORT"\\n' >"$HOME/.ascii/host"
chmod +x "$HOME/.boat-fake/boot" "$HOME/.ascii/host"
`,
});
