#!/usr/bin/env bash
# Cut a VectorCraft release candidate: push VectorCraft's tree at one commit to the `release`
# branch of this repository, which starts .github/workflows/rc-release.yml.
#
# Usage: scripts/cut-rc.sh [--dry-run] [--version X.Y.Z] [<vectorcraft-ref> [<rc-number>]]
#
#   <vectorcraft-ref>  a branch, tag or commit of storytold/vectorcraft (default: main)
#   <rc-number>        N in X.Y.Z-rc.N (default: one more than the highest candidate number for
#                      X.Y.Z in this repository's vX.Y.Z-rc.* tags, releases including drafts,
#                      and RC-SOURCE.txt at the tip of the release branch)
#   --version X.Y.Z    the version the candidate is for (default: the minor version after the
#                      version in VectorCraft's Cargo.toml at that commit, so 0.25.3 gives 0.26.0)
#   --dry-run          push to `rc-dry-run` instead: every platform except macOS is built, nothing
#                      is signed and no release is made
#
# Run it from a clone of this repository, with the branch checked out whose
# .github/workflows/rc-release.yml should build the candidate (normally main, up to date). It
# needs git and an authenticated gh, and pushes with your own git credentials: a workflow's
# GITHUB_TOKEN may not push workflow files.
#
# The pushed commit has no parent. Its tree is VectorCraft's tree at the commit, plus
# .github/workflows/rc-release.yml from HEAD and RC-SOURCE.txt, which names the VectorCraft commit,
# the version and the craft-fonts commit pinned in VectorCraft's release.yml. VectorCraft's
# workflows are removed (its release.yml also runs on pushes to `release`), except the ones its
# Rust code reads at compile time (xtask reads ci.yml). The script stops when one of those could
# start a run here: when its `on:` block names release, rc-dry-run or workflow_run, or has a push
# trigger without a branches filter. VectorCraft's packaging/web/package.sh moves to
# packaging/web/package-vectorcraft.sh, and scripts/rc-web-package.sh from HEAD takes its place: it
# adds swap on a GitHub-hosted runner and then runs VectorCraft's script. The working tree and the
# index are not changed.
set -euo pipefail

upstream=storytold/vectorcraft
branch=release
dry_run=false
base_version=
while [[ $# -gt 0 ]]; do
  case $1 in
    --dry-run) dry_run=true; branch="rc-dry-run"; shift ;;
    --version)
      [[ $# -ge 2 ]] || { echo "--version needs a value" >&2; exit 2; }
      base_version=$2; shift 2 ;;
    -h | --help) sed -n '2,30p' "$0"; exit 0 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[[ $# -le 2 ]] || { echo "usage: scripts/cut-rc.sh [--dry-run] [--version X.Y.Z] [<vectorcraft-ref> [<rc-number>]]" >&2; exit 2; }
ref=${1:-main}
rc=${2:-}

root=$(git rev-parse --show-toplevel)
cd "$root"
repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
case $(git remote get-url origin) in
  *"$repo" | *"$repo.git" | *"$repo/") ;;
  *) echo "the origin remote is not $repo" >&2; exit 1 ;;
esac
workflow=.github/workflows/rc-release.yml
git cat-file -e "HEAD:$workflow" 2>/dev/null || { echo "HEAD has no $workflow" >&2; exit 1; }
web_wrapper=scripts/rc-web-package.sh
git cat-file -e "HEAD:$web_wrapper" 2>/dev/null || { echo "HEAD has no $web_wrapper" >&2; exit 1; }

# The VectorCraft commit.
sha=$(gh api "repos/$upstream/commits/$ref" --jq .sha)
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "could not resolve $upstream $ref: $sha" >&2; exit 1; }
echo "VectorCraft $ref is $sha"
git fetch --quiet --no-tags --depth 1 "https://github.com/$upstream.git" "$sha"
git cat-file -e "$sha^{commit}"

