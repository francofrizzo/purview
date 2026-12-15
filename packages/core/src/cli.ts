#!/usr/bin/env node
import fs from "node:fs";
import { cachedThreads, cachedCi } from "./review-cache.js";
import { Command } from "commander";
import {
  parseKey,
  parsePrUrl,
  parseRepoKey,
  prCheckoutPath,
  keyToString,
  repoKeyToString,
  type PrKey,
} from "./paths.js";
import { discardRevision, initPr, refreshPr, syncPr } from "./service.js";
import { loadState, prExists, listPrs } from "./store.js";
import { migrateStateDirOnStartup } from "./state-dir.js";
import {
  CommandError,
  baseFileOutput,
  changesOutput,
  descriptionOutput,
  discardText,
  historyOutput,
  initText,
  markViewedOutput,
  reportText,
  setAnalysisOutput,
  setRevisionSummaryOutput,
  setShapeOutput,
  setUnitsOutput,
  showOutput,
  triageOutput,
  unitsOutput,
  unknownSelectorsLine,
  unknownUnitsLine,
  refreshText,
} from "./cli-output.js";
import {
  callServer,
  commentLocation,
  commentsUrl,
  formatCommentList,
  newCommentPayload,
  parseAudience,
  resolveBody,
  serverBaseUrl,
  type ServerComment,
} from "./comment-client.js";

// The state dir was renamed `~/.reviewer` -> `~/.purview`; whichever entry
// point runs first does the one-time move. Logged on stderr so `--json` output
// stays machine-readable.
migrateStateDirOnStartup({
  info: (s) => console.error(s),
  warn: (s) => console.error(s),
});

/**
 * This CLI's own real invocation, for the lines that tell the reader how to
 * fetch more (`bodies:`, "… `show <id>` for all"). The server's wrapper
 * script exports its own path as PURVIEW_CLI_SELF, so a run sees the single
 * executable path it was told to use rather than `<node> <cli.js>`.
 */
function selfCliCommand(): string {
  return process.env.PURVIEW_CLI_SELF || `${process.execPath} ${process.argv[1]}`;
}

function readJsonFile(file: string): unknown {
  if (file === "-") return JSON.parse(fs.readFileSync(0, "utf8"));
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Parse a key and refuse to touch a PR that was never initialized.
 * `loadState` happily folds an empty event log into a revision-0 state, so
 * without this a typo'd key would silently create a bogus state directory
 * instead of reporting the mistake.
 */
function requireExistingKey(keyArg: string): PrKey {
  const key = parseKey(keyArg);
  if (!prExists(key)) {
    throw new Error(
      `No local state for ${keyToString(key)}. ` +
        `Run \`reviewer-state init <pr-url>\` first (\`reviewer-state list\` shows tracked PRs).`,
    );
  }
  return key;
}

const program = new Command();
program
  .name("reviewer-state")
  .description("Local PR review state: init, refresh, report, view, sync")
  .version("0.1.0");

program
  .command("init")
  .argument("<pr-url>", "https://github.com/owner/repo/pull/123")
  .description("fetch PR meta + diff via gh and create local state")
  .action((url: string) => {
    const key = parsePrUrl(url);
    process.stdout.write(initText(initPr(key)));
  });

program
  .command("refresh")
  .argument("<key>", "host/owner/repo/number or a PR URL")
  .description("fetch the latest diff and migrate state onto it")
  .action((keyArg: string) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(refreshText(refreshPr(key)));
  });

program
  .command("discard-revision")
  .argument("<key>")
  .argument("<revision>", "the current revision's number, spelled out as a safety check")
  .description(
    "drop the latest revision (e.g. one fetched mid-rebase); the next refresh diffs against the one before it",
  )
  .action((keyArg: string, revArg: string) => {
    const key = requireExistingKey(keyArg);
    const revision = Number(revArg);
    if (!Number.isInteger(revision)) throw new Error(`Invalid revision "${revArg}"`);
    process.stdout.write(discardText(discardRevision(key, revision)));
  });

/*
 * Removing a repo goes through the running server rather than deleting the
 * state dir itself: the server is what knows whether an analysis or a chat
 * reply is in flight for one of its PRs (it refuses then), and what removes
 * the managed checkouts through git so the reader's clones forget them too.
 */
