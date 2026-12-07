# Claude → Gemini usage-limit failover

When the Claude subscription hits its usage limit (5-hour or weekly), Cyrus keeps working: the limited session continues on Gemini, new sessions start on Gemini, and everything returns to Claude after the reset. It all happens inside the running process: no redeploy, no variable change, no restart.

## When it is on

On by default when **the default runner is Claude** and **a Gemini runner is configured** (`GEMINI_API_KEY`, or `CYRUS_GEMINI_PATH=agy` / `CYRUS_GEMINI_USE_AGY`). To switch it off, set:

```
CYRUS_RUNNER_FAILOVER=off      # also: 0, false, no, disabled
```

Optional: `CYRUS_RUNNER_FAILOVER_MARGIN_SECONDS` (default `120`) is added to the reset time before Claude counts as available again.

## What happens

| Situation | Behaviour |
| --- | --- |
| A Claude session hits the limit | Same Linear agent session, worktree and branch continue on Gemini. One short note is posted. The limit text is never posted as a response or error, and a parent session is not resumed with it. |
| New session, no explicit runner | Starts on Gemini (model from `geminiDefaultModel`, `gemini-4-neon` for `agy`). A repository default runner is a default, not an explicit choice. |
| New session with an explicit selector (`[agent=…]`, `[model=…]`, agent/model/`provider/model` label) | The selector wins. An explicit Claude session **waits** for the reset instead of moving to Gemini. |
| Existing Claude session prompted again while Claude is limited | Handed over to Gemini like a limited session, unless it has an explicit Claude selector (then it waits). |
| After the reset + margin | New sessions go to Claude again. Sessions already on Gemini finish on Gemini. |
| Gemini hits a limit | Detected from the `agy` result / gemini-cli error text. A session that was running on Gemini is handed to Claude if Claude is available. |
| Both limited | The work is stored, one note is posted ("Claude and Gemini are both at their usage limit. This work continues automatically at about HH:MM UTC."), and it starts at the earlier reset + margin on whichever runner is free. |

A handed-over session stays on Gemini for the rest of its life, including later user prompts. The Gemini concurrency cap (`CYRUS_GEMINI_MAX_CONCURRENCY`, default 5) still applies; a handed-over session may wait for a slot.

Gemini has no access to the Claude conversation. It receives the same task prompt a new session would get plus a `<handoff>` section: an earlier agent worked in this worktree and was stopped by a usage limit; inspect `git status`, `git log`, the diff against the base branch and any open PR; continue, do not start over. The tail of the earlier work Cyrus holds (last assistant messages, at most ~4000 characters) is included.

### Scope

- Mid-session handoff is for **Linear issue sessions**.
- **GitHub / GitLab PR sessions and chat sessions**: new sessions respect availability (a default choice of Claude goes to Gemini while Claude is limited). A *running* one that hits the limit is not handed over: the limit is recorded (so new sessions fail over) and the session ends as it did before.
- **Model-specific limits** (for example an Opus-only weekly limit): Claude is treated as unavailable as a whole.

## State file

`<cyrusHome>/runner-availability.json` (on a persistent volume in production). Written atomically (temp file + rename). Re-read whenever the file changes, so an operator can edit or delete it by hand and it takes effect without a restart. A missing or unparseable file means "available" (a warning is logged for an unparseable file).

```json
{
  "version": 1,
  "unavailable": {
    "claude": {
      "until": "2026-12-07T15:00:00.000Z",
      "reason": "rate_limit_event",
      "limitName": "5-hour limit",
      "recordedAt": "2026-12-07T14:22:55.200Z"
    }
  },
  "waiting": [
    {
      "id": "start:<agent-session-id>",
      "kind": "start",
      "sessionId": "<agent-session-id>",
      "issueId": "…",
      "issueIdentifier": "EM-1234",
      "requiredRunner": "claude",
      "noted": true,
      "createdAt": "…",
      "payload": { }
    }
  ]
}
```

- `unavailable.<runner>.until` is the reset time; the runner counts as available at `until` + margin. To clear a limit by hand, remove the runner's entry (or the file).
- `waiting` is the stored work (`kind` is `start` for a session that had not started yet, `resume` for an existing session). It is re-armed on process start; work whose time has passed starts at once. A stop signal, an unassignment or a closed issue removes it.

## How the limit is detected

Claude (from the messages the SDK emits; `subtype` is not consulted because a limit result has `subtype: "success"` with `is_error: true`):

- `rate_limit_event` with `rate_limit_info.status === "rejected"` (`allowed` / `allowed_warning` never trigger),
- an assistant message with `error: "rate_limit"` and `api_error: "usage_limit_reached"`,
- a result with `api_error: "usage_limit_reached"`.

Other 429 / overload errors are not usage limits.

Reset time: the structured `resetsAt` (epoch seconds; the latest of all rejected windows). Otherwise parsed from the text printed by the Claude CLI: `resets 3pm (UTC)`, `resets 3:30pm (America/New_York)`, `resets Dec 9, 3pm (UTC)`, `resets Jan 5, 2027, 9:15am (UTC)`, `resets Aug 8`, `resets in 2h 5m`, `resets at 15:00 UTC`. A time without a date means the next such time. Nothing parseable: assume 30 minutes.

Gemini / `agy`: no real limit sample exists yet. The patterns live in one list, `GEMINI_LIMIT_PATTERNS` in `packages/edge-worker/src/failover/limitDetection.ts` (`429`, `RESOURCE_EXHAUSTED`, `quota`, `rate limit`). A reset time or duration in the text is used when present, otherwise 30 minutes. **Every failed Gemini session logs its raw error text at warn level** (`Gemini session … failed: …`) so the real wording can be added to the list.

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
