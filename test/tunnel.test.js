"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startTunnel } = require("../src/tunnel");

const skip = process.platform === "win32" && "uses a shell script as the tunnel program";

async function withProgram(body, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-tunnel-"));
  const file = path.join(dir, "cloudflared");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  try { await run(async () => file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test("a refused quick tunnel says it was rate limited", { skip }, () => withProgram(
  'echo "quick tunnel provisioning failed with status 429" >&2; exit 1',
  (binary) => assert.rejects(startTunnel({ port: 9, binary }), { code: "tunnel_rate_limited" })));

test("any other early exit keeps its exit code and is not a rate limit", { skip }, () => withProgram(
  'echo "listening on port 4290" >&2; exit 3',
  (binary) => assert.rejects(startTunnel({ port: 9, binary }), (error) => error.code === undefined && /code 3/.test(error.message))));

test("an address split across two writes is still found", { skip }, () => withProgram(
  'printf "https://quiet-river" >&2; sleep 0.2; echo "-stone.trycloudflare.com" >&2; exec sleep 5',
  async (binary) => {
    const { url, child } = await startTunnel({ port: 9, binary });
    child.kill();
    assert.equal(url, "https://quiet-river-stone.trycloudflare.com");
  }));
