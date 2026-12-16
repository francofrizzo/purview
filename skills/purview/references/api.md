# Purview API, the parts this skill uses

Base: `http://localhost:${PURVIEW_PORT:-4779}/api`. Loopback requests need no token.
JSON in, JSON out. `<key>` is `host/owner/repo/number` URL encoded (or an encoded PR URL).
Older paths (`/analyze`, `/analysis-job`, `/agent/comments`, `/agent/drafts`…) still
answer, with a `Deprecation` header naming the path below; use the paths below.

## Errors

Every error is `{ "error": "<code>", "detail": "<sentence>" }` with an HTTP status:

| Status | Code | Meaning |
|---|---|---|
| 400 | `missing_url`, `invalid_body`, `invalid_revision` | the body or path was wrong; the message says what |
| 404 | `not_found` | the PR is not tracked (or the file/revision does not exist) |
| 409 | `no_analysis` | the PR has no analysis yet (export) |
| 409 | `analysis_in_progress` | a run is queued or running; cancel it or wait |
| 409 | `chat_busy` | a chat reply is streaming; wait |
| 502 | `gh_failed` | GitHub refused or `gh` is not logged in; relay the message |

A refused connection is not an error payload: Purview is not running.

## `GET /prs`

`{ prs: [item] }`, one item per tracked PR:

```
key              "github.com/acme/billing/482"
title            PR title
state            "open" | "closed" | "merged"
reviewDecision   GitHub's, or null
authoredByYou    boolean
archived         boolean (the PR), repoArchived (its whole repo)
currentRevision  number, the latest revision Purview holds
summary          the analysis's one-paragraph summary, "" before an analysis
progress         { hunks: {viewed,total}, units: {complete,total}, files: {viewed,total} }
analysisJob      job (below) or null
diffSize         { additions, deletions } or null
meta.tag         optional global tag, lowercase, normalized spaces, 1–24 characters
meta             { url, title, author, headRef, baseRef, createdAt, prState, ... }
```

Say "not analyzed" when `summary` is empty and no job is running.

## `POST /prs`  body `{ "url": "https://github.com/acme/billing/pull/482" }`

Tracks the PR and starts its analysis (unless auto-analysis is off in the user's
config). Append `?analyze=false` only when the user asked not to analyze. Returns:

```
key, created (false when it was already tracked), unarchived, revision,
state (the full state, large; you rarely need it),
analysisJob (null unless a run started), sharedAnalysis (set when a teammate's
analysis was imported from the PR instead of running one)
```

## `GET /prs/<key>`

`{ state, files, diff, meta, analysisJob, ... }`. Large: `diff` is the whole patch.
Prefer `GET /prs` for status and `analysis/export` for the analysis. Reach for this
only for `meta` of one PR or `state.revisions` (each `{ revision, headSha, baseSha,
mergeBase, summary? }`, where `summary` is the one-line note a refresh writes for
revisions after the first).

## `POST /prs/<key>/refresh`

Fetches the PR from GitHub. Returns `{ key, revision, added (a new revision was
recorded), baseOnly, report (what moved between revisions, or null), analysisJob
(a run started for the new work, or null), analysisSkipped ("archived" |
"disabled" | null) }`. "Nothing new" is `added: false`.

## `POST /prs/<key>/archive`  body `{ "archived": true | false }`

`{ ok, archived }`. Archiving keeps everything readable; it leaves the active list
and stops automatic runs. Adding an archived PR again unarchives it.

## `DELETE /prs/<key>`

`{ ok, key, draftComments, pushedComments }`: the PR's local state is gone, and the
counts say which comments went with it (pushed ones stay in the pending review on
GitHub). 404 `not_found` when it is not tracked; 409 `pr_busy` while an analysis is
queued or running or a chat reply is streaming. Loopback only.

## `POST /prs/cleanup`  body `{ "archivedBefore": "<ISO date>" }` or `{ "olderThanDays": 30 }`, plus `"dryRun": true`

Deletes every PR whose own archive flag is set and that was archived before the
cutoff, each as `DELETE /prs/<key>` would. `{ cutoff, removed: [{ key, title,
archivedAt }], skippedBusy: [{ key, title, reason }], skippedUndated, dryRun }`: with
`dryRun`, `removed` lists what would go and nothing is deleted. PRs archived before
Purview kept the date (`skippedUndated`) and busy ones are left alone. A PR hidden only
because its repo is archived is not touched. Loopback only; the review chat is refused.
Run the dry run first and confirm with the user.

## `POST /prs/<key>/analysis`  body `{}` or `{ "fresh": true }`

`{ job }`. Without `fresh` the run is incremental (keeps units, classifies new
hunks). `fresh` discards the structure and starts over. 409 `analysis_in_progress`
when one is already running.

