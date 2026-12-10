# Reviewer webhook on "In Review"

When a Linear issue delegated to Cyrus moves to the status **In Review**,
Cyrus sends one signed `POST` to the reviewer agent's webhook (OpenBot). This
wakes the reviewer right away instead of at its next 30-minute poll.

Code: `packages/edge-worker/src/CtoReviewWebhook.ts`, wired up in
`EdgeWorker.ts` (`checkCtoReviewWebhook`).

## Configuration

| Variable             | Meaning                                    |
| -------------------- | ------------------------------------------ |
| `CTO_WEBHOOK_URL`    | Where the `POST` goes                       |
| `CTO_WEBHOOK_SECRET` | HMAC key for the `x-openbot-signature` header |

If either variable is unset or empty, the feature does nothing: no request is
sent, the Linear API is not read, and only one debug line is logged at start.
The variables are read once when Cyrus starts.

## Trigger paths

All paths call the same check (`CtoReviewWebhookNotifier.checkIssue`). It
re-reads the issue through the Linear API, because none of the triggers carry
the new state reliably:

1. **`AppUserNotification` / `issueStatusChanged`** in `handleWebhook`. The
   notification has `appUserId`, `createdAt` and
   `notification.{type, issueId, issue{id, identifier, title, url, teamId,
   team, description}, actor, createdAt}`. It has no state, so the
   state is read from Linear.
2. **A Cyrus session ends**, for a Linear session. The check runs on each
   `result` message (turn completed or failed) and when the runner's
   `start()` / `startStreaming()` settles (completed, stopped or failed).
   This covers the case where Cyrus itself moved the issue, which Linear does
   not notify the app about.
3. **`Issue` / `update` with `updatedFrom.stateId`** (`isIssueStateIdUpdateWebhook`),
   if such data-change webhooks are ever enabled for the app.

The webhook is sent only when all of these hold:

- the current state name is exactly `In Review`;
- in the issue history, the latest change into that state came from a
  different state;
- the issue's `delegateId` is the app user's id (from the `viewer` query,
  cached per workspace).

**Dedupe:** once per transition, keyed on issue id and the time of the change
to "In Review" (the history entry's `createdAt`). The set is kept in memory
only. After a restart a repeat may be sent; the receiver drops it by delivery
id.

## Request

`POST <CTO_WEBHOOK_URL>` with `Content-Type: application/json` and this body,
serialized once and sent byte for byte:

```json
{"type":"Issue","occurredAt":"<ISO time of the change>","data":{"identifier":"EM-1234","title":"…","url":"https://linear.app/…","state":{"name":"In Review"},"delegate":"Cyrus","teamKey":"EM"}}
```

Headers:

| Header                  | Value                                                         |
| ----------------------- | ------------------------------------------------------------- |
| `x-openbot-timestamp`   | Unix seconds at send time (computed again for the retry)      |
| `x-openbot-delivery-id` | `linear-<issueId>-<unix ms of the state change>` (same on retry) |
| `x-openbot-signature`   | `sha256=` + hex HMAC-SHA256, see below                        |

Signature:

```
sha256=hex(HMAC_SHA256(key = CTO_WEBHOOK_SECRET,
                       message = "<timestamp>.<delivery id>.<exact body>"))
```

## Responses

- `202` (accepted) and `200` (duplicate): success.
- `503` or a network error (including the 10 s timeout): one retry after 30 s
  on a timer, with a new timestamp and signature and the same id and body.
- Any other status (for example `400` or `401`): one log line, no retry.

Everything is fire and forget: the session and the webhook handler never wait
for it, and all errors are caught. Logs contain only the issue identifier, the
delivery id and the status, never the secret, the signature or the URL.
