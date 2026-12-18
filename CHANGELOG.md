# Changelog

Each heading is a version: the day, then a counter within the day. The newest
heading is the version Purview reports, and the entries above the last one you
saw are what "What's new" shows after an update. Written for the reader of the
app, not for git: say what changed in the review, not which file moved.

## 2026.12.18.1

- **Findings in the Overview.** The Overview's Findings section lists every warning by kind (possible bug, contract break, untested), with Copy all for an agent and Comment on each. Each warning is marked once in the diff, where the problem is, and `.` / `,` step through those marks.
- **Architecture deviations.** Where the repo documents its architecture, the Findings section lists the rules a PR may break, and the decisions worth adding to the docs. Repo settings → Architecture docs names which docs the analysis reads.

## 2026.12.16.2

- **Clean up archived PRs.** Clean up archived PRs… in the home page's ⋯ menu removes every PR archived longer ago than a week, a month, 3 months or 6 months, after showing how many will go. `purview pr cleanup` and `POST /api/prs/cleanup` do the same.
- **Fix:** an analysis on Codex no longer sits for 30 minutes and ends in "Codex timed out" when the model stops answering. After 6 quiet minutes it starts again once, and the banner says so.

## 2026.12.16.1

- **The same Purview in the app, the terminal and the API.** Whatever you do in the app, from adding a PR to submitting the review, a `purview` command and an `/api` route do too, while Purview runs. `purview help` lists the commands.
- **Line history on hover.** With View options → Line history on hover (or B), hovering a diff line shows who last changed it, when and in which commit. It reads the repo's local checkout.
- **Removing PRs from Purview.** Remove from Purview… in a PR's ⋯ menu, the trash button on an archived row and Remove in the selection bar delete everything Purview keeps for those PRs; Archive instead keeps it all.
- **Editing a unit's title and description.** The pencil at the bottom right of an open unit's brief rewrites its title and description.
- **Skill install in Settings.** Settings → Coding agents installs or updates the Purview skill for Claude Code, Codex or ~/.agents, and each agent's drafts now carry its own name.
- **Pickup status on notes for agents.** A note's card says when no agent has picked it up yet, or that you edited it since one did.

## 2026.12.15.1

- **Agent and model in the run stats.** The run stats in a PR's ⋯ menu show which agent ran the analysis and the model by name, such as "Sonnet 5.5 · medium".
- **Fix:** the bar over a line selection keeps "comment" and "cite in chat" on one line when the file name is long.
- **Fix:** the analysis card says "Codex is reading the diff" when Codex runs the analysis, instead of always naming Claude.

## 2026.12.14.3

- **Fix:** Codex installed with npm works without setting PURVIEW_CODEX_BIN.
- **Fix:** a Codex analysis's stats show how long it took and how many turns it ran, instead of 0.0 min.

## 2026.12.14.2

- **Codex as an agent.** Settings → Models offers Codex (experimental) beside Claude Code for analyses and the chat. It needs native Codex, logged in once for Purview.
- **Agent picker in the chat.** The picker beside the model in the chat's toolbar switches the next message between Claude Code and Codex, keeping the conversation.
- **Models from your agent.** The model pickers list the models your Claude Code and Codex offer, and Effort shows only the levels the chosen model takes, xhigh and max included.
- **Smaller analysis runs.** An analysis reads the diff in a few large steps instead of many small ones, so it finishes sooner and uses fewer tokens.
- **Claude Code (Legacy) removed.** Repos and chats set to it now run on Claude Code with the same model and effort; there is nothing to change.
- **Fix:** a chat reply keeps the name of the agent that wrote it after you switch the chat to another one.

## 2026.12.14.1

- **Notes to Amp threads.** On your own PRs that name an Amp thread, the Amp chip in the top bar sends your notes for agents there as you save them. Turn it on per PR from the chip, or for every PR in Settings → Amp.
- **Tags from your coding agent.** Ask your agent to tag or group PRs, and the Purview skill sets the tags you see on the list.
- **GitHub drafts for your coding agent.** Settings → Coding agents → "Also send GitHub drafts" hands agents your GitHub review drafts with your notes, each labelled.
- **Notes without instructions.** What your agent receives says what each comment is and no longer tells it to change the code. Say what you want done in your agent's own instructions.
- **Fix:** comments you already submitted or pushed no longer sit on the wrong lines after new commits land on the PR.
- **Fix:** files renamed without line changes, and binary files, no longer go missing from the Guide. They show in their unit's diff and file list, or under Not in any unit until the next analysis places them.

