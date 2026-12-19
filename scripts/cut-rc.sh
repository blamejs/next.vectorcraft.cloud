#!/usr/bin/env bash
# Cut a VectorCraft release candidate: push VectorCraft's tree at one commit to the `release`
# branch of this repository, which starts .github/workflows/rc-release.yml.
#
# Usage: scripts/cut-rc.sh [--dry-run | --if-newer] [--version X.Y.Z] [<vectorcraft-ref> [<rc-number>]]
#
#   <vectorcraft-ref>  a branch, tag or commit of storytold/vectorcraft (default: main)
#   <rc-number>        N in X.Y.Z-rc.N (default: one more than the highest candidate number for
#                      X.Y.Z in this repository's vX.Y.Z-rc.* tags, releases including drafts,
#                      and RC-SOURCE.txt at the tip of the release branch)
#   --version X.Y.Z    the version the candidate is for (default: the minor version after the
#                      newest of three versions: the one in VectorCraft's Cargo.toml at that
#                      commit, the one in Cargo.toml on VectorCraft's release branch, and
#                      VectorCraft's newest X.Y.Z release, drafts included, so 0.26.0 gives
#                      0.27.0; rc and nightly releases are skipped)
#   --dry-run          push to `rc-dry-run` instead: every platform except macOS is built, nothing
#                      is signed and no release is made
#   --if-newer         cut only when the VectorCraft commit is newer than the one the candidate on
#                      the release branch was built from (RC-SOURCE.txt at its tip). When that
#                      commit, or the one the latest release was built from, is the same or newer,
#                      the script prints a notice, pushes nothing and succeeds. It fails when the
#                      release branch or its RC-SOURCE.txt is missing, when the commit and that
#                      candidate's have diverged, or when a comparison fails. publish.yml uses it.
#
# Without --dry-run and --if-newer, the script stops when the VectorCraft commit is older than the
# one the latest release of this repository was built from and the new tag would sort above that
# release's tag. It does not compare the commit with the candidate on the release branch.
#
# Without --dry-run, the push replaces only the release branch tip that was there when the script
# started. When another cut moves the branch in the meantime, the script fails, or with --if-newer
# compares again.
#
# Run it from a clone of this repository, with the branch checked out whose
# .github/workflows/rc-release.yml should build the candidate (normally main, up to date). It
# needs git and an authenticated gh, and pushes with your own git credentials: a workflow's
# GITHUB_TOKEN may not push workflow files.
#
# The pushed commit has no parent. Its tree is VectorCraft's tree at the commit, plus
# .github/workflows/rc-release.yml and scripts/rc-notes.sh from HEAD and RC-SOURCE.txt, which names
# the VectorCraft commit, the version and the craft-fonts commit pinned in VectorCraft's release.yml.
# The script stops when VectorCraft's tree already has scripts/rc-notes.sh. VectorCraft's
# workflows are removed (its release.yml also runs on pushes to `release`), except the ones its
# Rust code reads at compile time (xtask reads ci.yml). The script stops when one of those could
# start a run here: when its `on:` block names release, rc-dry-run or workflow_run, or has a push
# trigger without a branches filter. The working tree and the index are not changed.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/rc-version.sh"

upstream=storytold/vectorcraft
branch=release
dry_run=false
if_newer=false
base_version=
while [[ $# -gt 0 ]]; do
  case $1 in
    --dry-run) dry_run=true; branch="rc-dry-run"; shift ;;
    --if-newer) if_newer=true; shift ;;
    --version)
      [[ $# -ge 2 ]] || { echo "--version needs a value" >&2; exit 2; }
      base_version=$2; shift 2 ;;
    -h | --help) sed -n '2,45p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[[ $# -le 2 ]] || { echo "usage: scripts/cut-rc.sh [--dry-run | --if-newer] [--version X.Y.Z] [<vectorcraft-ref> [<rc-number>]]" >&2; exit 2; }
[[ $dry_run == false || $if_newer == false ]] || { echo "--dry-run and --if-newer cannot be used together" >&2; exit 2; }
ref=${1:-main}
rc=${2:-}
[[ -z $rc || $rc =~ ^[1-9][0-9]*$ ]] || { echo "the rc number must be a whole number from 1, not $rc" >&2; exit 2; }
if [[ -n $base_version ]]; then base_version=$(rc_version "$base_version" "" "" "") || exit $?; fi

root=$(git rev-parse --show-toplevel)
cd "$root"
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
case $(git remote get-url origin) in
  *"$repo" | *"$repo.git" | *"$repo/") ;;
  *) echo "the origin remote is not $repo" >&2; exit 1 ;;
