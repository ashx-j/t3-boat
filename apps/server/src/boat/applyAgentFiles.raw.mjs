// Applies the user's agent files on a Boat VM. AgentFiles.ts runs this there through Boat's exec, so a
// VM with an older T3 Code works too. T3_AGENT_FILES is `read`, which prints the home folder and the
// hash of what is there, or `apply`, which takes the files from standard input. Boat keeps the output
// for a day, so it never names a file.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

const home = process.env.HOME;
const folder = NodePath.join(home, ".t3", "boat");
const manifestFile = NodePath.join(folder, "agent-files.json");

const readFile = (file) => {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
/** Undefined for a file that cannot be there or be read, because something else is in its place. */
const readTarget = (file) => {
  try {
    return readFile(file);
  } catch {
    return undefined;
  }
};
const sumOf = (content) => NodeCrypto.createHash("sha256").update(content).digest("hex");

// By a rename, so that nobody ever reads half a file. An agent may be running.
const write = (file, content, mode) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const temporary = NodePath.join(folder, `agent-files-${NodeCrypto.randomUUID()}`);
  try {
    NodeFS.writeFileSync(temporary, content, { mode });
    NodeFS.renameSync(temporary, file);
  } catch (error) {
    NodeFS.rmSync(temporary, { force: true });
    throw error;
  }
};

/**
 * `files` has the SHA-256 sums that count as T3 Code's own version of each file: the last one, and
 * while files are being written also the one before.
 */
const readManifest = () => JSON.parse(readFile(manifestFile) ?? '{"hash":null,"files":{}}');
const writeManifest = (manifest) => write(manifestFile, JSON.stringify(manifest), 0o600);

const skillOf = (name) => /^\.[^/]+\/skills\/[^/]+\//.exec(name)?.[0];

const removeEmptyFolders = (file) => {
  let directory = NodePath.dirname(file);
  while (NodePath.dirname(directory) !== home && directory !== home) {
    try {
      NodeFS.rmdirSync(directory);
    } catch {
      return;
    }
    directory = NodePath.dirname(directory);
  }
};

const apply = ({ hash, files }) => {
  const before = readManifest().files;
  const wanted = new Set(files.map((file) => file.path));
  const ownSkills = new Set(Object.keys(before).map(skillOf));
  // A skill of the same name that somebody else put here stays whole, such as Boat's own.
  const foreignSkills = new Set(
    files
      .map((file) => skillOf(file.path))
      .filter(
        (skill) => skill && !ownSkills.has(skill) && NodeFS.existsSync(NodePath.join(home, skill)),
      ),
  );
  const after = {};
  const during = { ...before };
  const writes = [];
  for (const { path: name, text, base64, executable } of files) {
    if (foreignSkills.has(skillOf(name))) continue;
    const content = text === undefined ? Buffer.from(base64, "base64") : Buffer.from(text);
    const sum = sumOf(content);
    const known = before[name] ?? [];
    const target = NodePath.join(home, name);
    const current = readTarget(target);
    const currentSum = current && sumOf(current);
    if (current === undefined || (current !== null && known.length === 0 && currentSum !== sum)) {
      continue;
    }
    after[name] = [sum];
    // Changed on the VM, while the source still has the version that T3 Code wrote.
    const isKept = current !== null && !known.includes(currentSum) && known.includes(sum);
    if (isKept) continue;
    const mode = executable ? 0o755 : 0o644;
    if (currentSum === sum) {
      NodeFS.chmodSync(target, mode);
      continue;
    }
    during[name] = [...known, sum];
    writes.push(() => write(target, content, mode));
  }

  // First, so that a file whose write this command did not live to finish still counts as T3 Code's.
  writeManifest({ hash: null, files: { ...after, ...during } });
  for (const [name, known] of Object.entries(before)) {
    if (wanted.has(name)) continue;
    const target = NodePath.join(home, name);
    const current = readTarget(target);
    if (!current || !known.includes(sumOf(current))) continue;
    NodeFS.rmSync(target);
    removeEmptyFolders(target);
  }
  for (const run of writes) run();
  writeManifest({ hash, files: after });
};

try {
  NodeFS.mkdirSync(folder, { recursive: true });
  if (process.env.T3_AGENT_FILES === "apply") {
    apply(JSON.parse(NodeZlib.gunzipSync(Buffer.from(NodeFS.readFileSync(0, "utf8"), "base64"))));
  } else {
    console.log(JSON.stringify({ home, hash: readManifest().hash }));
  }
} catch (error) {
  console.error(`${error.syscall ?? error.name} ${error.code ?? ""}`);
  process.exitCode = 1;
}
