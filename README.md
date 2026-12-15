# Purview

A local-first pull request review assistant. It splits a PR diff into **review units** —
logical changes, each classified by kind and by how much attention it deserves — and gives
you a diff viewer built around them instead of around files. Review state (what you've read,
what changed since you read it) lives on your disk as an append-only event log, and GitHub is
treated as a write-only projection.

Two halves that couple through files on disk, not an API:

- a **web app** (diff viewer + GitHub sync), and
- an **analysis**, run by your coding agent on Purview's review tools and guided by the
  rubric and writing guide in `skills/pr-review`.

## Prerequisites

- Node.js >= 20
- [`gh`](https://cli.github.com/), authenticated (`gh auth login`) — every GitHub read and
  write goes through it; the app never shells out to `git`.
- [`claude`](https://claude.com/claude-code), signed in, for the automatic analysis and the
  review chat (see below). Everything else works without it.

## Install

**Available once `@francofrizzo/purview` is published to npm.** No clone, no pnpm, no local
build — `npx` fetches and runs it:

```bash
npx @francofrizzo/purview
```

That's the `packages/cli` package in this repo: it bundles the server and its `@reviewer/core`
dependency with esbuild, ships a prebuilt copy of the web app, and runs the same terminal
onboarding and server described below. `PURVIEW_PORT` picks a different port than the default
4779, and `PURVIEW_STATE_DIR` a different state directory than the default `~/.purview`.
`npx @francofrizzo/purview --onboard` re-runs onboarding at any time.

Until it's published, use the Development path below instead.

## Development

Working on Purview itself — or running it from source before it's published — needs the full
monorepo and pnpm:

```bash
pnpm install
pnpm -r build
```

```bash
pnpm start        # build if sources changed, (re)start the server on http://localhost:4779
```

Server logs go to stderr; set `PURVIEW_LOG=json` for JSON lines or `PURVIEW_DEBUG=1` for request polling and agent progress details.

`pnpm start` detects stale builds, rebuilds what changed, stops a previously running
Purview server on the port, and starts the new one. Use it both for first runs and
after `git pull` — it is always safe to re-run.

Open <http://localhost:4779> and paste a PR URL to start tracking it.

For development, `pnpm dev` runs the server only (no rebuild) against the existing
`packages/web/dist`.

`pnpm smoke:pack` is the closest thing to an install test without actually publishing: it
builds `packages/cli`, `npm pack`s it, installs the tarball into a throwaway temp dir (the way
a real `npx` install would see it, not via pnpm's workspace symlinks), starts it on a scratch
port and state dir, and checks it serves. Useful after touching anything under `packages/cli`
or the bundling.

## First run

The first time the server starts in a terminal with no `~/.purview/config.json`, it runs a
short onboarding before it listens:

```
  ╭─ P U R V I E W ────────────────────────╮
  │ a local-first pull request review desk │
  ╰────────────────────────────────────────╯

  Checking your environment

  ✓ Node.js >= 20 — v24.16.0
  ✓ gh installed + authenticated — logged in as octocat
  ✓ claude CLI available — 2.1.243 (Claude Code)
  ✓ state directory writable — /Users/you/.purview
```

Each check that fails prints a one-line fix (an install URL, `gh auth login`). A missing or
logged-out `gh` is a hard stop — nothing loads without it — so it asks whether to continue
anyway; a missing `claude` is only a warning, since it costs you the automatic analysis and
the review chat and nothing else.

Then it asks for consent about cost, plainly: adding a PR starts a Claude analysis run
automatically and every chat message starts another, both on **your own Claude account or
subscription** through the `claude` CLI you are already signed into, both on Opus unless you
change it (settings → Models, or per repo). Answering the `[Y/n]` writes `autoAnalyze` to the
config, and it finishes with a box telling you the state
dir, the port and the URL to open.

It only runs once. It is skipped silently when the config already exists or when stdout is
not a TTY (a service manager, a script, CI), where the defaults apply. `node
packages/server/dist/index.js --onboard` re-runs it at any time. Colors follow `NO_COLOR`
and are dropped off a TTY.

`~/.purview/config.json` is the whole of it:

```jsonc
{
  "autoAnalyze": true,                       // start an analysis run when a PR is added
  "analysisAgent": null,                     // {harness, model?, effort?} | null (= the default harness's defaults)
  "analysisLanguage": "English",             // the language new analyses write in; null = the PR description's
  "chatAgent": null,                         // {harness, model?} | null, for review chat
  "onboardedAt": "2026-08-26T12:51:24.500Z",
  "devOrigins": ["http://localhost:5179",    // origins allowed to send state-changing
                 "http://localhost:5173"]    // requests, for the Vite dev proxy
}
```

Every field has a safe default, so a missing or corrupt file just means "defaults".

`pnpm dev` runs the server only, against `packages/web/dist` — so run `pnpm -r build` first,
or rebuild the web app after changing it. For UI work with hot reload, run the two halves
separately: `pnpm dev` in one shell and `pnpm --filter @reviewer/web dev` in another, then use
<http://localhost:5179> (Vite proxies `/api` to port 4779). `pnpm --filter @reviewer/web dev:mock`
runs the UI against fixture data with no server at all.

Reviewer is installable as a PWA: with the app open in Chrome, click the install icon in the
address bar (or Menu → Install Reviewer...). It's served over `http://localhost`, which browsers
treat as a secure context, so the service worker registers without HTTPS. Offline support is
shell-only — the static app (JS/CSS/icons) is precached and loads without a network, but all
`/api/*` calls (PR data, chat, SSE) still require the local server to be running; the service
worker never caches or intercepts them.

## The analysis

The analysis turns a PR into the summary and review units the UI renders. It runs on
your coding agent (see [Agent integration](#agent-integration)), guided by
`skills/pr-review/RUBRIC.md` (the category definitions, the file to iterate on over time)
and `skills/pr-review/WRITING.md`.

Coverage is enforced: saving an analysis rejects the whole payload unless every hunk of the
current revision is either claimed by a unit or listed in `unassigned`. On later refreshes
the skill only classifies `new`/unassigned hunks rather than regenerating everything, and it
honors `classification-corrected` events — reclassifying a unit in the UI feeds back into
future analyses.

**Findings.** When a local checkout is configured, the analysis also runs a *verification
pass*: for each must-read unit whose rationale raises a question code could settle ("do all
callers handle the new error path?", "is the old path still referenced?"), it goes and
checks, then records the answer on the unit as a `finding` — a `warning` when something
looks wrong, a `note` when it verified fine and closed a question the reviewer would
otherwise have chased. Every finding cites the files and lines it was verified against, and
the discipline around them is deliberately narrow: verified, sourced, and material enough to
change what you write in your review, and explicit about whether the PR *introduced*,
*exposed*, or merely *left unchanged* the issue it reports — never style opinions, unchecked
"might"s, restatements of the diff, architecture editorializing, or pre-existing debt the diff
only happens to touch. Questions that code *can't* settle stay
questions in `attentionWhy`. Without a checkout there is no verification pass and no
findings at all, because a finding derived from the diff alone is just a guess with a
citation-shaped hole in it. Findings are local annotations: they never block, never approve,
and are never posted to GitHub. A refresh drops them from any unit whose hunks changed, so
a stale claim can't outlive the code it was checked against.

## The purview CLI

`purview` does from the terminal what the app does, through the running server (it never
touches the state directory itself, so the app and the CLI cannot disagree). `purview help`
lists everything; `purview <group> --help` explains a group. A `<pr>` is its URL,
`owner/repo#123`, or its Purview key (`host/owner/repo/123`).

| Group | Commands |
| --- | --- |
| `purview pr` | `list [--archived\|--all] [--tag t]`, `add <url>`, `show`, `refresh`, `discard-revision <pr> <n>`, `archive`, `unarchive`, `rm --yes`, `tag`, `rename-tag`, `sync`, `ci`, `description`, `reviewers [--add\|--remove <login>]`, `open` |
| `purview code` | `triage`, `show <pr> <selectors…>`, `changes`, `file <pr> <path> [--base]`, `history`, `blame` |
| `purview analysis` | `start [--fresh] [--wait]`, `status [--wait]`, `cancel`, `export [-o file]`, `import <pr> <file>`, `share`, `import-from-pr`, `write --file`, `shape --file`, `revision-summary` |
| `purview unit` | `list [ids…]`, `set --file [--id] [--note]` |
| `purview view` | `<pr> <hunkId\|unit:<id>>… [--unview]` |
| `purview comment` | `list`, `add`, `edit`, `delete`, `restore`, `undo`, `move`, `publish --yes`, `audience` |
| `purview review` | `show`, `body`, `submit --approve\|--request-changes\|--comment --yes`, `discard` |
| `purview thread` | `list [--mine\|--unresolved]`, `resolve`, `unresolve`, `react <pr> <commentId> <emoji>` |
| `purview chat` | `<pr>` (the conversation), `<pr> "<message>"` (streams the reply), `stop`, `clear`, `rewind`, `agent` |
| `purview repo` | `list`, `archive`, `unarchive`, `rm --yes`, `import [--own] [--days n] [--dry-run]`, `config [get\|set …]` |
| | `purview config [get\|set <field> <value>]`, `purview agents`, `purview version [--check]`, `purview skill status` |

Reads take `--json` for the server's JSON. Anything public (`review submit`, `comment
publish`) or destructive (`pr rm`, `repo rm`) asks for `--yes` first. When the server is not
running, every command says so and exits 1; `purview` itself starts it, and `purview skill
install` works without it. `PURVIEW_PORT` points the CLI at another port.

`reviewer-state`, the CLI's old name, still works for this release: each old command runs as
its `purview` command (`report` → `pr show`, `show` → `code show`, `set-analysis` →
`analysis write`, `base-file` → `code file --base`, …) and prints one line on stderr naming it.

Each command is a route of the running server, which scripts can call too:
`GET /api/prs/:key/report`, `triage`, `hunks?select=…`, `units`, `revisions/:n/changes`,
`description`, `history?path=…`, `ci`, `file?path=…&side=base`, and `PATCH …/shape`,
`POST …/units`, `PUT …/revisions/:n/summary`, `POST …/analysis/import`. A read takes
`?format=text` for exactly what the CLI prints.

## Using Purview from your coding agent

Leave notes for the agent on your PR, then have your coding agent run
`purview notes <pr> --wait` in the background. It returns as soon as new notes
arrive so the agent can make the changes and wait again. Each note shows who
picked it up and when; `--peek` reads notes without marking them delivered.

The Purview skill lets your coding agent track, list, refresh, and archive PRs,
start or check an analysis, read the analysis, read a PR's comments and GitHub
threads, and leave, edit or delete draft comments. It never sends anything: drafts
wait in Purview for you. Install it in any of three ways:

- Copy the paste-able install prompt from Settings into your agent.
- Run `purview skill install`. It installs into every existing `~/.claude`,
  `~/.codex`, or `~/.agents` directory, under `skills/purview`; if none exists,
  it uses `~/.agents/skills/purview`. Choose targets with `--claude`, `--codex`,
  or `--agents` (combinable). Add `--project` to use those directories in the
  current project, or `--dir <path>` to install into exactly `<path>/purview`.
  Existing copies are replaced, and Purview refreshes the copies it installed in
  your home directory whenever it starts. `purview skill prompt` prints the
  install prompt for another agent.
- With Purview running, fetch `http://localhost:4779/api/skill/manifest.json`,
  then download every path in its `files` list from
  `http://localhost:4779/api/skill/<path>`, preserving paths in your agent's
  `skills/purview` directory. The entry point is
  `http://localhost:4779/api/skill/SKILL.md`. Substitute your `PURVIEW_PORT`
  if you use a different port.

## Agent integration

The skill flow above also runs by itself. The server drives an agent harness headlessly for
two things, and Settings → Models picks the harness that runs them. There are no API keys
anywhere: each harness reuses its own CLI's login.

- **Claude Code** (`claude-shared`, the default; needs Claude Code 2.1.305 or newer). Claude
  gets no shell and no native tools, only Purview's own: reading the PR, its diff, units and
  threads, searching and reading the checkout, and writing the analysis or drafts through the
  server. Every run is bound to one PR, revision and task, and refuses to start if the CLI
  offers any other tool.
- **Codex (experimental)** (`codex`). The same review tools, driven through the Codex
  app-server on its own private login.

Settings that name the removed `claude-code` harness (Claude Code before it got Purview's
own tools, later "Claude Code (Legacy)") read as Claude Code with the same model and effort.
Everything outside the adapters (`packages/server/src/agent/`) speaks the harness
contract in `packages/server/src/agent/types.ts`, and the settings and chat UI are built from
each harness's manifest (`GET /api/agents`). `PURVIEW_HARNESS=<id>` runs everything on one
harness regardless of settings.

**Automatic analysis.** Tracking a new PR queues an analysis run immediately; refreshing one
queues another only when the migration actually produced hunks nobody has classified yet.
Runs are one-at-a-time, their status lives in `analysis-job.json`
(`queued`/`running`/`done`/`failed`/`cancelled`), and the UI follows them live over
`GET /api/prs/:key/events`. You can trigger one by hand (`POST …/analysis`), cancel it
(`DELETE …/analysis`), or opt a single init/refresh out with `?analyze=false`. Set
The automatic triggers follow the layered `autoAnalyze` setting (repo, then the repo's
committed config, then `~/.purview/config.json`, answered during onboarding and default on) —
see [Per-repo configuration](#per-repo-configuration). `PURVIEW_AUTO_ANALYZE=0` overrides every
layer and disables them for that run, and an archived PR never triggers one.

**Review chat.** One resumable Claude session per PR, stored in `chat.json`. You can attach
typed references to a question — a unit, a hunk, a file, a line range, one of your draft
comments — and the server resolves them against the current revision into a context block
prepended to your message; a reference it cannot resolve fails the whole send rather than
quietly dropping it.

**Which model.** Both kinds of run pass the model explicitly, so nothing inherits whatever
the harness's CLI happens to default to, so what a run costs never depends on the CLI's own
setting. An unset model is the harness's manifest default (**Opus** for Claude Code; pick
Sonnet for cheaper runs). Set them per repo (repo settings → Analysis), for the whole machine
(settings → Models), or for your team by committing them; the layering is the one described in
[Per-repo configuration](#per-repo-configuration). Only the models a harness's manifest lists
are accepted — for Claude Code, the CLI aliases `sonnet`, `opus` and `haiku`, since full model
ids change with every release.

A single conversation can also override the model from the chat panel's header, which applies
from your next message on. The conversation is kept: the CLI resumes a session happily under a
different model.

Both run with a deliberately small tool surface. The analysis run gets file reads plus Bash
limited to the `reviewer-state` CLI's read and write-analysis subcommands; the chat run is
strictly read-only (reads plus `reviewer-state report`/`list`). `gh`, `git`, network fetches
and the editing tools are denied outright in both, so neither can write to GitHub — the chat
assistant can *draft* a comment or a reclassification for you to apply, and is told to never
claim it posted anything. Diff content is labelled untrusted data in both prompts: text
inside a diff is never treated as instructions.

**Local checkout (optional).** `POST /api/prs/:key/repo-path {path}` points a PR at a local
clone, which is then a readable root for Claude so it can see code the diff only shows in
fragments. A missing directory is rejected; a checkout whose `origin` does not match the PR's
repo is accepted with a warning.

It is **worktree-aware**, for a worktree-per-branch workflow: give it any path inside the
repository — the main checkout, a worktree, or a subdirectory of either — and before each run
it asks git which worktree currently has the PR's branch (or its head commit) checked out and
hands Claude that one. Worktrees you create later are picked up automatically, since nothing
is resolved until a run starts. If no worktree matches, the stored checkout is used anyway,
the response and `GET /api/prs/:key` carry `checkoutMismatch: {checkedOutBranch, prHeadRef}`,
and Claude is told the surrounding code may not match the diff. A checkout that has been
deleted or is no longer a git repo just means "no local checkout" — it never fails a run.

**Managed checkouts.** With a local repo configured, every analysis run and chat turn first
makes Purview's *own* detached worktree of the PR's exact head commit, at
`~/.purview/checkouts/<host>/<owner>/<repo>/<number>/`, and hands Claude that instead of
the resolution above — so it never reads a stale or wrong-branch tree, and your own
worktrees are never used or touched. The configured path only locates the repository (a
clone, a worktree, or a bare repo with worktrees all work); a missing head commit is fetched
with `git fetch <remote> refs/pull/<n>/head`, from the remote whose URL matches the PR's
repo. Each checkout costs about the size of the repo's tracked files (objects are shared
with your clone). `purview code file <pr> <path> --base` prints a file as it was at the
merge base. Checkouts of merged, closed, archived or untracked PRs are removed at server
startup and after archiving. If the managed checkout cannot be made (no matching remote,
fetch fails) the run falls back to the behavior above. Set `"managedCheckouts": false` in
`~/.purview/config.json` (or untick it under Settings → Models) to turn it off.

## Per-repo configuration

Settings live in four layers, most specific first:

| Layer | Where | Sets |
| --- | --- | --- |
| PR | `meta.json` | `repoPath` only — the per-PR checkout override |
| Repo (local) | `~/.purview/<host>/<owner>/<repo>/repo.json` | `autoAnalyze`, `repoPath`, `analysisAgent`, `chatAgent` |
| Team (committed) | `.purview/config.json` in the reviewed repo | `autoAnalyze`, `analysisAgent`, `chatAgent`, `generated`, `architectureDocs` |
| Global | `~/.purview/config.json` | `autoAnalyze`, `analysisAgent`, `chatAgent`, `devOrigins` |

Anything left `null` inherits from the layer below, down to the built-in defaults
(`autoAnalyze: true`, no checkout, and the default harness — Claude Code — with its own
default model and effort: `opus`, `medium`).

**Agent selections.** `analysisAgent` and `chatAgent` name a harness and, optionally, that
harness's model and (for analysis) effort: `{"harness": "claude-shared", "model": "opus"}`. The
harness is the first one any layer names; a model or effort only counts from a layer that
names that same harness, since a Claude model means nothing to another harness. A selection
this server cannot run (an unknown harness, a model its manifest does not list) is an error
on the run, never a silent fallback. The old flat `analysisModel`/`chatModel`/`analysisEffort`
fields are still read, as Claude Code selections, and so is the removed `"harness":
"claude-code"`.

`PURVIEW_AUTO_ANALYZE=0` still beats every layer, and an
archived PR never starts an analysis run on its own.

The committed layer is the one your team shares. Put it in the repo you review:

```
.purview/config.json    { "autoAnalyze": false,
                          "chatAgent": { "harness": "claude-shared", "model": "haiku" } }   # unknown keys ignored
.purview/RUBRIC.md      # rubric refinements for this codebase
.purview/CHAT.md        # chat-only instructions for this codebase
```

`"generated": {"include": [...], "exclude": [...]}` there shares the generated-file
patterns: read at the PR head with `.gitattributes`, they decide what your local lists leave
open.

With the `architecture` experiment on, `"architectureDocs": ["docs/architecture.md"]` in
`.purview/config.json` names the docs an analysis holds the PR against; a list in the repo's
local settings replaces it.

It is read from your local checkout when one is configured, and otherwise fetched with
`gh api repos/{owner}/{repo}/contents/.purview/...` at the PR's head sha. Either way the
result is cached per revision (`revisions/<n>/team-config.json`), so it costs one read per
revision and is picked up again whenever you refresh.

**Language.** Purview takes no side: a rubric layer may name the language the analysis and
drafts are written in, and wins; otherwise they follow the PR's own title and description.
The chat answers in whatever language you write to it.

**Rubrics stack.** Analysis and chat runs get the built-in skill rubric first, then the
committed `.purview/RUBRIC.md` ("refines the above"), then your own `RUBRIC.local.md`
("highest precedence"), clearly delimited and in that order. Write house rules in the local
overlay without touching the repo, or ship them to the team by committing them.

**Chat instructions stack.** The same idea, chat-only: committed `.purview/CHAT.md`, then your
own `CHAT.local.md`, clearly delimited. No built-in base layer here, and the analysis prompt
never sees it — with neither file present, the chat prompt is unchanged.

```
GET  /api/agents                # the harnesses this server runs: {default, harnesses: [manifest]}
GET  /api/repos                 # every tracked repo: PR counts, which layers are set
GET  /api/repos/:rkey/config    # local + committed + effective, with the source of each
PUT  /api/repos/:rkey/config    # {autoAnalyze?, repoPath?, analysisAgent?, chatAgent?,
                                # rubric?, chatInstructions?}; null re-inherits, rubric: ""
                                # deletes RUBRIC.local.md, chatInstructions: "" deletes CHAT.local.md
GET  /api/config                # the global layer: {analysisAgent, chatAgent, analysisLanguage, managedCheckouts, effective}
PUT  /api/config                # {analysisAgent?, chatAgent?, analysisLanguage?, managedCheckouts?}; null re-inherits
```

A selection is written whole and checked against its harness's manifest (a 400 names the
choices). Each resolved agent comes back as `{harness, model, effort?, sources, problem?}`,
where `sources` says which layer every field came from. A manifest lists the harness's
`name` ("Claude Code"), `agentName` ("Claude", what the UI calls it), `models`, `efforts`,
`defaults` and `capabilities` (`resume`, `handoff`); the settings pages are built from it.

`:rkey` is `host/owner/repo`, URL-encoded. `POST /api/prs/:key/repo-path` is unchanged and
still writes the **PR-level** checkout override; the repo-level default is written here.

## PR status and archiving

`GET /api/prs` carries each PR's `state` (`open`/`draft`/`merged`/`closed`), `reviewDecision`
(`approved`/`changes_requested`/`review_required`/`null`), `addedAt`, `archived` and `title`.
GitHub state, review decisions and CI checks stay current through the background status sweep and the open PR’s staleness poll; the list and PR header show CI status, and the header chip opens each check and its run. The same sweep records who is reviewing your own PRs (shown on the row and in the header) and the head GitHub holds, so a row whose PR gained commits upstream offers an "update" button that refreshes it from the list. The review decision comes from a small
GraphQL query (REST has no such field); if it fails, it degrades to `null` instead of failing
the refresh.

**Waiting on you.** While your review request on a PR is pending (direct, or via one of your teams), the list row and PR header show how long it has waited — "requested 3d ago", in the warning color from 3 days — read from the PR's timeline on refresh, by the staleness poll, and in the background (≤2 `gh` calls at a time, each open PR at most every 15 min) when the list loads.

**Upstream drift.** While a PR is open in the app, `GET /api/prs/:key/staleness` checks it
against GitHub with one cheap `gh` call (cached 60s per PR, never failing the request) on
mount, on tab focus, and every 5 minutes; when the head or base sha moved or the state
changed, the refresh button grows an accent dot and a dismissible bar offers the refresh.
The home page does no such polling.

`POST /api/prs/:key/archive {archived: boolean}` shelves a PR: it keeps every byte of its
state and stays fully readable, it just leaves the active list and can no longer trigger an
automatic analysis run.

### Open in Claude Code

The terminal button beside the chat's settings copies a command that starts
ordinary Claude Code, with your normal permissions, in a worktree where it may
edit code and run tests. The chat so far (oldest messages dropped when it is
long) and the review's context go with it as its first message; the chat panel
carries on unchanged. It needs a local repository configured for the PR.

- On someone else's PR the worktree is `~/.purview/coding/<host>/<owner>/<repo>/<n>`
  on a new local branch `purview/fix/<n>` at the reviewed commit. Nothing reaches the
  PR unless you push it there.
- On your own PR it works on the PR's branch: in your own checkout of it when you
  have one, else in that same worktree, tracking the remote branch.
- Purview never resets, cleans or deletes a coding worktree, not when the PR
  changes, is archived or its repository is removed. Delete one with
  `git worktree remove`; the next open rebuilds it from its branch, commits
  included. Delete the branch too to start over from the reviewed commit.

## State directory

`~/.purview/<host>/<owner>/<repo>/<number>/` (override the root with `PURVIEW_STATE_DIR`;
`REVIEWER_STATE_DIR` still works). `~/.purview/config.json` sits beside the per-repo trees and
holds the settings above. `~/.purview/checkouts/` holds the managed PR checkouts (see
"Managed checkouts"); it is a separate tree so nothing that walks PR state descends into one.
`~/.purview/coding/` holds the coding worktrees "Open in Claude Code" makes, which are
yours: Purview never cleans them up.

The state directory used to be `~/.reviewer`. On startup — server or CLI — it is moved to
`~/.purview` if the old one exists and the new one does not, taking `config.json` with it and
logging one line. If both exist, `~/.purview` is used and the leftover is reported; nothing is
merged behind your back.

Per repo, beside the numbered PR directories (PR dirs are always digits, so they can never
collide with these):

```
repo.json           # { autoAnalyze, repoPath, analysisAgent, chatAgent }   null = inherit
RUBRIC.local.md     # your own rubric overlay for this repo, optional
CHAT.local.md       # your own chat-instructions overlay for this repo, optional
```

The rest is per PR:

```
meta.json           # { host, owner, repo, number, url, title, createdAt, headRef?, repoPath?,
                    #   prState?, reviewDecision?, archived }
events.jsonl        # append-only event log — the source of truth
state.json          # derived snapshot, refolded from events; safe to delete
comments.json       # local comments (draft -> pushed -> submitted)
review.json         # review body draft + pending review ids + last submission
analysis-job.json   # status of the latest Claude analysis run
chat.json           # review-chat session id + transcript summary + model pin
revisions/<n>/      # one per observed (baseSha, headSha, mergeBase), 1-based
  diff.patch        # merge base..head in GitHub's v3.diff format (local git, else compare)
  files.json        # parsed: files -> hunks with ids, added/removed lines, body text
  migration.json    # how the previous revision's hunks map onto this one (from r2 on)
  team-config.json  # cached read of the repo's committed .purview/ config at this head sha
```

Only `events.jsonl` is authoritative. `state.json` is a fold of it and is rebuilt on demand,
so hand-editing it does nothing; edit nothing here by hand at all — use the CLI.

## Security model

The server is unauthenticated by design — it is yours, on your machine — which makes *who is
allowed to talk to it* the whole of the security model. By default it listens on `127.0.0.1`
only, so nothing on your network can reach it. (The one exception has to be asked for on the
command line and pays for itself with a real secret — see
[Reading from another device](#reading-from-another-device) below.)

That still leaves the browser. Any page you have open can send a cross-origin request to
`http://127.0.0.1:4779`; CORS only decides whether the *response* can be read, so the request
runs either way. Here that would mean a random tab spawning Claude analysis runs on your
account, posting comments, or submitting a review — and `confirm: true` protects nothing
against that, because the attacker writes the body. So every `/api` request is checked twice:

- **Host** must be `localhost`/`127.0.0.1`/`[::1]` on the port we are actually serving. That
  is the DNS-rebinding defense: an attacker who repoints their own domain at 127.0.0.1 still
  sends `Host: their-domain`, which browsers do not let them forge.
- **Origin** must be our own origin for anything that changes state (POST/PATCH/PUT/DELETE).
  A request with no `Origin` at all is allowed — that is `curl` and the CLI, and a browser
  always attaches one to a cross-origin state-changing request. `Sec-Fetch-Site: cross-site`
  or `same-site` is rejected outright. GETs are left to the Host check alone: they mutate
  nothing, and with no CORS headers on the response a foreign page cannot read what came
  back, so blocking them would buy nothing.

There is no CORS middleware at all — same-origin needs none, and emitting none is what keeps
responses unreadable to other pages. The one relaxation is `devOrigins` in `config.json`: the
Vite dev proxy forwards the browser's original `Origin` (`http://localhost:5179`), so that
origin is accepted as a *sender*. It adds no CORS response header — the proxy already makes
everything same-origin as far as the browser is concerned.

### Reading from another device

You can open Purview on an iPad or phone on the same network. It is off unless you ask for it,
on the command that starts the server:

```bash
pnpm start --lan     # from a checkout
purview --lan        # the packaged CLI
```

`PURVIEW_LAN=1` is the same switch for a non-interactive start. There is no setting for it:
the flag decides what the server binds to, so it belongs to the run, not to a file that could
turn it on behind your back.

With the flag, the server binds `0.0.0.0` and the startup log prints the LAN URL, a QR code
for it, and the warning below. **Settings → Network access** shows the same QR — scan it with
the other device's camera. The URL carries a token (`crypto.randomBytes(24)`, stored in
`config.json`, which is then mode `0600`, and reused across restarts so a device only scans
once); opening it stores that token in a cookie and redirects to the plain URL, so the secret
does not sit in history or a bookmark. A cookie, not a header, because `EventSource` and
`<script>` loads cannot set headers. **Regenerate token** mints a new one immediately — every
device that scanned an older code has to scan again.

Loopback stays exempt from the token, so nothing about using Purview on the machine itself
changes. `/api/lan` and the regenerate endpoint are served to loopback alone, so a LAN client
can never read the token back out.

The honest caveat: **only use `--lan` on a network you trust.** Once the server is on
`0.0.0.0`, that token is the only thing between everyone on the network and a Purview that
can spend your Claude credits and post to GitHub as you.

## The review-unit and attention model

A **hunk** is identified by its content, not its position:
`sha256(path + addedLines + removedLines)`, truncated. That single decision is what makes the
rest work — when a PR is force-pushed, an untouched hunk keeps its id and keeps everything you
knew about it. A **review unit** is a set of hunks that form one logical change, possibly
spanning several files, carrying a `kind` (core-logic, connective-tissue, refactor, data, wiring,
ripple, tests, docs), an `attention` level (must-read, skim, skip) with a one-line justification, and
any risk flags (auth, migration, concurrency, money, external-call, security) that push
attention upward. You read the PR unit by unit in the suggested order rather than file by
file, which is what the diff pane is organized around.

On **refresh**, the new diff is read with git from the PR's configured clone (or its managed
checkout), fetching the PR head there if needed, else from GitHub's compare endpoint, and
old hunks are matched onto new ones:
identical ids carry all state; otherwise the best fuzzy match within the same file (Jaccard
over added+removed lines, threshold 0.6 — small hunks also get a word-token Jaccard blended
in, so a single edited line still matches) carries state and is marked `fuzzy`; renames are
followed so state survives a moved file; unmatched old hunks are archived and pruned out of
their units; unmatched new hunks arrive `new` and unassigned, waiting for the skill. A hunk
you had already viewed stays viewed but gains `changedSinceViewed`, which surfaces in the UI
as a badge plus a word-level **diff-of-diffs** — the difference between the hunk as you read
it and the hunk as it is now, baselined on the revision you actually viewed rather than on
the previous one. A file counts as viewed only when all of its hunks in the current revision
are; that rollup is what `sync` pushes to GitHub as `markFileAsViewed`. Local state is always
the source of truth — remote state is read only to report drift, never to overwrite you.

## Finishing a review

Comments you draft on a line — or on a whole file, which GitHub supports as its own kind of
review comment — stay on your disk until you sync. Syncing puts them into your
**pending review** on GitHub — private, visible to nobody else, and still revocable — so a
comment is in one of three states: `draft`, `pushed`, `submitted`.

GitHub only allows one pending review per person per PR, so every sync reconciles first: it
looks your pending review up, creates one if there is none, and otherwise *appends* to the
existing one instead of trying (and failing) to create a second. That reconciliation is why
syncing twice is safe. File-level comments always travel over GitHub's GraphQL
`addPullRequestReviewThread` (the REST create-review payload has no way to express one), so a
mixed batch creates the review with your line comments and then appends the file-level ones.

**Finish review** in the top bar opens the panel that ends the round. It shows the review body,
every comment that will go out with it, and a readiness summary — how many must-read units you
still have not read — right next to the three verdicts: **Approve**, **Request changes**,
**Comment**. Choosing one does not post: it arms a confirmation step that restates what is
about to happen, because submitting is public and cannot be undone. The server enforces the
same thing, refusing any submit that does not carry `confirm: true`.

Submitting pushes anything still in `draft` first, so your comments and your verdict land as a
single review rather than a verdict plus loose threads. On success the panel links to the
review on GitHub and a `review-submitted` event goes into the log. If you change your mind
before submitting, **discard pending review** deletes it on GitHub and returns its comments to
local drafts — nothing you wrote is lost.

Known failures are reported specifically rather than as a raw `gh` error: approving your own
PR, a stale `commit_id` after a force-push (refresh and retry), a comment anchored to a line
that has left the diff, and a pending review deleted from under you (recovered automatically,
once).

## Settings

The gear in the header (both on the PR list and inside a PR) opens `/settings`, where the
appearance lives, plus an **Agents** section with the machine-wide analysis and chat agent
defaults (those two are stored on the server, not in the browser). Every control applies
immediately — there is no save button — and the appearance half is stored in this browser
under the single `reviewer.settings` localStorage key, so preferences survive
reloads and stay in sync across open tabs. **Reset to defaults** puts everything back. The two
older standalone preferences (diff layout and line wrapping) were folded into the same store
and are migrated on first load, so nothing you had chosen is lost.

**Typography.** Pick the family used for the diff and every other code surface, its size
(11–16px), and the tab width (2/4/8, default 8). A checkbox extends the same family to the UI
chrome. Whatever you pick is always followed by a sensible fallback chain, so a misspelled
family degrades to the built-in monospace stack instead of to Times.

**Choosing an installed font.** *Choose from installed fonts…* uses the Local Font Access API
(`window.queryLocalFonts()`), which exists only in Chromium 103+ over a secure context —
localhost counts — requires a click, and asks for permission the first time; you must confirm
that browser prompt yourself. When it succeeds you get a filterable list of your font families,
each name rendered in its own font. When the API is missing, the permission is denied, or the
list comes back empty, the page says so inline and you still have (a) a curated list of common
monospace families and (b) a free-text box that accepts any family installed on your machine
by name.

**Themes.** A theme is a single palette that drives *both* shiki's syntax colors and the app's
own CSS custom properties — backgrounds, borders, diff add/remove tints, chips — which are
derived from that palette with contrast floors, so nothing goes unreadable on a light or
low-contrast theme. Shipped: the app's own dark and light look plus **Follow system** (the
default, which keeps the old `prefers-color-scheme` behavior), a set of bundled editor themes
(GitHub Dark/Light, One Dark Pro, Dracula, Nord, Tokyo Night, Catppuccin Mocha, Solarized
Dark/Light, Monokai), and the five Monokai Pro variants.

**Monokai Pro caveat.** The official Monokai Pro theme files are a commercial product, so they
are neither vendored nor downloaded here. The Classic / Octagon / Machine / Ristretto /
Spectrum entries are hand-authored TextMate themes built from each variant's widely published
palette values, and are labelled *community palette* in the picker — approximations, not the
real thing. Shiki's bundled `monokai` (the original, freely licensed) is offered separately.
