# Texting from the Mac's own Messages app

`/capabilities.features.messages_send=true` (macOS only) advertises two token-authenticated
primitives that send one text from the person's own Messages app, as them, in their existing
conversation with that person. Windows and Linux report `false` and refuse a send with
`messages_unsupported` before anything runs.

Bridge decides only what the request looks like and what macOS allows. Whether a text was
asked for, by whom, and on which computer is the shapesSI server's decision, made before it
calls Bridge, exactly as for `scope` on commands.

## Send

`POST /messages/send` with exactly these fields:

| Field | Meaning |
| --- | --- |
| `scope` | 64 lowercase hex digits the server derives from the person, chat and computer. Never model-provided. |
| `request_key` | 64 lowercase hex digits. The same key is the same send. |
| `to` | A phone number (`+1 415 555 0100`, normalized to `+14155550100`) or an email address. Names are not accepted: look the handle up first. |
| `text` | 1 to 4,000 characters. Line breaks and tabs are kept; other control characters are refused. |

The message id is SHA-256 of `[scope, request_key]`. Bridge writes the receipt exclusively,
in state `sending`, **before** it asks Messages, so:

- the same `scope` and `request_key` again never sends a second text: it returns the first
  receipt with `deduplicated: true`, even while the first is still sending;
- the same key with a different `to` or `text` is refused with `409 message_conflict`;
- a receipt that failed before Messages had the text (`messages_denied`,
  `messages_not_signed_in`, `recipient_not_found`) can be sent again with the same key, up to
  five attempts, once the person fixes the cause. Each attempt is claimed exclusively, so two
  retries arriving together still send one text. `send_refused` and `outcome_unknown` stay
  final for their key.

The recipient and text reach Messages as `osascript` arguments (`on run argv`), never as
script source, after `--` so nothing is read as an `osascript` option, and a handle must start
with a letter or digit, so no recipient or text can change what runs. iMessage is used when the Mac is signed in to
it; otherwise the SMS service (Text Message Forwarding from an iPhone), if there is one.

### Receipt

`200` with `success: true` and `state: "sent"` means Messages accepted the text for sending
(`service` is `iMessage` or `SMS`). It is not a delivery report; Messages shows delivery in
the conversation. The receipt carries `message_id`, `to`, `characters`, `created_at` and
`finished_at`; it never repeats the text.

A refusal is `409` with `success: false` and one of:

| `error_type` | State | Meaning |
| --- | --- | --- |
| `messages_denied` | `failed` | The Messages permission line is off (or was never answered). Nothing was sent. Bridge raises the macOS prompt once (at most every five minutes) and the reply adds `permission: "messages"`, `permission_prompt: "shown"`. |
| `messages_not_signed_in` | `failed` | No iMessage or SMS account in Messages. Nothing was sent. |
| `recipient_not_found` | `failed` | Messages could not address that handle. Nothing was sent. |
| `send_refused` | `failed` | Messages refused the send. |
| `outcome_unknown` | `outcome_unknown` | Messages did not answer within 60 seconds, or failed in a way Bridge can't place. The text may have gone. Check the conversation before sending again; never send it again with a new key on the strength of this receipt. |

A process that ends mid-send leaves `sending`; after 90 seconds it reads as
`outcome_unknown`.

## Status

`GET /messages/status?message_id=…&scope=…` returns the same receipt. A wrong scope or an
unknown id is `404 message_not_found`, so one chat can't learn about another's texts. Use it
when the send's reply was lost, instead of sending again.

Receipts live in the private state directory (`messages/`), 512 at most, for seven days.

## The Messages permission line

`messages` is its own entry in the permission status (`granted`, `denied`, `unknown`,
`unsupported`): macOS Automation for the Messages app (`com.apple.MobileSMS`) only, separate
from the `automation` line (Finder and System Events). It is read without asking; while
Messages isn't running macOS can't say, so it reads `unknown`.

It is not part of the guided setup pass. The first send raises the macOS prompt (the send
waits for the answer, up to the 60-second limit). `permissions messages` asks for it on its
own: Messages is opened hidden in the background, macOS is asked, and the Automation pane
opens for a person who declined before. Turning it off in System Settings → Privacy &
Security → Automation → shapesSI → Messages stops every future send.
