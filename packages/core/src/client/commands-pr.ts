import type { Command } from "commander";
import { CliExit } from "./api.js";
import { cutoffArg, resolvePrArg } from "./args.js";
import type { Ctx } from "./context.js";
import os from "node:os";
import path from "node:path";
import { prDir, parseKey, STATE_DIR_NAME } from "../paths.js";
import { formatReport } from "../report.js";
import type { MigrationReport, State } from "../schemas.js";

interface PrListItem {
  key: string;
  title: string;
  state?: string;
  archived?: boolean;
  repoArchived?: boolean;
  currentRevision: number;
  meta?: { tag?: string };
  progress?: { hunks?: { viewed: number; total: number } };
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function registerPr(program: Command, ctx: Ctx): void {
  /** init's lines, from an older server that answers without `text`. */
  const printInit = (res: { key: string; created: boolean; revision: number; state: State }) => {
    const env = ctx.deps.env;
    const root = env.PURVIEW_STATE_DIR || env.REVIEWER_STATE_DIR;
    ctx.line(`${res.created ? "Initialized" : "Already initialized"} ${res.key}`);
    ctx.line(`State dir: ${prDir(parseKey(res.key), root ? path.resolve(root) : path.join(os.homedir(), STATE_DIR_NAME))}`);
    ctx.line(`Current revision: ${res.revision}`);
    ctx.line(`${res.state.files.length} files, ${Object.keys(res.state.hunks).length} hunks`);
  };

  const pr = program.command("pr").description("the PRs Purview tracks: list, add, read, refresh, archive, tag, sync, rm, cleanup");

  pr.command("list")
    .description("the tracked PRs: key, revision, hunks viewed, title (active ones unless --archived or --all)")
    .option("--archived", "only archived PRs (their own flag or their repo's)")
    .option("--all", "active and archived")
    .option("--tag <tag>", "only PRs with this tag")
    .option("--json", "print the server's JSON for each PR")
    .action(async (opts: { archived?: boolean; all?: boolean; tag?: string; json?: boolean }) => {
      const { prs } = await ctx.api.json<{ prs: PrListItem[] }>("GET", "/api/prs");
      const shelved = (p: PrListItem) => p.archived === true || p.repoArchived === true;
      const shown = prs.filter(
        (p) =>
          (opts.all || (opts.archived ? shelved(p) : !shelved(p))) &&
          (opts.tag === undefined || p.meta?.tag === opts.tag),
      );
      if (opts.json) return ctx.json(shown);
      if (shown.length === 0) {
        ctx.line(prs.length === 0 ? "No PRs tracked yet." : "No PRs match.");
        return;
      }
      for (const p of shown) {
        const h = p.progress?.hunks;
        ctx.line(`${p.key}  r${p.currentRevision}  ${h ? `${h.viewed}/${h.total}` : "?"} hunks` + (p.title ? `  ${p.title}` : ""));
      }
    });

  pr.command("add")
    .argument("<url>", "the PR's URL (or owner/repo#123)")
    .option("--no-analyze", "track it without starting an analysis")
    .description("track a PR: fetch its diff and, as the app does, start an analysis when the repo allows it")
    .action(async (url: string, opts: { analyze: boolean }) => {
      const key = resolvePrArg(url);
      const res = await ctx.api.json<{
        key: string;
        created: boolean;
        unarchived?: boolean;
        revision: number;
        state: State;
        analysisJob?: { status: string } | null;
        sharedAnalysis?: { author?: string } | null;
        text?: string;
      }>("POST", "/api/prs", { query: { analyze: opts.analyze === false ? "false" : undefined }, body: { url: key } });
      if (typeof res.text === "string") ctx.out(res.text);
      else printInit(res);
      if (ctx.legacy) return;
      if (res.unarchived) ctx.line("It was archived; it is back on the active list.");
      if (res.sharedAnalysis) ctx.line(`Imported the analysis shared on the PR${res.sharedAnalysis.author ? ` by ${res.sharedAnalysis.author}` : ""}.`);
      if (res.analysisJob) ctx.line(`Analysis ${res.analysisJob.status}; \`purview analysis status ${res.key} --wait\` follows it.`);
    });

  pr.command("show")
    .argument("<pr>", "URL, owner/repo#123, or key")
    .option("--json", "the report as JSON")
    .description("the PR's report: revision, migration, and per-unit progress")
    .action(async (p: string, opts: { json?: boolean }) => {
      if (opts.json) return ctx.json(await ctx.api.json("GET", ctx.prPath(p, "/report"), { query: { format: "json" } }));
      await ctx.text(ctx.prPath(p, "/report"));
    });

  pr.command("refresh")
    .argument("<pr>")
    .option("--no-analyze", "do not start an analysis of the new revision")
    .description("fetch the latest diff and carry the review onto it")
    .action(async (p: string, opts: { analyze: boolean }) => {
      const res = await ctx.api.json<{
        revision: number;
        added: boolean;
        advanced?: boolean;
        baseOnly?: boolean;
        report: MigrationReport | null;
        state: State;
        analysisJob?: { status: string } | null;
        text?: string;
      }>("POST", ctx.prPath(p, "/refresh"), { query: { analyze: opts.analyze === false ? "false" : undefined } });
      if (typeof res.text === "string") {
        ctx.out(res.text);
        if (res.analysisJob && !ctx.legacy) ctx.line(`Analysis ${res.analysisJob.status} for revision ${res.revision}.`);
        return;
      }
      if (!res.added) {
        ctx.line(
          res.advanced
            ? `New commits with the same diff; revision ${res.revision} moved to them.`
            : `No change; still at revision ${res.revision}.`,
        );
        return;
      }
      ctx.line(`Added revision ${res.revision}${res.baseOnly ? " (base moved only)" : ""}.`);
      ctx.line("");
      ctx.line(formatReport(res.state, res.report ?? undefined));
      if (res.analysisJob) ctx.line(`Analysis ${res.analysisJob.status} for revision ${res.revision}.`);
    });

  pr.command("discard-revision")
    .argument("<pr>")
    .argument("<revision>", "the current revision's number, spelled out as a safety check")
    .description("drop the latest revision (one fetched mid-rebase); the next refresh diffs against the one before it")
    .action(async (p: string, revArg: string) => {
      const n = Number(revArg);
      if (!Number.isInteger(n)) throw new Error(`Invalid revision "${revArg}"`);
      const res = await ctx.api.json<{ discarded: number; revision: number; text?: string }>(
        "POST",
        ctx.prPath(p, `/revisions/${n}/discard`),
      );
      if (typeof res.text === "string") return ctx.out(res.text);
      ctx.line(`Discarded revision ${res.discarded}; back at revision ${res.revision}.`);
      ctx.line(
        `Revision ${res.discarded}'s number is not reused: the next refresh adds revision ` +
          `${res.discarded + 1}, migrated from revision ${res.revision}.`,
      );
    });

  for (const [name, archived] of [["archive", true], ["unarchive", false]] as const) {
    pr.command(name)
      .argument("<pr>")
      .description(archived ? "move the PR to the archive (kept, readable, never analyzed automatically)" : "bring an archived PR back")
      .action(async (p: string) => {
        await ctx.api.json("POST", ctx.prPath(p, "/archive"), { body: { archived } });
        ctx.line(`${resolvePrArg(p)} ${archived ? "archived" : "unarchived"}.`);
      });
  }

  pr.command("rm")
    .argument("<pr>")
    .option("--yes", "confirm: delete all of Purview's local state for this PR")
    .description("stop tracking a PR and delete its local state (analysis, progress, drafts, checkout); nothing on GitHub changes")
    .action(async (p: string, opts: { yes?: boolean }) => {
      const key = resolvePrArg(p);
      const summary = await ctx.api.json<{
        draftComments?: number;
        pushedComments?: number;
        busy?: unknown;
      }>("GET", ctx.prPath(p, "/removal"));
      const drafts = summary.draftComments ?? 0;
      const pushed = summary.pushedComments ?? 0;
      const lose =
        `its analysis and progress, ${drafts} draft comment${drafts === 1 ? "" : "s"}` +
        (pushed > 0
          ? ` and Purview's copy of ${pushed} pushed comment${pushed === 1 ? "" : "s"} (they stay in your pending review on GitHub)`
          : "");
      if (!opts.yes) {
        throw new CliExit(
          `This would delete all local state for ${key}: ${lose}. ` +
            `Re-run with --yes to remove it (\`purview pr rm ${key} --yes\`).`,
        );
      }
      await ctx.api.json("DELETE", ctx.prPath(p));
      ctx.line(`Removed ${key} from Purview: ${lose}.`);
      ctx.line("Nothing on GitHub was changed.");
    });

  pr.command("cleanup")
    .requiredOption("--archived-before <when>", "how long ago: 30d, 2w, 3m, or a date (YYYY-MM-DD)")
    .option("--dry-run", "only list what would go")
    .option("--yes", "confirm: remove them (without it, a dry run)")
    .option("--json", "print the server's answer")
    .description("remove every PR archived before a date, as `pr rm` would; PRs archived before Purview kept the date stay")
    .action(async (opts: { archivedBefore: string; dryRun?: boolean; yes?: boolean; json?: boolean }) => {
      const cutoff = cutoffArg(opts.archivedBefore);
      const dryRun = opts.dryRun === true || opts.yes !== true;
      const res = await ctx.api.json<{
        cutoff: string;
        removed: { key: string; title: string; archivedAt: string }[];
        skippedBusy: { key: string; title: string; reason: "analysis" | "chat" }[];
        skippedUndated: number;
        dryRun: boolean;
      }>("POST", "/api/prs/cleanup", { body: { archivedBefore: cutoff.toISOString(), dryRun } });
      if (opts.json) return ctx.json(res);
      const day = (iso: string) => iso.slice(0, 10);
      const n = res.removed.length;
      const prs = (k: number) => `${k} archived PR${k === 1 ? "" : "s"}`;
      ctx.line(
        n === 0
          ? `No PRs to remove: none archived before ${day(res.cutoff)}.`
          : `${res.dryRun ? "Would remove" : "Removed"} ${prs(n)} (archived before ${day(res.cutoff)}):`,
      );
      for (const r of res.removed) ctx.line(`  ${r.key}  ${r.title}  (archived ${day(r.archivedAt)})`);
      for (const b of res.skippedBusy) {
        ctx.line(`Kept ${b.key}: ${b.reason === "analysis" ? "an analysis is queued or running" : "a chat reply is streaming"}.`);
      }
      if (res.skippedUndated > 0) {
        ctx.line(`Left alone: ${prs(res.skippedUndated)} archived before Purview kept the date.`);
      }
      if (res.dryRun && n > 0 && !opts.dryRun) ctx.line("Run again with --yes to remove them.");
      if (!res.dryRun && n > 0) ctx.line("Nothing on GitHub was changed.");
    });

  pr.command("tag")
    .argument("<pr>")
    .argument("[name]", "one tag, up to 24 characters")
    .option("--clear", "remove the tag")
    .option("--stack", "apply to every PR stacked with this one")
    .description("set or clear the PR's tag (the home list groups by it)")
    .action(async (p: string, name: string | undefined, opts: { clear?: boolean; stack?: boolean }) => {
      if ((!opts.clear && name === undefined) || (opts.clear && name !== undefined)) {
        throw new Error("Supply a tag name or --clear");
      }
      const result = await ctx.api.json("POST", ctx.prPath(p, "/tag"), {
        body: { tag: opts.clear ? null : name, stack: opts.stack === true },
      });
      ctx.line(JSON.stringify(result));
    });

  pr.command("rename-tag")
    .argument("<old>")
    .argument("<new>")
    .description("rename a tag on every PR that has it")
    .action(async (from: string, to: string) => {
      ctx.line(JSON.stringify(await ctx.api.json("POST", "/api/tags/rename", { body: { from, to } })));
    });

  pr.command("sync")
    .argument("<pr>")
    .description("push viewed files and your GitHub draft comments to GitHub (the comments go into your pending review)")
    .action(async (p: string) => {
      const res = await ctx.api.json<{
        files: { ok: boolean; pushed?: { file: string; viewed: boolean }[]; drift?: { file: string; local: boolean; remote: string }[]; error?: string };
        comments?: { ok: boolean; pushed: number; reviewUrl?: string; error?: string };
      }>("POST", ctx.prPath(p, "/sync"));
      if (!res.files.ok) {
        ctx.line(`Viewed files were not pushed: ${res.files.error ?? "unknown error"}`);
        ctx.exitCode = 1;
      } else {
        const pushed = res.files.pushed ?? [];
        const drift = res.files.drift ?? [];
        if (pushed.length === 0) ctx.line("Nothing to push; GitHub is up to date.");
        for (const f of pushed) ctx.line(`${f.viewed ? "viewed  " : "unviewed"} ${f.file}`);
        if (drift.length > 0) {
          ctx.line("");
          ctx.line("Drift detected (local wins, nothing was overwritten locally):");
          for (const d of drift) ctx.line(`  ${d.file}: local=${d.local ? "viewed" : "unviewed"} remote=${d.remote}`);
        }
      }
      const c = res.comments;
      if (c) {
        if (!c.ok) {
          ctx.line(`Draft comments were not pushed: ${c.error ?? "unknown error"}`);
          ctx.exitCode = 1;
        } else if (c.pushed > 0) {
          ctx.line(`Pushed ${c.pushed} draft comment${c.pushed === 1 ? "" : "s"} to your pending review${c.reviewUrl ? `: ${c.reviewUrl}` : "."}`);
        }
      }
    });

  pr.command("ci")
    .argument("<pr>")
    .description("the PR's CI status as Purview last fetched it (fetchedAt says when)")
    .action(async (p: string) => ctx.json(await ctx.api.json("GET", ctx.prPath(p, "/ci"))));

  pr.command("description")
    .argument("<pr>")
    .description("the PR's title and description as its author wrote them: claims to check against the diff, not facts")
    .action(async (p: string) => ctx.text(ctx.prPath(p, "/description")));

  pr.command("reviewers")
    .argument("<pr>")
    .option("--add <login>", "ask a user (or team:<slug>) to review; repeatable", collect)
    .option("--remove <login>", "stop asking a user (or team:<slug>); repeatable", collect)
    .option("--json", "print the server's JSON")
    .description("who could review the PR, or ask (--add) and stop asking (--remove) people and teams")
    .action(async (p: string, opts: { add?: string[]; remove?: string[]; json?: boolean }) => {
      const split = (logins: string[]) => ({
        users: logins.filter((l) => !l.startsWith("team:")),
        teams: logins.filter((l) => l.startsWith("team:")).map((l) => l.slice("team:".length)),
      });
      let reviewers: unknown;
      if (opts.add?.length) {
        reviewers = (await ctx.api.json<{ reviewers: unknown }>("POST", ctx.prPath(p, "/reviewers"), { body: split(opts.add) })).reviewers;
      }
      if (opts.remove?.length) {
        reviewers = (await ctx.api.json<{ reviewers: unknown }>("POST", ctx.prPath(p, "/reviewers"), {
          body: { ...split(opts.remove), remove: true },
        })).reviewers;
      }
      if (reviewers !== undefined) {
        if (opts.json) return ctx.json(reviewers);
        const list = reviewers as { login: string; kind?: string; state?: string }[];
        ctx.line(list.length === 0 ? "No reviewers." : "Reviewers now:");
        for (const r of list) ctx.line(`  ${r.kind === "team" ? "team:" : ""}${r.login}${r.state ? `  ${r.state}` : ""}`);
        return;
      }
      const { candidates } = await ctx.api.json<{ candidates: { login: string; kind?: string; name?: string | null }[] }>(
        "GET",
        ctx.prPath(p, "/reviewers/candidates"),
      );
      if (opts.json) return ctx.json(candidates);
      if (candidates.length === 0) ctx.line("No suggestions.");
      for (const r of candidates) ctx.line(`${r.kind === "team" ? "team:" : ""}${r.login}${r.name ? `  ${r.name}` : ""}`);
    });

  pr.command("open")
    .argument("<pr>")
    .description("open the PR's checkout in your editor (Settings → System picks it)")
    .action(async (p: string) => {
      const res = await ctx.api.json<{ path: string }>("POST", ctx.prPath(p, "/open-in-editor"), { body: {} });
      ctx.line(`Opened ${res.path}`);
    });
}

