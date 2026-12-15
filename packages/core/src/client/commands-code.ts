import type { Command } from "commander";
import { CliExit } from "./api.js";
import { intArg } from "./args.js";
import type { Ctx } from "./context.js";
import { unknownSelectorsLine } from "../cli-output.js";

interface Blame {
  available: boolean;
  reason?: string;
  sha?: string;
  side?: string;
  path?: string;
  /** per file line, the index of its commit in `commits` (null: not attributed) */
  lines?: (number | null)[];
  commits?: { sha: string; author: string; time: string | number; summary: string; inPr?: boolean }[];
}

function day(time: string | number): string {
  const d = typeof time === "number" ? new Date(time < 1e12 ? time * 1000 : time) : new Date(time);
  return Number.isNaN(d.getTime()) ? String(time) : d.toISOString().slice(0, 10);
}

export function registerCode(program: Command, ctx: Ctx): void {
  const code = program.command("code").description("read the PR's diff, files and history: triage, show, changes, file, history, blame");

  code.command("triage")
    .argument("<pr>")
    .option("--rev <n>", "revision to render (defaults to the current one)")
    .description("one-screen overview of a revision's files and hunks (paths, hunk ids, sizes, hints)")
    .action(async (p: string, opts: { rev?: string }) => {
      await ctx.text(ctx.prPath(p, "/triage"), { rev: opts.rev && intArg(opts.rev, "--rev"), cli: ctx.cliParam() });
    });

  code.command("show")
    .argument("<pr>")
    .argument("[selectors...]", "hunk id (or a unique prefix of 6+), file path, glob, or unit:<unitId>")
    .option("--rev <n>", "revision to read from (defaults to the current one)")
    .option("--all", "every hunk of the revision except generated files', ignoring selectors")
    .option("--needs", "add every hunk that still needs classification")
    .option("--inline", "always print, even when the result is large")
    .description("full hunk bodies, each line prefixed with its old/new line numbers (large results go to a file)")
    .action(async (p: string, selectors: string[], opts: { rev?: string; all?: boolean; needs?: boolean; inline?: boolean }) => {
      if (!opts.all && !opts.needs && selectors.length === 0) {
        throw new Error("Pass at least one selector, --needs, or --all to print every hunk.");
      }
      await ctx.text(ctx.prPath(p, "/hunks"), {
        select: selectors,
        rev: opts.rev && intArg(opts.rev, "--rev"),
        all: opts.all,
        needs: opts.needs,
        inline: opts.inline,
      }, unknownSelectorsLine);
    });

  code.command("changes")
    .argument("<pr>")
    .option("--rev <n>", "revision whose migration to read (defaults to the current one)")
    .option("--inline", "always print, even when the result is large")
    .description("the units a revision reworked: their description and a compact before → after")
    .action(async (p: string, opts: { rev?: string; inline?: boolean }) => {
      const n = opts.rev !== undefined ? intArg(opts.rev, "--rev") : await ctx.currentRevision(p);
      await ctx.text(ctx.prPath(p, `/revisions/${n}/changes`), { inline: opts.inline, cli: ctx.cliParam() });
    });

  code.command("file")
    .argument("<pr>")
    .argument("<path>", "file path (for a rename, the new path or the old one)")
    .option("--base", "the file before the PR (at the revision's merge base) instead of at its head")
    .option("--rev <n>", "revision to read (defaults to the current one)")
    .description("print a whole file as the PR has it, or as it was before (--base)")
    .action(async (p: string, filePath: string, opts: { base?: boolean; rev?: string }) => {
      const cleaned = filePath.replace(/^\.\//, "");
      const rev = opts.rev && intArg(opts.rev, "--rev");
      if (opts.base) {
        // The raw file as git has it (base-file's output); a refusal (the PR
        // added the file) comes back as the plain sentence.
        const res = await ctx.api.request("GET", ctx.prPath(p, "/file"), { query: { path: cleaned, side: "base", rev, format: "text" } });
        ctx.out(res.text);
        return;
      }
      const res = await ctx.api.json<{ lines: string[] | null }>("GET", ctx.prPath(p, "/file"), {
        query: { path: cleaned, rev },
      });
      if (res.lines === null || res.lines === undefined) {
        throw new CliExit(opts.base ? `${cleaned}: not present at base (added by this PR)` : `${cleaned}: not present at head (deleted by this PR)`);
      }
      if (res.lines.length > 0) ctx.out(res.lines.join("\n") + "\n");
    });

  code.command("history")
    .argument("<pr>")
    .argument("<path>", "file path in the PR's checkout")
    .option("--lines <range>", "blame these lines instead of listing commits, e.g. 40-60 or 42")
    .option("--limit <n>", "how many commits to list (default 20)")
    .description("who changed a file and when, from the checkout's own git history: its log, or blame for a range")
    .action(async (p: string, filePath: string, opts: { lines?: string; limit?: string }) => {
      if (opts.lines !== undefined && !/^\d+(?:-\d+)?$/.test(opts.lines.trim())) {
        throw new CliExit(`--lines takes a line or a range like 40-60, got "${opts.lines}"`);
      }
      if (opts.limit !== undefined && !(Number.isInteger(Number(opts.limit)) && Number(opts.limit) >= 1)) {
        throw new CliExit(`--limit takes a positive whole number, got "${opts.limit}"`);
      }
      await ctx.text(ctx.prPath(p, "/history"), {
        path: filePath.replace(/^\.\//, ""),
        lines: opts.lines?.trim(),
        limit: opts.limit,
      });
    });

  code.command("blame")
    .argument("<pr>")
    .argument("<path>")
    .option("--old", "blame the file before the PR instead of at its head")
    .option("--json", "print the server's JSON")
    .description("for each line of a file, the commit that last touched it (* marks commits in this PR)")
    .action(async (p: string, filePath: string, opts: { old?: boolean; json?: boolean }) => {
      const res = await ctx.api.json<Blame>("GET", ctx.prPath(p, "/blame"), {
        query: { path: filePath.replace(/^\.\//, ""), side: opts.old ? "old" : "new" },
      });
      if (opts.json) return ctx.json(res);
      if (!res.available) throw new CliExit(`No blame for ${filePath}: ${res.reason ?? "not available"}`);
      const commits = res.commits ?? [];
      const width = String((res.lines ?? []).length).length;
      (res.lines ?? []).forEach((idx, i) => {
        const n = String(i + 1).padStart(width);
        const c = idx === null || idx === undefined ? undefined : commits[idx];
        if (!c) return ctx.line(`${n}  ${"-".repeat(8)}`);
        ctx.line(`${n}  ${c.sha.slice(0, 8)}${c.inPr ? "*" : " "} ${day(c.time)}  ${c.author}`);
      });
      if (commits.length > 0) {
        ctx.line("");
        for (const c of commits) ctx.line(`${c.sha.slice(0, 8)}${c.inPr ? "*" : " "} ${day(c.time)}  ${c.author}  ${c.summary}`);
      }
    });
}
