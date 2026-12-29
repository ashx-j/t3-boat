export const commonScript = String.raw`
set -eu
exec </dev/null
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never GIT_LFS_SKIP_SMUDGE=1 GIT_LFS_SKIP_PUSH=1
export GIT_OPTIONAL_LOCKS=0 GIT_ASK_YESNO=false LC_ALL=C.UTF-8
export GIT_AUTHOR_NAME='T3 Code' GIT_AUTHOR_EMAIL=t3code@localhost GIT_COMMITTER_NAME='T3 Code' GIT_COMMITTER_EMAIL=t3code@localhost
export GIT_AUTHOR_DATE='1000000000 +0000' GIT_COMMITTER_DATE='1000000000 +0000'

if command -v cygpath >/dev/null 2>&1; then
  export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
fi
printf '\nT3B:started!\n'
root=$(pwd -P)
tmp=
partial=
cleanup() {
  code=$?
  trap - EXIT
  if [ -n "$partial" ]; then rm -rf "$partial"; fi
  if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
  printf '\nT3B:end:%s!\n' "$code"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
space() { df -Pk "$1" | awk 'END {printf "%.0f\n",$4 * 1024}'; }
best=0
for disk in "$HOME" /var/tmp; do
  [ -d "$disk" ] && [ -w "$disk" ] || continue
  if [ "$disk" != "$HOME" ] && command -v cygpath >/dev/null 2>&1; then continue; fi
  if [ -f /proc/mounts ]; then
    case "$(stat -f -c %T "$disk" 2>/dev/null || :)" in tmpfs|ramfs) continue ;; esac
  fi
  available=$(space "$disk")
  if [ "$available" -gt "$best" ]; then best=$available; target=$disk; fi
done
[ "$best" -gt 1048576 ] || { echo 'T3B:refused:no-space!'; exit 1; }
tmp=$(mktemp -d "$target/t3b-XXXXXX")
if command -v cygpath >/dev/null 2>&1; then native=$(cygpath -m "$tmp"); tmp=$native; fi
g=$tmp/g
git init -q --bare --template= "$g"
mkdir -p "$g/info" "$g/objects/info"
vm() { GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --git-dir="$g" "$@"; }
cat >>"$g/config" <<'CONFIG'
[core]
  hooksPath = /dev/null
  longpaths = true
  autocrlf = false
  bigFileThreshold = 32m
[transfer]
  fsckObjects = true
[fetch]
  fsckObjects = true
  recurseSubmodules = false
  unpackLimit = 1
[submodule]
  recurse = false
[http]
  followRedirects = false
  lowSpeedLimit = 1
  lowSpeedTime = 60
[pack]
  window = 0
  compression = 1
CONFIG
deadline=0
again() {
  if [ "$deadline" = 0 ]; then deadline=$(($(date +%s) + 600)); fi
  until "$@" 2>"$tmp/network"; do
    [ "$(date +%s)" -lt "$deadline" ] || { echo 'T3B:network!'; return 1; }
    sleep 3
  done
}
`;

