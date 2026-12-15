import type { Command } from "commander";
import { intArg, resolvePrArg } from "./args.js";
import type { Ctx } from "./context.js";
import { unknownUnitsLine } from "../cli-output.js";
import type { AnalysisJob, State } from "../schemas.js";

const LIVE = new Set(["queued", "running"]);

/** `{job}` or the job itself, whichever the status route answers. */
function jobOf(res: unknown): (AnalysisJob & Record<string, unknown>) | null {
  if (res === null || typeof res !== "object") return null;
  const r = res as Record<string, unknown>;
  if ("job" in r) return (r.job as AnalysisJob & Record<string, unknown>) ?? null;
  return "status" in r ? (r as AnalysisJob & Record<string, unknown>) : null;
}

function minutes(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`;
}

/** The status block: state, then who ran it and what it took. */
export function formatAnalysisStatus(key: string, res: unknown): string[] {
  const job = jobOf(res);
  if (!job) return [`No analysis has run for ${key}.`];
  const r = (res ?? {}) as Record<string, unknown>;
  const m = (job.metrics ?? {}) as Record<string, unknown> & {
    turns?: number;
    durationMs?: number;
    wallMs?: number;
    costUsd?: number;
    usage?: { input?: number; cacheCreation?: number; cacheRead?: number; output?: number };
    toolCalls?: Record<string, number>;
  };
  const pick = (...vals: unknown[]) => vals.find((v) => typeof v === "string" && v !== "") as string | undefined;
  const lines = [
    `Analysis ${job.status} (revision ${job.revision})${job.progress && LIVE.has(job.status) ? `: ${job.progress}` : ""}`,
  ];
  if (job.error) lines.push(`Error: ${job.error}`);
  const harness = pick(r.agentName, r.agent, m.harness, job.harness);
  const model = pick(r.modelLabel, m.resolvedModel, m.model, r.model);
  const effort = pick(m.effort, r.effort);
  if (harness || model) lines.push(`Agent: ${[harness, model, effort].filter(Boolean).join(" · ")}`);
  const ms = typeof m.wallMs === "number" ? m.wallMs : m.durationMs;
  const stats = [
    typeof ms === "number" ? minutes(ms) : undefined,
    typeof m.turns === "number" ? `${m.turns} turns` : undefined,
    typeof m.costUsd === "number" ? `$${m.costUsd.toFixed(2)} at API prices` : undefined,
  ].filter(Boolean);
  if (stats.length) lines.push(`Run: ${stats.join(" · ")}`);
  const u = m.usage;
  if (u) {
    lines.push(
      `Tokens: ${[
        u.input !== undefined ? `${u.input} in` : "",
        u.cacheRead !== undefined ? `${u.cacheRead} cache read` : "",
        u.cacheCreation !== undefined ? `${u.cacheCreation} cache write` : "",
        u.output !== undefined ? `${u.output} out` : "",
      ].filter(Boolean).join(" · ")}`,
    );
  }
  const tools = Object.entries(m.toolCalls ?? {}).sort((a, b) => b[1] - a[1]);
  if (tools.length) lines.push(`Tool calls: ${tools.map(([t, n]) => `${t} ${n}`).join(", ")}`);
  return lines;
}

/** Poll the run until it ends, printing each new progress line. Exit 1 unless it finished. */
async function waitForRun(ctx: Ctx, p: string): Promise<unknown> {
  let last = "";
  for (;;) {
    const res = await ctx.api.json("GET", ctx.prPath(p, "/analysis"));
    const job = jobOf(res);
    const now = job ? `${job.status}${job.progress ? `: ${job.progress}` : ""}` : "none";
    if (now !== last && job && LIVE.has(job.status)) ctx.err(`[${job.status}] ${job.progress ?? ""}`.trimEnd());
    last = now;
    if (!job || !LIVE.has(job.status)) {
      if (job && job.status !== "done") ctx.exitCode = 1;
      return res;
    }
    await ctx.deps.sleep(2000);
  }
}



export function registerAnalysis(program: Command, ctx: Ctx): void {
  const analysis = program.command("analysis").description("the PR's analysis: start, follow, cancel, export, import, share, write");

  analysis.command("start")
    .argument("<pr>")
    .option("--fresh", "start over: replace every unit instead of updating the analysis")
    .option("--wait", "follow the run until it ends, printing its progress")
    .description("start an analysis of the current revision (it costs what your agent charges)")
    .action(async (p: string, opts: { fresh?: boolean; wait?: boolean }) => {
      const res = await ctx.api.json<{ job: AnalysisJob | null }>("POST", ctx.prPath(p, "/analysis"), { body: { fresh: opts.fresh === true } });
      const job = jobOf(res);
      ctx.line(job ? `Analysis ${job.status} for ${resolvePrArg(p)} (revision ${job.revision}).` : "No analysis started.");
      if (opts.wait && job) for (const l of formatAnalysisStatus(resolvePrArg(p), await waitForRun(ctx, p))) ctx.line(l);
    });

  analysis.command("status")
    .argument("<pr>")
    .option("--wait", "wait for a queued or running analysis to end")
    .option("--json", "print the server's JSON")
    .description("the latest run: state, progress, agent and model, duration, turns, cost, tokens, tool calls")
    .action(async (p: string, opts: { wait?: boolean; json?: boolean }) => {
      const res = opts.wait ? await waitForRun(ctx, p) : await ctx.api.json("GET", ctx.prPath(p, "/analysis"));
      if (opts.json) return ctx.json(res);
      for (const l of formatAnalysisStatus(resolvePrArg(p), res)) ctx.line(l);
    });

  analysis.command("cancel")
    .argument("<pr>")
    .description("cancel a queued or running analysis")
    .action(async (p: string) => {
      const res = await ctx.api.json("DELETE", ctx.prPath(p, "/analysis"));
      const job = jobOf(res);
      ctx.line(job ? `Analysis ${job.status} (revision ${job.revision}).` : "No analysis was running.");
    });

  analysis.command("export")
    .argument("<pr>")
    .option("-o, --output <file>", "write to this file instead of stdout")
    .description("the analysis as a portable file another reader can import")
    .action(async (p: string, opts: { output?: string }) => {
      const res = await ctx.api.request("GET", ctx.prPath(p, "/analysis/export"));
      if (!opts.output) return ctx.out(res.text.endsWith("\n") ? res.text : res.text + "\n");
      ctx.deps.writeFile(opts.output, res.text);
      ctx.line(`Wrote ${opts.output}`);
    });

  analysis.command("import")
    .argument("<pr>")
    .argument("<file>", 'an exported analysis, or a raw {summary, units} ("-" for stdin)')
    .description("replace the analysis with one from a file, re-anchored onto the current revision")
    .action(async (p: string, file: string) => {
      const res = await ctx.api.request("POST", ctx.prPath(p, "/analysis/import"), { body: ctx.readJson(file) });
      ctx.printTextOr(res, () => ctx.line(`Imported the analysis into ${resolvePrArg(p)}.`));
    });

  analysis.command("share")
    .argument("<pr>")
    .description("post the analysis as a comment on the PR, for teammates' Purview to import (public)")
    .action(async (p: string) => {
      const res = await ctx.api.json<{ commentUrl?: string; updated?: boolean }>("POST", ctx.prPath(p, "/analysis/shared"));
      ctx.line(`${res.updated ? "Updated" : "Posted"} the shared analysis${res.commentUrl ? `: ${res.commentUrl}` : "."}`);
    });

  analysis.command("import-from-pr")
    .argument("<pr>")
    .description("import the analysis a teammate shared on the PR")
    .action(async (p: string) => {
      const res = await ctx.api.json<{ author?: string }>("POST", ctx.prPath(p, "/analysis/shared/import"));
      ctx.line(`Imported the shared analysis${res.author ? ` by ${res.author}` : ""} into ${resolvePrArg(p)}.`);
    });

  analysis.command("write")
    .argument("<pr>")
    .requiredOption("--file <json>", 'JSON file with {summary, units} ("-" for stdin)')
    .description("replace the analysis of the current revision with your own (refused while an analysis runs)")
    .action(async (p: string, opts: { file: string }) => {
      const res = await ctx.api.request("POST", ctx.prPath(p, "/analysis/import"), { body: ctx.readJson(opts.file), query: { format: "text" } });
      ctx.printTextOr(res, () => ctx.line(`Analysis set for ${resolvePrArg(p)}.`));
    });

  analysis.command("shape")
    .argument("<pr>")
    .requiredOption("--file <json>", 'JSON with {summary?, fileNotes?, concepts?, behaviorChanges?, architecture?} ("-" for stdin)')
    .description("replace the summary, file notes, concepts or behavior changes (a key present replaces that view, null drops it)")
    .action(async (p: string, opts: { file: string }) => {
      const res = await ctx.api.request("PATCH", ctx.prPath(p, "/shape"), { body: ctx.readJson(opts.file), query: { format: "text" } });
      ctx.printTextOr(res, () => ctx.line(`Shape saved for ${resolvePrArg(p)}.`));
    });

  analysis.command("revision-summary")
    .argument("<pr>")
    .option("--text <text>", "one or two sentences on what the revision changed across the PR")
    .option("--file <json>", 'JSON file with {"text": "..."} instead of --text')
    .option("--rev <n>", "revision to summarize (defaults to the current one; never 1)")
    .description("record what a revision changed across the whole PR (replaces an earlier summary of it)")
    .action(async (p: string, opts: { text?: string; file?: string; rev?: string }) => {
      if ((opts.text === undefined) === (opts.file === undefined)) {
        throw new Error("Pass exactly one of --text <text> or --file <json>");
      }
      const text = opts.text ?? (ctx.readJson(opts.file!) as { text?: unknown })?.text;
      const n = opts.rev !== undefined ? intArg(opts.rev, "--rev") : await ctx.currentRevision(p);
      const res = await ctx.api.request("PUT", ctx.prPath(p, `/revisions/${n}/summary`), { body: { text }, query: { format: "text" } });
      ctx.printTextOr(res, () => ctx.line(`Revision ${n} summary saved.`));
    });

  const unit = program.command("unit").description("the analysis's review units: list, set");

  unit.command("list")
    .argument("<pr>")
    .argument("[unitIds...]", "only these units (default: all)")
    .description("compact listing: id, attention/kind, title, hunk ids by file, findings; husks marked ~")
    .action(async (p: string, ids: string[]) => ctx.text(ctx.prPath(p, "/units"), { ids }, unknownUnitsLine));

  unit.command("set")
    .argument("<pr>")
    .requiredOption("--file <json>", 'one unit or patch (with --id or an "id"), or {"units": [...]} for a batch ("-" for stdin)')
    .option("--id <unitId>", "the unit to create or patch, when the JSON has no id")
    .option("--note <text>", "note recorded with a classification correction")
    .description("create or patch units: hunks replaces the list, addHunks/removeHunkIds edit it; a batch is all-or-nothing")
    .action(async (p: string, opts: { file: string; id?: string; note?: string }) => {
      const raw = ctx.readJson(opts.file) as Record<string, unknown>;
      if (!raw || typeof raw !== "object") throw new Error("Expected a JSON object");
      const batch = Array.isArray(raw.units) && opts.id === undefined && raw.id === undefined;
      let body: Record<string, unknown>;
      if (batch) {
        body = { units: raw.units, ...(opts.note !== undefined ? { note: opts.note } : {}) };
      } else {
        const unitId = opts.id ?? (raw.id as string | undefined);
        if (!unitId) throw new Error("Unit id missing: pass --id or include `id` in the JSON");
        const note = opts.note ?? (typeof raw.note === "string" ? raw.note : undefined);
        body = { units: [{ ...raw, id: unitId, ...(note !== undefined ? { note } : {}) }] };
      }
      const res = await ctx.api.request("POST", ctx.prPath(p, "/units"), { body, query: { format: "text" } });
      ctx.printTextOr(res, (json) => {
        const ids = (json.unitIds as string[] | undefined) ?? [];
        for (const id of ids) ctx.line(`Unit ${id} saved.`);
      });
    });

  program.command("view")
    .argument("<pr>")
    .argument("<targets...>", "hunk ids, or unit:<unitId> for all of a unit's hunks")
    .option("--unview", "mark as not viewed instead")
    .description("mark hunks or whole units viewed (an unknown one records nothing)")
    .action(async (p: string, targets: string[], opts: { unview?: boolean }) => {
      const res = await ctx.api.request("POST", ctx.prPath(p, "/hunks/viewed"), {
        body: { hunkIds: targets, viewed: !opts.unview },
        query: { format: "text" },
      });
      ctx.printTextOr(res, (json) => {
        const state = json.state as State | undefined;
        if (!state) return;
        const all = Object.values(state.hunks);
        ctx.line(`${all.filter((h) => h.viewed).length}/${all.length} hunks viewed.`);
      });
    });
}
