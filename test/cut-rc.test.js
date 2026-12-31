import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Each test runs scripts/cut-rc.sh against two bare repositories in a temporary directory, one for
// storytold/vectorcraft and one for this repository, with a gh script that answers from them. git may
// use only the file protocol, so no test can reach GitHub. Everything goes to bash on stdin, so no
// path has to cross from Windows into the bash that runs. A checkout with CRLF line endings is read
// as LF.
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hasBash = spawnSync("bash", ["-s"], { input: "git --version >/dev/null 2>&1\n" }).status === 0;
const skip = !hasBash && "needs bash and git";
const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

const gh = String.raw`#!/usr/bin/env bash
up="$T/storytold/vectorcraft.git" site="$T/blamejs/next.vectorcraft.cloud.git"
missing() { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
case "$*" in
  "repo view "*) echo blamejs/next.vectorcraft.cloud; exit ;;
  "release view "*) exit 1 ;;
esac
shift
if [[ $1 == --paginate ]]; then shift; fi
case $1 in
  repos/storytold/vectorcraft/commits/*) git -C "$up" rev-parse --verify "\${1##*/}^{commit}" ;;
  repos/storytold/vectorcraft/compare/*)
    range=\${1##*/} base=\${range%...*} head=\${range#*...}
    # no-compare holds the base commit whose comparison fails.
    if [[ -e $T/no-compare && $(<"$T/no-compare") == "$base" ]]; then echo "gh: Server Error (HTTP 502)" >&2; exit 1; fi
    if [[ $base == "$head" ]]; then echo identical
    elif git -C "$up" merge-base --is-ancestor "$base" "$head"; then echo ahead
    elif git -C "$up" merge-base --is-ancestor "$head" "$base"; then echo behind
    else echo diverged; fi ;;
  repos/storytold/vectorcraft/releases) ;;
  repos/blamejs/next.vectorcraft.cloud/tags)
    # Another cut that finishes between the check and the push.
    if [[ -e $T/other-cut ]]; then . "$T/other-cut"; rm "$T/other-cut"; fi
    git -C "$site" tag ;;
  repos/blamejs/next.vectorcraft.cloud/releases) git -C "$site" tag ;;
  repos/blamejs/next.vectorcraft.cloud/releases/latest) cat "$T/latest" 2>/dev/null || missing ;;
  repos/blamejs/next.vectorcraft.cloud/contents/RC-SOURCE.txt\?ref=*) git -C "$site" show "\${1##*=}:RC-SOURCE.txt" 2>/dev/null || missing ;;
  *) missing ;;
esac
`.replace(/\\\$/g, "$");

// The VectorCraft history is old - middle - new on main, and side branches off at old. `seed` puts a
// candidate built from a commit on a ref of this repository.
const setup = `set -euo pipefail
T=$(mktemp -d)
export T
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/home" "$T/clone/scripts" "$T/clone/.github/workflows"
printf '%s' ${quote(gh)} >"$T/bin/gh"
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" HOME="$T/home" GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
unset GITHUB_ACTIONS
git config --global user.name Test
git config --global user.email test@example.com
git config --global core.autocrlf false
git config --global init.defaultBranch main
git config --global "url.file://$T/storytold/vectorcraft.git.insteadOf" https://github.com/storytold/vectorcraft.git
up="$T/storytold/vectorcraft.git" site="$T/blamejs/next.vectorcraft.cloud.git"
git init -q --bare "$up"
git init -q --bare "$site"
git -C "$up" config uploadpack.allowAnySHA1InWant true
git init -q "$T/up"
(
  cd "$T/up"
  mkdir -p .github/workflows
  printf 'craft-fonts-ref: %040d\\n' 7 >.github/workflows/release.yml
  printf '[workspace.package]\\nversion = "0.26.0"\\n' >Cargo.toml
  git add .
  git commit -q -m old; git tag old
  git commit -q --allow-empty -m middle; git tag middle
  git commit -q --allow-empty -m new; git tag new
  git checkout -q --detach old
  git commit -q --allow-empty -m side; git tag side
  git push -q "file://$up" main old middle new side
)
printf '%s' ${quote(read("../scripts/cut-rc.sh"))} >"$T/clone/scripts/cut-rc.sh"
printf '%s' ${quote(read("../scripts/rc-version.sh"))} >"$T/clone/scripts/rc-version.sh"
echo notes >"$T/clone/scripts/rc-notes.sh"
echo workflow >"$T/clone/.github/workflows/rc-release.yml"
cd "$T/clone"
git init -q
git add .
git commit -q -m scripts
git remote add origin "file://$site"
export up site
seed() { # <vectorcraft-ref> <version> <ref>
  local blob tree
  blob=$(printf 'vectorcraft=%s\\nversion=%s\\n' "$(git -C "$up" rev-parse "$1^{commit}")" "$2" | git -C "$site" hash-object -w --stdin)
  tree=$(printf '100644 blob %s\\tRC-SOURCE.txt\\n' "$blob" | git -C "$site" mktree)
  git -C "$site" update-ref "$3" "$(git -C "$site" commit-tree "$tree" -m "$2")"
}
export -f seed
`;