program
  .command("remove-repo")
  .argument("<repo>", "host/owner/repo (or owner/repo for github.com)")
  .option("--yes", "confirm: delete all of Purview's local state for this repo")
  .description(
    "delete all local state for a repo (its PRs, drafts, settings, managed checkouts); nothing on GitHub changes",
  )
  .action(async (repoArg: string, opts: { yes?: boolean }) => {
    const repo = parseRepoKey(repoArg);
    const name = repoKeyToString(repo);
    const url = `${serverBaseUrl()}/api/repos/${encodeURIComponent(name)}`;
    const summary = await callServer<{
      prCount: number;
      draftComments: number;
      pushedComments: number;
    }>("GET", `${url}/removal`);
    const lose =
      `${summary.prCount} PR${summary.prCount === 1 ? "" : "s"}, ` +
      `${summary.draftComments} draft comment${summary.draftComments === 1 ? "" : "s"}` +
      (summary.pushedComments > 0
        ? ` and Purview's copy of ${summary.pushedComments} pushed comment${summary.pushedComments === 1 ? "" : "s"} (they stay in your pending review on GitHub)`
        : "");
    if (!opts.yes) {
      throw new CliExit(
        `This would delete all local state for ${name}: ${lose}. ` +
          `Re-run with --yes to remove it (\`reviewer-state remove-repo ${name} --yes\`).`,
      );
    }
    const res = await callServer<{ removedCheckouts: string[] }>("DELETE", url);
    console.log(`Removed ${name} from Purview: ${lose}.`);
    if (res.removedCheckouts.length > 0) {
      console.log(`Removed ${res.removedCheckouts.length} managed checkout(s).`);
    }
    console.log("Nothing on GitHub was changed.");
  });

program.command("tag")
  .argument("<pr>", "host/owner/repo/number or a PR URL")
  .argument("[name]", "one global tag, up to 24 characters")
  .option("--clear", "remove the tag")
  .option("--stack", "apply to every PR stacked with this one")
  .action(async (pr: string, name: string | undefined, opts: { clear?: boolean; stack?: boolean }) => {
    if ((!opts.clear && name === undefined) || (opts.clear && name !== undefined)) {
      throw new Error("Supply a tag name or --clear");
    }
    const key = requireExistingKey(pr);
    const result = await callServer("POST", `${serverBaseUrl()}/api/prs/${encodeURIComponent(keyToString(key))}/tag`, { tag: opts.clear ? null : name, stack: opts.stack === true });
    console.log(JSON.stringify(result));
  });

program.command("threads").argument("<key>")
  .option("--mine", "threads containing your comments")
  .option("--unresolved", "unresolved threads")
  .description("read cached GitHub threads and reviews without fetching")
  .action((key: string, opts: { mine?: boolean; unresolved?: boolean }) => {
    if (opts.mine && opts.unresolved) throw new Error("Choose --mine or --unresolved");
    console.log(JSON.stringify(cachedThreads(parseKey(key), opts.mine ? "mine" : opts.unresolved ? "unresolved" : "all"), null, 2));
  });
program.command("ci").argument("<key>").description("read cached CI status without fetching")
  .action((key: string) => console.log(JSON.stringify(cachedCi(parseKey(key)), null, 2)));

program
  .command("report")
  .argument("<key>")
  .option("--json", "print state.json instead of the human report")
  .description("print migration report and per-unit progress")
  .action((keyArg: string, opts: { json?: boolean }) => {
    const key = requireExistingKey(keyArg);
    if (opts.json) {
      console.log(JSON.stringify(loadState(key), null, 2));
      return;
    }
    process.stdout.write(reportText(key));
  });

program
  .command("triage")
  .argument("<key>")
  .option("--rev <n>", "revision to render (defaults to the current one)")
  .description("one-turn overview of a revision's files/hunks (path, hunk ids, headers, sizes, hints)")
  .action((keyArg: string, opts: { rev?: string }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(triageOutput(key, { rev: opts.rev, cliCommand: selfCliCommand() }).text);
  });

program
  .command("show")
  .argument("<key>")
  .argument(
    "[selectors...]",
    "hunk id (exact or unique prefix >=6 chars), file path, glob, or unit:<unitId> (that unit's hunks)",
  )
  .option("--rev <n>", "revision to read from (defaults to the current one)")
  .option("--all", "print every hunk of the revision except generated files', ignoring selectors")
  .option("--needs", "add every hunk that still needs classification (in no unit, not explicitly unassigned)")
  .option("--inline", "always print to stdout, even when the result is large")
  .description("print full hunk bodies for the given selectors (large results go to a scratch file)")
  .action(
    (
      keyArg: string,
      selectors: string[],
      opts: { rev?: string; all?: boolean; inline?: boolean; needs?: boolean },
    ) => {
    const key = requireExistingKey(keyArg);
    const out = showOutput(key, { selectors, ...opts });
    process.stdout.write(out.text);
    if (out.unknown.length > 0) {
      console.error(unknownSelectorsLine(out.unknown));
      process.exitCode = 1;
    }
  });

