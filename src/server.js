"use strict";

// The bridge server — a token-locked local door your Shape reaches through the
// tunnel. Every endpoint except /health and /capabilities requires the secret
// token, and every action prints live in the terminal so you SEE what runs.
//
// Endpoints map 1:1 to the SHAPES_BRIDGE tool actions in the Shapes app:
//   GET  /health        -> is it alive? (no secret)
//   GET  /capabilities  -> what this bridge can do (no secret)
//   GET  /sysinfo       -> harmless machine stats
//   POST /run           -> run a shell command  {cmd, cwd?, timeout?}
//   POST /write         -> create/replace a file {path, content}
//   GET  /read?path=    -> read a file back
//   GET  /ls?path=      -> list a directory
//   POST /open          -> open a file/app/url with the OS default {target}
//   POST /computer      -> one observed desktop input or screenshot {scope, control}
//   POST /messages/send -> text one phone number or email from this Mac's Messages {scope, request_key, to, text}
//   GET  /messages/status -> that send's receipt {message_id, scope in query}
//   GET  /agents        -> check local Codex and Claude Code readiness
//   POST /agents/start  -> delegate {agent?, prompt, cwd?, workspace_write?, images?}
//   GET  /agents/status -> wait up to 20 seconds for a job {job_id in query}
//   POST /agents/cancel -> request cancellation {job_id}
//   GET  /agents/jobs   -> recent jobs {request_key?, limit? in query}
//   POST /codex/start   -> start a local Codex task {prompt, cwd?, workspace_write?}
//   GET  /codex/status  -> wait up to 20 seconds for a job {job_id in query}
//   POST /codex/cancel  -> request cancellation {job_id}
//   GET  /codex/jobs    -> recent Codex jobs {request_key?, limit? in query}

const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { elevationStatus, adminAvailable } = require("./command-shell");
const commandJobs = require("./command-jobs");
const { URL } = require("node:url");
const { startJob, publicStatus, listJobs, cancelJob, respondJob, sendTurn, sessionStatus,
  readSession: readAgentSession, stopSession, listSessions } = require("./codex");
const { listAgents } = require("./agents");
const { normalizeImages } = require("./agent-images");
const { expandHome } = require("./local-workspace");
const { bundledRuntime } = require("./bundled-runtime");
const { createComputerControl } = require("./computer");
const { createMessages } = require("./messages");
const { createSession, startSessionTurn, readSession, sessionEvents } = require("./sessions");
const { runtimeCapabilities } = require("./runtime-capabilities");
const { runCommand: startCommandProcess } = require("./command-process");
const { commandStatus, cancelCommand } = require("./commands");
const { loadLoginShellAuth } = require("./login-shell-env");
const { writeState } = require("./state");

const MAX_OUTPUT = 20000;
const MAX_FILE_READ = 100000;
const MAX_DIRECTORY_ENTRIES = 2000;

const CAPABILITIES = {
  message_send: "text one phone number or email from this Mac's own Messages app (requires messages_send)",
  message_status: "the receipt of a text this chat sent, to recover a lost reply without sending again",
  computer: "observe the desktop screen or one app's window and send one keyboard/mouse action to that app (requires computer_control; app-scoped background control requires computer_app_control; on macOS a whole-screen view is look-only)",
  run: "run a shell command",
  write: "create or replace a file",
  read: "read a file",
  ls: "list a directory",
  open: "open a file, app, or url with the OS default",
  sysinfo: "harmless machine stats",
  codex_start: "start a local Codex task using this computer's sign-in",
  codex_status: "wait for a local Codex task and collect its result",
  codex_cancel: "stop a local Codex task",
  codex_jobs: "list recent local Codex tasks to find a job_id again",
  agents: "discover installed and signed-in local Codex and Claude Code agents",
  agent_start: "delegate a task to a ready local agent",
  agent_status: "wait for a local agent task and collect its result",
  agent_cancel: "stop a local agent task",
  agent_jobs: "list recent local agent tasks to find a job_id again",
  agent_send: "send a follow-up message to a Claude Code session or Codex thread a chat started",
  agent_session: "status of a Claude Code session or Codex thread a chat started, and whether it is open elsewhere",
  agent_read: "recent messages of a Claude Code session or Codex thread a chat started, including the person's own",
  agent_session_stop: "stop the running turn of a Claude Code session or Codex thread a chat started",
  agent_sessions: "list the Claude Code sessions and Codex threads a chat started on this computer",
};