// Runs the script with the arguments after the bash lines in `before`, and reports its result and
// what the release branch holds then: the name of the VectorCraft commit and the version.
function cut(before, ...args) {
  const run = spawnSync("bash", ["-s"], {
    encoding: "utf8",
    input: `${setup}
${before}
tip() { git -C "$site" rev-parse --verify -q refs/heads/release || true; }
first=$(tip)
code=0
bash scripts/cut-rc.sh ${args.map(quote).join(" ")} </dev/null >"$T/out" 2>"$T/err" || code=$?
last=$(tip)
source=$(git -C "$site" show release:RC-SOURCE.txt 2>/dev/null || true)
commit=$(sed -n 's/^vectorcraft=//p' <<<"$source")
echo "code=$code"
echo "moved=$([[ $first == "$last" ]] && echo no || echo yes)"
echo "commit=$([[ -z $commit ]] || git -C "$up" describe --tags --exact-match "$commit")"
echo "version=$(sed -n 's/^version=//p' <<<"$source")"
echo "dry=$(git -C "$site" rev-parse --verify -q refs/heads/rc-dry-run >/dev/null && echo yes || echo no)"
echo "--- out"
cat "$T/out"
echo "--- err"
cat "$T/err"
`,
  });
  assert.equal(run.status, 0, run.stderr);
  const [head, rest] = run.stdout.split("--- out\n");
  const [out, err] = rest.split("--- err\n");
  return { ...Object.fromEntries(head.trim().split("\n").map((line) => line.split("="))), out, err };
}
const release = (ref, version) => `seed ${ref} ${version} refs/heads/release`;
const latest = (ref, version) => `seed ${ref} ${version} refs/tags/v${version}; echo v${version} >"$T/latest"`;

test("--if-newer cuts nothing and succeeds when the newest candidate has a newer commit", { skip }, () => {
  const run = cut(`${release("new", "0.27.0-rc.10")}\nexport GITHUB_ACTIONS=true`, "--if-newer", "middle");
  assert.equal(run.code, "0", run.err);
  assert.equal(run.moved, "no");
  assert.equal(run.version, "0.27.0-rc.10");
  assert.match(run.out, /^::notice::No release candidate is cut from VectorCraft [0-9a-f]{40}: 0\.27\.0-rc\.10 was built from [0-9a-f]{40}/m);
});

test("--if-newer cuts nothing and succeeds when the newest candidate has the same commit", { skip }, () => {
  const run = cut(release("middle", "0.27.0-rc.10"), "--if-newer", "middle");
  assert.equal(run.code, "0", run.err);
  assert.equal(run.moved, "no");
  assert.match(run.out, /^No release candidate is cut/m);
});

