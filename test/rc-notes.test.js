import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The script goes to bash on stdin after a gh function that answers its requests with the text gh
// would print after applying each --jq filter, so the test makes no network request. A checkout with
// CRLF line endings is read as LF.
const source = readFileSync(new URL("../scripts/rc-notes.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hasBash = spawnSync("bash", ["-s"], { input: "exit 0\n" }).status === 0;
const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
const ansi = (text) => `$'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\t/g, "\\t").replace(/\n/g, "\\n")}'`;
// tsv <text>: the text escaped as jq's @tsv escapes a field.
const tsv = (text) => text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");

const commit = "0123456789abcdef0123456789abcdef01234567";
const inRange = "1111111111111111111111111111111111111111";
const later = "2222222222222222222222222222222222222222";
const pull = (n) => `https://github.com/storytold/vectorcraft/pull/${n}`;
const item = (n, m = n) => `- [vectorcraft#${n}](${pull(m)})`;
const row = (...fields) => fields.join("\t");

const batchBody = [
  "_Automated message. Not a maintainer decision._",
  "",
  `Builds on [vectorcraft#99](${pull(99)}); lands after it.`,
  item(98),
  "",
  "Lands 5 approved pull requests together. Each one is merged with its own commits.",
  "",
  `${item(100)}\r`,
  item(300),
  item(102),
  item(100),
  `${item(200)} `,
  item(201, 202),
  item("0200"),
  item("1234567890"),
  "",
  item(404),
  "",
  "Also see:",
  item(205),
  "",
].join("\n");
const relatedBody = ["Follows the change in", "", item(100), ""].join("\n");

// The merged pull requests as the script's GraphQL --jq filter prints them: merge time, number,
// merge commit, update time, author and title escaped by @tsv.
const merged = [
  "page\tfalse\t",
  row("2026-12-16T10:00:00Z", "100", inRange, "2026-12-16T10:00:00Z", "alice", tsv("Text Wrap: rebuild\toutlines")),
  row("2026-12-16T10:00:00Z", "101", inRange, "2026-12-16T10:00:00Z", "alice", "Pen: keep the last anchor"),
  row("2026-12-16T10:00:00Z", "102", inRange, "2026-12-16T10:00:00Z", "autocraft-bot[bot]", "Integration batch b-1"),
  row("2026-12-16T11:00:00Z", "103", later, "2026-12-16T11:00:00Z", "bob", "Integration batch b-2"),
  row("2026-12-10T09:00:00Z", "300", "3333333333333333333333333333333333333333", "2026-12-10T09:00:00Z", "dave", "Swatches: sort by name"),
].join("\n");
// The bodies as the body query's --jq filter prints them: number and body escaped by @tsv.
const bodies = [
  row("100", ""),
  row("101", tsv(relatedBody)),
  row("102", tsv(batchBody)),
  row("103", ""),
  row("300", tsv(batchBody)),
].join("\n");

// Runs scripts/rc-notes.sh for 0.27.0-rc.1 from v0.26.0, with RC_NOTES_LIMIT set to limit when it is
// given. 404 is not a pull request, and with down set, every request for landed pull requests fails.
// The gh log on stderr names each request; each request for landed pull requests is also returned
// whole in landed.
function notes({ limit, down = false } = {}) {
  const gh = `
SRC=${commit}
COMPARE=${ansi(`total 2\n${inRange} 1765879200\n${later} 1765882800`)}
MERGED=${ansi(merged)}
LANDED=${ansi(`200\tcarol\t${tsv("Late\nfix")}`)}
BODIES=${ansi(bodies)}
DOWN=${down ? 1 : ""}
gh() {
  local joined="$*" k i n
  case $joined in
    "api repos/storytold/vectorcraft/commits/"*) echo "gh: commit" >&2; printf '%s\\n' "$SRC" ;;
    "api repos/storytold/vectorcraft/git/ref/tags/"*) echo "gh: tag" >&2; printf 'refs/tags/v0.26.0\\n' ;;
    "api repos/storytold/vectorcraft/compare/"*) echo "gh: compare" >&2; printf '%s\\n' "$COMPARE" ;;
    *"pullRequests(states: MERGED"*)
      # The merged list is read for every pull request in the time window, so it carries no bodies.
      [[ $joined != *body* ]] || { echo "gh: the merged list asks for bodies" >&2; return 1; }
      echo "gh: merged" >&2; printf '%s\\n' "$MERGED" ;;
    *issueOrPullRequest*)
      echo "gh: landed $joined" >>"$LANDED_LOG"
      [[ -z $DOWN ]] || { echo "HTTP 502: Bad Gateway" >&2; return 1; }
      if [[ $joined == *"p404:"* ]]; then
        echo "Could not resolve to an issue or pull request with the number of 404." >&2
        return 1
      fi
      for n in $(grep -o 'p[0-9]*: issueOrPullRequest' <<<"$joined" | sed 's/^p//; s/:.*//'); do
        awk -F '\\t' -v n="$n" '$1 == n' <<<"$LANDED"
      done ;;
    *"pullRequest(number:"*)
      echo "gh: bodies $joined" >>"$LANDED_LOG"
      for n in $(grep -o 'p[0-9]*: pullRequest' <<<"$joined" | sed 's/^p//; s/:.*//'); do
        awk -F '\\t' -v n="$n" '$1 == n' <<<"$BODIES"
      done ;;
    *"search(type: ISSUE"*)
      echo "gh: search" >&2
      k=$(grep -o ' a[0-9]*: search' <<<"$joined" | wc -l)
      for ((i = 0; i < k; i++)); do printf 'count\\t%s\\t99\\n' "$i"; done ;;
    *) echo "gh: unexpected $joined" >&2; return 1 ;;
  esac
}
`;
  const dir = mkdtempSync(join(tmpdir(), "rc-notes-"));
  try {
    const log = join(dir, "landed.log");
    const env = `${limit === undefined ? "unset RC_NOTES_LIMIT" : `export RC_NOTES_LIMIT=${limit}`}\nLANDED_LOG=${quote(log.replace(/\\/g, "/"))}\n`;
    const args = `set -- ${[commit, "0.27.0-rc.1", "v0.26.0"].map(quote).join(" ")}\n`;
    const run = spawnSync("bash", ["-s"], { encoding: "utf8", input: `${env}${gh}${args}${source}` });
    const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
    const landed = calls.filter((line) => line.startsWith("gh: landed "));
    const bodyReads = calls.filter((line) => line.startsWith("gh: bodies "));
    return { status: run.status, notes: run.stdout, log: run.stderr, landed, bodyReads };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const changelog = `**Full Changelog**: https://github.com/storytold/vectorcraft/compare/v0.26.0...${commit}`;
const full = [
  "## What's Changed",
  `* Text Wrap: rebuild outlines by @alice in ${pull(100)}`,
  `* Pen: keep the last anchor by @alice in ${pull(101)}`,
  `* Integration batch b-1 by @autocraft-bot[bot] in ${pull(102)}`,
  `  * lands: Text Wrap: rebuild outlines by @alice in ${pull(100)}`,
  `  * lands: Swatches: sort by name by @dave in ${pull(300)}`,
  `  * lands: Late fix by @carol in ${pull(200)}`,
  `  * lands: ${pull(404)}`,
  `* Integration batch b-2 by @bob in ${pull(103)}`,
  "",
  "",
  changelog,
  "",
].join("\n");

test("a batch lists the pull requests it lands under its own line, in the order of its body", { skip: !hasBash }, () => {
  const run = notes();
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, full);
  assert.match(run.log, /warning: a listed batch lands 404, which is not a pull request of storytold\/vectorcraft/);
});

test("only the listed pull requests' bodies and the landed pull requests missing from the merged list are read", { skip: !hasBash }, () => {
  const run = notes();
  assert.equal(run.status, 0, run.log);
  const bodiesAsked = run.bodyReads.map((line) => (line.match(/p[0-9]+(?=: pullRequest)/g) ?? []).join(" "));
  assert.deepEqual(bodiesAsked, ["p100 p101 p102 p103"]);
  const asked = run.landed.map((line) => (line.match(/p[0-9]+(?=: issueOrPullRequest)/g) ?? []).join(" "));
  // One request for both, then, because 404 does not resolve, one request for each.
  assert.deepEqual(asked, ["p200 p404", "p200", "p404"]);
});

test("a failed request for landed pull requests prints no notes", { skip: !hasBash }, () => {
  const run = notes({ down: true });
  assert.equal(run.status, 1);
  assert.equal(run.notes, "");
  assert.match(run.log, /could not read the pull requests that the listed batches land/);
});

test("a batch that does not fit is cut with the lines under it", { skip: !hasBash }, () => {
  // The limit leaves room for the first two pull requests and the batch line, but not for the lines
  // under the batch.
  const cut = "_Too many changes to list here; see the full comparison below._";
  const head = full.split("\n").slice(0, 3).join("\n");
  const tail = `\n${cut}\n\n\n${changelog}\n`;
  const batchLine = `* Integration batch b-1 by @autocraft-bot[bot] in ${pull(102)}\n`;
  const limit = Buffer.byteLength(`${head}${tail}`) + Buffer.byteLength(batchLine) + 10;
  const run = notes({ limit });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, `${head}${tail}`);
  assert.ok(Buffer.byteLength(run.notes) <= limit);
});
