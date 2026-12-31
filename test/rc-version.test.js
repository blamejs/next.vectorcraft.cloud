import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// The script and the call go to bash on stdin, so no file path, argument or environment variable has
// to cross from Windows into the bash that runs (Git Bash or WSL). A checkout with CRLF line endings
// is read as LF.
const source = readFileSync(new URL("../scripts/rc-version.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hasBash = spawnSync("bash", ["-s"], { input: "exit 0\n" }).status === 0;
const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

// Runs rc_version from scripts/rc-version.sh with the --version value, the Cargo.toml version at the
// commit, the Cargo.toml version on the release branch and the release tag names, one per line.
function rcVersion(explicit, commit, releaseBranch, tags) {
  const call = ["rc_version", explicit, commit, releaseBranch, tags.join("\n")].map((word, i) => (i ? quote(word) : word)).join(" ");
  const run = spawnSync("bash", ["-s"], { encoding: "utf8", input: `set -euo pipefail\n${source}\n${call}\n` });
  return { status: run.status, version: run.stdout.trim(), log: run.stderr };
}
const rcDefault = (commit, releaseBranch, tags) => rcVersion("", commit, releaseBranch, tags);

// Runs rc_check_older_source from scripts/rc-version.sh with the new tag, the latest release's tag,
// the commit the latest release was built from and the compare status.
function olderSource(tag, latest, latestSource, status) {
  const call = ["rc_check_older_source", tag, latest, latestSource, status].map((word, i) => (i ? quote(word) : word)).join(" ");
  const run = spawnSync("bash", ["-s"], { encoding: "utf8", input: `set -euo pipefail\n${source}\n${call}\n` });
  return { status: run.status, log: run.stderr };
}

test("a candidate for an older commit may not replace a newer latest release", { skip: !hasBash }, () => {
  const run = olderSource("v0.27.0-rc.2", "v0.27.0-rc.1", "abc", "behind");
  assert.equal(run.status, 1);
  assert.match(run.log, /v0\.27\.0-rc\.2 would replace v0\.27\.0-rc\.1 as the latest release/);
  assert.equal(olderSource("v0.27.0-rc.10", "v0.27.0-rc.9", "abc", "behind").status, 1);
});

test("an older commit may be cut when its candidate sorts below the latest release", { skip: !hasBash }, () => {
  assert.equal(olderSource("v0.26.0-rc.3", "v0.27.0-rc.1", "abc", "behind").status, 0);
  assert.equal(olderSource("v0.27.0-rc.9", "v0.27.0-rc.10", "abc", "behind").status, 0);
});

test("a newer, identical or diverged commit may replace the latest release", { skip: !hasBash }, () => {
  for (const status of ["ahead", "identical", "diverged"]) {
    assert.equal(olderSource("v0.27.0-rc.2", "v0.27.0-rc.1", "abc", status).status, 0, status);
  }
  assert.equal(olderSource("v0.27.0-rc.1", "", "", "").status, 0);
});

test("--version wins over every source", { skip: !hasBash }, () => {
  const run = rcVersion("0.26.1", "0.25.3", "0.26.0", ["v0.26.0"]);
  assert.equal(run.status, 0);
  assert.equal(run.version, "0.26.1");
  assert.match(run.log, /--version gives 0\.26\.1/);
});

test("a --version that is not X.Y.Z is refused", { skip: !hasBash }, () => {
  for (const bad of ["0.26", "v0.26.0", "0.26.0-rc.1", "0.26.0 ", "0.026.0", "0.26.0+build.1"]) {
    const run = rcVersion(bad, "0.25.3", "0.26.0", ["v0.26.0"]);
    assert.equal(run.status, 2, bad);
    assert.equal(run.version, "", bad);
    assert.match(run.log, /--version must look like 0\.26\.0/, bad);
  }
});

test("--version accepts the default when its minor part grows to ten digits", { skip: !hasBash }, () => {
  const generated = rcDefault("0.999999999.0", "", []);
  assert.equal(generated.status, 0);
  assert.equal(generated.version, "0.1000000000.0");
  const run = rcVersion(generated.version, "0.25.3", "0.26.0", ["v0.26.0"]);
  assert.equal(run.status, 0);
  assert.equal(run.version, generated.version);
});

test("the release branch's version wins when it is higher than main's", { skip: !hasBash }, () => {
  const run = rcDefault("0.25.3", "0.26.0", ["v0.25.3", "v0.25.2"]);
  assert.equal(run.status, 0);
  assert.equal(run.version, "0.27.0");
  assert.match(run.log, /Cargo\.toml at the commit: 0\.25\.3/);
  assert.match(run.log, /The newest is 0\.26\.0, from VectorCraft's Cargo\.toml on its release branch/);
});

test("a draft release counts like a published one", { skip: !hasBash }, () => {
  // The releases API lists drafts by tag name, the same as published releases.
  const run = rcDefault("0.25.3", "0.25.3", ["v0.26.0", "v0.25.3"]);
  assert.equal(run.version, "0.27.0");
  assert.match(run.log, /The newest is 0\.26\.0, from VectorCraft's newest release/);
});

test("tags with a suffix or without a v prefix are skipped", { skip: !hasBash }, () => {
  const run = rcDefault("0.25.3", "0.25.3", ["v0.26.0-nightly.20261210.1.gabc", "v0.27.0-rc.2", "v0.28.0+build.1", "2026.12.16", "v0.25.3"]);
  assert.equal(run.version, "0.26.0");
  assert.match(run.log, /newest release, drafts included: 0\.25\.3/);
});

test("versions compare by number, not as text", { skip: !hasBash }, () => {
  const run = rcDefault("0.9.0", "", ["v0.10.0", "v0.9.1"]);
  assert.equal(run.version, "0.11.0");
});

test("a version part longer than nine digits is skipped", { skip: !hasBash }, () => {
  const run = rcDefault("0.25.3", "0.9223372036854775807.0", ["v0.9223372036854775807.0", "v0.999999999.0"]);
  assert.equal(run.status, 0);
  assert.equal(run.version, "0.1000000000.0");
  assert.match(run.log, /release branch: 0\.9223372036854775807\.0 is not an X\.Y\.Z version/);
});

test("an unreadable source falls back to the others", { skip: !hasBash }, () => {
  const run = rcDefault("0.25.3", "", []);
  assert.equal(run.status, 0);
  assert.equal(run.version, "0.26.0");
  assert.match(run.log, /release branch: no version/);
  assert.match(run.log, /drafts included: no version/);
});

test("a suffix on a Cargo.toml version is dropped", { skip: !hasBash }, () => {
  assert.equal(rcDefault("0.26.0-beta.1", "", []).version, "0.27.0");
  assert.equal(rcDefault("0.26.0-devel", "", []).version, "0.27.0");
  assert.equal(rcDefault("0.25.3", "0.26.0-dev", []).version, "0.27.0");
});

test("a commit version with -dev names the release the candidate is for", { skip: !hasBash }, () => {
  for (const commit of ["0.29.0-dev", "0.29.0-dev.4", "0.29.0-dev+build.1"]) {
    const run = rcDefault(commit, "0.27.0", ["v0.27.0", "v0.26.0"]);
    assert.equal(run.status, 0, commit);
    assert.equal(run.version, "0.29.0", commit);
    assert.match(run.log, /The commit is for 0\.29\.0, from VectorCraft's Cargo\.toml at the commit/, commit);
  }
  assert.equal(rcDefault("0.29.0-dev", "0.28.0", ["v0.28.0"]).version, "0.29.0");
  assert.equal(rcDefault("0.29.0-dev", "", []).version, "0.29.0");
});

test("a -dev version that is already released does not count", { skip: !hasBash }, () => {
  assert.equal(rcDefault("0.29.0-dev", "0.28.0", ["v0.29.0"]).version, "0.30.0");
  assert.equal(rcDefault("0.29.0-dev", "0.29.0", ["v0.28.0"]).version, "0.30.0");
  assert.equal(rcDefault("0.29.0-dev", "0.29.0", ["v0.29.1"]).version, "0.30.0");
});

test("build metadata on either Cargo.toml version is dropped", { skip: !hasBash }, () => {
  for (const [commit, releaseBranch] of [
    ["0.26.0+build.1", "0.25.3"],
    ["0.25.3", "0.26.0+build.1"],
    ["0.25.3", "0.26.0-dev+build.1"],
  ]) {
    const run = rcDefault(commit, releaseBranch, ["v0.25.3"]);
    assert.equal(run.status, 0);
    assert.equal(run.version, "0.27.0");
  }
});

test("no readable source is an error", { skip: !hasBash }, () => {
  const run = rcDefault("", "not-a-version", ["v1.0.0-rc.1"]);
  assert.equal(run.status, 1);
  assert.equal(run.version, "");
  assert.match(run.log, /not-a-version is not an X\.Y\.Z version/);
  assert.match(run.log, /give one with --version/);
});