test("--if-newer cuts a commit newer than the newest candidate's", { skip }, () => {
  const run = cut(`${release("middle", "0.27.0-rc.10")}\n${latest("old", "0.27.0-rc.9")}`, "--if-newer", "new");
  assert.equal(run.code, "0", run.err);
  assert.equal(run.commit, "new");
  assert.equal(run.version, "0.27.0-rc.11");
});

test("--if-newer fails when the release branch has no RC-SOURCE.txt", { skip }, () => {
  const run = cut(`git push -q origin HEAD:refs/heads/release`, "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /could not read RC-SOURCE\.txt at [0-9a-f]{40}, the tip of the release branch/);
});

test("--if-newer fails when RC-SOURCE.txt names no commit", { skip }, () => {
  const before = `echo version=0.27.0-rc.1 >RC-SOURCE.txt
git add RC-SOURCE.txt
git commit -q -m source
git push -q origin HEAD:refs/heads/release`;
  const run = cut(before, "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /names no VectorCraft commit/);
});

test("--if-newer fails when there is no release branch", { skip }, () => {
  const run = cut("", "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /has no release branch, so --if-newer has no candidate to compare/);
});

test("--if-newer fails when the two commits have diverged", { skip }, () => {
  const run = cut(release("side", "0.27.0-rc.10"), "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /have diverged; cut by hand without --if-newer/);
});

test("--if-newer fails when GitHub cannot compare the commits", { skip }, () => {
  const run = cut(`${release("middle", "0.27.0-rc.10")}\ngit -C "$up" rev-parse middle >"$T/no-compare"`, "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /HTTP 502/);
  assert.match(run.err, /could not compare VectorCraft [0-9a-f]{40} with [0-9a-f]{40}, the source of 0\.27\.0-rc\.10/);

  // The latest release's commit is compared too; a cut by hand only warns when that fails.
  const before = `${release("middle", "0.27.0-rc.10")}\n${latest("old", "0.27.0-rc.9")}\ngit -C "$up" rev-parse old >"$T/no-compare"`;
  const automatic = cut(before, "--if-newer", "new");
  assert.equal(automatic.code, "1");
  assert.equal(automatic.moved, "no");
  assert.match(automatic.err, /could not compare VectorCraft [0-9a-f]{40} with [0-9a-f]{40}, the source of v0\.27\.0-rc\.9/);
  const byHand = cut(before, "new");
  assert.equal(byHand.code, "0", byHand.err);
  assert.equal(byHand.commit, "new");
  assert.match(byHand.err, /^warning: could not compare/m);
});

test("--if-newer fails when the release branch cannot be read", { skip }, () => {
  const run = cut(`${release("middle", "0.27.0-rc.10")}\ngit remote set-url origin "file://$T/gone/blamejs/next.vectorcraft.cloud"`, "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /could not read the release branch of blamejs\/next\.vectorcraft\.cloud/);
});

test("--if-newer cuts nothing when the latest release is newer than an older candidate on the branch", { skip }, () => {
  const run = cut(`${release("old", "0.26.0-rc.3")}\n${latest("new", "0.27.0-rc.10")}`, "--if-newer", "middle");
  assert.equal(run.code, "0", run.err);
  assert.equal(run.moved, "no");
  assert.match(run.out, /No release candidate is cut from VectorCraft [0-9a-f]{40}: v0\.27\.0-rc\.10 was built from/);

  // The candidate's tag would sort below the latest release's.
  const lower = cut(`${release("old", "0.26.0-rc.3")}\n${latest("new", "0.27.0-rc.10")}`, "--if-newer", "--version", "0.26.0", "middle");
  assert.equal(lower.code, "0", lower.err);
  assert.equal(lower.moved, "no");

  // The commit could not be cut: its tree already has the notes script.
  const uncuttable = `git -C "$T/up" checkout -q --detach old
mkdir "$T/up/scripts"
echo notes >"$T/up/scripts/rc-notes.sh"
git -C "$T/up" add scripts
git -C "$T/up" commit -q -m uncuttable
git -C "$T/up" tag uncuttable
git -C "$T/up" commit -q --allow-empty -m after
git -C "$T/up" tag after
git -C "$T/up" push -q "file://$up" uncuttable after`;
  const early = cut(`${uncuttable}\n${release("old", "0.26.0-rc.3")}\n${latest("after", "0.27.0-rc.10")}`, "--if-newer", "uncuttable");
  assert.equal(early.code, "0", early.err);
  assert.equal(early.moved, "no");
  assert.match(early.out, /^No release candidate is cut/m);
});

test("--if-newer fails when the commit and the latest release's have diverged", { skip }, () => {
  const before = `${release("middle", "0.27.0-rc.11")}\n${latest("side", "0.27.0-rc.10")}`;
  const automatic = cut(before, "--if-newer", "new");
  assert.equal(automatic.code, "1");
  assert.equal(automatic.moved, "no");
  assert.match(automatic.err, /the source of v0\.27\.0-rc\.10, have diverged; cut by hand without --if-newer/);

  const byHand = cut(before, "new");
  assert.equal(byHand.code, "0", byHand.err);
  assert.equal(byHand.commit, "new");
  assert.equal(byHand.version, "0.27.0-rc.12");
});

test("--if-newer cuts nothing when a newer candidate becomes the latest release during the cut", { skip }, () => {
  // The git that the script runs publishes the other candidate when it writes the new tree.
  const before = `${release("old", "0.26.0-rc.3")}
real=$(command -v git)
export real
publish() { ${latest("new", "0.27.0-rc.10")}; }
export -f publish
printf '%s\\n' '#!/usr/bin/env bash' 'if [[ $1 == write-tree ]]; then (unset GIT_INDEX_FILE; publish); fi' 'exec "$real" "$@"' >"$T/bin/git"
chmod +x "$T/bin/git"`;
  const run = cut(before, "--if-newer", "middle");
  assert.equal(run.code, "0", run.err);
  assert.equal(run.moved, "no");
  assert.match(run.out, /No release candidate is cut from VectorCraft [0-9a-f]{40}: v0\.27\.0-rc\.10 was built from/);
});

test("--if-newer compares again when another cut lands before the push", { skip }, () => {
  const during = (ref) => `${release("old", "0.27.0-rc.9")}\necho ${quote(release(ref, "0.27.0-rc.10"))} >"$T/other-cut"`;
  const newer = cut(during("new"), "--if-newer", "middle");
  assert.equal(newer.code, "0", newer.err);
  assert.equal(newer.commit, "new");
  assert.equal(newer.version, "0.27.0-rc.10");
  assert.match(newer.out, /No release candidate is cut from VectorCraft [0-9a-f]{40}: 0\.27\.0-rc\.10 was built from/);

  const older = cut(during("middle"), "--if-newer", "new");
  assert.equal(older.code, "1");
  assert.equal(older.commit, "middle");
  assert.match(older.err, /moved from [0-9a-f]{40} to [0-9a-f]{40} during this cut; run the script again/);
});

test("a cut by hand does not replace a candidate that lands before its push", { skip }, () => {
  const moved = cut(`${release("old", "0.27.0-rc.9")}\necho ${quote(release("new", "0.27.0-rc.10"))} >"$T/other-cut"`, "middle");
  assert.equal(moved.code, "1");
  assert.equal(moved.version, "0.27.0-rc.10");
  assert.match(moved.err, /during this cut; run the script again/);

  const created = cut(`echo ${quote(release("new", "0.27.0-rc.1"))} >"$T/other-cut"`, "middle");
  assert.equal(created.code, "1");
  assert.equal(created.version, "0.27.0-rc.1");
  assert.match(created.err, /moved from nothing to [0-9a-f]{40} during this cut/);
});

test("a rejected push is an error", { skip }, () => {
  const before = `${release("old", "0.27.0-rc.9")}
printf '#!/bin/sh\\nexit 1\\n' >"$site/hooks/pre-receive"
chmod +x "$site/hooks/pre-receive"`;
  const run = cut(before, "--if-newer", "new");
  assert.equal(run.code, "1");
  assert.equal(run.moved, "no");
  assert.match(run.err, /could not push to the release branch/);
});

test("a cut by hand still takes an older commit, and the first candidate", { skip }, () => {
  const older = cut(release("new", "0.27.0-rc.10"), "middle");
  assert.equal(older.code, "0", older.err);
  assert.equal(older.commit, "middle");
  assert.equal(older.version, "0.27.0-rc.11");

  const numbered = cut(`${release("new", "0.27.0-rc.10")}\n${latest("new", "0.27.0-rc.10")}`, "--version", "0.26.1", "old", "4");
  assert.equal(numbered.code, "0", numbered.err);
  assert.equal(numbered.commit, "old");
  assert.equal(numbered.version, "0.26.1-rc.4");

  const first = cut("", "new");
  assert.equal(first.code, "0", first.err);
  assert.equal(first.version, "0.27.0-rc.1");
});

// The jobs of the workflow are larger than a pipe holds, so a reader that stops after the on: block
// fails the command that writes them.
test("a commit whose Rust code reads a long workflow is cut", { skip }, () => {
  const long = `(
  cd "$T/up"
  git checkout -q --detach new
  {
    printf 'name: CI\\non:\\n  push:\\n    branches: [main]\\njobs:\\n'
    awk 'BEGIN { for (i = 0; i < 20000; i++) print "  release" i ": step" }'
  } >.github/workflows/ci.yml
  echo 'const CI: &str = include_str!("../.github/workflows/ci.yml");' >ci.rs
  git add .
  git commit -q -m long; git tag long
  git push -q "file://$up" long
)`;
  const run = cut(`${long}\n${release("new", "0.27.0-rc.10")}`, "--if-newer", "long");
  assert.equal(run.code, "0", run.err);
  assert.equal(run.commit, "long");
  assert.equal(run.version, "0.27.0-rc.11");
  assert.match(run.out, /^Keeping VectorCraft's \.github\/workflows\/ci\.yml/m);
});

// VectorCraft's windows-tests.yml runs on pushes to `release`, the branch the script pushes to.
test("a workflow the Rust code reads is kept without its triggers", { skip }, () => {
  const commit = (name, workflow) => `(
  cd "$T/up"
  git checkout -q --detach new
  printf '%s' ${quote(workflow)} >.github/workflows/windows-tests.yml
  echo 'const TESTS: &str = include_str!("../.github/workflows/windows-tests.yml");' >tests.rs
  git add .
  git commit -q -m ${name}; git tag ${name}
  git push -q "file://$up" ${name}
)`;
  const jobs = "# The jobs.\njobs:\n  tests:\n    runs-on: windows-latest\n";
  const map = "on: # when it runs\n  push:\n    branches: [release]\n    # &example \"\n\n# Every day.\n  schedule:\n    - cron: '11 18 * * *' # UTC\n";
  for (const [triggers, eol] of [
    [map, "\n"],
    ["on:\n- push\n- pull_request\n", "\n"],
    ["on : [push, pull_request] # events\n", "\n"],
    [map, "\r\n"],
    ['on:\n  push:\n    branches: [main] # CI & "release checks\n', "\n"],
    ["on:\n  schedule:\n    - cron: '11 18 * * *' # UTC & no daylight saving\n", "\n"],
    ["on: push\n", "\n"],
  ]) {
    const before = `name: Windows tests${eol}`;
    const after = `permissions: {}\n${jobs}`.replaceAll("\n", eol);
    const check = `${commit("windows", before + triggers.replaceAll("\n", eol) + after)}
trap 'git -C "$site" show release:.github/workflows/windows-tests.yml; rm -rf "$T"' EXIT`;
    const run = cut(`${check}\n${release("new", "0.27.0-rc.10")}`, "--if-newer", "windows");
    assert.equal(run.code, "0", run.err);
    assert.equal(run.commit, "windows");
    assert.ok(run.err.endsWith(`${before}on:\n  workflow_dispatch:\n\n${after}`), run.err);
  }

  const none = cut(`${commit("none", jobs)}\n${release("new", "0.27.0-rc.10")}`, "none");
  assert.equal(none.code, "1");
  assert.equal(none.moved, "no");
  assert.match(none.err, /windows-tests\.yml has no on: block/);

  for (const [name, workflow] of [
    ["explicit", `${map}${jobs}? permissions\n: {}\n`],
    ["anchor", `on:\n  push:\n    branches: ["release # label", &branch release]\n${jobs}`],
    ["flow-list", `on: [\n  push\n]\n${jobs}`],
    ["flow-map", `on: {\npush: {}\n}\n${jobs}`],
    ["multiline-quote", `on:\n  push:\n    branches: ["release\n# label", &branch release]\n${jobs}`],
    ["multiline-single-quote", `on:\n  push:\n    branch: 'release\n      candidate'\n${jobs}`],
    ["multiline-flow-quote", `on:\n  workflow_dispatch:\n    inputs: {mode: {description: 'The\n      # mode', default: &mode standard}}\n${jobs}`],
    ["duplicate", `${map}${jobs}on: [push]\n`],
  ]) {
    const run = cut(`${commit(name, workflow)}\n${release("new", "0.27.0-rc.10")}`, name);
    assert.equal(run.code, "1");
    assert.equal(run.moved, "no");
    assert.match(run.err, /windows-tests\.yml has triggers this script cannot replace/);
  }
});

test("a dry run leaves the release branch alone and refuses --if-newer", { skip }, () => {
  const dry = cut(release("new", "0.27.0-rc.10"), "--dry-run", "middle");
  assert.equal(dry.code, "0", dry.err);
  assert.equal(dry.moved, "no");
  assert.equal(dry.dry, "yes");
  const both = cut(release("new", "0.27.0-rc.10"), "--dry-run", "--if-newer", "middle");
  assert.equal(both.code, "2");
  assert.equal(both.dry, "no");
});

test("an invalid version or rc number is an error when --if-newer would cut nothing", { skip }, () => {
  const version = cut(release("new", "0.27.0-rc.10"), "--if-newer", "--version", "0.27", "middle");
  assert.equal(version.code, "2");
  assert.match(version.err, /--version must look like 0\.26\.0, not 0\.27/);
  const empty = cut(release("new", "0.27.0-rc.10"), "--if-newer", "--version", "", "middle");
  assert.equal(empty.code, "2");
  assert.match(empty.err, /--version needs a value/);
  const number = cut(release("new", "0.27.0-rc.10"), "--if-newer", "middle", "0");
  assert.equal(number.code, "2");
  assert.match(number.err, /the rc number must be a whole number from 1, not 0/);
});

test("a default rc number past Bash's largest integer is an error", { skip }, () => {
  const run = cut(release("old", "0.27.0-rc.9223372036854775807"), "new");
  assert.equal(run.code, "2");
  assert.equal(run.moved, "no");
  assert.match(run.err, /the rc number must be a whole number from 1, not -9223372036854775808/);
});

test("publish.yml cuts with --if-newer", () => {
  assert.match(read("../.github/workflows/publish.yml"), /^\s+run: scripts\/cut-rc\.sh --if-newer "\$SHA"$/m);
});

test("--help prints the whole comment", { skip }, () => {
  const run = cut("", "--help");
  assert.equal(run.code, "0");
  assert.match(run.out, /The working tree and the index are not changed\.\n$/);
});