// Session routes refuse anything they don't name. A scope comes only from the
// shapesSI server, so a 404 never says whether another chat has the session.
function sessionError(res, err) {
  if (err.errorType === "agent_unavailable") return sendJson(res, 409,
    { error: err.message, error_type: err.errorType, started: false, agents: err.agents });
  return sendJson(res, err.statusCode || 400, { error: err.message,
    ...(err.errorType ? { error_type: err.errorType } : {}), ...(err.jobId ? { job_id: err.jobId } : {}),
    ...(err.holderStatus ? { holder_status: err.holderStatus } : {}) });
}

function onlyKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}

const CODEX_TERMINAL = new Set(["completed", "failed", "cancelled", "timed_out"]);

function codexReceipt(id, expectedAgent) {
  return publicStatus(id, expectedAgent);
}

async function waitForCodex(id, req, res, expectedAgent, immediate = false) {
  const deadline = Date.now() + (immediate ? 0 : 20000);
  let status = codexReceipt(id, expectedAgent);
  while (!CODEX_TERMINAL.has(status.state) && status.state !== "waiting_on_user" && Date.now() < deadline && !req.aborted && !res.destroyed) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    status = codexReceipt(id, expectedAgent);
  }
  return status;
}

function log(msg) {
  process.stdout.write(`[bridge] ${msg}\n`);
}