## `GET /prs/<key>/analysis`  ·  `DELETE /prs/<key>/analysis`

`{ job }` where job is

```
revision     number
status       "queued" | "running" | "done" | "failed" | "cancelled"
progress     text while running ("fetching the PR head", "Bash grep …")
error        text when failed
queuedAt, startedAt, finishedAt   ISO times
fresh        boolean
```

`job` is null when the PR never ran one. DELETE cancels a queued or running job and
returns its record.

## `GET /prs/<key>/analysis/export`

The analysis as a portable envelope:

```
version, revision, headSha, mergeBase, exportedAt
summary      one paragraph
units[]      { id, title, summary, kind, attention, attentionWhy,
               order, hunks[], findings[]?, changelog[]? }
```

`kind`: `core-logic`, `connective-tissue`, `refactor`, `data`, `wiring`, `ripple`, `tests`,
`docs` (and a few more; read it as a label). `attention`: `must-read`, `skim`, `skip`.
**`risks`** — place one to four marks `{ "flag": "money", "why": "A retry can charge the customer twice.", "lines": [21, 23] }` on the hunk and new-side inclusive lines concerned. Use only `auth`, `migration`, `concurrency`, `money`, `external-call`, or `security`. Each `why` is one sentence (the same length limit as heart why) saying what is at stake there. Ranges must stay inside the hunk and must not overlap other risk ranges; they may overlap hearts. Omit `lines` for a mark on the whole hunk; whole-hunk marks do not mix with ranged ones on the same hunk. Never mark a skip hunk. Unit `riskFlags` is computed from these marks: do not set it; incoming values are ignored. Legacy units without marks retain their existing flags.

`findings[]`: `{ severity: "warning" | "note", text, evidence }`,
verified against the code, `evidence` naming the files and lines; a `warning` is
something that looks wrong. `changelog[]`:
`{ revision, text }`, what each revision changed in this unit. `hunks[]` entries
are hunk ids or `{ id, label?, skip?, heart?, risks? }`; a `heart` marks the lines the
analysis says to read first.

## `POST /prs/<key>/repo-path`  body `{ "path": "/abs/path/to/clone" }`

`{ ok, path, warning, checkoutMismatch }`. Points this PR at a local clone so
analyses can verify against the code. The path must exist and be a git repo of
that project; `warning` explains a mismatch.

## `POST /prs/<key>/revisions/<n>/discard`

Throws away revision `n` (the latest) when a refresh caught the author
mid-rebase. 409 while a run or a chat is busy. Returns `{ key, discarded, revision,
state }`.

## `GET /repos`

`{ repos: [{ host, owner, repo, prCount, archivedCount, archived, repoPath,
hasLocalConfig, watchReviews, watchOwn }] }`.

## `GET /version`

`{ version, sha, latest, ... }`. The cheapest liveness check.

## Notes for the coding agent

`GET /api/prs/<key>/agent-notes` returns `{pending: Note[], withdrawn: Withdrawal[], markdown: string}`.
This is a read-only peek at what the next pickup would deliver, without marking it.
Nothing pending means empty arrays and empty markdown. GitHub review drafts are
excluded unless the reader turned on Settings → Coding agents → "Also send GitHub
drafts"; then they come too, with `audience: "github"` (notes for agents have
`audience: "agent"`), and the markdown labels each comment "Note for you." or
"GitHub review draft: …". Purview says what each comment is, never what to do with it.

`POST /api/prs/<key>/agent-notes/pickup` takes `{"agent":"<your name>","wait":30}`.
`wait` is optional (default 0 seconds, capped at 30). It waits until there is
something to deliver, marks it delivered, then returns
`{notes: Note[], withdrawn: Withdrawal[], markdown: string, revision: number}`.
On timeout it returns 200 with `notes: []`, `withdrawn: []`, `markdown: ""` and the
current revision. Loop until something arrives, or use `purview notes <key> --wait`.
Both routes return 404 for an untracked PR. The CLI takes the key or the PR URL.

A `Note` is a Comment plus `kind`:

- `"new"`: a note you have not seen.
- `"edited"`: the reviewer changed a note you already picked up. `previousBody` is
  the text you were handed before; `body` replaces it.

A `Withdrawal` is `{id, reason, file, subjectType, line?, startLine?, side?,
inReplyTo?, body}`: a note you picked up that the reviewer deleted
(`reason: "deleted"`) or moved to their GitHub review (`"moved-to-github"`). `body`
is the text you had. The markdown says the same: an edit reads
"Edited: replaces the comment on `file:line` you picked up earlier. It said:" with the
old and new text, a withdrawal "Withdrawn: the note on `file:line` you picked up earlier".