program
  .command("changes")
  .argument("<key>")
  .option("--rev <n>", "revision whose migration to read (defaults to the current one)")
  .option("--inline", "always print to stdout, even when the result is large")
  .description(
    "units a revision reworked (fuzzy/renamed/archived hunks): current description plus a compact before->after",
  )
  .action((keyArg: string, opts: { rev?: string; inline?: boolean }) => {
    const key = requireExistingKey(keyArg);
    const out = changesOutput(key, {
      rev: opts.rev,
      inline: opts.inline,
      showCommand: `${selfCliCommand()} show ${keyToString(key)}`,
    });
    process.stdout.write(out.text);
  });

/** Exit with a message on stderr (no `error:` prefix — the text is the answer). */
class CliExit extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

program
  .command("base-file")
  .argument("<key>")
  .argument("<path>", "file path (the PR's new path or, for a rename, the old one)")
  .option("--rev <n>", "revision whose base to read (defaults to the current one)")
  .description("print a file as it was before the PR (at the revision's merge base)")
  .action((keyArg: string, filePath: string, opts: { rev?: string }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(baseFileOutput(key, filePath, opts).content);
  });

program
  .command("description")
  .argument("<key>")
  .description(
    "the PR's title and description as its author wrote them (stored locally; no network). " +
      "The author's claims, not verified facts: check them against the diff",
  )
  .action((keyArg: string) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(descriptionOutput(key).text);
  });

program
  .command("history")
  .argument("<key>")
  .argument("<path>", "file path in the PR's checkout")
  .option("--lines <range>", "blame these lines instead of listing commits, e.g. 40-60 or 42")
  .option("--limit <n>", "how many commits to list (default 20)")
  .description(
    "who changed a file and when, from the managed checkout's own git history (no network): " +
      "its commit log, or blame for a line range",
  )
  .action((keyArg: string, filePath: string, opts: { lines?: string; limit?: string }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(historyOutput(key, filePath, opts));
  });

/**
 * The PR's checkout, where `architecture` quotes are checked: the one the
 * server ran this analysis against (PURVIEW_CHECKOUT), else Purview's own
 * managed checkout when there is one.
 */
function quoteCheckout(key: PrKey): string | undefined {
  const fromRun = process.env.PURVIEW_CHECKOUT;
  if (fromRun) return fromRun;
  const dir = prCheckoutPath(key);
  return fs.existsSync(dir) ? dir : undefined;
}

program
  .command("set-analysis")
  .argument("<key>")
  .requiredOption("--file <json>", 'JSON file with {summary, units} ("-" for stdin)')
  .description("replace the analysis for the current revision")
  .action((keyArg: string, opts: { file: string }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(setAnalysisOutput(key, readJsonFile(opts.file), { checkout: quoteCheckout(key) }).text);
  });

program
  .command("set-shape")
  .argument("<key>")
  .requiredOption("--file <json>", 'JSON file with {summary?, fileNotes?, concepts?, behaviorChanges?, architecture?} ("-" for stdin)')
  .description(
    "replace the summary, the file notes, the concepts or the behavior changes (a key present replaces that view, null drops a view); set-analysis takes them too",
  )
  .action((keyArg: string, opts: { file: string }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(setShapeOutput(key, readJsonFile(opts.file), { checkout: quoteCheckout(key) }).text);
  });

program
  .command("set-unit")
  .argument("<key>")
  .requiredOption("--file <json>", 'JSON file with a unit or a partial patch ("-" for stdin)')
  .option("--id <unitId>", "unit id (required when the JSON has no id)")
  .option("--note <text>", "note recorded with any classification correction")
  .description(
    "create or patch a single review unit (hunks replaces the list; addHunks/removeHunkIds edit it)",
  )
  .action((keyArg: string, opts: { file: string; id?: string; note?: string }) => {
    const key = requireExistingKey(keyArg);
    const raw = readJsonFile(opts.file) as Record<string, unknown>;
    const unitId = opts.id ?? (raw.id as string | undefined);
    if (!unitId)
      throw new Error("Unit id missing: pass --id or include `id` in the JSON");
    // A batch of one: validated strictly against the full schema for a
    // brand-new unit id, and as a partial patch when the unit id already exists.
    const entry = { ...raw, id: unitId, ...(opts.note !== undefined ? { note: opts.note } : {}) };
    process.stdout.write(setUnitsOutput(key, { units: [entry] }).text);
  });