## 2026.11.23.1

- **Findings on a diff line.** Hover a warning mark in the gutter to read it; click to keep it open.
- **Citing a finding in the chat.** A finding's quote button adds it to your next message.
- **Places under a finding.** Each warning lists the files and lines it cites; "+N places" shows the rest.
- **Fix:** a warning mark in a unit's diff always has its finding in that unit's list, even when another unit wrote it.
- **Fix:** a long file name under a finding no longer runs past the sidebar.
- **Fix:** copy-for-agent buttons no longer push the row around when clicked.

## 2026.11.19.1

- **Copy a finding for an agent.** Hover a warning in a unit's findings and click the bot icon to copy it as a task.
- **Deleting PRs from an agent.** Ask an agent with the Purview skill to delete a PR; Purview drops all it keeps for it.

## 2026.11.18.1

- **File kinds in the diff.** File headers glow in their kind's color, and an icon beside the status badge names the kind.
- **Folding PR blocks.** Click a block's heading on the home list to fold it.
- **Shared generated-file patterns.** Put `generated.include` and `generated.exclude` in `.purview/config.json`; your repo settings win.

## 2026.11.13.2

- **Archive and go home.** The archive button in a PR's top bar, or `e`, archives it and takes you to the home list.
- **Fix:** after you submit a review with ⌘↵, shortcuts work again; Enter answers the "submit to GitHub?" confirm.

## 2026.11.13.1

- **Review progress by kind.** "by attention" next to the sidebar's "Review progress" switches the bar to implementation, tests, docs and generated.
- **Fix:** `d` and `w` keep the line you were reading in place instead of jumping to the top.
- **Fix:** an outdated comment clicked in the Comments panel opens its file with the comment shown.
- **Fix:** side by side without wrapping, a sideways scroll moves every line, not only the long ones.
- **Fix:** a PR that can't be shown says why and offers to try again or add it, instead of a blank "not_found".
- **Fix:** a PR whose diff failed to load when added no longer stays stuck; opening it fetches the diff.

## 2026.11.12.1

- **Unit diagrams.** A unit whose logic is easier to see than read shows a small diagram under its brief; click it to open it.
- **Renaming a tag.** The pencil on a tag's heading in the home list renames it on every PR. A name already in use merges the two.
- **Fix:** side by side without wrapping, a sideways scroll moves the diff from anywhere in it, not only over the long lines.
- **Fix:** an agent watching your notes hears when you edit, delete or move to GitHub a note it already picked up.

## 2026.11.10.1

- **Selecting several PRs on the home.** Click the box at a row's left edge, then other rows, to tag or archive them together from the bar at the bottom. Shift-click picks a run.
- **Import button on each repo.** The inbox icon in a repo's header lists recent PRs to import, and searches again as you change the filters.

## 2026.11.9.1

- **Hunk links in the chat.** A hunk id in a reply shows as file:line; click it to open the hunk.
- **Link icons.** Links in chat replies and briefs show whether they open a unit, a file or a hunk.
- **Commit in feedback for agents.** Copied feedback and agent notes name the commit next to the revision.

## 2026.11.6.4

- **Changed hunks to read again.** A viewed hunk that a new revision changed shows a striped header and an amber checkbox.
- **"None" in Behavior changes.** The overview says so when a PR changes no behavior, as in a refactor.

## 2026.11.6.3

- **Behavior changes.** The overview shows a before and after table of what the PR changes in the running system; click a row to open the unit that makes it. Analyses write it from the next run on.
- **Skip in progress counts.** The home card, the Review panel and the progress bar leave skip units and skipped hunks out of their totals, so "all read" means must read and skim are done.

## 2026.11.6.2

- **Reading progress bar.** The top of the sidebar shows how much of must read, skim and skip you have read; click a part to open its next unread unit. Keyboard shortcuts moved from the sidebar footer to the ⋯ menu and `?`.
- **Attention in accent shades.** Must read, skim and skip are shades of your theme's accent instead of red and amber, which now mean only risks and warnings.

## 2026.11.6.1

- **Unsaved comments.** Opening another line or pressing Escape keeps a half-written comment; a pencil on its line or the drawer's Unsaved group reopens it. The × in the box discards it.
- **Working offline.** Without a connection Purview keeps saving notes, drafts and viewed marks, and a notice at the bottom says GitHub can't be reached until it answers again.
- **Fix:** adding several stacked PRs at once on a tagged PR no longer leaves all but the lowest one untagged.

