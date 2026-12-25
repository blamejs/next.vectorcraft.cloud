import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The script goes to bash on stdin after a gh function that answers its requests with the text gh
// would print after applying each --jq filter. git reads storytold/vectorcraft from a repository in a
// temporary directory and may use only the file protocol, so the test makes no network request. A
// checkout with CRLF line endings is read as LF.
const source = readFileSync(new URL("../scripts/rc-notes.sh", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const hasBash = spawnSync("bash", ["-s"], { input: "git --version >/dev/null 2>&1\n" }).status === 0;
const skip = !hasBash && "needs bash and git";
const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
const ansi = (text) => `$'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\t/g, "\\t").replace(/\n/g, "\\n")}'`;
// tsv <text>: the text escaped as jq's @tsv escapes a field.
const tsv = (text) => text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");

const temp = mkdtempSync(join(tmpdir(), "rc-notes-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const upstream = join(temp, "vectorcraft.git");

// The VectorCraft history: v0.26.0 - inRange - later - commit on main, a commit beside main, and a
// branch of 5,200 commits. All of them start at v0.26.0.
const longLength = 5200;
function makeHistory() {
  const git = (args, input) => {
    const run = spawnSync("git", args, { encoding: "utf8", input });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const stream = [];
  const time = Date.UTC(2026, 11, 16) / 1000;
  const add = (ref, mark, from) =>
    stream.push(`commit ${ref}`, `mark :${mark}`, `committer Test <test@example.com> ${time + mark} +0000`, "data 1", "x", ...(from ? [`from :${from}`] : []), "");
  add("refs/heads/main", 1);
  for (const mark of [2, 3, 4]) add("refs/heads/main", mark, mark - 1);
  add("refs/heads/side", 5, 1);
  for (let i = 0; i < longLength; i++) add("refs/heads/long", 6 + i, i === 0 ? 1 : 5 + i);
  stream.push("reset refs/tags/v0.26.0", "from :1", "");
  git(["init", "-q", "--bare", upstream]);
  git(["-C", upstream, "config", "uploadpack.allowAnySHA1InWant", "true"]);
  git(["-C", upstream, "config", "uploadpack.allowFilter", "true"]);
  git(["-C", upstream, "fast-import", "--quiet"], `${stream.join("\n")}\n`);
  const commits = (range) => git(["-C", upstream, "rev-list", "--reverse", "--topo-order", range]).trim().split("\n");
  return { main: commits("main"), side: commits("v0.26.0..side"), long: commits("v0.26.0..long") };
}
const history = hasBash ? makeHistory() : { main: [], side: [], long: [] };
const [released, inRange, later, commit] = history.main;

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
  row("2026-12-16T10:00:00Z", "100", inRange, "2026-12-16T10:00:00Z", "alice", tsv("Text Wrap: rebuild\toutlines")),
  row("2026-12-16T10:00:00Z", "101", inRange, "2026-12-16T10:00:00Z", "alice", "Pen: keep the last anchor"),
  row("2026-12-16T10:00:00Z", "102", inRange, "2026-12-16T10:00:00Z", "autocraft-bot[bot]", "Integration batch b-1"),
  row("2026-12-16T11:00:00Z", "103", later, "2026-12-16T11:00:00Z", "bob", "Integration batch b-2"),
  row("2026-12-10T09:00:00Z", "300", "3333333333333333333333333333333333333333", "2026-12-10T09:00:00Z", "dave", "Swatches: sort by name"),
];
// The bodies as the body query's --jq filter prints them: number and body escaped by @tsv.
const bodies = [
  row("100", ""),
  row("101", tsv(relatedBody)),
  row("102", tsv(batchBody)),
  row("103", ""),
  row("300", tsv(batchBody)),
].join("\n");

// candidate <version> <commit>: a release of this repository as the script's --jq filter prints it:
// whether it is a draft, its tag and the first line of its notes.
const candidate = (version, sha, draft = false) =>
  row(draft, `v${version}`, `VectorCraft ${version} release candidate, built from https://github.com/storytold/vectorcraft/commit/${sha}.`);

// Runs scripts/rc-notes.sh for the version and the VectorCraft commit from v0.26.0, with
// RC_NOTES_LIMIT set to limit when it is given. pulls holds the merged pull requests and candidates
// the releases of this repository. With newcomers set, no author has a pull request outside the list.
// 404 is not a pull request, and with down set, every request for landed pull requests fails. Each
// request for landed pull requests is returned whole in landed.
function notes({ limit, down = false, version = "0.27.0-rc.1", at = commit, pulls = merged, candidates = [], newcomers = false } = {}) {
  const gh = `
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=${quote(`url.${pathToFileURL(upstream).href}.insteadOf`)} GIT_CONFIG_VALUE_0=https://github.com/storytold/vectorcraft.git
SRC=${at}
MERGED=${ansi(["page\tfalse\t", ...pulls].join("\n"))}
CANDIDATES=${ansi(candidates.join("\n"))}
LANDED=${ansi(`200\tcarol\t${tsv("Late\nfix")}`)}
BODIES=${ansi(bodies)}
DOWN=${down ? 1 : ""}
ELSEWHERE=${newcomers ? 0 : 99}
gh() {
  local joined="$*" k i n
  case $joined in
    "api repos/storytold/vectorcraft/commits/"*) printf '%s\\n' "$SRC" ;;
    "api repos/storytold/vectorcraft/git/ref/tags/"*) printf 'refs/tags/v0.26.0\\n' ;;
    "api --paginate repos/blamejs/next.vectorcraft.cloud/releases"*) printf '%s\\n' "$CANDIDATES" ;;
    *"pullRequests(states: MERGED"*)
      # The merged list is read for every pull request in the time window, so it carries no bodies.
      [[ $joined != *body* ]] || { echo "gh: the merged list asks for bodies" >&2; return 1; }
      printf '%s\\n' "$MERGED" ;;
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
      k=$(grep -o ' a[0-9]*: search' <<<"$joined" | wc -l)
      for ((i = 0; i < k; i++)); do printf 'count\\t%s\\t%s\\nmore\\t%s\\tfalse\\n' "$i" "$ELSEWHERE" "$i"; done ;;
    *) echo "gh: unexpected $joined" >&2; return 1 ;;
  esac
}
`;
  const dir = mkdtempSync(join(temp, "run-"));
  const log = join(dir, "landed.log");
  const env = `${limit === undefined ? "unset RC_NOTES_LIMIT" : `export RC_NOTES_LIMIT=${limit}`}\nLANDED_LOG=${quote(log.replace(/\\/g, "/"))}\n`;
  const args = `set -- ${[at, version, "v0.26.0"].map(quote).join(" ")}\n`;
  const run = spawnSync("bash", ["-s"], { encoding: "utf8", input: `${env}${gh}${args}${source}` });
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
  const landed = calls.filter((line) => line.startsWith("gh: landed "));
  const bodyReads = calls.filter((line) => line.startsWith("gh: bodies "));
  return { status: run.status, notes: run.stdout, log: run.stderr, landed, bodyReads };
}

const compareUrl = (at = commit) => `https://github.com/storytold/vectorcraft/compare/v0.26.0...${at}`;
const changelog = `**Full Changelog**: ${compareUrl()}`;
const omitted = (count, thing) => `_${count} older ${thing}${count === 1 ? " is" : "s are"} not listed here. See the [full comparison](${compareUrl()})._`;
const full = [
  "## What's Changed since v0.26.0",
  `* Integration batch b-2 by @bob in ${pull(103)}`,
  `* Integration batch b-1 by @autocraft-bot[bot] in ${pull(102)}`,
  `  * lands: Text Wrap: rebuild outlines by @alice in ${pull(100)}`,
  `  * lands: Swatches: sort by name by @dave in ${pull(300)}`,
  `  * lands: Late fix by @carol in ${pull(200)}`,
  `  * lands: ${pull(404)}`,
  `* Pen: keep the last anchor by @alice in ${pull(101)}`,
  `* Text Wrap: rebuild outlines by @alice in ${pull(100)}`,
  "",
  "",
  changelog,
  "",
].join("\n");

test("a batch lists the pull requests it lands under its own line, in the order of its body", { skip }, () => {
  const run = notes();
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, full);
  assert.match(run.log, /warning: a listed batch lands 404, which is not a pull request of storytold\/vectorcraft/);
});

test("only the listed pull requests' bodies and the landed pull requests missing from the merged list are read", { skip }, () => {
  const run = notes();
  assert.equal(run.status, 0, run.log);
  const bodiesAsked = run.bodyReads.map((line) => (line.match(/p[0-9]+(?=: pullRequest)/g) ?? []).join(" "));
  assert.deepEqual(bodiesAsked, ["p100 p101 p102 p103"]);
  const asked = run.landed.map((line) => (line.match(/p[0-9]+(?=: issueOrPullRequest)/g) ?? []).join(" "));
  // One request for both, then, because 404 does not resolve, one request for each.
  assert.deepEqual(asked, ["p200 p404", "p200", "p404"]);
});

test("a failed request for landed pull requests prints no notes", { skip }, () => {
  const run = notes({ down: true });
  assert.equal(run.status, 1);
  assert.equal(run.notes, "");
  assert.match(run.log, /could not read the pull requests that the listed batches land/);
});

test("a comparison of more than 5,000 commits lists its newest and its oldest pull requests, newest first", { skip }, () => {
  const { long } = history;
  const at = long.at(-1);
  const pulls = [[1, 0], [2, 4999], [3, 5000], [4, longLength - 1]].map(([number, place]) =>
    row(`2026-12-16T0${number}:00:00Z`, number, long[place], "2026-12-16T12:00:00Z", "alice", `Change ${number}`));
  const run = notes({ at, pulls });
  assert.equal(run.status, 0, run.log);
  const lines = [4, 3, 2, 1].map((number) => `* Change ${number} by @alice in ${pull(number)}`);
  assert.equal(run.notes, ["## What's Changed since v0.26.0", ...lines, "", "", `**Full Changelog**: ${compareUrl(at)}`, ""].join("\n"));
});

test("the notes start with the pull requests merged since the highest published candidate below this one", { skip }, () => {
  const run = notes({
    version: "0.27.0-rc.12",
    candidates: [
      candidate("0.27.0-rc.13", released),
      candidate("0.27.0-rc.12", commit),
      candidate("0.27.0-rc.11", later, true),
      candidate("0.27.0-rc.9", released),
      candidate("0.27.0-rc.10", inRange),
      candidate("0.26.0-rc.11", released),
      row(false, "nightly", ""),
    ],
  });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, `## What's Changed since 0.27.0-rc.10\n* Integration batch b-2 by @bob in ${pull(103)}\n\n${full}`);
});

test("a candidate without new pull requests says so", { skip }, () => {
  const run = notes({ version: "0.27.0-rc.2", candidates: [candidate("0.27.0-rc.1", commit)] });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, `## What's Changed since 0.27.0-rc.1\nNo pull requests were merged since 0.27.0-rc.1.\n\n${full}`);
});

test("with no pull request in the whole range, the notes still name the previous candidate", { skip }, () => {
  const run = notes({ version: "0.27.0-rc.2", pulls: [], candidates: [candidate("0.27.0-rc.1", inRange)] });
  assert.equal(run.status, 0, run.log);
  const none = (from) => [`## What's Changed since ${from}`, `No pull requests were merged since ${from}.`, ""];
  assert.equal(run.notes, [...none("0.27.0-rc.1"), ...none("v0.26.0"), "", changelog, ""].join("\n"));
});

test("an entry that fits beside the shorter line for one missing entry stays", { skip }, () => {
  const change = (n) => `* Change ${n} ${"long ".repeat(50)}title by @alice in ${pull(n)}`;
  const pulls = [1, 2].map((n) => row(`2026-12-16T1${n}:00:00Z`, n, inRange, "2026-12-16T20:00:00Z", "alice", `Change ${n} ${"long ".repeat(50)}title`));
  const cut = ["## What's Changed since v0.26.0", change(2), "", omitted(1, "pull request"), "", "", changelog, ""].join("\n");
  const run = notes({ limit: Buffer.byteLength(cut), pulls });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, cut);
});

