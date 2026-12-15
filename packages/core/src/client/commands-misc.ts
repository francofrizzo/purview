import type { Command } from "commander";
import { CliExit } from "./api.js";
import { getField, intArg, nestedPatch, parseValue, repoPath, resolveRepoArg } from "./args.js";
import type { Ctx } from "./context.js";

function printValue(ctx: Ctx, value: unknown): void {
  if (value === undefined) throw new CliExit("No such field.");
  ctx.line(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

export function registerMisc(program: Command, ctx: Ctx): void {
  /* ---------------------------------------------------------------- repos */
  const repo = program.command("repo").description("the repos Purview knows: list, archive, rm, import, config");

  repo.command("list")
    .option("--json", "print the server's JSON")
    .description("each repo with its PR count")
    .action(async (opts: { json?: boolean }) => {
      const { repos } = await ctx.api.json<{
        repos: { host: string; owner: string; repo: string; prCount: number; archivedCount: number; archived: boolean; repoPath: string | null }[];
      }>("GET", "/api/repos");
      if (opts.json) return ctx.json(repos);
      if (repos.length === 0) return ctx.line("No repos yet.");
      for (const r of repos) {
        const name = r.host === "github.com" ? `${r.owner}/${r.repo}` : `${r.host}/${r.owner}/${r.repo}`;
        ctx.line(
          `${name}  ${r.prCount} PR${r.prCount === 1 ? "" : "s"}` +
            (r.archivedCount ? ` (${r.archivedCount} archived)` : "") +
            (r.archived ? "  [archived]" : "") +
            (r.repoPath ? `  ${r.repoPath}` : ""),
        );
      }
    });

  for (const [name, archived] of [["archive", true], ["unarchive", false]] as const) {
    repo.command(name)
      .argument("<repo>", "owner/repo or host/owner/repo")
      .description(archived ? "archive every PR of the repo at once (each PR's own flag is kept)" : "bring an archived repo back")
      .action(async (r: string) => {
        await ctx.api.json("POST", repoPath(r, "/archive"), { body: { archived } });
        ctx.line(`${resolveRepoArg(r)} ${archived ? "archived" : "unarchived"}.`);
      });
  }

  repo.command("rm")
    .argument("<repo>", "owner/repo or host/owner/repo")
    .option("--yes", "confirm: delete all of Purview's local state for this repo")
    .description("delete all local state for a repo (its PRs, drafts, settings, managed checkouts); nothing on GitHub changes")
    .action(async (r: string, opts: { yes?: boolean }) => {
      const name = resolveRepoArg(r);
      const summary = await ctx.api.json<{ prCount: number; draftComments: number; pushedComments: number }>(
        "GET",
        repoPath(r, "/removal"),
      );
      const lose =
        `${summary.prCount} PR${summary.prCount === 1 ? "" : "s"}, ` +
        `${summary.draftComments} draft comment${summary.draftComments === 1 ? "" : "s"}` +
        (summary.pushedComments > 0
          ? ` and Purview's copy of ${summary.pushedComments} pushed comment${summary.pushedComments === 1 ? "" : "s"} (they stay in your pending review on GitHub)`
          : "");
      if (!opts.yes) {
        throw new CliExit(
          `This would delete all local state for ${name}: ${lose}. ` +
            `Re-run with --yes to remove it (\`purview repo rm ${name} --yes\`).`,
        );
      }
      const res = await ctx.api.json<{ removedCheckouts?: string[] }>("DELETE", repoPath(r));
      ctx.line(`Removed ${name} from Purview: ${lose}.`);
      const removed = res.removedCheckouts ?? [];
      if (removed.length > 0) ctx.line(`Removed ${removed.length} managed checkout(s).`);
      ctx.line("Nothing on GitHub was changed.");
    });

  repo.command("import")
    .argument("<repo>", "owner/repo or host/owner/repo")
    .option("--days <n>", "how far back to look (1-90, default 7)")
    .option("--own", "your own open PRs")
    .option("--requests", "PRs that ask for your review (the default)")
    .option("--pick <numbers>", "import exactly these PR numbers, e.g. 12,15")
    .option("--dry-run", "list what would be imported, import nothing")
    .description("track the repo's open PRs that ask for your review (or your own, --own) from the last days")
    .action(async (r: string, opts: { days?: string; own?: boolean; requests?: boolean; pick?: string; dryRun?: boolean }) => {
      const days = opts.days === undefined ? 7 : intArg(opts.days, "--days");
      const sources = [...(opts.requests || !opts.own ? ["requests"] : []), ...(opts.own ? ["own"] : [])];
      if (opts.dryRun) {
        const { candidates } = await ctx.api.json<{
          candidates: { number: number; title?: string; source?: string; tracked?: boolean; archived?: boolean }[];
        }>("GET", repoPath(r, "/import-candidates"), { query: { days, sources } });
        if (candidates.length === 0) return ctx.line("Nothing to import.");
        for (const c of candidates) {
          ctx.line(`#${c.number}  ${c.title ?? ""}${c.tracked ? "  (tracked)" : ""}${c.archived ? "  (archived)" : ""}`);
        }
        return;
      }
      const numbers = opts.pick?.split(",").map((n) => intArg(n.trim().replace(/^#/, ""), "--pick"));
      const res = await ctx.api.json<{ imported: string[]; alreadyTracked: string[]; failed: { key: string; error: string }[] }>(
        "POST",
        repoPath(r, "/import-reviews"),
        { body: { days, ...(numbers ? { numbers } : { sources }) } },
      );
      ctx.line(`Imported ${res.imported.length} PR${res.imported.length === 1 ? "" : "s"}; ${res.alreadyTracked.length} already tracked.`);
      for (const k of res.imported) ctx.line(`  + ${k}`);
      for (const f of res.failed) {
        ctx.line(`  ! ${f.key}: ${f.error}`);
        ctx.exitCode = 1;
      }
    });

  repo.command("config")
    .argument("<repo>", "owner/repo or host/owner/repo")
    .argument("[action]", "get or set")
    .argument("[field]", "a field, e.g. autoAnalyze, repoPath, analysisAgent.model")
    .argument("[value]", "for set: JSON when it parses (true, null, {...}), else the text")
    .description("the repo's settings: all of them, one field (get), or change one (set; null inherits)")
    .action(async (r: string, action: string | undefined, field: string | undefined, value: string | undefined) => {
      const path = repoPath(r, "/config");
      if (action === undefined) return ctx.json(await ctx.api.json("GET", path));
      if (action === "get" && field !== undefined) {
        const res = await ctx.api.json<Record<string, unknown>>("GET", path);
        const local = getField(res.local, field);
        return printValue(ctx, local !== undefined ? local : getField(res, field));
      }
      if (action === "set" && field !== undefined && value !== undefined) {
        const res = await ctx.api.json<Record<string, unknown>>("PUT", path, { body: nestedPatch(field, parseValue(value)) });
        return printValue(ctx, getField(res.local, field) ?? getField(res, field) ?? null);
      }
      throw new Error("Use `repo config <repo>`, `repo config <repo> get <field>` or `repo config <repo> set <field> <value>`");
    });

  /* --------------------------------------------------------------- config */
  program.command("config")
    .argument("[action]", "get or set")
    .argument("[field]", "a field, e.g. updateCheck, analysisAgent, experiments.architecture")
    .argument("[value]", "for set: JSON when it parses (true, 3, {...}), else the text")
    .description("Purview's settings: all of them, one field (get), or change one (set)")
    .action(async (action: string | undefined, field: string | undefined, value: string | undefined) => {
      if (action === undefined) return ctx.json(await ctx.api.json("GET", "/api/config"));
      if (action === "get" && field !== undefined) return printValue(ctx, getField(await ctx.api.json("GET", "/api/config"), field));
      if (action === "set" && field !== undefined && value !== undefined) {
        const res = await ctx.api.json("PUT", "/api/config", { body: nestedPatch(field, parseValue(value)) });
        return printValue(ctx, getField(res, field) ?? null);
      }
      throw new Error("Use `config`, `config get <field>` or `config set <field> <value>`");
    });

  /* --------------------------------------------------------------- agents */
  program.command("agents")
    .option("--json", "print the server's JSON")
    .description("the agents Purview can run, with their models and efforts")
    .action(async (opts: { json?: boolean }) => {
      const res = await ctx.api.json<{
        default: string;
        harnesses: { id: string; agentName?: string; name?: string; listed?: boolean; models: { id: string; label: string; efforts?: string[] }[]; efforts?: string[]; defaults?: { model: string; effort: string } }[];
      }>("GET", "/api/agents");
      if (opts.json) return ctx.json(res);
      for (const h of res.harnesses.filter((x) => x.listed !== false)) {
        ctx.line(`${h.id}  ${h.agentName ?? h.name ?? ""}${h.id === res.default ? "  (default)" : ""}`);
        for (const m of h.models) {
          const efforts = m.efforts ?? h.efforts ?? [];
          ctx.line(`  ${m.id}  ${m.label}${efforts.length ? `  efforts: ${efforts.join(", ")}` : ""}${h.defaults?.model === m.id ? "  (default)" : ""}`);
        }
      }
    });

  /* -------------------------------------------------------------- version */
  program.command("version")
    .option("--check", "ask for a newer release now")
    .option("--json", "print the server's JSON")
    .description("the running Purview's version, and whether a newer one is out")
    .action(async (opts: { check?: boolean; json?: boolean }) => {
      const res = await ctx.api.json<{ version: string | null; sha?: string | null; latest?: unknown; updateCheck?: boolean }>("GET", "/api/version");
      let latest = res.latest;
      if (opts.check) latest = (await ctx.api.json<{ latest?: unknown }>("POST", "/api/version/check")).latest;
      if (opts.json) return ctx.json({ ...res, latest });
      ctx.line(`Purview ${res.version ?? "unknown"}${res.sha ? ` (${String(res.sha).slice(0, 7)})` : ""}`);
      const l = latest as { version?: string } | string | null | undefined;
      const v = typeof l === "string" ? l : l?.version;
      if (v) ctx.line(`A newer version is out: ${v}`);
      else if (opts.check || res.updateCheck) ctx.line("Up to date.");
    });

  /* ---------------------------------------------------------------- skill */
  const skill = program
    .command("skill")
    .description("the Purview skill for your coding agents: install, prompt (local), status");
  skill.command("status")
    .option("--json", "print the server's JSON")
    .description("where the skill is installed and whether each copy is current")
    .action(async (opts: { json?: boolean }) => {
      const res = await ctx.api.json<{
        targets: { id: string; label: string; dir: string; exists: boolean; installedRevision: string | null; current: boolean }[];
      }>("GET", "/api/skill/targets");
      if (opts.json) return ctx.json(res);
      for (const t of res.targets) {
        const state = !t.exists ? "not installed" : t.current ? `current (${t.installedRevision})` : `outdated (${t.installedRevision ?? "no revision"})`;
        ctx.line(`${t.label.padEnd(14)} ${state}  ${t.dir}`);
      }
    });
}
