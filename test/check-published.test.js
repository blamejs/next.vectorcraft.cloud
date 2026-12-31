import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { brotliCompressSync } from "node:zlib";

// Each test runs scripts/check-published.sh in a temporary copy of the repository. A folder stands in
// for the bucket: npx answers wrangler's reads from it. curl answers for the site from two files and
// goes to the network only for the copy on 127.0.0.1. Everything goes to bash on stdin, so no path
// has to cross from Windows into the bash that runs. A checkout with CRLF line endings is read as LF.
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const lacks = (programs) => spawnSync("bash", ["-s"], { input: `set -e\nfor p in ${programs}; do command -v "$p"; done\n` }).status !== 0 && `needs bash, ${programs}`;
const skip = lacks("node curl openssl");
const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;

const ID = "0123456789ab.20260102030405";
const sha384 = (bytes) => `sha384-${createHash("sha384").update(bytes).digest("base64")}`;
const js = Buffer.from("export default async function init() {}\n");
const wasm = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

const page = (jsHash = sha384(js), wasmHash = sha384(wasm)) =>
  Buffer.from(`<!doctype html>
<link rel="modulepreload" href="./app-1.js" integrity="${jsHash}">
<link rel="preload" href="./app-1_bg.wasm" integrity="${wasmHash}" as="fetch" type="application/wasm">
<script type="module">
import init from "./app-1.js";
await init({ module_or_path: "./app-1_bg.wasm" });
</script>
`);

// A bucket that holds one good build and serves it.
const bucket = (changes = {}) => {
  const files = {
    STATE: Buffer.from(`current=${ID}\nprevious=\nchecked=\nfailed=\n`),
    [`builds/${ID}/index.html`]: page(),
    [`builds/${ID}/app-1.js`]: js,
    [`builds/${ID}/app-1_bg.wasm`]: wasm,
    [`builds/${ID}/app-1_bg.wasm.br`]: brotliCompressSync(wasm),
  };
  for (const [key, bytes] of Object.entries(changes)) files[key === "STATE" ? key : `builds/${ID}/${key}`] = bytes;
  return files;
};

const npx = String.raw`#!/usr/bin/env bash
case "$*" in
  "--no-install wrangler r2 bucket info "*) exit 0 ;;
  "--no-install wrangler r2 object get "*" --remote --file "*) ;;
  *) echo "unexpected: npx $*" >&2; exit 1 ;;
esac
key=$(printf '%s' "$6" | cut -d/ -f2-)
echo "$key" >>"$T/reads"
case $(cat "$T/reading") in
  fails) echo "fetch failed" >&2; exit 1 ;;
  hangs) exec tail -f /dev/null ;;
esac
if [[ ! -f $T/bucket/$key ]]; then echo "The specified key does not exist." >&2; exit 1; fi
cp "$T/bucket/$key" "$9"
`;
const curl = String.raw`#!/usr/bin/env bash
for url; do :; done
if [[ $url != https://* ]]; then exec "$CURL" "$@"; fi
echo "$url" >>"$T/asked"
while [[ $1 != -D ]]; do shift; done
cp "$T/site.h" "$2"
cat "$T/site.status"
`;

const scripts = ["check-published.sh", "check.sh", "copy-build.sh", "lib.sh", "page-assets.mjs", "brotli.mjs", "serve-copy.mjs"];

