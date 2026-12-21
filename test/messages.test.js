"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMessages, normalizeRecipient, SEND_SCRIPT } = require("../src/messages");
const { startServer } = require("../src/server");

const SCOPE = "a".repeat(64);
const OTHER_SCOPE = "b".repeat(64);
const KEY = "c".repeat(64);
const TOKEN = "test-token-with-fixed-length";

function fixture({ platform = "darwin", outcome = () => ({ stdout: "iMessage\n" }) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-messages-"));
  process.env.SHAPES_BRIDGE_HOME = dir;
  const calls = [];
  const execute = (file, args, options, callback) => {
    calls.push({ file, args, options });
    const result = outcome(calls.length);
    setImmediate(() => result.error ? callback(result.error, "", result.error.stderr || "") : callback(null, result.stdout, ""));
  };
  const messages = createMessages({ platform, execute, root: () => path.join(dir, "messages") });
  return { dir, calls, messages };
}

function scriptError(number, text = "Messages got an error") {
  return Object.assign(new Error("Command failed"), { code: 1, stderr: `execution error: ${text}. (${number})` });
}

test("recipients are phone numbers or email addresses, normalized; names and scripts are not", () => {
  assert.equal(normalizeRecipient("+1 (415) 555-0100"), "+14155550100");
  assert.equal(normalizeRecipient("415.555.0100"), "4155550100");
  assert.equal(normalizeRecipient("Sam@Example.com"), "sam@example.com");
  assert.equal(normalizeRecipient("Sam"), null);
  assert.equal(normalizeRecipient("\" & do shell script \"id"), null);
  // osascript would read a leading "-" as its own option (an extra script line).
  assert.equal(normalizeRecipient("-e@x.com"), null);
  assert.equal(normalizeRecipient("-lJavaScript@x.com"), null);
  assert.equal(normalizeRecipient(""), null);
  assert.equal(normalizeRecipient(42), null);
});

test("a send hands the text to Messages through argv, never inside the script", async () => {
  const { calls, messages } = fixture();
  const text = 'dinner sat 7pm at hed verythai "downtown" \\ see u';
  const result = await messages.send({ scope: SCOPE, request_key: KEY, to: "+1 415 555 0100", text });
  assert.equal(result.state, "sent");
  assert.equal(result.service, "iMessage");
  assert.equal(result.to, "+14155550100");
  assert.equal(result.characters, text.length);
  assert.ok(!("scope" in result) && !("fingerprint" in result) && !("text" in result));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "/usr/bin/osascript");
  assert.deepEqual(calls[0].args, ["-e", SEND_SCRIPT, "--", "+14155550100", text]);
  assert.ok(!SEND_SCRIPT.includes(text));
});

test("the same request key never sends a second text, even concurrently", async () => {
  const { calls, messages } = fixture();
  const body = { scope: SCOPE, request_key: KEY, to: "sam@example.com", text: "see you at 7" };
  const [first, second] = await Promise.all([messages.send(body), messages.send(body)]);
  assert.equal(calls.length, 1);
  assert.equal([first, second].filter((item) => item.deduplicated).length, 1);
  const third = await messages.send(body);
  assert.equal(third.deduplicated, true);
  assert.equal(third.state, "sent");
  assert.equal(calls.length, 1);
  await assert.rejects(messages.send({ ...body, text: "something else" }), { errorType: "message_conflict", statusCode: 409 });
  assert.equal(calls.length, 1);
});

test("a receipt is read back only in the scope that sent it", async () => {
  const { messages } = fixture();
  const sent = await messages.send({ scope: SCOPE, request_key: KEY, to: "sam@example.com", text: "hi" });
  assert.equal(messages.status(sent.message_id, SCOPE).state, "sent");
  assert.throws(() => messages.status(sent.message_id, OTHER_SCOPE), { errorType: "message_not_found", statusCode: 404 });
  assert.throws(() => messages.status("../../etc/passwd", SCOPE), { errorType: "invalid_message" });
});

test("refusals say what happened; only an unplaceable error or timeout is an unknown outcome", async () => {
  const cases = [
    [scriptError(-1743, "Not authorized to send Apple events to Messages"), "failed", "messages_denied"],
    [scriptError(9001), "failed", "messages_not_signed_in"],
    [scriptError(9002), "failed", "recipient_not_found"],
    [scriptError(9003), "failed", "send_refused"],
    [scriptError(-2700), "outcome_unknown", "outcome_unknown"],
    [Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), "outcome_unknown", "outcome_unknown"],
  ];
  for (const [error, state, errorType] of cases) {
    const { messages } = fixture({ outcome: () => ({ error }) });
    const result = await messages.send({ scope: SCOPE, request_key: KEY, to: "+14155550100", text: "hi" });
    assert.equal(result.state, state, errorType);
    assert.equal(result.error_type, errorType);
    assert.equal(Boolean(result.outcome_unknown), state === "outcome_unknown");
  }
});