export const sendScript = String.raw`
push() {
  again vm -c http.lowSpeedTime=120 push --no-recurse-submodules -q --force "$@"
}
answer() {
  id=$(vm hash-object -w --stdin)
  push "$T3B_URL" "$id:refs/t3b/answer"
}
refuse() {
  echo "T3B:refused:$1!" >&2
  if [ "$T3B_MODE" = send ]; then
    (unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
     {
       echo "refused=$1"
       if [ "$1" = unreadable ] && [ -f "$tmp/err" ]; then
         sed -n "s/^error: open(\"\(.*\)\"): .*/path=\1/p; s/^warning: could not open directory '\(.*\)': .*/path=\1/p" "$tmp/err"
       fi
       shift
       for line in "$@"; do echo "$line"; done
     } | answer)
  fi
  exit 1
}
[ "$root" != / ] || refuse root
if command -v cygpath >/dev/null 2>&1; then
  case "$(pwd -W)" in [a-zA-Z]:/) refuse root ;; esac
  case "$root" in //*) [ "$(cd .. && pwd -P)" != "$root" ] || refuse root ;; esac
fi
[ "$root" != "$(cd "$HOME" && pwd -P)" ] || refuse home
case "$(cd "$tmp" && pwd -P)/" in "$root/"*) refuse root ;; esac
G="git -c core.fsmonitor=false -c core.longpaths=true -c core.splitIndex=false -c core.looseCompression=0 -c core.safecrlf=false -c core.quotePath=false -c core.hooksPath=/dev/null"
branch= start= prefix=
if git rev-parse --verify -q HEAD >/dev/null 2>&1; then
  kind=repo
  prefix=$GIT_PREFIX
  git rev-parse --path-format=absolute --git-path objects >"$g/objects/info/alternates"
  shallow=$(git rev-parse --path-format=absolute --git-path shallow)
  [ ! -f "$shallow" ] || cp "$shallow" "$g/shallow"
  branch=$T3B_BASE
  if [ -n "$branch" ]; then
    git check-ref-format "refs/heads/$branch" || refuse base
    start=$(git rev-parse --verify "refs/heads/$branch^{commit}") || refuse base
  else
    branch=$(git symbolic-ref -q --short HEAD || :)
    start=$(git rev-parse HEAD)
  fi
  if [ "$T3B_FILES" = 1 ]; then
    [ "$start" = "$(git rev-parse HEAD)" ] || refuse other-branch
    [ -z "$branch" ] || [ "$branch" = "$(git symbolic-ref -q --short HEAD || :)" ] || refuse other-branch
    [ ! -f "$(git rev-parse --git-path MERGE_HEAD)" ] && [ -z "$(git ls-files -u)" ] || refuse conflicts
  fi
else
  kind=folder
  [ -z "$T3B_BASE" ] || refuse base
  export GIT_DIR="$g" GIT_WORK_TREE="$(pwd -W 2>/dev/null || pwd)"
  git config core.bare false
fi
head=$start
: >"$tmp/stayed"
if [ "$kind" = folder ] || [ "$T3B_FILES" = 1 ]; then
  list() {
    "$@" 2>"$tmp/err" || refuse unreadable
    if grep -q '^warning: could not open directory' "$tmp/err"; then refuse unreadable; fi
  }
  set -- --others --exclude-standard
  if [ "$kind" = folder ]; then
    set -- "$@" --exclude=node_modules/ --exclude=.ssh/ --exclude=.aws/ --exclude=.gnupg/ --exclude=.kube/
  fi
  list $G ls-files "$@" --ignored --directory >"$tmp/ignored"
  sed 's/^/ignored=/' "$tmp/ignored" >>"$tmp/stayed"
  list $G ls-files "$@" >"$tmp/files"
  : >"$tmp/skip"
  if [ "$kind" = repo ]; then
    list $G ls-files -m >>"$tmp/files"
    $G diff --cached --name-only --no-renames "$start" >>"$tmp/files"
    $G ls-tree -r "$start" >"$tmp/base"
    $G ls-files --stage >"$tmp/index-files"
    awk -F '\t' '/^160000 / && !seen[$2]++ {print $2}' "$tmp/base" "$tmp/index-files" >"$tmp/skip"
    sed 's/^/nested=/' "$tmp/skip" >>"$tmp/stayed"
    if [ "$(git config --type=bool core.ignorecase || :)" = true ]; then
      awk -F '\t' '{k=tolower($2); n[k]++; p[k]=p[k] $2 "\n"} END {for(k in n) if(n[k]>1) printf "%s",p[k]}' "$tmp/base" >"$tmp/case"
      cat "$tmp/case" >>"$tmp/skip"
      sed 's/^/case=/' "$tmp/case" >>"$tmp/stayed"
    fi
  fi
  sort -u "$tmp/files" >"$tmp/paths"
  if grep -q '^"' "$tmp/paths"; then refuse invalid-name; fi
  $G check-attr --stdin filter <"$tmp/paths" >"$tmp/attributes"
  sed -n 's/: filter: lfs$//p' "$tmp/attributes" >"$tmp/lfs"
  cat "$tmp/lfs" >>"$tmp/skip"
  sed 's/^/lfs=/' "$tmp/lfs" >>"$tmp/stayed"
  awk -v folder="$kind" -v report="$tmp/stayed" '
    FILENAME==ARGV[1] {skip[$0]=1; next}
    $0 in skip {next}
    /\/$/ {print "nested=" $0 >>report; next}
    {p=tolower($0)}
    p ~ /(^|\/)\.env(\.[^/]*)?(\/|$)/ {print "secret=" $0 >>report; next}
    folder=="folder" && p ~ /(^|\/)(node_modules|\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json|\.npmrc|\.netrc|_netrc|\.git-credentials|[^/]*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519|ed448|xmss)[^/]*)(\/|$)/ {print "secret=" $0 >>report; next}
    {print}
  ' "$tmp/skip" "$tmp/paths" >"$tmp/include"
  # Stat in batches. Deleted paths cost no space and ignored folders are never walked.
  set --
  while IFS= read -r file; do
    if [ -f "./$file" ] || [ -L "./$file" ]; then set -- "$@" "./$file"; fi
    if [ "$#" = 100 ]; then ls -ldn "$@" || refuse unreadable; set --; fi
  done <"$tmp/include" >"$tmp/stat"
  if [ "$#" -gt 0 ]; then ls -ldn "$@" >>"$tmp/stat" || refuse unreadable; fi
  need=$(awk '{n+=$5+4096} END {printf "%.0f",n}' "$tmp/stat")
  [ "$need" -lt "$(space "$tmp")" ] || refuse no-space
  export GIT_INDEX_FILE="$tmp/index" GIT_OBJECT_DIRECTORY="$g/objects"
  if [ "$kind" = repo ]; then $G read-tree "$start"; fi
  list $G -c lfs.storage="$tmp/lfs" update-index --add --remove --stdin <"$tmp/include"
  tree=$($G write-tree)
  if [ "$kind" = folder ]; then
    start=$($G commit-tree "$tree" -m 'Project files')
    head=$start
  elif [ "$tree" != "$(git rev-parse "$start^{tree}")" ]; then
    head=$($G commit-tree "$tree" -p "$start" -m 'Uncommitted changes')
  fi
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
fi
vm ls-tree -rl "$head" >"$tmp/tree"
stats=$(awk '$2=="blob" {n++; bytes+=$4} END {printf "%d:%.0f",n,bytes}' "$tmp/tree")
if [ "$T3B_MODE" = count ]; then
  printf '\nT3B:count:%s!\n' "$stats"
  exit 0
fi
bytes=$(echo "$stats" | cut -d: -f2)
vm update-ref refs/t3b/start "$start"
vm update-ref refs/t3b/head "$head"
{
  printf 'kind=%s\nbranch=%s\nstart=%s\nhead=%s\nprefix=%s\n' "$kind" "$branch" "$start" "$head" "$prefix"
  cat "$tmp/stayed"
} >"$tmp/report"
vm update-ref refs/t3b/report "$(vm hash-object -w "$tmp/report")"
vm update-ref refs/t3b/answer "$(echo done | vm hash-object -w --stdin)"
limit() {
  vm ls-remote --exit-code "$T3B_URL/limit" 'refs/t3b-limit/*' >"$tmp/limit"
}
again limit
max=$(sed -n 's/^[0-9a-f]*[[:space:]]refs\/t3b-limit\/\([0-9][0-9]*\)$/\1/p' "$tmp/limit")
case "$max" in ''|*[!0-9]*|?????????????????*) refuse invalid-limit ;; esac
[ "$bytes" -le "$max" ] || refuse too-large "bytes=$bytes" "maxBytes=$max"
push "$T3B_URL" refs/t3b/start
push "$T3B_URL" refs/t3b/head
if [ -f "$g/shallow" ]; then
  push "$T3B_URL" refs/t3b/answer
  push "$T3B_URL" refs/t3b/report
else
  push --atomic "$T3B_URL" refs/t3b/answer refs/t3b/report
fi
`;

