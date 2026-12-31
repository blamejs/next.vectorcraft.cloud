// Usage: node scripts/serve-copy.mjs <dir> <command> [args...]
//
// Serves a copy of the bucket with the Worker's code (src/index.js) on a free port of 127.0.0.1 while
// <command> runs, and exits with its status. An argument {} stands for the address, which ends in /.
// <dir>/<key> holds the object with that key; a key without a file is an object the bucket lacks.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import worker from "../src/index.js";

const [dir, command, ...args] = process.argv.slice(2);
if (!dir || !command) {
  console.error("usage: node scripts/serve-copy.mjs <dir> <command> [args...]");
  process.exit(2);
}

// The part of the R2 bucket binding that the Worker uses, over the files in dir.
async function object(key) {
  let bytes;
  try {
    bytes = await readFile(join(dir, key));
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return null;
    throw error;
  }
  const etag = createHash("md5").update(bytes).digest("hex");
  return { key, size: bytes.length, httpEtag: `"${etag}"`, body: bytes, text: async () => bytes.toString() };
}
const SITE = {
  get: object,
  async head(key) {
    const found = await object(key);
    if (found) delete found.body;
    return found;
  },
};

const server = createServer(async (req, res) => {
  try {
    const request = new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers });
    const response = await worker.fetch(request, { SITE });
    const body = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(body);
  } catch (error) {
    console.error(`error: ${req.method} ${req.url}: ${error.message}`);
    res.writeHead(500).end();
  }
});

server.listen(0, "127.0.0.1", () => {
  const address = `http://127.0.0.1:${server.address().port}/`;
  const child = spawn(command, args.map((arg) => (arg === "{}" ? address : arg)), { stdio: "inherit" });
  child.on("error", (error) => {
    console.error(`error: ${command} did not start: ${error.message}`);
    process.exit(127);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
});
