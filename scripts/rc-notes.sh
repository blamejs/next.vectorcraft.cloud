#!/usr/bin/env bash
# Print the release notes of a VectorCraft release candidate: the pull requests merged since the
# previous candidate, then, in the form of the notes GitHub generates for storytold/vectorcraft
# releases, the pull requests merged since the previous release, the new contributors among their
# authors, and a link to the full comparison.
#
# Usage: scripts/rc-notes.sh <vectorcraft-commit> <version> [<previous-tag>]
#
#   <vectorcraft-commit>  the full storytold/vectorcraft commit the candidate is built from
#   <version>             the candidate's version, X.Y.Z-rc.N
#   <previous-tag>        the release to list changes from (default: the highest vX.Y.Z release of
#                         storytold/vectorcraft below X.Y.Z that is neither a draft nor a
#                         prerelease and does not already contain the commit; with no such
#                         release, the notes are only a link to the commit's history)
#
# The previous candidate is the published X.Y.Z-rc.M release of blamejs/next.vectorcraft.cloud with
# the highest M below N, drafts left out. Its VectorCraft commit is the one the first line of its
# notes names after "built from". Its section holds the pull requests of the full list whose merge
# commit is not in that candidate. There is no such section when no candidate comes before N, when
# its notes name no commit, or when that commit is not an ancestor of <vectorcraft-commit>.
#
# Both lists have the newest pull request first, by merge time, then by number.
#
# As in GitHub's generated notes:
# - A pull request is listed when its merge commit is in the comparison <previous-tag>...<commit>.
#   Pull requests merged together in one batch share the batch's merge commit.
# - A bot's login ends in [bot], and a deleted account shows as ghost.
# - An author is a new contributor when none of their merged pull requests is missing from the list,
#   pull requests merged after the commit included. Notes made later for the same commit can
#   therefore credit fewer new contributors, as GitHub's do.
# Unlike GitHub's notes, which read only the first 5,000 commits of a comparison, the notes cover
# all of its commits. Each listed pull request whose body lists the pull requests it lands (a line
# "Lands N approved pull request(s) together." followed by one
# - [vectorcraft#N](https://github.com/storytold/vectorcraft/pull/N) line each) is followed by an
# indented "lands:" line for each of them, with its title, author and link. A landed number that is
# not a pull request gets the link only, and a warning.
# When the notes would pass GitHub's limit of 125,000 characters for a release body, or
# RC_NOTES_LIMIT characters when that is set, the oldest pull requests of the full list are left
# out, then the oldest new contributors, then the oldest pull requests of the first section. A line
# in each shortened section says how many are missing and links to the full comparison.
#
# The script reads public data through an authenticated gh (GH_TOKEN in CI) and fetches VectorCraft's
# commit history, without its files, with git. It prints the notes to stdout only when every request
# succeeded.
# The $ names in single quotes are GraphQL and jq variables:
# shellcheck disable=SC2016
set -euo pipefail

upstream=storytold/vectorcraft
owner=${upstream%/*}
name=${upstream#*/}
candidates=blamejs/next.vectorcraft.cloud
limit=${RC_NOTES_LIMIT-125000}