function tail(value, max = MAX_OUTPUT) {
  if (typeof value !== "string") return value;
  return value.length > max ? value.slice(-max) : value;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      // Guard against a runaway body (50 MB is plenty for file writes).
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

// Keep the public Promise contract used by independent command supervisors.
// The reusable process primitive also exposes cancellation and live output.
function runCommand(body) { return startCommandProcess(body).result; }



function openTarget(target) {
  const t = expandHome(target);
  const platform = process.platform;
  if (platform === "darwin") {
    spawn("open", [t], { detached: true, stdio: "ignore" }).unref();
  } else if (platform === "win32") {
    spawn("cmd", ["/c", "start", "", t], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } else {
    spawn("xdg-open", [t], { detached: true, stdio: "ignore" }).unref();
  }
  return { opened: t };
}

async function sysinfo(readElevation = elevationStatus) {
  const home = os.homedir();
  let disk = null;
  try {
    const stat = fs.statfsSync ? fs.statfsSync(home) : null;
    if (stat) {
      disk = {
        total: Math.round((stat.blocks * stat.bsize) / 1e9 * 10) / 10,
        free: Math.round((stat.bfree * stat.bsize) / 1e9 * 10) / 10,
      };
    }
  } catch {
    disk = null;
  }
  return {
    os: `${os.type()} ${os.release()}`,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    bridge_version: require("../package.json").version,
    command_protocol: 1,
    default_shell: process.platform === "win32" ? "powershell" : "sh",
    ...await readElevation(),
    cpu_count: os.cpus().length,
    mem_gb: Math.round((os.totalmem() / 1e9) * 10) / 10,
    home,
    cwd: process.cwd(),
    disk_gb: disk,
  };
}

/**
 * Start the bridge HTTP server.
 * @param {{port:number, token:string}} opts
 * @returns {Promise<import('node:http').Server>}
 */
function startServer({ port, token, computerControl = createComputerControl(), platform = process.platform, readElevation = elevationStatus,
  messages = createMessages({ platform }),
  requestPermission = (permission) => writeState("permission-request", { permission }) }) {
  // A process's elevation cannot change while it runs, and on Windows each
  // check starts PowerShell. Keep the first definite answer instead of paying
  // for it on every discovery call; an unanswered check is asked again.
  let elevation;
  const knownElevation = async () => {
    if (elevation) return elevation;
    const result = await readElevation();
    if (typeof result?.elevated === "boolean") elevation = result;
    return result;
  };
  const authed = (req) => {
    const provided = req.headers["x-token"];
    if (!token || typeof provided !== "string") return false;
    const expected = Buffer.from(token);
    const actual = Buffer.from(provided);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  };

  // A refused action asks for the missing permission itself: the running
  // connection raises the macOS prompt (and opens the matching Settings pane)
  // on the computer, so the person can allow it and the action can be retried.
  // One prompt per permission every five minutes; a retry loop must not stack
  // dialogs on someone's screen.
  const prompted = new Map();
  const promptFor = (permission) => {
    if (platform !== "darwin") return false;
    const last = prompted.get(permission) || 0;
    if (Date.now() - last < 5 * 60 * 1000) return true;
    try { requestPermission(permission); prompted.set(permission, Date.now()); return true; }
    catch { return false; }
  };
  const DENIED = { accessibility_denied: "accessibility", screen_recording_denied: "screen_recording", automation_denied: "automation",
    messages_denied: "messages" };
  const withPermissionPrompt = (result) => {
    const permission = result && !result.success ? DENIED[result.error_type] : null;
    return permission && promptFor(permission) ? { ...result, permission, permission_prompt: "shown" } : result;
  };

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://127.0.0.1");
    } catch {
      return sendJson(res, 400, { error: "bad url" });
    }
    const route = url.pathname;
    const method = req.method || "GET";

    // Public endpoints (no token).
    if (route === "/health" && method === "GET") {
      return sendJson(res, 200, { ok: true });
    }
    if (route === "/capabilities" && method === "GET") {
      return sendJson(res, 200, { bridge: "shapes-bridge", actions: CAPABILITIES, features: {
        command_jobs: true, admin_commands: adminAvailable(), permission_prompts: platform === "darwin", interactive_codex: true, idempotent_start: true, job_list: true, agent_sessions: true,
        // Personal agents take the person's chat images, and write wherever the
        // person points them (no worktree rule).
        agent_images: true, agent_any_folder: true,
        ...runtimeCapabilities(), computer_control: computerControl.available(),
        computer_app_control: Boolean(computerControl.appControlAvailable?.()),
        computer_brief_activation: platform === "darwin" && Boolean(computerControl.appControlAvailable?.()),
        messages_send: messages.available() } });
    }

    // Everything below requires the token.
    if (!authed(req)) {
      return sendJson(res, 401, { error: "bad or missing token" });
    }

    try {
      if (route === "/commands/start" && method === "POST") {
        try {
          const body = await readBody(req, 500000);
          if (body?.scope_id !== undefined) return sendJson(res, 409, {
            error: "Discover /sysinfo command_protocol before starting a new command.", error_type: "command_protocol_mismatch" });
          return sendJson(res, 202, await commandJobs.start(body));
        }
        catch (error) { return sendJson(res, error.statusCode || 500, { error: error.message, error_type: error.errorType || "command_start_failed", ...(error.jobId ? { job_id: error.jobId } : {}), ...(error.busyReason ? { busy_reason: error.busyReason } : {}) }); }
      }
      if (route === "/commands/status" && method === "GET") {
        try {
          // Existing v0 receipts remain readable after a normal helper upgrade.
          if (url.searchParams.has("scope_id")) {
            if ([...url.searchParams.keys()].some((key) => !["command_id", "scope_id"].includes(key))) throw new Error("Unexpected legacy command argument.");
            return sendJson(res, 200, commandStatus(Object.fromEntries(url.searchParams)));
          }
          if ([...url.searchParams.keys()].some((key) => !["job_id", "scope", "wait"].includes(key))) throw new Error("Unexpected command status argument.");
          const id = url.searchParams.get("job_id"), scope = url.searchParams.get("scope");
          const deadline = Date.now() + (url.searchParams.get("wait") === "0" ? 0 : 15000);
          let result = commandJobs.status(id, scope);
          while (!commandJobs.TERMINAL.has(result.state) && Date.now() < deadline && !req.aborted && !res.destroyed) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            result = commandJobs.status(id, scope);
          }
          if (!res.destroyed) return sendJson(res, 200, result);
          return;
        } catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message, error_type: error.errorType }); }
      }
      if (route === "/commands/cancel" && method === "POST") {
        try {
          const body = await readBody(req, 4096);
          if (body?.scope_id !== undefined) return sendJson(res, 200, cancelCommand(body));
          if (!body || Object.keys(body).some((key) => !["job_id", "scope"].includes(key))) throw new Error("Supply only job_id and scope.");
          return sendJson(res, 200, commandJobs.cancel(body.job_id, body.scope));
        } catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message, error_type: error.errorType }); }
      }
      if (route === "/computer" && method === "POST") {
        const result = await computerControl.execute(await readBody(req, 32768),
          { allowActivation: req.headers["x-shapes-computer-activation"] === "brief" });
        return sendJson(res, result.success ? 200 : 409, withPermissionPrompt(result));
      }
      if (route === "/messages/send" && method === "POST") {
        try {
          const result = await messages.send(await readBody(req, 65536));
          log(`MESSAGES SEND: ${result.state}${result.deduplicated ? " (repeat, nothing sent)" : ""}`);
          return sendJson(res, result.state === "sent" || result.deduplicated ? 200 : 409, withPermissionPrompt({ success: result.state === "sent", ...result }));
        } catch (error) {
          return sendJson(res, error.statusCode || 400, { success: false, error: error.message, error_type: error.errorType || "invalid_message" });
        }
      }
      if (route === "/messages/status" && method === "GET") {
        try {
          if ([...url.searchParams.keys()].some((key) => !["message_id", "scope"].includes(key))) throw new Error("Supply only message_id and scope.");
          const result = messages.status(url.searchParams.get("message_id"), url.searchParams.get("scope"));
          return sendJson(res, 200, { success: result.state === "sent", ...result });
        } catch (error) {
          return sendJson(res, error.statusCode || 400, { success: false, error: error.message, error_type: error.errorType || "invalid_message" });
        }
      }
      if (route === "/sessions/create" && method === "POST") {
        try { return sendJson(res, 200, await createSession(await readBody(req))); }
        catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
      }
      if (["/sessions/read", "/sessions/events"].includes(route) && method === "GET") {
        try {
          const id = url.searchParams.get("session_id"), scope = url.searchParams.get("scope_id");
          return sendJson(res, 200, route === "/sessions/read" ? readSession(id, scope)
            : sessionEvents(id, scope, url.searchParams.get("cursor") || "0:0"));
        } catch (error) { return sendJson(res, error.statusCode || 400, { error: error.message }); }
      }
      if (route === "/agents" && method === "GET") {
        log("AGENTS: checking local CLI readiness");
        return sendJson(res, 200, await listAgents());
      }

      if (["/codex/start", "/agents/start"].includes(route) && method === "POST") {
        try {
          const codexOnly = route === "/codex/start";
          const body = await readBody(req);
          if (!codexOnly && body?.session_id !== undefined) {
            const result = await startSessionTurn(body);
            return sendJson(res, result.deduplicated ? 200 : 202, result);
          }
          if (!body || typeof body !== "object" || Array.isArray(body)
              || Object.keys(body).some((key) => !["prompt", "cwd", "workspace_write", "interactive", "request_key", ...(codexOnly ? [] : ["agent", "session_scope", "title", "started_by", "images"])].includes(key))
              || typeof body.prompt !== "string" || !body.prompt.trim()
              || (body.cwd !== undefined && typeof body.cwd !== "string")
              || (!codexOnly && body.agent !== undefined && !["auto", "codex", "claude"].includes(body.agent))
              || (body.workspace_write !== undefined && typeof body.workspace_write !== "boolean")
              || (body.interactive !== undefined && typeof body.interactive !== "boolean")
              || (body.request_key !== undefined && typeof body.request_key !== "string")
              || (body.title !== undefined && typeof body.title !== "string")
              || (body.started_by !== undefined && typeof body.started_by !== "string")) {
            return sendJson(res, 400, { error: "Supply prompt text, optional absolute cwd, boolean workspace_write, and a supported agent on /agents/start." });
          }
          const cwd = body.cwd ? expandHome(body.cwd) : process.cwd();
          const agent = codexOnly ? "codex" : body.agent || "auto";
          const images = normalizeImages(body.images);
          const result = await startJob({
            prompt: body.prompt, cwd, agent, images,
            interactive: body.interactive === true, requestKey: body.request_key,
            sandbox: body.workspace_write ? "workspace-write" : "read-only",
            ...(body.session_scope !== undefined ? { sessionScope: body.session_scope, title: body.title, startedBy: body.started_by } : {}),
          });
          // The folder as the job uses it: its on-disk spelling.
          log(`AGENT START (${agent}, cwd=${result.cwd || cwd}, scope=${body.workspace_write ? "workspace-write" : "read-only"}${images.length ? `, images=${images.length}` : ""})`);
          if (result.deduplicated) log(`AGENT START deduplicated: ${result.job_id}`);
          return sendJson(res, result.deduplicated ? 200 : 202, result);
        } catch (err) {
          const job = err.jobId ? { job_id: err.jobId } : {};
          if (err.errorType === "agent_unavailable") return sendJson(res, 409,
            { error: err.message, error_type: err.errorType, started: false, agents: err.agents, ...job });
          return sendJson(res, err.statusCode || 400, { error: err.message, ...(err.jobId ? { started: false, ...job } : {}) });
        }
      }

      if (route === "/agents/send" && method === "POST") {
        try {
          const body = await readBody(req);
          if (!onlyKeys(body, ["agent_session_id", "session_scope", "prompt", "request_key", "workspace_write", "agent", "images"])
              || typeof body.prompt !== "string" || !body.prompt.trim()
              || (body.workspace_write !== undefined && typeof body.workspace_write !== "boolean")
              || (body.request_key !== undefined && typeof body.request_key !== "string")) {
            return sendJson(res, 400, { error: "Supply agent_session_id, prompt text, optional boolean workspace_write and the chat's session scope." });
          }
          log(`AGENT SEND: ${body.agent_session_id}`);
          const result = await sendTurn({ agentSessionId: body.agent_session_id, sessionScope: body.session_scope, prompt: body.prompt, agent: body.agent,
            images: normalizeImages(body.images),
            requestKey: body.request_key, ...(body.workspace_write !== undefined ? { sandbox: body.workspace_write ? "workspace-write" : "read-only" } : {}) });
          return sendJson(res, result.deduplicated ? 200 : 202, result);
        } catch (err) { return sessionError(res, err); }
      }

      if (["/agents/session", "/agents/read", "/agents/sessions"].includes(route) && method === "GET") {
        try {
          const allowed = route === "/agents/sessions" ? ["session_scope", "limit"]
            : route === "/agents/read" ? ["agent_session_id", "session_scope", "limit", "agent"] : ["agent_session_id", "session_scope"];
          if ([...url.searchParams.keys()].some((key) => !allowed.includes(key))) return sendJson(res, 400, { error: `Supply only ${allowed.join(", ")}.` });
          const scope = url.searchParams.get("session_scope"), id = url.searchParams.get("agent_session_id");
          const limit = url.searchParams.get("limit") ?? 10;
          if (route === "/agents/sessions") return sendJson(res, 200, listSessions({ sessionScope: scope, limit }));
          log(`AGENT ${route === "/agents/read" ? "READ" : "SESSION"}: ${id}`);
          return sendJson(res, 200, route === "/agents/read"
            ? await readAgentSession({ agentSessionId: id, sessionScope: scope, limit, agent: url.searchParams.get("agent") ?? undefined })
            : await sessionStatus({ agentSessionId: id, sessionScope: scope }));
        } catch (err) { return sessionError(res, err); }
      }

      if (route === "/agents/session/stop" && method === "POST") {
        try {
          const body = await readBody(req);
          if (!onlyKeys(body, ["agent_session_id", "session_scope"])) return sendJson(res, 400, { error: "Supply agent_session_id and the chat's session scope." });
          log(`AGENT SESSION STOP: ${body.agent_session_id}`);
          return sendJson(res, 200, stopSession({ agentSessionId: body.agent_session_id, sessionScope: body.session_scope }));
        } catch (err) { return sessionError(res, err); }
      }

      if (["/codex/jobs", "/agents/jobs"].includes(route) && method === "GET") {
        try {
          const unknown = [...url.searchParams.keys()].some((key) => !["request_key", "limit"].includes(key));
          if (unknown) return sendJson(res, 400, { error: "Supply optional request_key and limit." });
          log("AGENT JOBS: listing recent jobs");
          return sendJson(res, 200, listJobs({
            requestKey: url.searchParams.get("request_key") ?? undefined,
            limit: url.searchParams.get("limit") ?? 10,
            agent: route === "/codex/jobs" ? "codex" : undefined,
          }));
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (["/codex/status", "/agents/status"].includes(route) && method === "GET") {
        try {
          const id = url.searchParams.get("job_id");
          log(`AGENT STATUS: ${id}`);
          const result = await waitForCodex(id, req, res, route === "/codex/status" ? "codex" : undefined, url.searchParams.get("wait") === "0");
          if (!res.destroyed) return sendJson(res, 200, result);
          return;
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      // Human UI service only. Deliberately absent from the model's capabilities
      // actions: a task may request consent, but cannot answer its own prompt.
      if (route === "/agents/respond" && method === "POST") {
        try {
          const body = await readBody(req);
          if (!body || typeof body !== "object" || Array.isArray(body)
              || Object.keys(body).some((key) => !["job_id", "request_id", "response"].includes(key))
              || typeof body.job_id !== "string" || typeof body.request_id !== "string") {
            return sendJson(res, 400, { error: "Supply job_id, request_id, and a response." });
          }
          return sendJson(res, 200, respondJob(body.job_id, body.request_id, body.response));
        } catch (error) {
          return sendJson(res, error.statusCode || 400, { error: error.message });
        }
      }

      if (["/codex/cancel", "/agents/cancel"].includes(route) && method === "POST") {
        try {
          const body = await readBody(req);
          if (!body || typeof body !== "object" || Array.isArray(body)
              || Object.keys(body).some((key) => key !== "job_id") || typeof body.job_id !== "string") {
            return sendJson(res, 400, { error: "Supply job_id." });
          }
          log(`AGENT CANCEL: ${body.job_id}`);
          return sendJson(res, 200, cancelJob(body.job_id, route === "/codex/cancel" ? "codex" : undefined));
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (route === "/sysinfo" && method === "GET") {
        log("sysinfo requested");
        return sendJson(res, 200, await sysinfo(knownElevation));
      }

      if (route === "/run" && method === "POST") {
        const body = await readBody(req);
        if (!body || typeof body.cmd !== "string" || !body.cmd.trim()
            || (body.cwd !== undefined && typeof body.cwd !== "string")
            || (body.shell !== undefined && !["sh", "powershell", "cmd"].includes(body.shell))) {
          return sendJson(res, 400, { error: "Supply cmd text and optional cwd text." });
        }
        log(`RUN: ${body.cmd}   (cwd=${body.cwd || process.cwd()})`);
        // Cancellation handles remain private to the runtime, never remote JSON.
        const { stopped, cleanup_confirmed, ...result } = await runCommand({ cmd: body.cmd, cwd: body.cwd, timeout: body.timeout, shell: body.shell });
        return sendJson(res, 200, result);
      }

      if (route === "/write" && method === "POST") {
        const body = await readBody(req);
        if (!body.path || body.content === undefined) {
          return sendJson(res, 400, { error: "'path' and 'content' are required" });
        }
        const p = expandHome(body.path);
        log(`WRITE: ${p} (${Buffer.byteLength(body.content)} bytes)`);
        fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
        fs.writeFileSync(p, body.content, "utf8");
        return sendJson(res, 200, { wrote: p, bytes: Buffer.byteLength(body.content), finished_at: Date.now() });
      }

      if (route === "/read" && method === "GET") {
        const p = expandHome(url.searchParams.get("path"));
        if (!p) return sendJson(res, 400, { error: "'path' is required" });
        log(`READ: ${p}`);
        const stat = fs.statSync(p);
        if (!stat.isFile()) return sendJson(res, 400, { error: "path is not a file" });
        const size = Math.min(stat.size, MAX_FILE_READ);
        const buffer = Buffer.alloc(size);
        const fd = fs.openSync(p, "r");
        try {
          fs.readSync(fd, buffer, 0, size, 0);
        } finally {
          fs.closeSync(fd);
        }
        return sendJson(res, 200, {
          path: p,
          content: buffer.toString("utf8"),
          truncated: stat.size > MAX_FILE_READ,
          modified_at: stat.mtimeMs,
          observed_at: Date.now(),
        });
      }

      if (route === "/ls" && method === "GET") {
        const p = expandHome(url.searchParams.get("path") || ".");
        log(`LS: ${p}`);
        const allNames = fs.readdirSync(p).sort();
        const entries = allNames.slice(0, MAX_DIRECTORY_ENTRIES).map((name) => {
          const full = path.join(p, name);
          let isDir = false;
          let size = null;
          try {
            const st = fs.statSync(full);
            isDir = st.isDirectory();
            size = st.isFile() ? st.size : null;
          } catch {
            // Unreadable entry (permissions / broken symlink) — list name only.
          }
          return { name, dir: isDir, size };
        });
        return sendJson(res, 200, {
          path: p,
          entries,
          truncated: allNames.length > MAX_DIRECTORY_ENTRIES,
        });
      }

      if (route === "/open" && method === "POST") {
        const body = await readBody(req);
        if (!body.target) return sendJson(res, 400, { error: "'target' is required" });
        log(`OPEN: ${body.target}`);
        return sendJson(res, 200, openTarget(body.target));
      }

      return sendJson(res, 404, { error: `no route ${method} ${route}` });
    } catch (err) {
      // A missing or unreadable path is the caller's answer, not a helper fault.
      if ((route === "/read" || route === "/ls") && !err.statusCode) {
        if (["ENOENT", "ENOTDIR"].includes(err.code)) return sendJson(res, 404, { error: String(err.message), error_type: "path_not_found" });
        if (["EACCES", "EPERM"].includes(err.code)) return sendJson(res, 403, { error: String(err.message), error_type: "path_denied",
          // macOS answers EPERM for folders behind Full Disk Access; open that pane.
          ...(err.code === "EPERM" && promptFor("full_disk_access") ? { permission: "full_disk_access", permission_prompt: "shown" } : {}) });
      }
      return sendJson(res, err.statusCode || 500, { error: String(err && err.message ? err.message : err), ...(err.errorType ? { error_type: err.errorType } : {}) });
    }
  });

  // The person's sign-in settings from their login shell, read in the background
  // so the first Claude Code or Codex task doesn't wait on their profile.
  loadLoginShellAuth().catch(() => {});
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

module.exports = { startServer, runCommand };