## 2026.11.5.2

- **Revision timeline.** The rev menu lists every revision with its head, age and summary; click one to light up what it changed. A push that changes no line moves the current revision instead of adding one.
- **CI checks by state.** The CI popover shows each check's state as a colored icon, failures first.

## 2026.11.5.1

- **Line counts without generated files.** Click the PR header's size to count implementation, all but generated, or all lines. Settings → Diff defaults → Line counts leaves generated files out everywhere.
- **Review shortcuts.** In the Review panel, Ctrl+1, 2 and 3 pick the verdict and Cmd+Enter submits.
- **Search that stays where you are.** Find goes through matches in the sidebar's order, starting from what you are reading, and a folded hunk shows how many it holds.
- **Archive from the diff.** A comment in the code has the archive icon beside edit and delete.

## 2026.11.4.4

- **Zoom in diagrams.** In an enlarged diagram, pinch or Cmd+scroll to zoom, drag to move, and use −, +, 100% and fit in its header. The keys +, −, 1 and 0 do the same.
- **Fix:** after a CI re-run, the checks no longer list the earlier failed or cancelled attempts beside the new ones, or call the PR failing.
- **Fix:** the "go to" on a moved block no longer runs into the file name.

## 2026.11.4.3

- **Fix:** on the home, a stack with branches no longer shows a rule between two PRs of the same stack.

## 2026.11.4.2

- **Browser find over the panels.** Over the comments, chat, review or overview, Cmd+F opens the browser's find. In the diff's find bar, press Cmd+F again for it.
- **Stack tags for new PRs.** A PR you add or that watching brings in takes the tag of the tracked PR it is stacked on.
- **Fix:** on the home, the tag and archive buttons no longer cover "new commits" or the review state when you hover a PR with a long title.

## 2026.11.4.1

- **Home search and rows.** Type in the field at the top of the home to filter PRs, or paste a PR URL and press Enter to add it. Each PR's state sits at the right of its title line, the lines icon shows one line per PR, and a tag's band folds its PRs.
- **What changed since you viewed a hunk.** Click "changed since viewed (rN)" on a hunk to mark on the code what every revision after rN changed, in Units or Files.
- **Archived comments.** The archive icon on a comment sets it aside in a folded Archived section of the Comments panel; "copy all for agent" can copy & archive instead of copy & delete.
- **Unit brief over the code.** With the sidebar folded (B), the card above the diff shows the unit's summary and findings.
- **Diagrams in your theme.** Mermaid diagrams take the app theme's colors; click anywhere on one to open it larger.
- **Overview options.** The ± button in Where it lands' header shows the lines added and removed, each counted once, and "show at the top" in the Description puts it first.
- **Fix:** submitting a review shows each step in the Review panel and the top bar, and the comments no longer change under you until it is done.
- **Fix:** after a new revision, heart marks, risk marks and warnings stay on their lines, and the summary and untouched units drop text it made untrue.
- **Fix:** a file link in the chat keeps you in Units, the code font box in Settings keeps your spaces, and a failed Refresh says the server did not answer.

## 2026.11.3.1

- **Warning marks in the diff gutter.** A warning icon sits beside the line number each analysis warning cites; hover it to read the warning.
- **Import changes skipped on their own.** A hunk that only changes imports in Go, TS/JS or Python shows as skippable, labelled "only imports", once an analysis is saved.
- **Unit link on lines changed elsewhere.** A "Lines N–M changed" row between hunks names the unit those lines belong to; click it to read them there.
- **Warnings only in unit findings.** A unit's findings list shows what the analysis found wrong; green "verified" checks no longer appear, on old analyses too.
- **Fix:** The find bar (⌘F) no longer runs under the Review panel when the diff pane is narrow; its controls wrap onto a second line.
- **Fix:** Analyze from scratch no longer comes back with the same units, skips and labels as the analysis it replaced.
- **Fix:** An analysis no longer finishes with nothing saved when its first save leaves out a few hunks.
- **Fix:** An analysis that ends without saving shows as failed in the banner, not as done.

## 2026.11.2.3