[[ $# -ge 2 && $# -le 3 ]] || { echo "usage: scripts/rc-notes.sh <vectorcraft-commit> <version> [<previous-tag>]" >&2; exit 2; }
source=$1
version=$2
prev=${3:-}
[[ $# -lt 3 || -n $prev ]] || { echo "the previous tag is empty; leave it out to pick the previous release" >&2; exit 2; }
[[ $source =~ ^[0-9a-f]{40}$ ]] || { echo "the VectorCraft commit must be a full 40-character SHA, not $source" >&2; exit 2; }
[[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-rc\.[1-9][0-9]*$ ]] || { echo "the version must look like 0.27.0-rc.1, not $version" >&2; exit 2; }
base=${version%%-*}
[[ $limit =~ ^[1-9][0-9]*$ ]] || { echo "RC_NOTES_LIMIT must be a positive whole number, not $limit" >&2; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tab=$'\t'

# iso <epoch>: the UTC time as GitHub writes it (GNU date, then BSD date).
iso() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ
}

# url_part <text>: the text with %, # and ? percent-encoded, for a part of a URL path.
url_part() {
  local s=${1//\%/%25}
  s=${s//\#/%23}
  printf '%s' "${s//\?/%3F}"
}

# print_only <line>: prints the line as the whole of the notes and exits, or fails when it is over
# the limit.
print_only() {
  (($(printf '%s\n' "$1" | wc -c) <= limit)) || { echo "the notes do not fit in $limit characters" >&2; exit 1; }
  printf '%s\n' "$1"
  exit 0
}

if ! found=$(gh api "repos/$upstream/commits/$source" --jq .sha 2>"$work/commit.err"); then
  grep -qE 'HTTP (404|422)' "$work/commit.err" || { cat "$work/commit.err" >&2; echo "could not look up the commit $source in $upstream" >&2; exit 1; }
  found=
fi
[[ $found == "$source" ]] || { echo "$source is not a commit of $upstream" >&2; exit 2; }

# The previous release.
if [[ -z $prev ]]; then
  gh api --paginate "repos/$upstream/releases?per_page=100" \
    --jq '.[] | select((.draft | not) and (.prerelease | not)) | .tag_name' >"$work/releases" || {
    echo "could not list the releases of $upstream" >&2; exit 1
  }
  while read -r tag; do
    [[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || continue
    [[ ${tag#v} != "$base" && $(printf '%s\n%s\n' "${tag#v}" "$base" | sort -V | tail -n 1) == "$base" ]] || continue
    # "behind" and "identical" mean the release already contains the commit.
    status=$(gh api "repos/$upstream/compare/$tag...$source" --jq .status) || {
      echo "could not compare $tag with $source in $upstream" >&2; exit 1
    }
    if [[ $status != behind && $status != identical ]]; then
      prev=$tag
      break
    fi
  done < <(sort -V -r "$work/releases")
  if [[ -z $prev ]]; then
    # GitHub's notes for a first release link to the history instead of a comparison.
    echo "warning: no release of $upstream below $base comes before $source, so no pull request is listed" >&2
    print_only "**Full Changelog**: https://github.com/$upstream/commits/$source"
  fi
else
  if ! ref=$(gh api "repos/$upstream/git/ref/tags/$(url_part "$prev")" --jq .ref 2>"$work/ref.err"); then
    grep -q 'HTTP 404' "$work/ref.err" || { cat "$work/ref.err" >&2; echo "could not look up the tag $prev in $upstream" >&2; exit 1; }
    ref=
  fi
  [[ $ref == "refs/tags/$prev" ]] || { echo "$prev is not a tag of $upstream" >&2; exit 2; }
fi
echo "Listing the pull requests from $prev to $source" >&2
prev_url=$(url_part "$prev")

# The commits of the comparison, with their committer times. They come from the commit history,
# fetched without files, because GitHub's compare endpoint lists at most 10,000 commits and does not
# say when there are more.
upstream_git() {
  GIT_TERMINAL_PROMPT=0 git --git-dir="$work/history" -c gc.auto=0 -c maintenance.auto=false "$@" </dev/null
}
git init --quiet --bare "$work/history" </dev/null
upstream_git fetch --quiet --no-tags --filter=tree:0 "https://github.com/$upstream.git" \
  "$source" "refs/tags/$prev:refs/tags/$prev" || { echo "could not fetch the history of $upstream" >&2; exit 1; }
upstream_git log --format='%H %ct' "refs/tags/$prev..$source" >"$work/commits"
awk '{ print $1 }' "$work/commits" >"$work/shas"
compare_url="https://github.com/$upstream/compare/$prev_url...$source"
changelog="**Full Changelog**: $compare_url"
[[ -s $work/shas ]] || print_only "$changelog"

# The previous candidate and the commits it does not have.
gh api --paginate "repos/$candidates/releases?per_page=100" \
  --jq '.[] | [.draft, .tag_name, (.body // "" | split("\n")[0])] | @tsv' >"$work/candidates" || {
  echo "could not list the releases of $candidates" >&2; exit 1
}
built_from="built from https://github\.com/$upstream/commit/([0-9a-f]{40})"
number=0
candidate_source=
while IFS=$tab read -r draft tag line; do
  [[ $draft == false && $tag == "v$base-rc."* ]] || continue
  rc=${tag#"v$base-rc."}
  [[ $rc =~ ^[1-9][0-9]*$ ]] || continue
  ((rc < ${version##*.} && rc > number)) || continue
  number=$rc
  if [[ $line =~ $built_from ]]; then candidate_source=${BASH_REMATCH[1]}; else candidate_source=; fi
done <"$work/candidates"
candidate=
if ((number > 0)); then
  upstream_git rev-list "$source" >"$work/ancestors"
  if [[ -z $candidate_source ]]; then
    echo "warning: the notes of $base-rc.$number name no VectorCraft commit, so the changes since it are not listed" >&2
  elif ! grep -qxF "$candidate_source" "$work/ancestors"; then
    echo "warning: $base-rc.$number was built from $candidate_source, which is not an ancestor of $source, so the changes since it are not listed" >&2
  else
    candidate=$base-rc.$number
    upstream_git rev-list "$candidate_source..$source" >"$work/candidate-shas"
  fi
fi

# Every merged pull request updated since a day before the oldest of those commits. A pull request
# is merged no earlier than its merge commit was committed, and updated no earlier than it was
# merged. A second pass reads the pull requests updated while the first one ran.
oldest=$(awk 'NR == 1 || $2 < min { min = $2 } END { print min }' "$work/commits")
since=$(iso $((oldest - 86400)))
started=$(iso $(($(date -u +%s) - 600)))
# list_merged <since>: appends the merged pull requests updated at or after <since> to $work/prs.
list_merged() {
  local cursor='' more last
  local args
  while :; do
    args=(-F owner="$owner" -F name="$name" -f query='
      query($owner: String!, $name: String!, $after: String) {
        repository(owner: $owner, name: $name) {
          pullRequests(states: MERGED, first: 100, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
            pageInfo { hasNextPage endCursor }
            nodes { number title mergedAt updatedAt mergeCommit { oid } author { login __typename } }
          }
        }
      }')
    [[ -z $cursor ]] || args+=(-f after="$cursor")
    gh api graphql "${args[@]}" --jq '.data.repository.pullRequests
      | "page\t\(.pageInfo.hasNextPage)\t\(.pageInfo.endCursor)",
        (.nodes[] | [.mergedAt, .number, (.mergeCommit.oid // "-"), .updatedAt,
          (if .author == null then "ghost" elif .author.__typename == "Bot" then "\(.author.login)[bot]" else .author.login end),
          .title] | @tsv)' >"$work/page" || return 1
    IFS=$tab read -r _ more cursor <"$work/page" || return 1
    tail -n +2 "$work/page" >>"$work/prs" || return 1
    last=$(tail -n +2 "$work/page" | tail -n 1 | cut -f4)
    [[ $more == true && -n $last && ! $last < $1 ]] || return 0
  done
}
: >"$work/prs"
list_merged "$since" || { echo "could not list the merged pull requests of $upstream" >&2; exit 1; }
list_merged "$started" || { echo "could not list the merged pull requests of $upstream" >&2; exit 1; }

# The pull requests whose merge commit is in the comparison, by merge time and number.
# The second pass's copy of a pull request replaces the first's.
awk -F '\t' 'NR == FNR { in_range[$1] = 1; next } in_range[$3] { row[$2] = $0 } END { for (n in row) print row[n] }' \
  "$work/shas" "$work/prs" | sort -t "$tab" -k1,1 -k2,2n >"$work/listed.titles"
[[ -s $work/listed.titles || -n $candidate ]] || print_only "$changelog"

# The bodies of the listed pull requests, read in one query per 50 and added to each as a seventh
# field, escaped by @tsv.
: >"$work/bodies"
cut -f2 "$work/listed.titles" | split -l 50 - "$work/numbers."
for chunk in "$work"/numbers.*; do
  [[ -s $chunk ]] || continue
  query='query { repository(owner: "'"$owner"'", name: "'"$name"'") {'
  while read -r number; do
    query+=" p$number: pullRequest(number: $number) { number body }"
  done <"$chunk"
  query+=' } }'
  gh api graphql -f query="$query" --jq '.data.repository[] | [.number, (.body // "")] | @tsv' >>"$work/bodies" </dev/null || {
    echo "could not read the bodies of the listed pull requests" >&2; exit 1
  }
done
awk -F '\t' 'FILENAME == ARGV[1] { body[$1] = $2; next } { print $0 "\t" body[$2] }' \
  "$work/bodies" "$work/listed.titles" >"$work/listed.bodies"

# The pull requests that listed batches land. A batch's body has a line "Lands N approved pull
# request(s) together." followed by one line for each pull request it lands,
# - [vectorcraft#N](https://github.com/storytold/vectorcraft/pull/N). The seventh field of each
# listed pull request, its body, becomes the numbers it lands, separated by commas.
awk -F '\t' -v OFS='\t' -v name="$name" -v upstream="$upstream" '
  BEGIN { item = "^- \\[" name "#[0-9]+\\]\\(https://github\\.com/" upstream "/pull/[0-9]+\\)[ \t]*$" }
  {
    # The body comes escaped by @tsv. An escaped backslash becomes \034, which no line that is
    # read here contains, and \n, \t and \r become a line feed, a tab and nothing.
    body = $7
    gsub(/\\\\/, "\034", body)
    gsub(/\\n/, "\n", body)
    gsub(/\\t/, "\t", body)
    gsub(/\\r/, "", body)
    n = split(body, line, "\n")
    batch = 0
    found = ""
    # The list ends at the first line after the heading that is neither empty nor an item. An item
    # whose two numbers differ, or whose number has a leading zero or more than nine digits, is
    # left out.
    for (i = 1; i <= n; i++) {
      if (!batch) {
        batch = line[i] ~ /^Lands [0-9]+ approved pull requests? together\./
        continue
      }
      if (line[i] ~ /^[ \t]*$/) continue
      if (line[i] !~ item) break
      shown = line[i]
      sub(/^- \[[^#]*#/, "", shown)
      sub(/\].*/, "", shown)
      linked = line[i]
      sub(/.*\/pull\//, "", linked)
      sub(/\).*/, "", linked)
      if (shown == linked && shown !~ /^0/ && length(shown) <= 9) found = found (found == "" ? "" : ",") shown
    }
    $7 = found
    print
  }' "$work/listed.bodies" >"$work/listed"

# Their numbers, authors and titles come from the merged pull requests read above, and the others
# from one query per 50.
awk -F '\t' '{ n = split($7, landed, ","); for (i = 1; i <= n; i++) if (landed[i] != $2) print landed[i] }' "$work/listed" |
  sort -u >"$work/landed"
awk -F '\t' 'FILENAME == ARGV[1] { want[$1] = 1; next } want[$2] { row[$2] = $2 "\t" $5 "\t" $6 } END { for (n in row) print row[n] }' \
  "$work/landed" "$work/prs" >"$work/landed-info"
cut -f1 "$work/landed-info" | sort -u | comm -23 "$work/landed" - >"$work/landed-missing"
# describe_landed <file>: appends the number, author and title of each pull request in the file, one
# number a line, to $work/landed-info. A number that is not a pull request is left out.
describe_landed() {
  local query number
  query='query { repository(owner: "'"$owner"'", name: "'"$name"'") {'
  while read -r number; do
    query+=" p$number: issueOrPullRequest(number: $number) { ... on PullRequest { number title author { login __typename } } }"
  done <"$1"
  query+=' } }'
  gh api graphql -f query="$query" --jq '.data.repository[] | select(.number != null)
    | [.number, (if .author == null then "ghost" elif .author.__typename == "Bot" then "\(.author.login)[bot]" else .author.login end),
      .title] | @tsv' >"$work/described" 2>"$work/described.err" </dev/null || return 1
  cat "$work/described" >>"$work/landed-info"
}
[[ ! -s $work/landed-missing ]] || split -l 50 "$work/landed-missing" "$work/landed-missing."
for chunk in "$work"/landed-missing.*; do
  [[ -s $chunk ]] || continue
  describe_landed "$chunk" && continue
  # A number that resolves to nothing fails the whole request, so the numbers are read again one at
  # a time.
  while read -r number; do
    printf '%s\n' "$number" >"$work/one"
    describe_landed "$work/one" && continue
    grep -q 'Could not resolve to an issue or pull request' "$work/described.err" || {
      cat "$work/described.err" >&2; echo "could not read the pull requests that the listed batches land" >&2; exit 1
    }
  done <"$chunk"
done
# A landed number that is not a pull request keeps its line, with the link only.
cut -f1 "$work/landed-info" | sort -u | comm -23 "$work/landed" - >"$work/landed-missing"
while read -r number; do
  echo "warning: a listed batch lands $number, which is not a pull request of $upstream" >&2
done <"$work/landed-missing"

# New contributors: listed authors without a merged pull request outside the list, in the order
# their first pull request is listed. An author is not new when the search counts more merged pull
# requests by them than the list holds, or when one of their pull requests that the search returns
# (at most 1,000) is merged and not listed. The merge state is read from the pull requests, which
# can be newer than the search index.
: >"$work/new"
awk -F '\t' '$5 != "ghost" { if (!seen[$5]++) { order[++n] = $5; first[$5] = $2 }; count[$5]++ }
  END { for (i = 1; i <= n; i++) print order[i] "\t" first[order[i]] "\t" count[order[i]] }' "$work/listed" >"$work/authors"
cut -f2 "$work/listed" | sort -u >"$work/listed-numbers"
# search_for <login>: the search qualifier for the login's pull requests.
search_for() {
  if [[ $1 == *'[bot]' ]]; then printf 'repo:%s is:pr author:app/%s' "$upstream" "${1%'[bot]'}"; else printf 'repo:%s is:pr author:%s' "$upstream" "$1"; fi
}
: >"$work/authors.none"
[[ ! -s $work/authors ]] || split -l 25 "$work/authors" "$work/authors."
for chunk in "$work"/authors.*; do
  [[ -s $chunk ]] || continue
  query='query {'
  i=0
  while IFS=$tab read -r login _ _; do
    query+=" a$i: search(type: ISSUE, first: 100, query: \"$(search_for "$login")\") { pageInfo { hasNextPage } nodes { ... on PullRequest { number mergedAt } } }"
    query+=" m$i: search(type: ISSUE, first: 0, query: \"$(search_for "$login") is:merged\") { issueCount }"
    i=$((i + 1))
  done <"$chunk"
  query+=' }'
  gh api graphql -f query="$query" --jq '.data | to_entries[] | .key[1:] as $i
    | if .key[0:1] == "m" then "count\t\($i)\t\(.value.issueCount)"
      else "more\t\($i)\t\(.value.pageInfo.hasNextPage)", (.value.nodes[] | select(.mergedAt != null) | "merged\t\($i)\t\(.number)")
      end' >"$work/found" || {
    echo "could not search the pull requests of the listed authors" >&2; exit 1
  }
  i=0
  while IFS=$tab read -r login number listed; do
    count=$(awk -F '\t' -v i="$i" '$1 == "count" && $2 == i { print $3 }' "$work/found")
    [[ $count =~ ^[0-9]+$ ]] || { echo "the search gave no count for $login" >&2; exit 1; }
    awk -F '\t' -v i="$i" '$1 == "merged" && $2 == i { print $3 }' "$work/found" | sort -u >"$work/merged"
    if ((count > listed)) || [[ -n $(comm -23 "$work/merged" "$work/listed-numbers") ]]; then
      i=$((i + 1))
      continue
    fi
    more=$(awk -F '\t' -v i="$i" '$1 == "more" && $2 == i { print $3 }' "$work/found")
    [[ $more == true || $more == false ]] || { echo "the search gave no result for $login" >&2; exit 1; }
    if [[ $more == true ]]; then
      gh api graphql --paginate -f q="$(search_for "$login")" -f query='
        query($q: String!, $endCursor: String) {
          search(type: ISSUE, first: 100, query: $q, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes { ... on PullRequest { number mergedAt } }
          }
        }' --jq '.data.search.nodes[] | select(.mergedAt != null) | .number' | sort -u >"$work/merged" || {
        echo "could not search the pull requests of $login" >&2; exit 1
      }
    fi
    if [[ -z $(comm -23 "$work/merged" "$work/listed-numbers") ]]; then
      printf '* @%s made their first contribution in https://github.com/%s/pull/%s\n' "$login" "$upstream" "$number" >>"$work/new"
    fi
    i=$((i + 1))
  done <"$chunk"
done

# The notes. Lengths are counted in bytes, which is never less than the count in characters.
# print_lines: the list lines of the rows of $work/listed on stdin, the newest pull request first.
# The titles come escaped by jq's @tsv (\\, \t, \n and \r). A backslash is unescaped; a tab, line feed or
# carriage return becomes a space, so each title stays on its own list line and cannot add lines to the notes.
# Under a batch, an indented line names each pull request it lands, in the order of its body.
print_lines() {
  sort -t "$tab" -k1,1r -k2,2nr | awk -F '\t' -v repo="$upstream" '
  function unescape(s,   out, i, c) {
    out = ""
    for (i = 1; i <= length(s); i++) {
      c = substr(s, i, 1)
      if (c == "\\" && i < length(s)) {
        c = substr(s, ++i, 1)
        if (c == "t" || c == "n" || c == "r") c = " "
      }
      out = out c
    }
    return out
  }
  FILENAME == ARGV[1] { author[$1] = $2; title[$1] = $3; next }
  {
    printf "* %s by @%s in https://github.com/%s/pull/%s\n", unescape($6), $5, repo, $2
    n = split($7, landed, ",")
    delete shown
    for (i = 1; i <= n; i++) {
      if (landed[i] == $2 || shown[landed[i]]++) continue
      if (!(landed[i] in title)) printf "  * lands: https://github.com/%s/pull/%s\n", repo, landed[i]
      else printf "  * lands: %s by @%s in https://github.com/%s/pull/%s\n", unescape(title[landed[i]]), author[landed[i]], repo, landed[i]
    }
  }' "$work/landed-info" -
}
print_lines <"$work/listed" >"$work/lines"
: >"$work/recent"
if [[ -n $candidate ]]; then
  awk -F '\t' 'FILENAME == ARGV[1] { recent[$1] = 1; next } recent[$3]' "$work/candidate-shas" "$work/listed" |
    print_lines >"$work/recent"
fi
# print_section <name>: the entries of the section and, when some are left out, the line that says so.
print_section() {
  cat "$work/$1"
  [[ -s $work/$1.omitted ]] || return 0
  [[ ! -s $work/$1 ]] || printf '\n'
  cat "$work/$1.omitted"
}
write_notes() {
  if [[ -n $candidate ]]; then
    printf "## What's Changed since %s\n" "$candidate"
    if [[ -s $work/recent || -s $work/recent.omitted ]]; then
      print_section recent
    else
      printf 'No pull requests were merged since %s.\n' "$candidate"
    fi
    printf '\n'
  fi
  printf "## What's Changed since %s\n" "$prev"
  if [[ -s $work/lines || -s $work/lines.omitted ]]; then
    print_section lines
  else
    printf 'No pull requests were merged since %s.\n' "$prev"
  fi
  printf '\n'
  if [[ -s $work/new || -s $work/new.omitted ]]; then
    printf '## New Contributors\n'
    print_section new
  fi
  printf '\n%s\n' "$changelog"
}
# keep_within <file> <bytes>: the first entries of the file that fit in <bytes>. An entry is a line
# and the indented lines that follow it, so a batch is kept or cut with the lines under it.
keep_within() {
  LC_ALL=C awk -v budget="$2" '
    function flush() {
      if (used + size > budget) { full = 1; return }
      used += size
      printf "%s", entry
      entry = ""
      size = 0
    }
    !/^  / && size > 0 { flush(); if (full) exit }
    { entry = entry $0 "\n"; size += length($0) + 1 }
    END { if (!full && size > 0) flush() }' "$1"
}
# keep_last_within <file> <bytes>: the last lines of the file that fit in <bytes>.
keep_last_within() {
  { printf '\n'; cat "$1"; } | tail -c $(($2 + 1)) | LC_ALL=C tail -n +2
}
# omission <count> <thing>: the line that says how many older entries are left out.
omission() {
  local verb='s are'
  (($1 != 1)) || verb=' is'
  printf '_%s older %s%s not listed here. See the [full comparison](%s)._\n' "$1" "$2" "$verb" "$compare_url"
}
entries() {
  awk '!/^  / { n++ } END { print n + 0 }' "$1"
}
# shorten <section> <thing> <keeper>: when the notes are over the limit, leaves out the oldest
# entries of the section, as few as possible.
shorten() {
  local file="$work/$1" total left fewer
  [[ -s $file ]] && (($(write_notes | wc -c) > limit)) || return 0
  total=$(entries "$file")
  mv "$file" "$file.all"
  fit "$total" "$@"
  fewer=$((left - 1))
  # The line for one missing entry fewer can be shorter, which can leave room for that entry.
  if ((fewer > 0)); then
    fit "$fewer" "$@"
    ((left > fewer)) || return 0
  fi
  fit $((fewer + 1)) "$@"
}
# fit <count> <section> <thing> <keeper>: keeps the entries of the section that fit beside the line
# for <count> missing entries, and sets left to the number that are left out.
fit() {
  local file="$work/$2" budget
  : >"$file"
  omission "$1" "$3" >"$file.omitted"
  # One character is for the blank line between the entries and the line that says how many are missing.
  budget=$((limit - $(write_notes | wc -c) - 1))
  ((budget <= 0)) || "$4" "$file.all" "$budget" >"$file"
  left=$((total - $(entries "$file")))
}
shorten lines "pull request" keep_within
shorten new "new contributor" keep_last_within
shorten recent "pull request" keep_within
write_notes >"$work/notes"
(($(wc -c <"$work/notes") <= limit)) || { echo "the notes do not fit in $limit characters" >&2; exit 1; }
cat "$work/notes"