program
  .command("set-units")
  .argument("<key>")
  .requiredOption("--file <json>", 'JSON file with {"units": [{"id": ..., ...patch}]}')
  .description(
    "create or patch several units in one all-or-nothing batch (each entry like set-unit's JSON, plus an optional `note`)",
  )
  .action((keyArg: string, opts: { file: string }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(setUnitsOutput(key, readJsonFile(opts.file) as { units?: unknown }).text);
  });

program
  .command("set-revision-summary")
  .argument("<key>")
  .option("--text <text>", "the summary: one or two sentences on what the revision changed across the PR")
  .option("--file <json>", 'JSON file with {"text": "..."} instead of --text')
  .option("--rev <n>", "revision to summarize (defaults to the current one; never 1)")
  .description(
    "record what a revision changed across the whole PR, in the analysis's language (replaces an earlier summary of that revision)",
  )
  .action((keyArg: string, opts: { text?: string; file?: string; rev?: string }) => {
    const key = requireExistingKey(keyArg);
    if ((opts.text === undefined) === (opts.file === undefined)) {
      throw new Error("Pass exactly one of --text <text> or --file <json>");
    }
    const text = opts.text ?? (readJsonFile(opts.file!) as { text?: unknown })?.text;
    process.stdout.write(setRevisionSummaryOutput(key, text, opts.rev).output);
  });

program
  .command("units")
  .argument("<key>")
  .argument("[unitIds...]", "only these units (default: all)")
  .description("compact unit listing: id, attention/kind, title, hunk ids by file (short ids), findings; husks marked ~")
  .action((keyArg: string, unitIds: string[]) => {
    const key = requireExistingKey(keyArg);
    const { text, unknown } = unitsOutput(key, unitIds);
    process.stdout.write(text);
    if (unknown.length > 0) {
      console.error(unknownUnitsLine(unknown));
      process.exitCode = 1;
    }
  });

program
  .command("view")
  .argument("<key>")
  .argument("<target>", "hunk id, or unit:<unitId>")
  .option("--unview", "mark as not viewed instead")
  .description("mark a hunk or a whole unit viewed")
  .action((keyArg: string, target: string, opts: { unview?: boolean }) => {
    const key = requireExistingKey(keyArg);
    process.stdout.write(markViewedOutput(key, [target], !opts.unview).text);
  });

program
  .command("sync")
  .argument("<key>")
  .description("push the viewed-file projection to GitHub")
  .action((keyArg: string) => {
    const key = requireExistingKey(keyArg);
    const res = syncPr(key);
    if (res.pushed.length === 0) console.log("Nothing to push; GitHub is up to date.");
    for (const p of res.pushed) {
      console.log(`${p.viewed ? "viewed  " : "unviewed"} ${p.file}`);
    }
    if (res.drift.length > 0) {
      console.log("");
      console.log("Drift detected (local wins, nothing was overwritten locally):");
      for (const d of res.drift) {
        console.log(`  ${d.file}: local=${d.local ? "viewed" : "unviewed"} remote=${d.remote}`);
      }
    }
  });

program
  .command("list")
  .description("list PRs with local state")
  .action(() => {
    const prs = listPrs();
    if (prs.length === 0) console.log("No PRs tracked yet.");
    for (const key of prs) {
      const state = loadState(key);
      const total = Object.keys(state.hunks).length;
      const viewed = Object.values(state.hunks).filter((h) => h.viewed).length;
      console.log(
        `${keyToString(key)}  r${state.currentRevision}  ${viewed}/${total} hunks` +
          (state.pr?.title ? `  ${state.pr.title}` : ""),
      );
    }
  });

/*
 * Draft comments. Unlike every command above, these do not touch the state
 * directory: comments.json belongs to the running server, so they go through
 * its HTTP API on loopback (see comment-client.ts). Inside the review chat
 * (PURVIEW_ACTOR=chat) the server records them as the agent's and refuses to
 * touch anything that is not a draft.
 */
const comment = program
  .command("comment")
  .description("create, edit, delete or list draft review comments (through the running server)");

function readBodyFile(file: string): string {
  return fs.readFileSync(file === "-" ? 0 : file, "utf8");
}

async function findComment(key: PrKey, id: string): Promise<ServerComment> {
  const { comments } = await callServer<{ comments: ServerComment[] }>(
    "GET",
    commentsUrl(serverBaseUrl(), key),
  );
  const found = comments.find((c) => c.id === id);
  if (!found) {
    throw new Error(
      `No comment ${id} on ${keyToString(key)}. \`reviewer-state comment list ${keyToString(key)}\` shows the ids.`,
    );
  }
  return found;
}