test("without a usable previous candidate the notes hold only the full list", { skip }, () => {
  const cases = [
    { candidates: [candidate("0.27.0-rc.1", inRange, true), candidate("0.27.0-rc.3", inRange), candidate("0.26.0-rc.1", inRange)], warning: null },
    { candidates: [candidate("0.27.0-rc.1", history.side[0])], warning: /0\.27\.0-rc\.1 was built from [0-9a-f]{40}, which is not an ancestor of/ },
    { candidates: [row(false, "v0.27.0-rc.1", "VectorCraft 0.27.0-rc.1")], warning: /the notes of 0\.27\.0-rc\.1 name no VectorCraft commit/ },
  ];
  for (const { candidates, warning } of cases) {
    const run = notes({ version: "0.27.0-rc.2", candidates });
    assert.equal(run.status, 0, run.log);
    assert.equal(run.notes, full);
    if (warning) assert.match(run.log, warning);
    else assert.doesNotMatch(run.log, /changes since it/);
  }
});

test("a batch that does not fit is cut with the lines under it", { skip }, () => {
  // The limit leaves room for the first pull request and the batch line, but not for the lines under
  // the batch.
  const [heading, first, batchLine] = full.split("\n");
  const cut = `${heading}\n${first}\n\n${omitted(3, "pull request")}\n\n\n${changelog}\n`;
  const limit = Buffer.byteLength(cut) + Buffer.byteLength(`${batchLine}\n`) + 10;
  const run = notes({ limit });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.notes, cut);
});

