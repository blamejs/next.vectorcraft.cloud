# shellcheck shell=bash
# The default version of a release candidate; sourced by cut-rc.sh and test/rc-version.test.js.

# X.Y.Z with at most nine digits in each part, so Bash arithmetic on a part cannot overflow.
RC_SEMVER='^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$'
RC_EXPLICIT_VERSION='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
# X.Y.Z-dev or X.Y.Z-dev.N, with or without build metadata.
RC_DEV_VERSION='^[0-9.]+-dev(\.[0-9]+)?(\+[0-9A-Za-z.-]+)?$'

# version_newer <a> <b>: succeeds when the X.Y.Z version a is higher than b.
version_newer() {
  local a b i
  IFS=. read -r -a a <<<"$1"
  IFS=. read -r -a b <<<"$2"
  for i in 0 1 2; do
    if ((a[i] > b[i])); then return 0; fi
    if ((a[i] < b[i])); then return 1; fi
  done
  return 1
}

# rc_default_version <commit-version> <release-branch-version> <release-tags>
# Prints the minor version after the newest of three versions: the Cargo.toml version at the
# VectorCraft commit, the Cargo.toml version on VectorCraft's release branch, and the highest vX.Y.Z
# in <release-tags> (tag names, one per line). The function skips tags without the v prefix and tags
# with any suffix, including -rc.1 and -nightly.*. It strips prerelease suffixes and build metadata
# from Cargo.toml versions before comparing them (0.26.0-beta.1 and 0.26.0+build.1 both count as 0.26.0).
# A commit version with the suffix -dev names the release the commit is for: 0.29.0-dev prints 0.29.0.
# It is left out when the release branch or a release already holds that version or a higher one.
# An empty argument means that source could not be read. Each input and the one that wins go to
# stderr, and the version goes to stdout. The function returns 1 when none of the three holds a version.
rc_default_version() {
  local labels=("VectorCraft's Cargo.toml at the commit" "VectorCraft's Cargo.toml on its release branch"
    "VectorCraft's newest release, drafts included")
  local values=("$1" "$2" "") name version best="" winner="" next i dev=""
  while read -r name; do
    [[ $name == v* ]] || continue
    name=${name#v}
    [[ $name =~ $RC_SEMVER ]] || continue
    if [[ -z ${values[2]} ]] || version_newer "$name" "${values[2]}"; then values[2]=$name; fi
  done <<<"$3"
  for i in 0 1 2; do
    version=${values[i]%%[-+]*}
    if [[ -z ${values[i]} ]]; then
      echo "${labels[i]}: no version" >&2
    elif ! [[ $version =~ $RC_SEMVER ]]; then
      echo "${labels[i]}: ${values[i]} is not an X.Y.Z version" >&2
    else
      echo "${labels[i]}: ${values[i]}" >&2
      if ((i == 0)) && [[ ${values[i]} =~ $RC_DEV_VERSION ]]; then
        dev=$version
      elif [[ -z $best ]] || version_newer "$version" "$best"; then
        best=$version
        winner=${labels[i]}
      fi
    fi
  done
  if [[ -n $dev ]] && { [[ -z $best ]] || version_newer "$dev" "$best"; }; then
    echo "The commit is for $dev, from ${labels[0]}; the candidate is for $dev" >&2
    echo "$dev"
    return 0
  fi
  if [[ -z $best ]]; then
    echo "none of the three sources holds a version; give one with --version" >&2
    return 1
  fi
  [[ $best =~ $RC_SEMVER ]]
  next="${BASH_REMATCH[1]}.$((BASH_REMATCH[2] + 1)).0"
  echo "The newest is $best, from $winner; the candidate is for $next" >&2
  echo "$next"
}

# rc_tag_above <new-tag> <latest-tag>: succeeds when <new-tag> differs from <latest-tag> and sorts
# above it with sort -V, as rc-release.yml orders tags when it picks the latest release. An empty
# <latest-tag> means this repository has no latest release yet, and the function then fails.
rc_tag_above() {
  [[ -n $2 && $1 != "$2" && $(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n 1) == "$1" ]]
}

# rc_check_older_source <new-tag> <latest-tag> <latest-source> <compare-status>
# Returns 1 with a message when the candidate <new-tag> would become the latest release in place of
# <latest-tag> although its VectorCraft commit is older than <latest-source>, the commit <latest-tag>
# was built from. <compare-status> is the status GitHub's compare API gives for
# <latest-source>...<new commit>; "behind" means the new commit is an ancestor of <latest-source>.
rc_check_older_source() {
  if [[ $4 != behind ]] || ! rc_tag_above "$1" "$2"; then return 0; fi
  echo "$1 would replace $2 as the latest release, but its VectorCraft commit is older than $3, which $2 was built from." >&2
  echo "Cut a newer commit, or give --version and an rc number that sort below $2." >&2
  return 1
}

# rc_version <--version value> <commit-version> <release-branch-version> <release-tags>
# Prints the --version value when it is not empty, and otherwise what rc_default_version prints.
# Returns 2 when the --version value is not an X.Y.Z version.
rc_version() {
  if [[ -n $1 ]]; then
    if ! [[ $1 =~ $RC_EXPLICIT_VERSION ]]; then
      echo "--version must look like 0.26.0, not $1" >&2
      return 2
    fi
    echo "--version gives $1" >&2
    echo "$1"
  else
    rc_default_version "$2" "$3" "$4"
  fi
}
