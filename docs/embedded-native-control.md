# App-owned computer connection

The macOS app can compose the same pairing API and Bridge runtime without opening the standalone controls app or installing its LaunchAgent. The standalone CLI, controls, per-user installation, and state remain unchanged. No AI calls are added: incremental provider spend is $0/day.

## Private host contract

The signed native app's bundled XPC service launches the bundled Node runtime with `Contents/Resources/runtime/bin/embedded.js`. It supplies an absolute, app-specific `SHAPES_BRIDGE_HOME`; this directory must never be the standalone `~/.shapes-bridge`. State is private (directory 0700, JSON 0600). Production defaults to `https://api.shapes.inc`; the signed DEBUG host may supply `SHAPES_BRIDGE_API` as `http://127.0.0.1:<port>`, with an explicit canonical numeric port1–65535. No alternate host/IP spelling, credentials, trailing slash, path, query or fragment is accepted. An invalid explicit value fails before state or IPC startup. This keeps the original `http://127.0.0.1:8080` fixture and permits an isolated `http://127.0.0.1:8040` fixture when another task owns8080. The signed native host restricts this setting to Debug builds; RPC cannot select paths, origins, executables, or credentials.

Requests are one JSON object per line: `{version:1,id,operation,params}`. Replies contain `{version:1,id,result}` or `{version:1,id,error:{code,message}}`. Requests are limited to 16 KiB, replies to 64 KiB, and concurrent request IDs to 32. Unknown fields and operations are rejected. stdout carries only protocol replies; daemon diagnostics stay in its private log.

- `status({})` reads sanitized current state. It never authenticates, launches a runtime, probes permissions, or requests consent.
- `updateAccount({userId,deviceIds,verified,revocationToken})` supplies the host's independently verified current account and device membership. Sign-out, failed verification, account change, or removed device stops access. A saved enabled device resumes only for its verified owner and current membership. The native host captures the private revocation token **before** checking the current authenticated session and supplies it with the verified result; a web page's asserted IDs or token are insufficient. A stale token is rejected. Legacy omission means only `none`, and cannot pass after a recorded clear.
- `beginConnect({attemptId,expectedUserId})` returns `{attemptId,userCode}` for a new pairing, or `{attemptId,deviceId}` for a verified existing device. Exactly one field is present. Repeating the active attempt is idempotent.
- `completeConnect({attemptId})` polls the private pairing and verifies its server-proven `owner_user_id` against the host account and fresh device list. The page must refresh that list after approval. It returns success only after the owned daemon publishes a fresh matching heartbeat. `pairing_pending` and `connection_pending` are retryable on the same attempt. Each readiness wait is bounded to 20 seconds; the host should allow a 90-second overall setup deadline and cancel on navigation or timeout.
- `cancelConnect({attemptId})` cancels that setup, including the exact latest completed attempt when its success reply was lost. New pairing cancellation uses its private cancellation capability and revokes only the device issued by that pairing. Cancelling a resume of an explicitly paused device leaves it paused without revoking its grants. Cancelling a retry of an already-enabled device stops the current runtime but preserves its existing reopen consent. It never clears a newer pause or revocation; resuming still requires verified owner and device membership. Old attempt IDs cannot stop a newer attempt.
- `disconnect({})` persists pause before stopping the app-owned runtime. Subsequent account refresh cannot silently resume it.
- `detach({})` ends the current UI attachment without stopping an established connection or clearing its verified account. It cancels unfinished setup, including a queued begin, delayed approval, or first-heartbeat wait. Cancelling an explicitly paused device's resume preserves its pause; an already-enabled device's retry retains its earlier consent for verified reopen. Detach never clears a newer pause or revocation. Cancelling a new pairing retains the private server-cancellation retry capability until successful. Repeating detach is idempotent. A durable host must continue owning this controller and its private process tree; detach does not turn the child into an unsupervised daemon.
- `requestPermission({permission})` requests exactly one of `accessibility`, `screen_recording`, `full_disk_access`, or `automation` from the app-owned daemon. It requires a verified active device. No connect or status operation requests OS consent.