Each edit and withdrawal is delivered once. A delivered note carries
`pickedUp: {at, by, body}`, the time, your name and the text you received. Changes
before you pick a note up are not reported: you get the latest text, or nothing if
it was deleted. `purview notes <key> --peek` reads without marking.

## Comments and drafts for the coding agent

These are the `comments` routes used as yours: reads take `?view=agent`, and every
write names you with `agent`; without it they act as the user and are not yours.
`agent` is your own lowercase id (`claude-code`, `codex`, `amp`…; the examples below
use `claude-code`, put yours); it becomes a new draft's `author: {agent}`
and an edit's `lastEditedBy`. Any draft can be edited or deleted, the reader's too; the
server refuses a comment that is pushed or submitted. Nothing here publishes: a draft
waits in Purview until the user sends it.

`GET /prs/<key>/comments?view=agent` returns `{comments: Comment[]}`, every local comment:

```
id, file, subjectType ("line" | "file"), line, side ("LEFT" | "RIGHT"), startLine?,
body, status ("draft" | "pushed" | "submitted"), audience ("github" | "agent"),
author (absent or "you": the reader; {agent}: an agent), inReplyTo?, revision,
outdated?, createdAt, updatedAt?
```

`GET /prs/<key>/threads?cached=1` returns Purview's cached GitHub threads, never fetched
for you: `{fetchedAt, threads: [{id, path, line, side, startLine, resolved, outdated,
comments: [{author, isMine, createdAt, body, truncated}]}], reviews?: [{author, state,
submittedAt, body, truncated}]}`. `&only=mine|unresolved|all` and `&path=<file>` filter
threads; `reviews` comes only with neither. Bodies stop at 600 characters
(`truncated`). Without a cache: `{threads: [], error: "no_threads_cache"}`.

`POST /prs/<key>/comments` with your `agent` creates a draft, 201 `{comment}`:

```sh
curl -s -X POST "$P/prs/$(key github.com/acme/billing/482)/comments" \
  -H 'content-type: application/json' \
  -d '{"agent":"claude-code","file":"src/charge.ts","line":40,"body":"This retry can charge twice."}'
```

Body: `agent`, `file`, `body`, and `line` with `side` (`RIGHT`, the new code, when
omitted; `LEFT` for removed lines), `startLine` for a range inside one hunk, or no `line` for a file comment.
`audience` is `github` or `agent` (omitted: the reader's switch). `inReplyTo` with a
thread `id` makes a reply, always `github`, exempt from the diff check.

`PATCH /prs/<key>/comments/<id>` with `{"agent":"claude-code","body":"…"}` changes
the text of any draft; `"audience": "github" | "agent"` (with or without `body`) moves it
between the reader's review and the notes for agents. Nothing else can change. The user
can undo each change. Returns `{comment}`. `DELETE /prs/<key>/comments/<id>?agent=claude-code`
(or `agent` in a JSON body) moves the draft to Purview's trash, where the user can
restore it; returns `{ok, trashed}`.

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_agent` | `agent` missing or not a lowercase id |
| 400 | `invalid_body`, `validation_error` | the body is wrong; an edit takes only `agent`, `body` and `audience` |
| 409 | `not_draft` | it is pushed or submitted; only the user changes it now |
| 422 | `comment_outside_diff` | that file or line is not in the current diff |

## `POST /prs/<key>/tag`

`{ tag: string | null, stack?: boolean }`: set one tag or clear with null; `stack: true` applies it to every open PR linked to this one through base branches (the whole stack). Returns the updated meta plus `stack`, the keys touched. CLI: `reviewer-state tag <pr> <name>` or `tag <pr> --clear`, with `--stack` (through the server).

## `POST /tags/rename`

`{ from: string, to: string }`, each 1–24 characters after normalization: renames the tag on every PR that has it. Returns `{ tag, renamed }`, the new name and how many PRs changed.

### Comment revision anchors

Each comment carries `revision: number`, the PR revision it was written on or last mapped to. Line comments can carry `outdated: { line: number; startLine?: number; revision: number }`, preserving the position before its code disappeared. Replies and file comments carry a revision but are not line-mapped. Refresh maps local display anchors for draft, pushed, and submitted comments; GitHub retains its own anchors.

## Open in editor

`GET /api/editors` returns cached `{ id, name, available, command }` entries. `POST /api/prs/:key/open-in-editor` prepares Purview's detached checkout at the current PR head, launches the selected editor and returns `{ path }`. It never opens the configured repository path. Errors: `409 no_editor`, `502 checkout_failed`, `500 editor_failed`. Choose via `PUT /api/config` with `editor: { id, command? }` (`custom` requires `{path}`, `none` disables, `null` automatically selects the sole available editor); `editorConfirmed` remembers the confirmation. Commands accept quoted arguments, without shell expansion or operators.