test("bad requests send nothing; other computers can't text", async () => {
  const { calls, messages } = fixture();
  const ok = { scope: SCOPE, request_key: KEY, to: "+14155550100", text: "hi" };
  await assert.rejects(messages.send({ ...ok, scope: "nope" }), { errorType: "invalid_message" });
  await assert.rejects(messages.send({ ...ok, to: "Sam" }), { errorType: "invalid_recipient" });
  await assert.rejects(messages.send({ ...ok, text: " " }), { errorType: "invalid_text" });
  await assert.rejects(messages.send({ ...ok, text: "x".repeat(4001) }), { errorType: "invalid_text" });
  await assert.rejects(messages.send({ ...ok, text: "bell\u0007" }), { errorType: "invalid_text" });
  await assert.rejects(messages.send({ ...ok, extra: 1 }), { errorType: "invalid_message" });
  assert.equal(calls.length, 0);
  const windows = fixture({ platform: "win32" });
  await assert.rejects(windows.messages.send(ok), { errorType: "messages_unsupported", statusCode: 409 });
  assert.equal(windows.calls.length, 0);
});

test("the server advertises messages_send, requires the token, and asks for the Messages permission on a refusal", async () => {
  const { messages } = fixture({ outcome: () => ({ error: scriptError(-1743) }) });
  const requested = [];
  const server = await startServer({ port: 0, token: TOKEN, platform: "darwin", messages, requestPermission: (permission) => requested.push(permission) });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const capabilities = await (await fetch(`${base}/capabilities`)).json();
    assert.equal(capabilities.features.messages_send, true);
    assert.ok(capabilities.actions.message_send);
    const body = JSON.stringify({ scope: SCOPE, request_key: KEY, to: "+14155550100", text: "hi" });
    assert.equal((await fetch(`${base}/messages/send`, { method: "POST", body })).status, 401);
    const response = await fetch(`${base}/messages/send`, { method: "POST", body, headers: { "x-token": TOKEN, "content-type": "application/json" } });
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.success, false);
    assert.equal(result.error_type, "messages_denied");
    assert.equal(result.permission, "messages");
    assert.equal(result.permission_prompt, "shown");
    assert.deepEqual(requested, ["messages"]);
    const status = await fetch(`${base}/messages/status?message_id=${result.message_id}&scope=${SCOPE}`, { headers: { "x-token": TOKEN } });
    assert.equal((await status.json()).error_type, "messages_denied");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a refusal before Messages had the text can be tried again with the same key; nothing else can", async () => {
  let next = scriptError(-1743);
  const { calls, messages } = fixture({ outcome: () => (next ? { error: next } : { stdout: "iMessage\n" }) });
  const body = { scope: SCOPE, request_key: KEY, to: "+14155550100", text: "see you at 7" };
  const denied = await messages.send(body);
  assert.equal(denied.error_type, "messages_denied");
  next = null; // the person clicked OK
  const reworded = { ...body, text: "see you at 7!" }; // nothing went, so the retry may say it differently
  const [again, together] = await Promise.all([messages.send(reworded), messages.send(reworded)]);
  assert.equal(calls.length, 2, "two retries arriving together send one text");
  const sent = [again, together].find((item) => !item.deduplicated);
  assert.equal(sent.state, "sent");
  assert.equal(sent.attempt, 2);
  assert.equal(sent.message_id, denied.message_id);
  assert.equal((await messages.send(reworded)).deduplicated, true);
  await assert.rejects(messages.send(body), { errorType: "message_conflict" });
  assert.equal(calls.length, 2);
  assert.equal(messages.status(denied.message_id, SCOPE).state, "sent");

  for (const final of [scriptError(9003), scriptError(-2700)]) {
    const other = fixture({ outcome: () => ({ error: final }) });
    const first = await other.messages.send(body);
    const repeat = await other.messages.send(body);
    assert.equal(repeat.deduplicated, true);
    assert.equal(repeat.state, first.state);
    assert.equal(other.calls.length, 1, "a refused or unknown send is never tried again under its key");
  }
});

test("osascript reads nothing after -- as its own option", { skip: process.platform !== "darwin" }, async () => {
  const { execFileSync } = require("node:child_process");
  const echo = "on run argv\nreturn (item 1 of argv) & \"|\" & (item 2 of argv)\nend run";
  assert.equal(execFileSync("/usr/bin/osascript", ["-e", echo, "--", "-e@x.com", "-s"]).toString().trim(), "-e@x.com|-s");
});
