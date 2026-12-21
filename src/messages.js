"use strict";

// Send one text from the person's own Messages app on this Mac.
//
// Two primitives, `send` and `status`. The server derives `scope` from the
// authorized person, chat and computer; `request_key` makes a repeated send a
// no-op: the receipt is written (exclusively) before Messages is asked, so the
// same key never sends twice, even when the first reply was lost.
//
// Who may ask for a text, and whether it was asked for, is decided by the
// shapesSI server before it calls this. Bridge checks only the shape of the
// request and what macOS allows (the Messages permission line).

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { stateDir, ensureStateDir } = require("./state");

const HEX = /^[a-f0-9]{64}$/;
const MAX_TEXT = 4000;
const MAX_RECEIPTS = 512;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// Long enough for the person to answer the first-use Messages prompt.
const SEND_TIMEOUT_MS = 60000;
const digest = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Refusals that come before Messages has the text: nothing went, so the same
// request may try again once the person fixes it (allows Messages, signs in,
// corrects the handle). Every other end state stays final for that key.
const NOT_SENT = new Set(["messages_denied", "messages_not_signed_in", "recipient_not_found"]);
const failure = (message, statusCode = 400, errorType = "invalid_message") => Object.assign(new Error(message), { statusCode, errorType });

// A phone number (digits with optional +, spaces, dashes, dots, parentheses)
// or an email address: the two kinds of handle Messages sends to.
const PHONE = /^\+?[0-9][0-9 ().-]{2,30}$/;
// The first character is a letter or digit: a handle that starts with "-" would
// be read by osascript as one of its own options (an extra script line).
const EMAIL = /^[A-Za-z0-9][^\s@<>"]{0,63}@[A-Za-z0-9][^\s@<>"]{0,189}\.[^\s@<>"]{2,24}$/;

function normalizeRecipient(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (EMAIL.test(raw)) return raw.toLowerCase();
  if (PHONE.test(raw)) {
    const digits = raw.replace(/[^0-9]/g, "");
    if (digits.length < 3 || digits.length > 20) return null;
    return (raw.startsWith("+") ? "+" : "") + digits;
  }
  return null;
}

function validText(text) {
  // Line breaks and tabs are part of a text; other control characters are not.
  // eslint-disable-next-line no-control-regex
  return typeof text === "string" && text.trim().length > 0 && text.length <= MAX_TEXT && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
}

// iMessage first; the SMS service (Text Message Forwarding from an iPhone)
// when there is no iMessage account. Arguments arrive through argv, never
// spliced into the script, so nothing in a text can change what runs.
// Error numbers: 9001 no account signed in, 9002 recipient not usable on that
// service, 9003 Messages refused the send. -1743 is the Automation refusal.
const SEND_SCRIPT = `on run argv
  set theHandle to item 1 of argv
  set theText to item 2 of argv
  tell application "Messages"
    set theAccount to missing value
    set theService to "iMessage"
    try
      set theAccount to first account whose service type is iMessage
    end try
    if theAccount is missing value then
      try
        set theAccount to first account whose service type is SMS
        set theService to "SMS"
      end try
    end if
    if theAccount is missing value then error "Messages has no iMessage or SMS account signed in." number 9001
    try
      set theParticipant to participant theHandle of theAccount
    on error errText number errNumber
      if errNumber is -1743 then error errText number errNumber
      error "Messages could not text that recipient." number 9002
    end try
    try
      send theText to theParticipant
    on error errText number errNumber
      if errNumber is -1743 then error errText number errNumber
      error "Messages did not send it." number 9003
    end try
  end tell
  return theService
end run`;

const ERRORS = {
  "-1743": ["messages_denied", "Messages access is off for shapesSI on this Mac. It can be turned on in System Settings, Privacy & Security, Automation, under shapesSI."],
  "-1744": ["messages_denied", "Messages access hasn't been allowed for shapesSI on this Mac yet."],
  "9001": ["messages_not_signed_in", "Messages on this Mac isn't signed in to iMessage, and no iPhone forwards texts to it."],
  "9002": ["recipient_not_found", "Messages could not text that recipient. Check the phone number or email."],
  "9003": ["send_refused", "Messages did not send it."],
};

function classify(error) {
  if (error?.killed || error?.signal || error?.code === "ETIMEDOUT") {
    return { error_type: "outcome_unknown", outcome_unknown: true,
      error: "Messages did not answer in time. If a permission prompt is open on the Mac, it is waiting there. Check the conversation in Messages before sending again." };
  }
  const number = /\((-?\d+)\)\s*$/.exec(String(error?.stderr || "").trim())?.[1];
  const known = number && ERRORS[number];
  if (known) return { error_type: known[0], error: known[1] };
  // An error we can't place may have come after Messages took the text.
  return { error_type: "outcome_unknown", outcome_unknown: true,
    error: "Messages returned an error after the request. Check the conversation in Messages before sending again." };
}

function createMessages({ platform = process.platform, execute = execFile, now = () => Date.now(), root = () => path.join(stateDir(), "messages") } = {}) {
  const available = () => platform === "darwin";
  const file = (id) => {
    if (typeof id !== "string" || !HEX.test(id)) throw failure("Invalid message id.");
    return path.join(root(), `${id}.json`);
  };
  const load = (id) => {
    try { return JSON.parse(fs.readFileSync(file(id), "utf8")); }
    catch (cause) {
      if (cause.code === "ENOENT") throw failure("No message with that id was sent from this chat.", 404, "message_not_found");
      throw cause;
    }
  };
  const save = (record, { exclusive = false } = {}) => {
    const target = file(record.message_id);
    if (exclusive) return fs.writeFileSync(target, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(temporary, target);
  };
  const receipt = (record) => {
    const { scope, fingerprint, ...visible } = record;
    // A send whose Bridge process ended mid-send never finishes its receipt.
    if (visible.state === "sending" && now() - visible.created_at > SEND_TIMEOUT_MS + 30000) {
      return { ...visible, state: "outcome_unknown", outcome_unknown: true, error_type: "outcome_unknown",
        error: "The send was interrupted. Check the conversation in Messages before sending again." };
    }
    return visible;
  };
  const prune = () => {
    let names;
    try { names = fs.readdirSync(root()); }
    catch { return; }
    const records = [];
    for (const name of names.filter((item) => item.endsWith(".json"))) {
      try { records.push({ name, at: fs.statSync(path.join(root(), name)).mtimeMs }); } catch { /* raced */ }
    }
    records.sort((a, b) => a.at - b.at);
    const excess = Math.max(0, records.length - MAX_RECEIPTS + 1);
    const kept = new Set();
    records.forEach((entry, index) => {
      if (index < excess || now() - entry.at > RETENTION_MS) fs.rmSync(path.join(root(), entry.name), { force: true });
      else kept.add(entry.name);
    });
    // A retry's claim goes with its receipt.
    for (const name of names) {
      const owner = /^([a-f0-9]{64}\.json)\.attempt-\d+$/.exec(name)?.[1];
      if (owner && !kept.has(owner)) fs.rmSync(path.join(root(), name), { force: true });
    }
  };

  function status(id, scope) {
    if (typeof scope !== "string" || !HEX.test(scope)) throw failure("A trusted scope is required.", 403, "invalid_scope");
    const record = load(id);
    if (record.scope !== scope) throw failure("No message with that id was sent from this chat.", 404, "message_not_found");
    return receipt(record);
  }

  async function send(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some((key) => !["scope", "request_key", "to", "text"].includes(key))
        || typeof body.scope !== "string" || !HEX.test(body.scope)
        || typeof body.request_key !== "string" || !HEX.test(body.request_key)) {
      throw failure("Supply to, text, and the trusted scope and request_key.");
    }
    if (!available()) throw failure("Texting from Messages needs a Mac.", 409, "messages_unsupported");
    const to = normalizeRecipient(body.to);
    if (!to) throw failure("Give a phone number or an email address to text.", 400, "invalid_recipient");
    if (!validText(body.text)) throw failure(`Give the text to send, up to ${MAX_TEXT} characters.`, 400, "invalid_text");
    const id = digest([body.scope, body.request_key]);
    const fingerprint = digest([to, body.text]);
    ensureStateDir();
    fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
    prune();
    const record = { message_id: id, scope: body.scope, fingerprint, to, characters: body.text.length, state: "sending", created_at: now() };
    try { save(record, { exclusive: true }); }
    catch (cause) {
      if (cause.code !== "EEXIST") throw cause;
      const existing = load(id);
      if (existing.scope !== body.scope) throw failure("This request key belongs to another chat.", 409, "message_conflict");
      const attempt = (Number.isInteger(existing.attempt) ? existing.attempt : 1) + 1;
      if (existing.state === "failed" && NOT_SENT.has(existing.error_type) && attempt <= 5) {
        // Nothing was sent under this key. Claim the next attempt exclusively,
        // so two retries arriving together still send at most one text.
        try { fs.writeFileSync(`${file(id)}.attempt-${attempt}`, "", { flag: "wx", mode: 0o600 }); }
        catch (claim) {
          if (claim.code !== "EEXIST") throw claim;
          return { ...receipt(load(id)), deduplicated: true };
        }
        Object.assign(record, { attempt });
        save(record);
      } else if (existing.fingerprint !== fingerprint) {
        throw failure("This request key was already used for a different text.", 409, "message_conflict");
      } else {
        // The same send again: never a second text. A send still in progress (or
        // one whose process died mid-send) reports that, not a fresh attempt.
        return { ...receipt(existing), deduplicated: true };
      }
    }
    const outcome = await new Promise((resolve) => {
      // "--" ends osascript's own options: nothing after it is read as a flag.
      execute("/usr/bin/osascript", ["-e", SEND_SCRIPT, "--", to, body.text], { timeout: SEND_TIMEOUT_MS, maxBuffer: 16384, windowsHide: true },
        (error, stdout, stderr) => resolve(error ? { error: Object.assign(error, { stderr: error.stderr ?? stderr }) } : { stdout }));
    });
    const finished = outcome.error
      ? { ...record, state: classify(outcome.error).outcome_unknown ? "outcome_unknown" : "failed", ...classify(outcome.error), finished_at: now() }
      : { ...record, state: "sent", service: String(outcome.stdout || "").trim() === "SMS" ? "SMS" : "iMessage", finished_at: now() };
    save(finished);
    return receipt(finished);
  }

  return { available, send, status };
}

module.exports = { createMessages, normalizeRecipient, SEND_SCRIPT, MAX_TEXT };