esac
workflow=.github/workflows/rc-release.yml
notes_script=scripts/rc-notes.sh
git cat-file -e "HEAD:$workflow" 2>/dev/null || { echo "HEAD has no $workflow" >&2; exit 1; }
git cat-file -e "HEAD:$notes_script" 2>/dev/null || { echo "HEAD has no $notes_script" >&2; exit 1; }

# The VectorCraft commit.
sha=$(gh api "repos/$upstream/commits/$ref" --jq .sha)
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "could not resolve $upstream $ref: $sha" >&2; exit 1; }
echo "VectorCraft $ref is $sha"

# Sets release_tip to the commit at the tip of the release branch, or to nothing when there is no
# such branch.
read_release_tip() {
  release_tip=$(git ls-remote origin refs/heads/release) || {
    echo "could not read the release branch of $repo" >&2; exit 1
  }
  release_tip=${release_tip%%[[:space:]]*}
}

# skip_cut <source> <where>: ends the script with success, for --if-newer.
skip_cut() {
  local prefix=
  if [[ ${GITHUB_ACTIONS:-} == true ]]; then prefix=::notice::; fi
  echo "${prefix}No release candidate is cut from VectorCraft $sha: $2 was built from $1, which is the same commit or a newer one."
  exit 0
}

# For --if-newer: returns when the commit is newer than the source of the candidate at release_tip.
# It ends the script with success when the commit is the same or older, and with an error when the
# two cannot be ordered.
require_newer() {
  local source log status version
  if [[ -z $release_tip ]]; then
    echo "$repo has no release branch, so --if-newer has no candidate to compare $sha with; cut one by hand without --if-newer" >&2
    exit 1
  fi
  log=$(gh api "repos/$repo/contents/RC-SOURCE.txt?ref=$release_tip" -H 'Accept: application/vnd.github.raw+json' 2>&1) || {
    printf 'could not read RC-SOURCE.txt at %s, the tip of the release branch of %s\n%s\n' "$release_tip" "$repo" "$log" >&2
    exit 1
  }
  source=$(sed -n 's/^vectorcraft=//p' <<<"$log")
  version=$(sed -n 's/^version=//p' <<<"$log")
  [[ $source =~ ^[0-9a-f]{40}$ ]] || { echo "RC-SOURCE.txt at $release_tip names no VectorCraft commit" >&2; exit 1; }
  status=$(gh api "repos/$upstream/compare/$source...$sha" --jq .status) || {
    echo "could not compare VectorCraft $sha with $source, the source of ${version:-the candidate on the release branch}" >&2
    exit 1
  }
  case $status in
    ahead) echo "VectorCraft $sha is newer than $source, the source of ${version:-the candidate on the release branch}" ;;
    identical | behind) skip_cut "$source" "${version:-the candidate on the release branch}" ;;
    diverged)
      echo "VectorCraft $sha and $source, the source of ${version:-the candidate on the release branch}, have diverged; cut by hand without --if-newer if $sha is the one to release" >&2
      exit 1 ;;
    *) echo "unexpected comparison of VectorCraft $sha with $source: $status" >&2; exit 1 ;;
  esac
}

release_tip=
if [[ $dry_run == false ]]; then read_release_tip; fi
if [[ $if_newer == true ]]; then require_newer; fi

git fetch --quiet --no-tags --depth 1 "https://github.com/$upstream.git" "$sha"
git cat-file -e "$sha^{commit}"
if git cat-file -e "$sha:$notes_script" 2>/dev/null; then
  echo "VectorCraft's tree at $sha has $notes_script, which this script adds" >&2
  exit 1
fi

# The craft-fonts commit that VectorCraft's own release workflow builds with.
fonts=$(git show "$sha:.github/workflows/release.yml" | grep -oE 'craft-fonts-ref:[[:space:]]*[0-9a-f]{40}' | grep -oE '[0-9a-f]{40}' | head -n 1 || true)
[[ -n $fonts ]] || { echo "no craft-fonts-ref in VectorCraft's release.yml at $sha" >&2; exit 1; }

