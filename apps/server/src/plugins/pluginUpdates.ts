// Git advertises an annotated tag's commit separately and only when asked for the peeled ref.
export const lsRemotePatterns = (ref: string | undefined): ReadonlyArray<string> =>
  ref === undefined ? ["HEAD"] : [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`];

export const commitFromLsRemote = (output: string, ref: string | undefined): string | undefined => {
  const commits = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [commit, name] = line.trim().split(/\s+/);
    if (
      commit !== undefined &&
      name !== undefined &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)
    ) {
      commits.set(name, commit);
    }
  }
  // ls-remote also matches suffixes. Clone prefers an exact branch over a tag of the same name.
  for (const name of lsRemotePatterns(ref)) {
    const commit = commits.get(name);
    if (commit !== undefined) return commit;
  }
  return undefined;
};