function check(files, { site = [302, `/b/${ID}/`], reading = "works", worker = (text) => text, env = "SITE_SECONDS=60" } = {}) {
  const [status, location] = site;
  const lines = [
    "set -euo pipefail",
    'CURL=$(command -v curl) T=$(mktemp -d)',
    "export CURL T",
    `trap 'rm -rf "$T"' EXIT`,
    'mkdir -p "$T/bin" "$T/repo/scripts" "$T/repo/src"',
    ...Object.entries({ npx, curl, sleep: "#!/usr/bin/env bash\n" }).map(([name, text]) => `printf '%s' ${quote(text)} >"$T/bin/${name}"`),
    'chmod +x "$T/bin"/*',
    ...scripts.map((name) => `printf '%s' ${quote(read(`../scripts/${name}`))} >"$T/repo/scripts/${name}"`),
    'chmod +x "$T/repo/scripts"/*',
    `printf '%s' ${quote(worker(read("../src/index.js")))} >"$T/repo/src/index.js"`,
    `printf '%s' '{"type":"module"}' >"$T/repo/package.json"`,
    ...Object.entries(files)
      .filter(([, bytes]) => bytes)
      .map(([key, bytes]) => `mkdir -p "$(dirname "$T/bucket/${key}")"; base64 -d >"$T/bucket/${key}" <<<'${bytes.toString("base64")}'`),
    `printf '%s' ${reading} >"$T/reading"`,
    `printf '%s' ${status} >"$T/site.status"`,
    `printf 'HTTP/2 ${status}\\r\\n${location ? `location: ${location}\\r\\n` : ""}\\r\\n' >"$T/site.h"`,
    'touch "$T/reads" "$T/asked"',
    `export PATH="$T/bin:$PATH" GITHUB_OUTPUT="$T/output" ${env}`,
    "unset GITHUB_ACTIONS CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID",
    'cd "$T/repo"',
    "code=0",
    `scripts/check-published.sh web-app-next https://site.test/ ${ID} >"$T/log" 2>&1 || code=$?`,
    'echo "== code"; echo "$code"',
    'echo "== output"; cat "$T/output" 2>/dev/null || true',
    'echo "== reads"; cat "$T/reads"',
    'echo "== asked"; sort -u "$T/asked"',
    'echo "== log"; cat "$T/log"',
  ];
  const run = spawnSync("bash", ["-s"], { input: `${lines.join("\n")}\n`, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const parts = Object.fromEntries(run.stdout.split(/^== /m).slice(1).map((part) => [part.slice(0, part.indexOf("\n")), part.slice(part.indexOf("\n") + 1).trim()]));
  return { ...parts, code: Number(parts.code) };
}

const expect = (result, code, verdict, message) => {
  assert.equal(result.code, code, result.log);
  assert.equal(result.output, `verdict=${verdict}`);
  assert.match(result.log, message);
};

test("a good build that the site redirects to passes, and the check reads what the page loads", { skip }, () => {
  const result = check(bucket({ "LICENSE.txt": Buffer.from("not loaded by the page\n") }));
  expect(result, 0, "good", /redirects to build/);
  const keys = ["ROLLED_BACK", "index.html", "app-1.js", "app-1_bg.wasm", "app-1_bg.wasm.br"].map((name) => `builds/${ID}/${name}`);
  assert.deepEqual(result.reads.split("\n"), ["STATE", ...keys]);
  assert.equal(result.asked, "https://site.test/", "the site is asked for its root alone");
});

test("the bucket decides when the site answers 403", { skip }, () => {
  expect(check(bucket(), { site: [403] }), 0, "good", /answers 403 to this computer/);
  expect(check(bucket({ "app-1.js": null }), { site: [403] }), 1, "bad", /app-1\.js is not in build/);
});

for (const [name, changes, message] of [
  ["a missing script", { "app-1.js": null }, /app-1\.js is not in build/],
  ["a missing .wasm", { "app-1_bg.wasm": null, "app-1_bg.wasm.br": null }, /app-1_bg\.wasm is not in build/],
  ["a missing Brotli copy", { "app-1_bg.wasm.br": null }, /was not sent Brotli-compressed/],
  ["a Brotli copy of other bytes", { "app-1_bg.wasm.br": brotliCompressSync(js) }, /does not decode to/],
  ["a missing page", { "index.html": null }, /is not in build/],
  ["a script that does not match its integrity value", { "app-1.js": Buffer.from("other\n") }, /app-1\.js does not match its integrity value/],
  ["a wrong integrity value in the page", { "index.html": page(sha384(js), sha384(js)) }, /app-1_bg\.wasm does not match its integrity value/],
  ["a .wasm file that holds something else", { "index.html": page(sha384(js), sha384(js)), "app-1_bg.wasm": js }, /does not start with the wasm magic number/],
]) {
  test(`${name} fails the check`, { skip }, () => {
    const result = check(bucket(changes));
    expect(result, 1, "bad", message);
    assert.equal(result.asked, "", "the site is not asked about a wrong build");
  });
}

test("a file with a wrong type fails the check", { skip }, () => {
  const worker = (text) => text.replace('js: "text/javascript', 'js: "text/plain');
  expect(check(bucket(), { worker }), 1, "bad", /app-1\.js has type 'text\/plain/);
});

test("the check cannot tell when the bucket cannot be read or names another build", { skip }, () => {
  const unread = check(bucket(), { reading: "fails" });
  expect(unread, 3, "inconclusive", /web-app-next could not be read/);
  assert.equal(unread.asked, "");
  const other = Buffer.from("current=ba9876543210.20260102030405\n");
  expect(check(bucket({ STATE: other })), 3, "inconclusive", /redirects to '\/b\/ba9876543210/);
});

test("the check cannot tell when the bucket does not answer in time", { skip: skip || lacks("timeout") }, () => {
  expect(check(bucket(), { reading: "hangs", env: "READ_SECONDS=1" }), 3, "inconclusive", /could not be read \(exit 124\)/);
});

test("the check cannot tell when the Worker's code does not start", { skip }, () => {
  expect(check(bucket(), { worker: () => "export default {" }), 3, "inconclusive", /ended without a result \(exit 1\)/);
});

test("the check cannot tell when the site does not redirect to the build in time", { skip }, () => {
  for (const site of [[302, "/b/ba9876543210.20260102030405/"], [503], ["000"]]) {
    expect(check(bucket(), { site, env: "SITE_SECONDS=1" }), 3, "inconclusive", /not a redirect to \/b\/0123456789ab/);
  }
});
