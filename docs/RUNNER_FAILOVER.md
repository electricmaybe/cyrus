# Claude → Gemini usage-limit failover

When the Claude subscription hits its usage limit (5-hour or weekly), Cyrus keeps working: the limited session continues on Gemini, new sessions start on Gemini, and everything returns to Claude after the reset. It all happens inside the running process: no redeploy, no variable change, no restart.

## When it is on

On by default when **the default runner is Claude** and **a Gemini runner is configured** (`GEMINI_API_KEY`, or `CYRUS_GEMINI_PATH=agy` / `CYRUS_GEMINI_USE_AGY`). To switch it off, set:

```
CYRUS_RUNNER_FAILOVER=off      # also: 0, false, no, disabled
```

Optional: `CYRUS_RUNNER_FAILOVER_MARGIN_SECONDS` (default `120`) is added to the reset time before Claude counts as available again.

## Runner caps

`CYRUS_GEMINI_MAX_CONCURRENCY` (default `5`, `0` or `unlimited` for no cap) bounds parallel Gemini / `agy` sessions. `CYRUS_CLAUDE_MAX_CONCURRENCY` bounds parallel Claude sessions with the **same default and parsing**: default `5`, `0` or `unlimited` for no cap, an invalid value means `5`. Sessions beyond the cap wait in a persistent queue in arrival order; nothing is rejected. The global `maxConcurrentSessions` is unchanged and applies on top. A session over a cap waits for a free slot (FIFO) and the wait survives a restart (see "Queue and parked work"). A stop, an unassignment or a closed issue cancels a start that is still waiting for a slot: the runner never starts and the slot goes to the next in line.

`CYRUS_RUNNER_QUEUE_RESTORE=off` makes a boot log and drop every stored entry instead of starting it (see "Queue and parked work").

## What happens

| Situation | Behaviour |
| --- | --- |
| A Claude session hits the limit | Same Linear agent session, worktree and branch continue on Gemini. One short note is posted. The limit text is never posted as a response or error, and a parent session is not resumed with it. |
| New session, no explicit runner | Starts on Gemini (model from `geminiDefaultModel`, `gemini-4-neon` for `agy`). A repository default runner is a default, not an explicit choice. |
| New session with an explicit selector (`[agent=…]`, `[model=…]`, agent/model/`provider/model` label) | The selector wins. An explicit Claude session **waits** for the reset instead of moving to Gemini. |
| Existing Claude session prompted again while Claude is limited | Handed over to Gemini like a limited session, unless it has an explicit Claude selector (then it waits). This includes a session that finished earlier and is idle: it has a Claude conversation id, but the resume path hands it over instead of resuming that conversation. Gemini gets the issue, the same worktree, a short summary of the earlier work (the tail of what Cyrus recorded) and the user's prompt. |
| After the reset + margin | New sessions go to Claude again. Sessions already on Gemini finish on Gemini. |
| Gemini hits a limit | Detected from the runner's own error result (see below). A session that was running on Gemini is handed to Claude if Claude is available. |
| Both limited | The work is stored, one note is posted ("Claude and Gemini are both at their usage limit. This work continues automatically at about HH:MM UTC."), and it starts at the earlier reset + margin on whichever runner is free. |

A handed-over session stays on Gemini for the rest of its life, including later user prompts. The Gemini concurrency cap (`CYRUS_GEMINI_MAX_CONCURRENCY`, default 5) still applies; a handed-over session may wait for a slot.

Gemini has no access to the Claude conversation. It receives the same task prompt a new session would get plus a `<handoff>` section: an earlier agent worked in this worktree and was stopped by a usage limit; inspect `git status`, `git log`, the diff against the base branch and any open PR; continue, do not start over. The tail of the earlier work Cyrus holds (last assistant messages, at most ~4000 characters) is included, and so is the request of the interrupted turn. A prompt the user sends while the handoff is under way is held and delivered to the new runner (never to the old one); a stop signal during the handoff cancels it, so no new runner starts and no stop flag is left behind.

### Scope

- Mid-session handoff is for **Linear issue sessions**.
- **GitHub / GitLab PR sessions**: new sessions respect availability (a default choice of Claude goes to Gemini while Claude is limited). A *running* one that hits the limit is not handed over: the limit is recorded (so new sessions fail over) and the session ends as it did before.
- **Chat sessions (Slack, Zulip)**: a new chat session with no explicit runner starts on Gemini while Claude is limited. A running chat session is not handed over and its messages do not feed detection; a resumed chat session keeps its runner.
- **Model-specific limits** (for example an Opus-only weekly limit): Claude is treated as unavailable as a whole.

