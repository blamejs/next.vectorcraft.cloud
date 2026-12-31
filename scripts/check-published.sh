#!/usr/bin/env bash
# Check a build that scripts/publish.sh has made current.
#
# Usage: scripts/check-published.sh <bucket> <https-url-ending-in-/> <id>
#
# First reads the build back from the bucket: it copies what the app loads at its start
# (scripts/copy-build.sh, for at most READ_SECONDS seconds, default 360, where the system has the
# timeout command), serves the copy with the Worker's code on this computer
# (scripts/serve-copy.mjs) and runs scripts/check.sh on that address.
#
# Then asks the site itself where its root redirects to, until it names the build or SITE_SECONDS
# seconds (default 120) have passed: Worker instances read a new build id within 30 seconds of each
# other. Cloudflare can answer 403 to the addresses of a datacenter, GitHub's runners among them. The
# Worker never answers 403, so after three such answers in a row the check of the copy decides alone.
#
# Exits 0 when the build is good, 1 when it is wrong, and 3 when the script cannot tell: the bucket
# could not be read, or the site did not redirect to the build in time. Writes verdict=good, bad or
# inconclusive to $GITHUB_OUTPUT when that is set.
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -eq 3 && $2 == https://*/ ]] || die "usage: scripts/check-published.sh <bucket> <https-url-ending-in-/> <id>"
bucket=$1 url=$2 id=$3
[[ $bucket =~ $BUCKET_RE ]] || die "bad bucket name: $bucket"
[[ $id =~ $ID_RE ]] || die "bad build id: $id"
scripts=$lib_root/scripts

finish() { # <verdict> <message>
  if [[ -n ${GITHUB_OUTPUT:-} ]]; then echo "verdict=$1" >>"$GITHUB_OUTPUT"; fi
  case $1 in
    good) echo "ok: $2"; exit 0 ;;
    bad) echo "error: $2" >&2; exit 1 ;;
    *) echo "error: cannot tell whether build $id is good: $2" >&2; exit 3 ;;
  esac
}

limited() { # <seconds> <command...>
  if command -v timeout >/dev/null; then timeout "$@"; else shift; "$@"; fi
}

code=0
limited "${READ_SECONDS:-360}" "$scripts/copy-build.sh" "$bucket" "$id" "$work/copy" || code=$?
if [[ $code -ne 0 ]]; then finish inconclusive "$bucket could not be read (exit $code)"; fi
# The verdict of the copy goes to a file of its own. Only an explicit "bad" says that the build is
# wrong: a check that did not run to its end exits with 1 as well.
: >"$work/verdict"
CHECK_SECONDS=120 GITHUB_OUTPUT=$work/verdict node "$scripts/serve-copy.mjs" "$work/copy" bash "$scripts/check.sh" --once "{}" "$id" || code=$?
case $(cat "$work/verdict") in
  verdict=good) ;;
  verdict=bad) finish bad "build $id in $bucket is wrong" ;;
  *) finish inconclusive "the check of the copy ended without a result (exit $code)" ;;
esac

refused=0
deadline=$((SECONDS + ${SITE_SECONDS:-120}))
while :; do
  : >"$work/root.h"
  status=$(curl -sS --max-time 20 -D "$work/root.h" -o /dev/null -w '%{http_code}' -H 'Cache-Control: no-cache' "$url" 2>"$work/curl.err") || status=000
  location=$(tr -d '\r' <"$work/root.h" | awk -F': ' 'tolower($1) == "location" { v = $2 } END { print v }')
  if [[ $status == 302 && ($location == "/b/$id/" || $location == "${url}b/$id/") ]]; then
    finish good "$url redirects to build $id, which is good in $bucket"
  fi
  if [[ $status == 403 ]]; then refused=$((refused + 1)); else refused=0; fi
  if [[ $refused -ge 3 ]]; then
    if [[ -n ${GITHUB_ACTIONS:-} ]]; then echo "::notice::build $id was checked in the bucket only: the site answers 403 to this runner"; fi
    finish good "build $id is good in $bucket; $url answers 403 to this computer"
  fi
  if [[ $SECONDS -ge $deadline ]]; then finish inconclusive "$url answered $status${location:+ to $location}, not a redirect to /b/$id/"; fi
  echo "not yet: $url answered $status${location:+ to $location}" >&2
  sleep 10
done