export const takeScript = String.raw`
refuse() { echo "T3B:refused:$1!"; exit 1; }
if [ "$T3B_MODE" = branch ]; then
  ref="refs/heads/$T3B_NAME"
  git check-ref-format "$ref" || refuse invalid-name
  git rev-parse --path-format=absolute --git-path objects >"$g/objects/info/alternates"
  git for-each-ref --format='create refs/have/%(objectname) %(objectname)' refs/heads refs/remotes |
    sort -u | vm update-ref --stdin
fi
again vm fetch -q --no-tags --no-recurse-submodules --no-auto-gc "$T3B_URL" +refs/t3b/result:refs/t3b/result
[ "$(vm cat-file -t refs/t3b/result)" = commit ] || refuse invalid-result
# Stop the producer at the ceiling. EOF before the final marker also fails the check.
within() {
  awk -v field="$1" '
    $0=="complete" {ok=1; next}
    NR>200000 {exit 1}
    {bytes+=$field}
    bytes>1073741824 {exit 1}
    END {if(!ok) exit 1}'
}
# Count everything received, even unreachable objects, without counting the local checkout.
alternates=$g/objects/info/alternates
if [ -f "$alternates" ]; then mv "$alternates" "$tmp/local"; fi
{ vm cat-file --batch-all-objects --batch-check='%(objectsize)' && echo complete; } | within 1 || refuse too-large
if [ -f "$tmp/local" ]; then mv "$tmp/local" "$alternates"; fi
# A tree may repeat the same blob or subtree under many names.
{ vm ls-tree -rtl refs/t3b/result && echo complete; } | within 4 || refuse too-large
if [ "$T3B_MODE" = branch ]; then
  if git show-ref --verify --quiet "$ref"; then
    [ "$(git rev-parse "$ref")" = "$(vm rev-parse refs/t3b/result)" ] || refuse branch-exists
  else
    git worktree list --porcelain >"$tmp/branches"
    if grep -Fxiq "branch $ref" "$tmp/branches"; then refuse branch-exists; fi
    git -c core.hooksPath=/dev/null -c fetch.fsckObjects=true fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$g" refs/t3b/result
    printf 'create %s %s\n' "$ref" "$(vm rev-parse refs/t3b/result)" |
      git -c core.hooksPath=/dev/null update-ref --create-reflog -m 'cloud thread' --stdin || refuse branch-exists
  fi
else
  parent=$(cd .. && { pwd -W 2>/dev/null || pwd -P; })
  folder=$parent/$T3B_NAME
  mkdir "$folder" || refuse folder-exists
  partial=$folder
  if [ "$(vm config --type=bool core.ignorecase || :)" = true ]; then
    vm ls-tree -r --name-only refs/t3b/result >"$tmp/names"
    awk '{if (seen[tolower($0)]++) exit 1}' "$tmp/names" || refuse same-name
  fi
  vm --work-tree="$folder" read-tree refs/t3b/result
  vm --work-tree="$folder" checkout-index --all || refuse invalid-name
  partial=
fi
echo 'T3B:taken!'
`;