test("over the limit, the oldest entries are left out and counted, section by section", { skip }, () => {
  // Five pull requests by five new contributors. The previous candidate has the first two. Each title
  // is longer than the line that counts the entries left out.
  const authors = ["ann", "ben", "cat", "dan", "eve"];
  const title = (n) => `Change ${n} ${"long ".repeat(50)}title`;
  const pulls = authors.map((author, i) => row(`2026-12-16T1${i}:00:00Z`, i + 1, i < 2 ? inRange : later, "2026-12-16T20:00:00Z", author, title(i + 1)));
  const change = (n) => `* ${title(n)} by @${authors[n - 1]} in ${pull(n)}`;
  const welcome = (n) => `* @${authors[n - 1]} made their first contribution in ${pull(n)}`;
  // section(...): the lines of a section that shows the entries and leaves out the rest of its total.
  const section = (heading, shown, total, thing) => {
    const left = total - shown.length;
    return [heading, ...shown, ...(left && shown.length ? [""] : []), ...(left ? [omitted(left, thing)] : [])];
  };
  const expected = (recent, all, welcomed) => [
    ...section("## What's Changed since 0.27.0-rc.1", recent.map(change), 3, "pull request"),
    "",
    ...section("## What's Changed since v0.26.0", all.map(change), 5, "pull request"),
    "",
    ...section("## New Contributors", welcomed.map(welcome), 5, "new contributor"),
    "",
    changelog,
    "",
  ].join("\n");
  const run = (limit) => notes({ limit, version: "0.27.0-rc.2", pulls, candidates: [candidate("0.27.0-rc.1", inRange)], newcomers: true });
  const whole = expected([5, 4, 3], [5, 4, 3, 2, 1], [1, 2, 3, 4, 5]);
  const texts = [
    whole,
    expected([5, 4, 3], [5, 4], [1, 2, 3, 4, 5]),
    expected([5, 4, 3], [], [5]),
    expected([5], [], []),
    expected([], [], []),
  ];
  for (const text of texts) {
    const result = run(Buffer.byteLength(text));
    assert.equal(result.status, 0, result.log);
    assert.equal(result.notes, text);
  }
  assert.equal(run(Buffer.byteLength(whole) - 1).notes, expected([5, 4, 3], [5, 4, 3, 2], [1, 2, 3, 4, 5]));
  const tooSmall = run(Buffer.byteLength(texts.at(-1)) - 1);
  assert.equal(tooSmall.status, 1);
  assert.equal(tooSmall.notes, "");
  assert.match(tooSmall.log, /the notes do not fit in \d+ characters/);
});