## State file

`<cyrusHome>/runner-availability.json` (on a persistent volume in production). Written atomically (temp file + rename). The `unavailable` part is re-read whenever the file changes, so an operator can edit it by hand and it takes effect without a restart. A missing or unparseable file means "no limits" (a warning is logged for an unparseable file). A write error is logged once per failure state (not on every read) and the limit then holds from memory: the handoff still happens.

**An unreadable file at boot** (not JSON, or another `version`) is moved aside to `runner-availability.json.broken-<timestamp>`, an error that names the file is logged, and Cyrus starts with empty state. Parked or queued work stored in it is not restored; the moved file is kept for the operator. After boot, a file that becomes unreadable by a hand edit is treated as "no limits" with one warning, and the next write restores the state from memory. Stored entries are validated on load: an entry with an unknown id form, a missing field, a `start` without its session data, or older than 8 days is dropped with a warning.

```json
{
  "version": 1,
  "unavailable": {
    "claude": {
      "until": "2026-12-07T15:00:00.000Z",
      "reason": "assistant_message",
      "limitName": "5-hour limit",
      "recordedAt": "2026-12-07T14:22:55.200Z"
    }
  },
  "waiting": [
    {
      "id": "session:<agent-session-id>",
      "kind": "start",
      "sessionId": "<agent-session-id>",
      "issueId": "…",
      "issueIdentifier": "EM-1234",
      "requiredRunner": "claude",
      "noted": true,
      "slotQueued": false,
      "attempts": 1,
      "createdAt": "…",
      "payload": { }
    }
  ],
  "backoff": { "gemini": { "failures": 2, "markedAt": 1796653375000, "until": 1796654575000 } },
  "notedSessions": ["<agent-session-id>"]
}
```

- `unavailable.<runner>.until` is the reset time; the runner counts as available at `until` + margin. A detected limit always lasts at least 5 minutes, so a reset time already in the past cannot cause a stop/resume loop. **To clear a limit by hand, remove the runner's entry** (or delete the file): this clears limits only.
- `waiting`, `backoff` and `notedSessions` are kept in memory by the running process, which is the source of truth, and written back on every change. Deleting the file, or saving a broken edit, therefore does **not** drop parked work: the next write (or the next check, when the file is missing) restores it. Do not edit `waiting` by hand; stop the session or unassign the issue instead.

## Queue and parked work

One entry per session (`id` is `session:<session id>`), in the order it was queued in. Two kinds of work are stored:

- **Parked by a limit** (`slotQueued: false`): both runners are limited, or the work needs a limited runner. A prompt that arrives while the work waits is added to the entry (`payload.followUps`), and one runner starts with all of them.
- **Queued for a runner slot** (`slotQueued: true`): a session whose runner start has to wait because `CYRUS_GEMINI_MAX_CONCURRENCY`, `CYRUS_CLAUDE_MAX_CONCURRENCY` or `maxConcurrentSessions` is full.

An entry is removed only when its runner has really started (its first message arrives), or when the session is stopped, the issue is unassigned or closed, the work can no longer start, or the start failed for good (an error is posted on the issue, once). A stop that arrives while the entry is being started cancels that start.

**Boot.** Stored entries are started only after `EdgeWorker.start()` has finished its setup (egress proxy, sandbox settings, shared server), in the stored order, one after the other, once: the slot queue and the sessions stopped by a limit. Work whose runner is still limited keeps waiting. Before an entry starts (at boot and at a wake-up) its issue is fetched: if it is completed or canceled, or it is no longer delegated to the agent it was delegated to when the work was stored, the entry is dropped with a log line and **nothing is changed on the issue**. A restored start does not replace a session that already exists. An entry is read from the store again just before it starts, so work stopped, unassigned or extended while an earlier entry starts is handled correctly.

**Failures and loops.**

- A start that fails with an error (a failed Linear call, a failed workspace) is retried after 1, 5 and 15 minutes with the entry stored meanwhile; only then is it dropped, with one error note.
- Every start attempt is counted in the file (`attempts`) before the start. An entry started three times without reaching its first message (for example because it crashes the process) is dropped at the next boot with one error note, so a bad session cannot restart on every boot.
- Entries older than 8 days are dropped with a log line.
- `CYRUS_RUNNER_QUEUE_RESTORE=off`: on boot the stored entries are logged and dropped and nothing starts.
- `CYRUS_RUNNER_FAILOVER=off` only switches off limit detection, handoff and limit parking. **The slot queue is still stored and restored** (the caps are on by default); a limit-parked entry left from before is simply started.