- **Request reviewers on your PRs.** The reviewer avatars in the PR header, or Reviewers in the Review panel, ask someone, ask again or stop asking.
- **Mentions in the message.** Picking from the `@` list writes `@unit 3`, `@ledger.ts` or `@Charge key` into your text, a link once sent.
- **Analysis state in the sidebar.** Starting, following, cancelling or retrying an analysis happens at the top of the sidebar, not in a banner over the code.
- **Toasts for results.** Refresh, sync, import and share results show at the bottom of the page and fade. Errors stay until closed.
- **Archive returns home.** Archiving from a PR's ⋯ menu takes you to the home page.
- **Fix:** your own PRs no longer open with comments going to GitHub, and the audience switch no longer flips back after a moment.
- **Fix:** the analysis progress line names the units being patched instead of showing "[object Object]".
- **Fix:** restarting Purview mid-analysis no longer leaves new hunks outside any unit.

## 2026.11.2.2

- **Mentions in the chat box.** Type `@` in the chat box to attach a unit, a file or a concept to your message. ↑/↓ choose, ↵ or Tab picks, Esc closes the list.
- **Line of counts in the unit brief.** An open unit shows its heart, files, findings, skippable hunks and revisions as one line of counts; click one to open its list. Moving the unit to another group is in the ⋯ at the end of that line.
- **Revision highlight in the history count.** While the diff highlights a revision's changes, the open unit's ⟲ count names the revision and its lines, with × to clear.

## 2026.11.2.1

- **Files behind each type.** In the Overview's Size section, click Implementation, Tests, Documentation or Generated to list its files and open one.
- **Fix:** an open comment thread no longer runs past the diff's right edge when long lines are not wrapped.
- **Fix:** a long file name in a unit's file list no longer runs over its line counts.

## 2026.10.30.8

- **Overview tab.** The sidebar's first tab, or `s`, shows the summary, concepts, a file tree with the analysis's notes, the must-read units, description and reviews, with a jump bar or a margin list. A PR with nothing read opens there, and links keep the view and file. (thanks Canta 🐑)
- **Line counts by type.** The PR header counts implementation lines; hover for tests, docs and generated, click to count all. The Overview's Size section and each unit show the same split.
- **Inline comments from Reviews.** In the Overview's Reviews section, a review's inline comment count takes you to each comment in the diff.
- **Full hunk headers.** A hunk's header shows its `@@` range and the whole signature again, instead of only a line number and a name.
- **Skill refresh on update.** Starting Purview updates the coding-agent skill it installed in ~/.claude, ~/.codex or ~/.agents when it is out of date.
- **The PR author's threads open.** In the diff, a thread the PR's author started shows open, since it explains the change; others wait behind their gutter marker.
- **Fix:** after a new revision, lines shown with "expand" above a hunk no longer jump to different line numbers than the hunk's own.
- **Fix:** saving a comment while the diff search box still holds text no longer scrolls back to the search match.
- **Fix:** adding or refreshing a PR that touches more than 300 files no longer fails with "the diff exceeded the maximum number of files".

## 2026.10.30.7

- **One comment editor.** Editing a comment uses the same box and tools as writing one: `Aa`, emoji, attach, suggest change and preview.
- **Verdict color on Submit.** In the Review panel, the Submit button takes the color of the verdict you picked.

## 2026.10.30.6

- **Unit brief in the sidebar.** The open unit unfolds in the sidebar with its summary, why, heart, findings and changelog, so the code starts higher. Click its row again to fold it. (thanks Canta 🐑)
- **Two-line unit rows.** Each row has its title and a box that marks the whole unit viewed, then its chips, lines changed and a progress ring. A must-read row shows a risk only when it sets that unit apart. (thanks Canta 🐑)
- **Cite and move from the brief.** "cite in chat" and "move to" in the brief replace each row's ⋯ menu; a unit's kind can no longer be changed. (thanks Canta 🐑)

## 2026.10.30.5

- **Comment box layout.** The placeholder names the line and who it's for, the audience switch sits by save, `Aa` opens the formatting, and copy and ask chat are icons. (thanks Canta 🐑)
- **Comments panel.** Cards show who they're for with a colored frame and icon, actions appear on hover, AI reviewers get an outlined "bot" label, and the header is one line. (thanks Canta 🐑)
- **Workspace look.** Settings → Spacing sets the PR's panes flat, edge to edge, and side panes show their scrollbar only on hover. (thanks Canta 🐑)
- **Fix:** flipping the comment audience twice in a row no longer saves a note for the agent as a GitHub draft.

## 2026.10.30.4

