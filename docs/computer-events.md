# Computer events

Bridge can report a few things that happen on the computer, so a chat's hook can react to them. The first are phone calls: "pause my TV when I get a call, play it again when the call ends".

## When it runs

Nothing runs unless shapesSI asks. Each heartbeat answer (`POST /bridge/devices/heartbeat`) may carry `watch`, a list of what to watch:

- `["calls"]`: start the call watcher (if it is not running).
- a list without `"calls"` (such as `[]`): stop it.
- no `watch` at all: keep doing what it was doing.

shapesSI asks only while the account has a hook that wants these events. It leaves `watch` out when it couldn't look that up this time, so a short backend problem never stops a watcher in the middle of a call. An older shapesSI answer has no `watch`, so an older backend never starts a watcher.

## Phone calls (macOS)

A call from a paired iPhone rings on the Mac when Calls on Other Devices is on. The system call service writes one log line when such a call comes in and one when calls disconnect. The watcher runs `/usr/bin/log stream` with a predicate that matches only those two lines from that one process (`src/call-watch.js`), and turns them into:

| Event | When |
| --- | --- |
| `call_started` | A call rings on this Mac. A second ring during a call (call waiting) is part of the same call. |
| `call_ended` | The call ends, answered or not. |

Each event is `{ "kind", "id", "created_at", "direction" }`. `id` is a random id shared by a call's start and end. `direction` is `incoming` today. The caller's name and number are not in the event: the system log redacts them, and Bridge does not look them up.

The watcher needs no extra permission and reads nothing else from the log. If the log process exits (sleep, a system update), it starts again after a few seconds while still asked. Other platforms have no call watcher yet: asking one to watch calls does nothing.

## Sending

Events go to `POST /bridge/devices/events` with the device token: `{ "events": [ ... ] }`, at most 20 per request. Unsent events wait for the next heartbeat (the newest 40 are kept), so a short outage does not lose a call ending. A repeated event is a no-op on the server: it is keyed by kind and id.

## Limits

- The log line text is the system's, not a public API. A macOS update can change it; then no events arrive until the matcher is updated.
- A call that only rings on the iPhone (the Mac is asleep, or Calls on Other Devices is off) is not seen.
- A call that never reports its end is forgotten after four hours, or as soon as the log process starts again (lines from while it wasn't running are not read, so that call's end is not sent).
