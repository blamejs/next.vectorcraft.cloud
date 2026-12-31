#!/usr/bin/env bash
# Copy from the bucket what the app of one build loads at its start.
#
# Usage: scripts/copy-build.sh <bucket> <id> <dir>
#
# Copies STATE, the build's index.html and ROLLED_BACK marker, every file the page loads
# (scripts/page-assets.mjs) and the .br copy of each .wasm file among them. The object with the key
# <key> goes to <dir>/<key>. A key the bucket does not hold gets no file, so a check of the copy finds
# it missing. Exits nonzero when a read fails.
#
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in CI, or a `wrangler login` session.
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -eq 3 ]] || die "usage: scripts/copy-build.sh <bucket> <id> <dir>"
bucket=$1 id=$2
[[ $bucket =~ $BUCKET_RE ]] || die "bad bucket name: $bucket"
[[ $id =~ $ID_RE ]] || die "bad build id: $id"
mkdir -p "$3"
dir=$(cd "$3" && pwd -P)

copy() { # <key>
  local code=0
  mkdir -p "$dir/$(dirname "$1")"
  get "$1" "$dir/$1" || code=$?
  [[ $code -eq 0 || $code -eq 2 ]] || die "could not read $1 from $bucket"
}

bucket_check
copy STATE
copy "builds/$id/ROLLED_BACK"
copy "builds/$id/index.html"
page=$dir/builds/$id/index.html
# A page whose files cannot be listed is left to the check, which reports it as wrong.
if [[ -f $page ]] && node "$lib_root/scripts/page-assets.mjs" "$page" >"$work/assets" 2>/dev/null; then
  while IFS=$'\t' read -r path _ <&3; do
    # scripts/publish.sh uploads no other names.
    [[ $path =~ ^[A-Za-z0-9._/-]+$ ]] || continue
    copy "builds/$id/$path"
    if [[ $path == *.wasm ]]; then copy "builds/$id/$path.br"; fi
  done 3<"$work/assets"
fi
echo "copied build $id from $bucket"