- **View options.** The sliders button in the top bar holds the diff layout, line wrapping, skippable folding, read units and GitHub thread filters. (thanks Canta 🐑)
- **End of a unit.** Past the last hunk, a button marks the unit viewed, opens the next unread unit or finishes the review. (thanks Canta 🐑)
- **Unit brief.** The "N files" line opens the unit's files, the heart is one row of file names to jump to, and a finding's places show as file and lines. (thanks Canta 🐑)
- **File status letters.** A, M, D or R beside a file's name says what the PR did to it, in diff headers, the Files view and a unit's file list.
- **Resizable sidebar.** Drag the sidebar's right edge to resize it; double-click restores the default width. (thanks Canta 🐑)
- **Shortcuts window.** `?`, the ⋯ menu or "keyboard shortcuts" in the sidebar opens the shortcuts in a centered window. (thanks Canta 🐑)
- **PR name in the top bar.** `owner/repo#number` sits beside the title, the branch icon shows base and head with copy buttons, and the rev menu needs two revisions. (thanks Canta 🐑)
- **New commits on Refresh.** When the PR moved on GitHub, the Refresh button reads "new commits", with the reason on hover. It replaces the bar under the top bar. (thanks Canta 🐑)
- **Top bar moves.** Sync, full screen and analysis stats are in the ⋯ menu, the audience is on `a` and in the comment box, updates show at home, and a dot marks a busy chat. (thanks Canta 🐑)

## 2026.10.30.3

- **Hunk and file headers.** A hunk's header shows its first line and function, a file's leads with its name, and both offer "comment" and "cite in chat" on hover. (thanks Canta 🐑)
- **Folded hunks.** Click a focused hunk's header to fold it; it keeps its heart and risks on the header, and context rows appear only next to open hunks. (thanks Canta 🐑)
- **File notes in the Files view.** The analysis's note on a file, or on its folder, sits under the file's header and on its row's tooltip. (thanks Canta 🐑)
- **Plain new files.** A file the PR adds whole reads on the plain background, its gutter still green, so a heart or a risk in it stands out. (thanks Canta 🐑)
- **Fix:** an outdated or whole-file thread clicked in the comments panel now opens at the top of its file, even resolved, instead of folded to one line. (thanks Canta 🐑)
- **Fix:** the diff no longer scrolls past its last hunk, read hunks no longer flash open between files, and hunk labels show code as code, not backticks. (thanks Canta 🐑)

## 2026.10.30.2

- **Floating chat.** The button at the top of the chat pops it into a window you drag, resize or minimize. `c` still shows and hides it, and its ⋯ menu holds clear conversation and repo checkout. (thanks Canta 🐑)
- **One submit button.** In the Review panel, pick Comment, Approve or Request changes, then press Submit. It asks to confirm only while must-read units are unread. (thanks Canta 🐑)
- **One-line refresh result.** After a refresh, a line under the top bar says what the revision brought, then the analysis's summary of it. "by file" lists the rest. (thanks Canta 🐑)
- **Graphite themes.** Graphite Dark and Light, on neutral grays, in Settings → Appearance. (thanks Canta 🐑)
- **Progress ring on home rows.** A PR's row shows how far you've read as a ring with its count. (thanks Canta 🐑)
- **Fix:** a reviewer in the Review panel reads on one line, with the stale-commit note and inline comments under it, instead of breaking mid-phrase. (thanks Canta 🐑)

## 2026.10.30.1

- **Opus by default.** Analyses and the chat run on Opus unless a model is picked; choose Sonnet in Settings → Agents for cheaper runs.
- **Analysis language setting.** Settings → Agents picks the language new analyses write in. It starts on Always English; a language in the repo's rubric still wins, and a refresh keeps the PR's own. (thanks Canta 🐑)
- **Plain-language analysis.** The PR summary says why it exists and what to judge, unit summaries open with what changes, and each thing keeps one name. Analyze from scratch to get it. (thanks Canta 🐑)
- **Concepts.** `s` lists the terms the PR leans on, and hovering a dotted word in the guide, the diff or the chat says what it means. Analyze from scratch to get them. (thanks Canta 🐑)
- **Moved blocks.** Blocks start open and their band names the other end, where "go to" lands. Settings → Diff defaults → Moved blocks starts them folded.
- **Fix:** a Mermaid diagram that fails to render no longer shows an error outside the page layout; its source shows as a code block instead.

## 2026.10.28.1

