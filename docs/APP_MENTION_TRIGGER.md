# App mentions wake Cyrus

A comment written by one of **your own Linear apps** that mentions Cyrus wakes
Cyrus, just as a person's mention does. Without this setting such a comment is
ignored: Linear makes no agent session for it and only sends an
`AppUserNotification` with action `issueCommentMention`.

Code: `packages/edge-worker/src/AppMentionTrigger.ts`, wired up in
`EdgeWorker.ts` (`handleAppCommentMention`).

## Configuration

| Variable                      | Meaning                                                  |
| ----------------------------- | -------------------------------------------------------- |
| `CYRUS_APP_MENTION_ACTOR_IDS` | Comma-separated list of exact ids that may wake Cyrus     |

Unset or empty means the feature is off and Cyrus behaves exactly as before.
The variable is read once when Cyrus starts. Spaces around ids are ignored.

Example (made-up ids):

```
CYRUS_APP_MENTION_ACTOR_IDS=0f1e2d3c-aaaa-bbbb-cccc-000000000001,0f1e2d3c-aaaa-bbbb-cccc-000000000002
```

### Which ids to list

A comment can carry two different ids for the same app, so list both:

1. **The app's user id.** Every Linear OAuth app installed with `actor=app`
   has its own user. Find it with the app's token:
   `query { viewer { id name } }`. It appears as `notification.actorId` /
   `notification.actor.id` in the webhook and as `userId` on comments written
   with a user context.
2. **The app's OAuth client id.** Comments written with an app token have
   `user: null` and a `botActor` whose `id` is the OAuth client id, not the
   app's user id. Find it in Linear under *Settings → API → OAuth
   applications → your app* (the "Client ID"), or read it from a comment the
   app wrote: `query { comment(id: "<comment id>") { user { id } botActor { id name } } }`.

Never list Cyrus's own ids. They are ignored anyway (Cyrus never wakes itself),
and Cyrus logs an error at start when its own user id or `LINEAR_CLIENT_ID` is
in the list.

## When a mention counts

For every `issueCommentMention` Cyrus collects these ids:

- from the webhook: `notification.actorId`, `notification.actor.id`;
- from the comment, fetched by `commentId`: `userId` / `user.id`, `botActor.id`.

The mention counts only when **at least one** of them is in the list **and
none** of them belongs to Cyrus (its app user id, its OAuth client id).
Names (`botActor.name`, `userDisplayName`) are never compared, because the
writer can choose them freely. Mentions by people, by other apps, bots or
integrations are handled as before (people's mentions reach Cyrus through
Linear's own agent session).

If the comment cannot be fetched, nothing happens (logged; a later delivery
of the same mention may try again).

## What Cyrus does

The prompt is the comment text without its leading mention (a profile link,
`[@name](…/profiles/…)` or `@name`). If nothing is left, nothing happens.

- **The issue has a Cyrus session:** the latest one (including one that waits
  for a repository choice or on blocking issues) is continued with the prompt,
  exactly like a person's follow-up in the session thread: added to a running
  session, a finished one is resumed, it waits during a runner change, and the
  queue applies. A question that waits for an answer, a pending repository
  choice and the stop word behave as for a person. Attachments of the comment
  are downloaded. The answer appears in the continued Linear session.
- **No session yet:** Cyrus creates an agent session on the comment
  (`agentSessionCreateOnComment`; on the root comment when the mention is a
  reply) and starts it like a person's mention: same repository choice, same
  checks. If Linear also sends a `created` webhook for that session, it is
  skipped, in either order, so the session starts once.

Access control is the same as for a person's mention. The matched id from the
list is used as the user id, so an `allowedUsers` list that does not contain
it refuses the mention (and `blockedUsers` can block it).

## Safety

- **Once only:** handled comment ids are remembered (the last 500) and stored
  in Cyrus's state file, so a repeated delivery, also at the same moment or
  after a restart, is ignored.
- **No loops:** Cyrus's own comments and activities never count. Any other app
  stays ignored unless listed.
- **Brake:** at most 10 wake-ups by app mentions per issue within one hour;
  further mentions are ignored and logged.

## Logging

One line per `issueCommentMention` (never the comment text):

```
App mention: issue TEST-1, comment <comment id>, ids [<id>, <id>]: woke session <session id>
App mention: issue TEST-1, comment <comment id>, ids [<id>]: started session <session id>
App mention: issue TEST-1, comment <comment id>, ids [<id>]: ignored: actor not listed
```

Other reasons: `written by Cyrus`, `no actor id`, `comment could not be
fetched`, `empty prompt`, `already handled`, `session could not be created`,
and the brake.

`issueAssignedToYou`, `issueUnassignedFromYou` and `issueNewComment` are not
changed.