comment
  .command("list")
  .argument("<key>")
  .description("list the PR's comments: id, status, author, location, first line")
  .action(async (keyArg: string) => {
    const key = parseKey(keyArg);
    const { comments } = await callServer<{ comments: ServerComment[] }>(
      "GET",
      commentsUrl(serverBaseUrl(), key),
    );
    process.stdout.write(formatCommentList(comments));
  });

comment
  .command("add")
  .argument("<key>")
  .requiredOption("--file <path>", "file path as it appears in the diff")
  .option("--line <n>", "line number on --side (new side by default); the last line of a range")
  .option("--start-line <n>", "first line of a multi-line comment (covers start-line..line, same hunk)")
  .option("--side <RIGHT|LEFT>", "RIGHT = the new version (default), LEFT = the old one")
  .option("--in-reply-to <threadId>", "draft a reply anchored to a GitHub thread")
  .option("--whole-file", "comment on the file as a whole instead of a line")
  .option(
    "--for <github|agent>",
    "who the comment is for: github = part of your review (default: the app's switch), agent = a note for a coding agent, never sent to GitHub",
  )
  .option("--body <text>", "the comment text (single-quote it)")
  .option("--body-file <path>", 'file with the comment text ("-" for stdin)')
  .description("create a draft comment; prints its id")
  .action(
    async (
      keyArg: string,
      opts: {
        file: string;
        line?: string;
        startLine?: string;
        side?: string;
        wholeFile?: boolean;
        inReplyTo?: string;
        for?: string;
        body?: string;
        bodyFile?: string;
      },
    ) => {
      const key = parseKey(keyArg);
      const payload = { ...newCommentPayload(opts), ...(opts.inReplyTo ? { inReplyTo: opts.inReplyTo, audience: "github" } : {}), body: resolveBody(opts, readBodyFile) };
      const { comment: created } = await callServer<{ comment: ServerComment }>(
        "POST",
        commentsUrl(serverBaseUrl(), key),
        payload,
      );
      console.log(`Created draft comment ${created.id} (for ${created.audience ?? "github"}) at ${commentLocation(created)}.`);
    },
  );

comment
  .command("edit")
  .argument("<key>")
  .argument("<commentId>")
  .option("--body <text>", "the new comment text (single-quote it)")
  .option("--body-file <path>", 'file with the new text ("-" for stdin)')
  .option("--for <github|agent>", "move a draft: github = part of your review, agent = a note for a coding agent")
  .description("replace a draft comment's text (the previous text stays undoable), or move it with --for")
  .action(async (keyArg: string, id: string, opts: { body?: string; bodyFile?: string; for?: string }) => {
    const key = parseKey(keyArg);
    const audience = parseAudience(opts.for);
    const hasBody = opts.body !== undefined || opts.bodyFile !== undefined;
    if (!hasBody && audience === undefined) throw new Error("Pass --body, --body-file or --for");
    const body = hasBody ? resolveBody(opts, readBodyFile) : undefined;
    const target = await findComment(key, id);
    const res = await callServer<{ comment: ServerComment; remote?: { ok: boolean; reason?: string } | null }>(
      "PATCH",
      commentsUrl(serverBaseUrl(), key, `/${encodeURIComponent(id)}`),
      { ...(body !== undefined ? { body } : {}), ...(audience !== undefined ? { audience } : {}) },
    );
    console.log(
      `${hasBody ? "Edited" : "Moved"} ${target.status} comment ${res.comment.id} (for ${res.comment.audience ?? "github"}) at ${commentLocation(res.comment)}.`,
    );
    if (res.remote && !res.remote.ok) console.log(`GitHub was not updated: ${res.remote.reason ?? "unknown error"}`);
  });

comment
  .command("delete")
  .argument("<key>")
  .argument("<commentId>")
  .description("delete a comment (a deleted draft stays restorable from Purview for a day)")
  .action(async (keyArg: string, id: string) => {
    const key = parseKey(keyArg);
    const target = await findComment(key, id);
    const res = await callServer<{ trashed?: boolean }>(
      "DELETE",
      commentsUrl(serverBaseUrl(), key, `/${encodeURIComponent(id)}`),
    );
    console.log(
      `Deleted ${target.status} comment ${id} at ${commentLocation(target)}` +
        (res.trashed ? "; it can be restored from Purview's comments panel." : "."),
    );
  });

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CliExit) {
    console.error(err.message);
    process.exit(err.code);
  }
  if (err instanceof CommandError && err.plain) {
    console.error(err.message);
    process.exit(1);
  }
  console.error(`error: ${(err as Error).message}`);
  process.exit(1);
}