Status is `{state,online,deviceId?,deviceName?,permissions,error?}`. States are `disconnected`, `connecting`, `connected`, `paused`, and `error`. Permission values are `granted`, `denied`, `unknown`, or `unsupported`. Error values are fixed codes; raw diagnostics, paths, device tokens, private pairing codes, and tunnel credentials never cross this boundary. Device metadata is hidden from unverified or different accounts.

While an explicit setup is waiting for its first heartbeat, a transient tunnel
reachability retry remains `connecting` with `online:false`. Revocation, an
explicit runtime failure, and connection loss after an acknowledged heartbeat
remain errors. The host cancels its exact attempt after a terminal failure or
its overall deadline, allowing a fresh attempt after cleanup.

### Chrome history the person allows

Three optional, read-only operations let the app look at one Chrome profile's history on this computer. They exist only on this private host boundary. A chat or an agent cannot call them, with or without a connected computer.

- `listBrowserProfiles({expectedUserId})` returns `{profiles:[{id,name,email}]}`, the Chrome profiles that have history, largest first. The list is empty when Chrome is not installed.
- `readBrowserHistory({expectedUserId,profileId})` returns `{visits,days,withheld,from,to,perDay,summary}` for that profile's last 90 days. `perDay` is `[["Oct 28",34],…]`. `summary` is plain text, capped so the reply always fits in 64 KiB.
- `countBrowserDays({expectedUserId,guesses})` takes up to 40 `{sites,phrases}` guesses and returns `{active,counts:[{days,recent,samples}]}` in the same order: on how many separate days each one shows up, on how many of the last 30, and up to four page titles. It fails with `browser_history_unavailable` when nothing has been read.
- `forgetBrowserHistory({})` drops what was read. The host sends it when the page that asked is gone; it is never offered to a page.

The three reading operations need the host's verified account, like `listPersonalAgents`, and no connected computer. **The host must ask the person in its own window first** and refuse with `browser_history_not_allowed` when they say no. Bridge cannot see that answer, so a host must never forward these operations from a page silently.

Reading works on a private copy of the profile's history file, which is deleted before the reply. Nothing is uploaded or written to disk. Email, messages, calendar, password, bank, health, dating and adult sites are skipped and only counted in `withheld`, and email addresses, links and long numbers are removed from titles. This is a list of known names, so it can miss a site. The rows stay in memory for `countBrowserDays` and are dropped on `forgetBrowserHistory`, `detach`, a changed or cleared account, disposal, or 15 minutes without a question.

Reading needs `node:sqlite`, so Node 22.13 or newer. The apps bundle a newer one. On an older Node everything else works and reading returns `browser_history_unavailable`.

## Lifetimes and cancellation

Closing an app window leaves its native process and connection running. A durable native host can call `detach` when its UI closes or quits: completed connections continue, while unfinished approval and its runtime stop. Subsequent account synchronization and explicit Disconnect keep their existing authority and pause behavior. A new controller still requires fresh same-account verification before resuming saved state.

Controller disposal remains true shutdown: closing its private stdin, signalling it, or terminating its host stops the runtime and owned jobs. The host must distinguish UI detach from service shutdown. The primitive alone does not make the original application-scoped XPC service survive Quit; persistence requires the native background-host integration and its signed lifecycle acceptance.

The durable Windows host additionally calls private `resumeSavedConnection()` at startup. It requires an explicit `resume_on_startup:true` marker written by completed native approval or a verified owner resume, an unpaused/unrevoked embedded config, matching API and credential/device binding, and no pending pairing. This operation is absent from the RPC allowlist and leaves `account` unset. Device heartbeat authenticates the existing credential before the server publishes a fresh endpoint; account-bound pairing, permission and personal-agent operations still require independently verified foreground identity. Logout, failed verification, account switch and membership removal clear startup eligibility without changing the established explicit-reopen consent. Configurations from before this marker require a successful verified attachment once after upgrade. Host idle lifetime consults owned runtime liveness separately from the private foreground status. These are reusable controller/host primitives; this change does not make the macOS Mach-service host launch at OS sign-in.