# The version: X.Y.Z-rc.N.
commit_version=
release_version=
release_tags=
if [[ -z $base_version ]]; then
  # Prints the first [workspace.package] version and reads Cargo.toml through EOF.
  cargo_version() {
    sed -n '/^\[workspace\.package\]/,/^\[/s/^version[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' | sed -n '1p'
  }
  if ! commit_version=$(git show "$sha:Cargo.toml" | cargo_version); then
    echo "could not read VectorCraft's Cargo.toml at $sha" >&2
    commit_version=
  fi
  if ! release_version=$(gh api "repos/$upstream/contents/Cargo.toml?ref=release" \
    -H 'Accept: application/vnd.github.raw+json' | cargo_version); then
    echo "could not read Cargo.toml on the release branch of $upstream" >&2
    release_version=
  fi
  # Draft releases are listed only when the gh token has push access to the upstream repository.
  if ! release_tags=$(gh api --paginate "repos/$upstream/releases" --jq '.[].tag_name'); then
    echo "could not list the releases of $upstream" >&2
    release_tags=
  fi
  base_version=$(rc_version "" "$commit_version" "$release_version" "$release_tags") || exit $?
fi
if [[ -z $rc ]]; then
  tags=$(gh api --paginate "repos/$repo/tags" --jq '.[].name') || {
    echo "could not list tags in $repo" >&2; exit 1
  }
  releases=$(gh api --paginate "repos/$repo/releases" --jq '.[].tag_name') || {
    echo "could not list releases in $repo" >&2; exit 1
  }
  release_tag=
  if release_source=$(gh api "repos/$repo/contents/RC-SOURCE.txt?ref=release" \
    -H 'Accept: application/vnd.github.raw+json' 2>&1); then
    release_tag=$(sed -n 's/^version=/v/p' <<<"$release_source")
  elif ! grep -qE '\(HTTP 404\)$' <<<"$release_source"; then
    printf 'could not read RC-SOURCE.txt on the release branch of %s\n%s\n' "$repo" "$release_source" >&2
    exit 1
  fi
  highest=0
  while read -r name; do
    [[ $name == "v$base_version-rc."* ]] || continue
    n=${name#"v$base_version-rc."}
    if [[ $n =~ ^[1-9][0-9]*$ ]] && (( n > highest )); then highest=$n; fi
  done <<<"$tags"$'\n'"$releases"$'\n'"$release_tag"
  rc=$((highest + 1))
  [[ $rc =~ ^[1-9][0-9]*$ ]] || { echo "the rc number must be a whole number from 1, not $rc" >&2; exit 2; }
fi
version="$base_version-rc.$rc"
if [[ $dry_run == false ]] && gh release view "v$version" --repo "$repo" --json isDraft --jq .isDraft 2>/dev/null | grep -qx false; then
  echo "v$version is already published in $repo; choose another rc number" >&2
  exit 1
fi
# A candidate for an older VectorCraft commit (a rerun of an older cut) must not become the latest
# release in place of a candidate built from a newer commit.
if [[ $dry_run == false ]]; then
  latest_err=$(mktemp)
  latest_ok=true
  latest_tag=$(gh api "repos/$repo/releases/latest" --jq .tag_name 2>"$latest_err") || latest_ok=false
  latest_log=$(<"$latest_err")
  rm -f "$latest_err"
  if [[ $latest_ok == false ]]; then
    grep -qE '\(HTTP 404\)$' <<<"$latest_log" || {
      printf 'could not read the latest release of %s\n%s\n' "$repo" "$latest_log" >&2; exit 1
    }
  elif [[ $if_newer == true ]] || rc_tag_above "v$version" "$latest_tag"; then
    latest_source=$(gh api "repos/$repo/contents/RC-SOURCE.txt?ref=$latest_tag" \
      -H 'Accept: application/vnd.github.raw+json' | sed -n 's/^vectorcraft=//p') || {
      echo "could not read RC-SOURCE.txt at $latest_tag in $repo" >&2; exit 1
    }
    [[ $latest_source =~ ^[0-9a-f]{40}$ ]] || { echo "RC-SOURCE.txt at $latest_tag names no VectorCraft commit" >&2; exit 1; }
    if status=$(gh api "repos/$upstream/compare/$latest_source...$sha" --jq .status); then
      # A latest release whose commit has diverged does not stop --if-newer: require_newer has found
      # the commit newer than the candidate on the release branch, which may still be building.
      if [[ $if_newer == true && $status =~ ^(identical|behind)$ ]]; then skip_cut "$latest_source" "$latest_tag"; fi
      rc_check_older_source "v$version" "$latest_tag" "$latest_source" "$status" || exit 1
    elif [[ $if_newer == true ]]; then
      echo "could not compare VectorCraft $sha with $latest_source, the source of $latest_tag" >&2
      exit 1
    else
      echo "warning: could not compare VectorCraft $sha with $latest_source, the source of $latest_tag" >&2
    fi
  fi
fi

# The VectorCraft workflows that its Rust code reads with include_str! or include_bytes!.
kept=()
while read -r path; do
  [[ -n $path ]] || continue
  [[ $path != "$workflow" ]] || { echo "VectorCraft's Rust code reads $path, which this script replaces" >&2; exit 1; }
  git cat-file -e "$sha:$path" 2>/dev/null || { echo "VectorCraft's Rust code reads $path, which is not in $sha" >&2; exit 1; }
  # The top-level on: block, from the `on:` line to the next top-level key.
  on=$(git show "$sha:$path" | sed 's/[[:space:]]*#.*//' | awk '/^on[[:space:]]*:/ { p = 1; print; next } p && /^[^[:space:]]/ { exit } p')
  [[ -n $on ]] || { echo "$path has no on: block" >&2; exit 1; }
  if grep -qwE 'release|rc-dry-run|workflow_run' <<<"$on" \
    || { grep -qw push <<<"$on" && ! grep -qE '^[[:space:]]+branches[[:space:]]*:' <<<"$on"; }; then
    echo "$path could start a run in this repository; its triggers:" >&2
    printf '%s\n' "$on" >&2
    exit 1
  fi
  kept+=("$path")
  echo "Keeping VectorCraft's $path, which its Rust code reads at compile time"
done < <(
  git grep -h -o -E 'include_(str|bytes)!\("[^"]*\.github/workflows/[^"]+"' "$sha" -- '*.rs' \
    | sed -E 's#.*(\.github/workflows/[^"]+)"$#\1#' | sort -u || true
)

# The tree: VectorCraft's, without the other workflows, with rc-release.yml, rc-notes.sh and
# RC-SOURCE.txt.
index=$(mktemp)
trap 'rm -f "$index"' EXIT
export GIT_INDEX_FILE=$index
git read-tree "$sha^{tree}"
# -f: the temporary index is compared with this checkout's files, which it does not come from.
git rm --cached -r -q -f --ignore-unmatch -- .github/workflows
for path in "${kept[@]}"; do
  git update-index --add --cacheinfo "100644,$(git rev-parse "$sha:$path"),$path"
done
workflow_blob=$(git rev-parse "HEAD:$workflow")
notes_blob=$(git rev-parse "HEAD:$notes_script")
source_blob=$(printf 'vectorcraft=%s\nversion=%s\ncraft-fonts-ref=%s\n' "$sha" "$version" "$fonts" | git hash-object -w --stdin)
git update-index --add --cacheinfo "100644,$workflow_blob,$workflow"
git update-index --add --cacheinfo "100755,$notes_blob,$notes_script"
git update-index --add --cacheinfo "100644,$source_blob,RC-SOURCE.txt"
tree=$(git write-tree)
unset GIT_INDEX_FILE
commit=$(git commit-tree "$tree" -m "VectorCraft $version release candidate" -m "Built from https://github.com/$upstream/commit/$sha")

echo "Pushing $commit (VectorCraft $sha as $version) to $repo $branch"
if [[ $dry_run == true ]]; then
  git push --force origin "$commit:refs/heads/$branch"
elif ! git push --force-with-lease="refs/heads/$branch:$release_tip" origin "$commit:refs/heads/$branch"; then
  checked_tip=$release_tip
  read_release_tip
  if [[ $release_tip == "$checked_tip" ]]; then
    echo "could not push to the $branch branch of $repo" >&2
    exit 1
  elif [[ $release_tip != "$commit" ]]; then
    if [[ $if_newer == true ]]; then require_newer; fi
    echo "the $branch branch of $repo moved from ${checked_tip:-nothing} to ${release_tip:-nothing} during this cut; run the script again" >&2
    exit 1
  fi
fi
echo "The release candidate builds at https://github.com/$repo/actions/workflows/rc-release.yml?query=branch%3A$branch"
if [[ $dry_run == false ]]; then
  echo "When it passes, the files are at https://github.com/$repo/releases/tag/v$version"
fi
