"use strict";

// Open a Cloudflare quick-tunnel (no account, temporary) in front of the local
// bridge, and pull the public https://<random>.trycloudflare.com URL out of
// cloudflared's own output.

const { spawn } = require("node:child_process");
const { ensureCloudflared } = require("./cloudflared");

// cloudflared prints this when Cloudflare refuses another quick tunnel from this network.
const RATE_LIMIT_RE = /\b(?:status(?: code)?:? 429|429 Too Many Requests)\b/i;
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/**
 * @param {{port:number, log?:(msg:string)=>void}} opts
 * @returns {Promise<{url:string, child:import('node:child_process').ChildProcess}>}
 */
async function startTunnel({ port, log = () => {}, binary = ensureCloudflared }) {
  const bin = await binary(log);
  log("opening secure public tunnel…");

  const child = spawn(
    bin,
    ["tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  return new Promise((resolve, reject) => {
    let settled = false, output = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error("timed out waiting for tunnel URL"));
    }, 30000);

    const scan = (buf) => {
      if (settled) return;
      output = (output + buf).slice(-8192);
      const m = output.match(URL_RE);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ url: m[0], child });
      }
    };

    child.stdout.on("data", scan);
    child.stderr.on("data", scan);
    // "close" rather than "exit": the reason can still be in the pipe at exit.
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(RATE_LIMIT_RE.test(output)
          ? Object.assign(new Error("Cloudflare is limiting new secure tunnels from this network; waiting before trying again."), { code: "tunnel_rate_limited" })
          : new Error(`tunnel exited early (code ${code})`));
      }
    });
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

module.exports = { startTunnel };