- **Import picker.** "import PRs…" in a repo's ⋯ menu finds review requests and your own PRs, then lets you tick which ones to import. Ticking an archived PR brings it back.
- **Draft comments from Claude Code.** With the purview skill, Claude Code can leave, edit or move drafts on a PR for you to send from Purview.
- **Archived PRs return on a new request.** With "watch for review requests" on, a PR you archived comes back when your review is asked for again.
- **Claude Code on Purview's tools (new harness).** Analyses and the chat now run Claude Code with Purview's own review tools instead of a shell. It needs Claude Code 2.1.305 or newer; pick Claude Code (Legacy) in Settings → Agents to keep the old way.
- **Open in Claude Code.** The chat's terminal button now opens Claude Code in a PR worktree where it can edit code and run tests. On your own PR it works on the PR's branch, and Purview never resets or deletes the worktree.
- **Agents edit any draft.** Claude Code and the chat can edit, move or delete your drafts too; the drafts panel marks their changes with an undo.
- **Archive reviewed PRs.** The archive button under a repo's list also clears open PRs you already reviewed that nobody asked you to review again.
- **Moved-code rows.** A moved block shows in a faded red or green, the side it left or arrived on, with a → or ← in place of +/- on each line. Violet now means only an agent note.
- **Fix:** the chat no longer jumps back to the bottom while you read a little higher up during a reply.
- **Fix:** an expanded moved block no longer looks like an ordinary change; its lines keep the band's coloured edge and the arrow markers.
- **Fix:** a moved line no longer shows a word-level highlight against an unrelated line next to it.
- **Fix:** the chat's terminal command popover no longer opens below the bottom of the window.

## 2026.10.23.4

- **Fix:** a Mermaid diagram in the chat no longer stays as raw code until you reload the page.

## 2026.10.23.3

- **Comments follow the code.** A comment keeps pointing at the same lines after a new revision, pushed or not; one whose line is gone shows an "outdated" chip with where it was written.
- **Open in editor.** The code button in the PR header opens Purview's own copy of the PR, at its head commit, in your editor. Its menu lists the editors found on this machine and takes a custom command.
- **Watch your own PRs.** Repo settings → Watch has a second switch that imports and analyzes the PRs you open, drafts included, every 5 minutes, independent of the review-request switch.
- **Fix:** opening a PR no longer freezes the server for other requests.
- **Fix:** adding, refreshing and syncing a PR no longer freeze the server for other requests.
- **Fix:** a PR no longer loads its diff twice when opened.
- **Fix:** saving a comment no longer scrolls the diff away from where you were reading; the keyboard stays on the diff.

## 2026.10.23.2

- **Archived list, newest first.** A repo's archived PRs open with the ten most recently added on top, and "show 10 more" walks back.
- **Fix:** the dock button in the PR header opens the chat, the first tab, instead of comments the first time.

## 2026.10.23.1

- **Tags on PRs.** Hover a row on the home page and click the tag icon, or use the PR header's ⋯ menu, to give a PR one tag; each block of the home page groups its PRs by tag, in the tag's colour. A PR in a stack tags the whole stack unless you untick "Whole stack".
- **Stacked PRs in the list.** A PR stacked on another PR in the same block hangs under it as a tree on the home page.
- **Threads, CI and blame in the chat.** Ask the chat which threads are open or yours, what reviewers said, whether checks pass, or who last touched a line. It can draft a reply to a thread.
- **Risks on the lines they concern.** The diff marks the lines a risk is about with a bar, its flag and one sentence of what is at stake. Re-analyze to get them.
- **The chat can mark hunks viewed.** Ask it to tick moved or mechanical code and it marks those hunks, in both Claude harnesses, and says which.
- **Two more unit kinds.** A unit can be "refactor" (restructured, nothing changed) or "data" (schema, seeds, generated files); re-analyze to get them.
- **Fable in the model list.** The analysis and chat model pickers offer Fable, Opus, Sonnet and Haiku for both Claude harnesses.
- **Search switches.** The find bar shows both sides of each choice, "this unit | whole diff" and "changed | all lines", with the active one lit. All lines is the default.
- **Fix:** "Publish now" shows "publishing…" on the card while GitHub takes it, then the comments panel scrolls to the card under Submitted and flashes it.
- **Fix:** code in a bold lead-in, such as **`file.go`**, renders as code and links to the diff instead of showing the backticks.

## 2026.10.22.1