A prompt that arrives while an entry is being started (or while a runner waits for a slot) is held and delivered to the run that is starting, as during a handoff; it is never sent to a second runner.

**The in-memory slot queue itself** (`SessionSemaphore`) is not what is persisted; the entries above are, and they are rebuilt into a queue on boot. One note is posted per wait (also across retries of the same wait); a run that ends without a limit ends the wait. A stop on a session with no running runner (parked work) removes the work and sets no stop flag.

## How the limit is detected

Claude (from the messages the SDK emits; `subtype` is not consulted because a limit result has `subtype: "success"` with `is_error: true`). A limit is only:

- an assistant message with `error: "rate_limit"` and `api_error: "usage_limit_reached"`, or
- a result with `api_error: "usage_limit_reached"`.

A `rate_limit_event` with `status: "rejected"` is **not** a limit by itself (extra usage may still serve the requests, see `isUsingOverage`); it only supplies the reset time (the latest rejected window) for the limit message that follows. `allowed` / `allowed_warning` events and other 429 / overload errors are not usage limits.

Reset time: the structured `resetsAt` (epoch seconds). Otherwise parsed from the text printed by the Claude CLI: `resets 3pm (UTC)`, `resets 3:30pm (America/New_York)`, `resets Dec 9, 3pm (UTC)`, `resets Dec 9 at 3pm`, `resets Jan 5, 2027, 9:15am (UTC)`, `resets Aug 8`, `resets in 2h 5m`, `resets at 15:00 UTC`. A time without a date means the next such time, except that a time only a few minutes in the past means "now". Nothing parseable: assume 30 minutes. A structured `resetsAt` that is already in the past is stale and does not override a time that can be read from the text. A time with an unknown zone name is not read as UTC; it counts as unparseable. In every case the runner is unavailable for at least 5 minutes.

Gemini / `agy`: nobody has seen the real limit message, so the match is deliberately broad: **any 429 or quota error of the runner is a limit** (`429`, `RESOURCE_EXHAUSTED`, `quota`, `rate limit` in `GEMINI_LIMIT_PATTERNS`, `packages/edge-worker/src/failover/limitDetection.ts`). It is matched only against the runner's own failure (an error result and its error text), never against assistant text or tool output, and never on a run that Cyrus stopped itself for any reason (a user stop, a prompt that interrupts the run, a handoff, a shutdown): a stopped process prints its last error lines, which are not a limit. The raw failure text is **always logged at warn level** (`Gemini session … failed: …`) so the real wording can be added to the list. A reset time or duration in the text is used when present. Otherwise the retry backs off: 5, 10, 20, 40, then 60 minutes at most. The backoff steps **by episode, not by session**: sessions that fail at the same moment are one quota event and step it once; only a run that started after the last mark was set steps it again; a Gemini run that ends without a limit resets the backoff; the backoff is kept across a restart. A broad match can mistake an unrelated error that mentions 429 or quota for a limit; the cost is a retry delay, not lost work.

## Operator test hook

To prove the behaviour in production without burning quota, create `<cyrusHome>/debug-simulate-limit.json` (read only from this file, never from issue text):

```json
{ "issue": "EM-1234", "runner": "claude", "type": "five_hour", "resetInSeconds": 300 }
```

When a session for that issue runs on that runner and has finished its **first tool call**, Cyrus behaves exactly as if the real limit messages had arrived (the same three messages, through the same detection entry point), with the reset time set to now + `resetInSeconds`. The file is deleted when it fires (one-shot). `"runner": "gemini"` simulates a Gemini limit, so the both-limited path can be exercised by writing the Claude hook first and, once it fired, a Gemini hook for the continuing session.

Verify in production:

1. Delegate a small issue (for example `EM-1234`) and write the hook file with `resetInSeconds: 300`.
2. After the first tool call: one note "Claude usage limit reached (5-hour limit, resets HH:MM UTC). Continuing on Gemini (…)." appears, the session keeps working on Gemini, and `runner-availability.json` shows `claude` unavailable.
3. Delegate a second issue: it starts on Gemini.
4. About seven minutes later (5 minutes + 2 minute margin) a third issue starts on Claude. The Gemini session from step 2 keeps running on Gemini.
5. Optional: repeat with `"runner": "gemini"` during step 2 to see the "both at their usage limit" note and the automatic start.