The Windows Job supervisor is compiled as x64 `/target:winexe`, including the
standalone source cache. Task Scheduler launches it independently of the app's
`windowsHide` setting; a console-subsystem wrapper would leave a terminal open.
An ordinary launch owns no console and supplies inheritable NUL handles only for
missing standard streams. Existing pipes, output/cleanup receipts and Job
cancellation retain their contracts. Explicit `--console` still requests a new
console for an interactive provider child. The compiler contract is part of the
cache identity, so an older console binary is never reused for the same source.
The Windows fixture probes actual console attachment after an ordinary native
launch and uses the old console build as a positive control; installed Scheduler
and provider interaction remain separate acceptance checks.

### Durable account revocation

The installed finite command `bin/embedded-state.js read-revocation|record-revocation`
uses only the native-selected absolute `SHAPES_BRIDGE_HOME`. It writes one bounded
JSON reply: `{version:1,revocationToken:"none"|UUID}`. It does not launch a host,
change startup registration, edit credentials/config, or contact a network. The
native app records before sending its existing live account-clear request, even
when background access is disabled and the controller is stopped. A writer reply
means durable intent; it is not a claim that running work has stopped.

`createAccountRevocation` exposes independent read, record and consume operations.
Record atomically replaces a bounded private receipt after flushing the file;
POSIX also flushes the containing directory (Node has no Windows directory-fsync
API). Windows replacement retries transient access/busy errors against the same
flushed temporary file for at most250ms; it never removes the destination or
changes permissions to force success. Permanent errors remain failed writes.
Consume invokes the controller cleanup and acknowledges only that exact
receipt ID. It retains the receipt, so a later clear cannot be erased by an older
consumer. A persisted acknowledgement or current reader history prevents a missing
receipt from regressing to `none`. Invalid bytes, read/write errors and failed
cleanup block startup/authority and never produce a success acknowledgement.

The controller checks before startup/ownership changes, before enabling access and
after awaited startup. A 250ms live observer invalidates account/attempt authority
and initiates owned-runtime stop without waiting behind a readiness request. The
serialized consumer stops work, durably writes `resume_on_startup:false`, and only
then acknowledges. The observer stops on disposal. This is bounded eventual live
observation, not instantaneous cancellation at the writer reply. A new verified
proof with the latest token may restore an existing enabled device; an explicitly
paused device remains paused. Device credentials, chat grants and funding are
preserved.

The compositions are offline logout→later startup, live logout→owned-work cleanup,
and fresh account verification→same-device recovery. Filesystem/writer and actual
daemon/HTTP tests cover these plus stale proof, concurrent clears, failed writes,
lost receipt history and explicit pause. Remote device authority/tunnel probes are
fixtures; installed native logout and Windows Job execution still require their
own acceptance evidence on the exact combined candidate.

The daemon is a private child process group with a Node IPC parent-lifetime watchdog. Controller death closes IPC, aborts the daemon, and bounds cleanup. Detached agent supervisors and their groups are identified by actual process ancestry before shutdown; no global process name or saved arbitrary PID grants kill authority. Agent job state is isolated under the app's private directory. Existing standalone jobs are not touched.

A failed server cancellation retains the private cancellation capability for retry until expiry. Local access still stops. A restarted controller cancels orphaned approval before it can resume or start another pairing. The server's cancellation endpoint must tombstone a just-issued device during approval races; an old server without cancellation and approved-poll owner fields is not compatible with enabling this feature.

Before starting a newly approved runtime, the persisted pairing receipt replaces its bare private code with the full `sbd_UUID.secret` device credential. Existing backend tool-result redaction recognizes that credential. Cancellation derives the private code in memory; the pending receipt cannot introduce an unrecognized bare secret into a computer file-read result.