- **Thread actions in the comments panel.** Hover a GitHub thread to copy it with the code it points at, reply to it, or resolve it.
- **Reactions on GitHub comments.** Each comment in the diff shows its reactions; click one to add or remove yours, or pick from the eight GitHub emoji.
- **Review text in the finish-review panel.** Each reviewer's verdict shows what they wrote, and "N inline comments" jumps to each of their comments in the diff.
- **Emoji picker in the comment box.** The smiley button in the formatting row searches by name or meaning; Enter inserts the first match.
- **Dates in the rev menu.** Each revision shows when it was fetched, and the menu is wider.
- **Copy the PR number.** A copy icon sits next to the number in the header, like the one on the branch.
- **"Changed" means the highlighted revisions.** The chip on a unit appears when a revision lit up in the rev menu touched it, and no longer when the unit changed since you viewed it.
- **Fix:** tool calls in the chat and the analysis banner say what the agent is doing, such as "Reading the diff", with the file or pattern on a line below.
- **Fix:** a whole-file or outdated thread clicked in the comments panel opens in its review unit instead of switching to the Files tab.
- **Fix:** the floating comment box no longer clips its formatting controls on the right.

## 2026.10.21.2

- **Findings link to their evidence.** Each place a finding cites that the diff shows opens there with a click; the fold under a unit's summary is now called Findings.

## 2026.10.21.1

- **Reviewers on your PRs.** The row and the PR header show who was asked to review one of your PRs and what they said; bots are left out, and a PR with no reviewer says so.
- **Update from the list.** A PR with new commits on GitHub carries an "update" button on its row; click it to refresh without opening it.

## 2026.10.20.4

- **Fix:** a PR renamed on GitHub now carries its new title everywhere: the report, the CLI list and what your coding agent reads, not only the header.

## 2026.10.20.3

- **Your notes reach the agent.** Notes for the agent can be picked up by the coding agent that wrote the PR: `purview notes <pr> --wait` returns them as you write them, and each note shows when it was picked up.
- **CI status on every PR.** The list and the PR header show whether the checks pass, fail or are still running; click the header chip for each check and its run.
- **The coding-agent skill knows when it is stale.** Installed copies carry a revision; the skill tells you to reinstall when it changed, and `purview skill install` says whether it updated anything.

## 2026.10.20.2

- **Fix:** adding a PR through the coding-agent skill now starts its analysis, like adding it in the app. Say "without analysis" to just track it.

## 2026.10.20.1

- **Purview from your coding agent.** A bundled skill lets Claude Code, Codex or any agent track, list, refresh, archive and re-analyze PRs in Purview and read what the analysis found, never your review. Settings has a prompt to paste into the agent, and `purview skill install` does it for the common ones.

## 2026.10.19.3

- **Skippable hunks, out of the way.** Small hunks like imports and renamed call sites now get marked skippable; opening a unit and `v` skip past them, and `Z` folds them all shut.
- **Pictures in the description and comments.** Images hosted on GitHub now show in the PR description, the reviews and other people's comments, fetched through Purview with your own access.
- **What each revision changed.** A refresh writes one line per revision, shown in the rev menu and on the "since review" chip. Moved code is tidier: one colour, one band per block, a jump to the other end.
- **The app tells you what it is doing.** Chat stop, review submit and the summary save show their state, and a refused action says what failed instead of snapping back silently.

## 2026.10.19.2

- **Finer notes from the analysis.** Hunk headers carry a few words on what each hunk is, and a heart can mark more than one place in a hunk.

## 2026.10.19.1

- **Skippable hunks.** The analysis marks the hunks you need not read, such as import changes, re-exports and renamed call sites inside a unit that matters. They show muted with a short label, count toward nothing, and Space passes over them. Hover to read one at full strength.
- **A heart can be a few lines.** When the logic is a small part of a large hunk, the bar marks just those lines, the why sits right above them, and the brief names the range.
- **Files in reading order.** Inside a unit, the analysis can say which files to read first; otherwise the files that hold the heart come first, then diff order.
- **Progress at a glance on the home page.** Every PR row shows its progress bar, empty until you start, with the viewed count under it; the unit count sits beside it and the diff size moved into the row's details.

## 2026.10.16.6

- **A comment opens where it sits.** Click a comment or thread in the dock and the diff lands on its line, in its unit or its file depending on the tab, with the hunk unfolded and the comment open.
- **Shift+Space goes back.** `space` moves to the next hunk still to read; `shift+space` moves to the previous one, so an overshoot is one key back.

## 2026.10.16.5

- **One sort direction on the home page.** Every block lists oldest first: the longest-waiting review request on top, then your PRs and the rest by when they were added.

## 2026.10.16.4