# The craft-fonts commit that VectorCraft's own release workflow builds with.
fonts=$(git show "$sha:.github/workflows/release.yml" | grep -oE 'craft-fonts-ref:[[:space:]]*[0-9a-f]{40}' | grep -oE '[0-9a-f]{40}' | head -n 1 || true)
[[ -n $fonts ]] || { echo "no craft-fonts-ref in VectorCraft's release.yml at $sha" >&2; exit 1; }

# The version: X.Y.Z-rc.N.
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
if [[ -z $base_version ]]; then
  cargo=$(git show "$sha:Cargo.toml" | sed -n '/^\[workspace\.package\]/,/^\[/s/^version[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  cargo=${cargo%%-*}
  [[ $cargo =~ $semver ]] || { echo "could not read the version from VectorCraft's Cargo.toml at $sha: $cargo" >&2; exit 1; }
  base_version="${BASH_REMATCH[1]}.$((BASH_REMATCH[2] + 1)).0"
  echo "VectorCraft's Cargo.toml has $cargo; the candidate is for $base_version"
fi
[[ $base_version =~ $semver ]] || { echo "--version must look like 0.26.0, not $base_version" >&2; exit 2; }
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
fi
[[ $rc =~ ^[1-9][0-9]*$ ]] || { echo "the rc number must be a whole number from 1, not $rc" >&2; exit 2; }
version="$base_version-rc.$rc"
if [[ $dry_run == false ]] && gh release view "v$version" --repo "$repo" --json isDraft --jq .isDraft 2>/dev/null | grep -qx false; then
  echo "v$version is already published in $repo; choose another rc number" >&2
  exit 1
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

# The tree: VectorCraft's, without the other workflows, with rc-release.yml and RC-SOURCE.txt.
index=$(mktemp)
trap 'rm -f "$index"' EXIT
export GIT_INDEX_FILE=$index
git read-tree "$sha^{tree}"
# -f: the temporary index is compared with this checkout's files, which it does not come from.
git rm --cached -r -q -f --ignore-unmatch -- .github/workflows
for path in "${kept[@]}"; do
  git update-index --add --cacheinfo "100644,$(git rev-parse "$sha:$path"),$path"
done
# The web build: this repository's wrapper as packaging/web/package.sh, VectorCraft's script beside it.
web=packaging/web/package.sh
web_moved=packaging/web/package-vectorcraft.sh
web_entry=$(git ls-tree "$sha" -- "$web")
[[ -n $web_entry ]] || { echo "VectorCraft has no $web at $sha" >&2; exit 1; }
if git cat-file -e "$sha:$web_moved" 2>/dev/null; then
  echo "VectorCraft already has $web_moved at $sha" >&2
  exit 1
fi
git update-index --add --cacheinfo "${web_entry%% *},$(git rev-parse "$sha:$web"),$web_moved"
git update-index --add --cacheinfo "100755,$(git rev-parse "HEAD:$web_wrapper"),$web"
workflow_blob=$(git rev-parse "HEAD:$workflow")
source_blob=$(printf 'vectorcraft=%s\nversion=%s\ncraft-fonts-ref=%s\n' "$sha" "$version" "$fonts" | git hash-object -w --stdin)
git update-index --add --cacheinfo "100644,$workflow_blob,$workflow"
git update-index --add --cacheinfo "100644,$source_blob,RC-SOURCE.txt"
tree=$(git write-tree)
unset GIT_INDEX_FILE
commit=$(git commit-tree "$tree" -m "VectorCraft $version release candidate" -m "Built from https://github.com/$upstream/commit/$sha")

echo "Pushing $commit (VectorCraft $sha as $version) to $repo $branch"
git push --force origin "$commit:refs/heads/$branch"
echo "The release candidate builds at https://github.com/$repo/actions/workflows/rc-release.yml?query=branch%3A$branch"
if [[ $dry_run == false ]]; then
  echo "When it passes, the files are at https://github.com/$repo/releases/tag/v$version"
fi