- **Units link to each other.** A unit's summary that names another unit by id shows that unit's number and title as a link; click it to open the unit.
- **One card per sent comment.** A comment you sent no longer shows twice when GitHub reports it as a one-line range.
- **Updates show on a normal reload.** A new build appears on the next reload; no hard reload needed.

## 2026.10.16.3

- **Every theme reads.** Faint text, chips, tints and borders are placed against the surfaces they sit on; code comments on changed lines are lifted a step. All 17 themes, checked by a test.
- **Pick up where you left off.** A unit opens on its first hunk still to read, and `v` moves on to the next one.
- **Lists in chat render right.** Numbering continues across blank lines, and nested lists stay nested.

## 2026.10.16.2

- **Every unit has a heart.** The analysis marks the one to three hunks where the logic lives, each with a line on what to look for. They stand out in the diff; `h` / `H` jump between them. Re-analyze to get them on existing PRs.
- **The unit brief leads with the why.** Full-size attention line, then the heart; the checks fold to a counts line.
- **Analyze from scratch** in the PR's ⋯ menu redoes the whole analysis. "Analyze again" only picks up what is new.

## 2026.10.16.1

- **One panel on the right** holds comments, chat and review as tabs. `m` / `c` / `r` open them; one width, one close.
- **Comments know their audience.** Your own PRs default to notes for the agent, others to your GitHub review; the switch flips one PR and is remembered. Fixed: a new comment could lose its audience and line range.
- **Reading the analysis.** Summaries and findings render inline markdown; the revision menu can light up what a revision changed; the strip links to the description and reviews; shortcuts open as a card.
- **Tooltips** are the app's own: fast, in the UI face, with the key shown.

## 2026.10.15.1

- Comments now have an audience. A global switch (in the top bar, the composer and the comments panel, or press `a`) decides whether a new comment is part of your GitHub review or a note for a coding agent. Notes are violet, never reach GitHub, and have their own section in the comments panel with "copy all", "copy & delete" and "send to chat". A draft can be moved between the two at any time.
- "Publish now" on a GitHub draft posts it as a public comment at once, outside any review, after a confirmation. The comments panel also leads straight to "finish review".
- Draft cards lost the dashed outline: a solid card with a colored bar on the left says who the comment is for, and the status word says where it is.
- The comments panel is a floating pane like the chat and finish review. The CLI's `comment add` and `comment edit` take `--for github|agent`, and `comment list` shows it.

## 2026.10.14.4

- Purview tells you when a newer release is on GitHub: a chip with the version on the home page (an icon with a dot inside a PR) that opens the command to run, and in Settings → About the status, a "Check now" button, and a switch to turn the daily check off.

## 2026.10.14.3

- Settings are grouped (Appearance, Review, System; and for a repo: Repo, Review, Sources, Danger) with a section list on the left that scrolls to each section and follows where you are.
- Pressing `s` (or Esc) to close the summary panel now works while the pointer is over it; before, the hover kept it open.

## 2026.10.14.2

- The ⋯ menus on a repo and on a PR are one line per action, with icons; the explanations moved into tooltips. "Archive N merged & closed" now sits by the repo's archived list instead of inside the menu.

## 2026.10.14.1

- The PR header and every home row show GitHub's size stat: files changed, lines added, lines removed.
- Purview now has a version, defined by this changelog, and shows what's new the first time you open it after an update. Settings has an About section with the version and the full log.

## 2026.10.9.1

- The diff is the desk: the sidebar, the unit brief and the side panels rest on it as bordered panes with a small gutter.
- The summary strip opens as a floating panel with Summary, Description and Reviews stacked, and a jump bar that scrolls to each.
- Sidebar tabs and group names in sentence case; "Hide reviewed" is an eye toggle; keys everywhere are drawn as caps, and the shortcuts legend is a keyed table.
- `n` opens a comment on the focused hunk and asks for the line (or a range like `12-18`); `V` marks the whole unit viewed.
- Comments: paste or attach images and videos, Write / Preview, formatting shortcuts and a toolbar, multi-line ranges from the gutter selection, and "Suggest a change" blocks.
- Review threads, previous reviews and the conversation from GitHub show inline and in the summary; a verdict says which revision it covered; bots are filtered.
- Generated files and lockfiles are detected by Purview and kept in one skip unit, never analyzed.
- Chat: a Stop button, Esc to stop, and "send now" on a queued message. The analyzer can read git history for who changed what.
- Settings: extra GitHub logins whose PRs count as yours. Adding an archived PR brings it back.
- Icons are Tabler's. A Playwright suite guards scrolling, folding, the composer and the top bar.
