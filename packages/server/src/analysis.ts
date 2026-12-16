import { log, shortKey, duration } from "./log.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  AnalysisJobSchema,
  analysisJobPath,
  appendEvent,
  changedUnits,
  keyToString,
  listPrs,
  loadState,
  prDir,
  readEvents,
  readFilesJson,
  readMeta,
  updateMeta,
  stateRoot,
  type AnalysisJob,
  type AnalysisMetrics,
  type AnalysisRunInfo,
  type MovePairSummary,
  type PrKey,
  type State,
  analysisUnits,
} from "@reviewer/core";
import { getHarness } from "./agent/registry.js";
import { actionGerund, actionLabel } from "./agent/types.js";
import type { AgentAction, AgentRun } from "./agent/types.js";
import { readConfig } from "./config.js";
import { effectiveAnalysisAgent, type AgentChoice } from "./repo-config.js";
import { languageRule } from "./rubric.js";
import { loadCommittedConfig } from "./team-config.js";
import { resolveRunCheckout } from "./pr-checkout.js";
import { HttpError } from "./http-error.js";
import { reviewSystemPrompt, reviewRunPrompt } from "./agent/review-tools/prompts.js";

/**
 * Automatic PR analysis: one agent run per (PR, revision), on Purview's review
 * tools (agent/review-tools), bound to that PR and revision.
 *
 * Concurrency is a single in-process slot — analysis runs are long and
 * expensive, and two of them racing on the same event log would interleave
 * writes. The record on disk (`analysis-job.json`) is what survives a restart;
 * the in-memory map only tracks the live process so it can be cancelled.
 */

/* ------------------------------------------------------------------- store */

export function readJob(key: PrKey, root = stateRoot()): AnalysisJob | null {
  const file = analysisJobPath(key, root);
  if (!fs.existsSync(file)) return null;
  try {
    return AnalysisJobSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function writeJob(key: PrKey, job: AnalysisJob, root = stateRoot()): AnalysisJob {
  const file = analysisJobPath(key, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const parsed = AnalysisJobSchema.parse(job);
  fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + "\n", "utf8");
  jobEvents.emit("job", { key, job: parsed });
  return parsed;
}

/** Subscribe with `jobEvents.on("job", ({key, job}) => ...)`. */
export const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(0);

/**
 * A "running" record with no process behind it can only mean the server died
 * mid-run, so on startup every such record is closed out as failed. Queued
 * jobs are treated the same way: the queue is in-memory and did not survive.
 * The log keeps that failure; whether the run starts again is the caller's
 * call (see `shouldResume`), so each closed job is returned with its key.
 */
export function reconcileStaleJobs(root = stateRoot()): { key: PrKey; job: AnalysisJob }[] {
  const touched: { key: PrKey; job: AnalysisJob }[] = [];
  for (const key of listPrs(root)) {
    const job = readJob(key, root);
    if (!job || (job.status !== "running" && job.status !== "queued")) continue;
    writeJob(
      key,
      {
        ...job,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: "server restarted",
        progress: undefined,
      },
      root,
    );
    try {
      appendEvent(
        key,
        {
          type: "analysis-finished",
          revision: job.revision,
          status: "failed",
          error: "server restarted",
        },
        root,
      );
    } catch {
      // A PR whose event log is unreadable should not stop the server booting.
    }
    touched.push({ key, job });
  }
  return touched;
}

/** Restarts in a row on one revision after which a run is left failed: a run that keeps taking the server down must not loop. */
export const MAX_RESUMES = 3;

/**
 * Whether a run a restart cut short should start again: only for the
 * revision still in force (a newer one gets its own run), and only while the
 * revision's latest runs have not all ended in restarts `MAX_RESUMES` times.
 */
export function shouldResume(key: PrKey, job: AnalysisJob, root = stateRoot()): boolean {
  try {
    if (loadState(key, root).currentRevision !== job.revision) return false;
    let restarts = 0;
    for (const e of readEvents(key, root).reverse()) {
      if (e.type !== "analysis-finished" || e.revision !== job.revision) continue;
      if (e.status !== "failed" || e.error !== "server restarted") break;
      restarts++;
    }
    return restarts <= MAX_RESUMES;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ prompt */

/**
 * The moved-code block of the analysis prompt. Detection is the same
 * deterministic line-run matcher the UI tints with (core/move-detection.ts),
 * so what the model is told is exactly what the reviewer sees highlighted.
 * Empty when nothing moved, so the common case costs no tokens.
 */
export function movedNote(pairs: MovePairSummary[]): string {
  if (pairs.length === 0) return "";
  const MAX = 12;
  const shown = pairs.slice(0, MAX);
  const lines = [
    "MOVED CODE (detected mechanically by line-run matching; the UI highlights these lines):",
    ...shown.map(
      (p) => `  - ~${p.lines} lines moved: ${p.fromPath} -> ${p.toPath}`,
    ),
    pairs.length > MAX ? `  - … and ${pairs.length - MAX} more pairs` : "",
    "Relocated lines were already reviewed where they lived. A unit that is mostly moved",
    "code belongs at skim (kind per the rubric — usually refactor),",
    "with attentionWhy saying so, e.g. \"extraction moved from manager.go; unchanged\".",
    "Must-read attention goes only to lines edited during the move (the detector excludes",
    "those from its runs) and to the seams: call sites, imports, visibility, receivers.",
  ].filter((l) => l !== "");
  return "\n" + lines.join("\n");
}

/**
 * The `classification-corrected` events recorded on this PR, grouped (one
 * reclassification emits one event per hunk) and inlined so a run never reads
 * events.jsonl for them. "none recorded" is said outright.
 */
export function correctionsNote(state: State): string {
  const fileOf = new Map<string, string>();
  for (const f of state.files) for (const id of f.hunkIds) fileOf.set(id, f.path);
  for (const a of state.archived) if (!fileOf.has(a.hunkId)) fileOf.set(a.hunkId, a.file);
  const groups = new Map<string, { from: string; to: string; note: string; files: Set<string>; hunks: number }>();
  for (const c of state.corrections) {
    const k = [c.ts, c.from, c.to, c.note].join("\0");
    const g = groups.get(k) ?? { from: c.from, to: c.to, note: c.note, files: new Set<string>(), hunks: 0 };
    const file = fileOf.get(c.hunkId);
    if (file) g.files.add(file);
    g.hunks++;
    groups.set(k, g);
  }
  if (groups.size === 0) {
    return "CORRECTIONS: none recorded on this PR (nothing to read in events.jsonl).";
  }
  const MAX = 25;
  const all = [...groups.values()];
  const shown = all.slice(-MAX);
  return [
    "CORRECTIONS recorded on this PR (classification-corrected events, already extracted — do not read",
    "events.jsonl). Authoritative precedent: classify look-alike hunks the corrected way.",
    ...(all.length > MAX ? [`  (${all.length - MAX} older ones omitted)`] : []),
    ...shown.map((g) => {
      const files = [...g.files];
      return (
        `  - ${g.from} -> ${g.to}: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ` (+${files.length - 4} files)` : ""}` +
        ` (${g.hunks} hunk${g.hunks === 1 ? "" : "s"})` +
        (g.note ? ` — "${g.note}"` : "")
      );
    }),
  ].join("\n");
}

/**
 * Which language the analysis writes in. A first analysis, or one from
 * scratch, follows rubric.ts `languageRule`: a rubric layer, else the
 * reader's setting, else the PR's description. A refresh keeps to whatever
 * the PR's analysis already reads in, quoted from it, so a setting or rubric
 * changed in between never leaves the guide half in one language and half in
 * another. Analyze from scratch is how a PR changes language.
 */
export function languageNote(
  state: Pick<State, "summary" | "units">,
  opts: { incremental: boolean; language?: string | null },
): string {
  if (!opts.incremental) return languageRule("analysis", opts.language);
  const sample = (state.summary || analysisUnits(state)[0]?.title || "").replace(/\s+/g, " ").replace(/"/g, "'").trim();
  const quoted = sample.length > 120 ? `${sample.slice(0, 119)}…` : sample;
  return [
    "LANGUAGE:",
    "Write everything new or rewritten (titles, summaries, attentionWhy, hunk labels and heart whys, changelog entries,",
    "findings, the concepts, the file notes and the behavior changes, the revision summary) in the language this PR's analysis is already written in" +
      `${quoted ? ` (it reads like: "${quoted}")` : ""}, so the guide never mixes two.`,
    "Code identifiers, paths and quoted code stay as they are; JSON keys and enum values (kind, attention, risk flags…) stay exactly as the schema spells them.",
  ].join("\n");
}

/**
 * A skill file as the headless run gets it: front matter and
 * `<!-- interactive-only:start/end -->` regions dropped, `<!-- headless-only
 * … -->` comments unwrapped, other comments removed.
 */
export function headlessDoc(md: string): string {
  return (
    md
      .replace(/^---\n[\s\S]*?\n---\n/, "")
      .replace(/<!-- interactive-only:start -->[\s\S]*?<!-- interactive-only:end -->/g, "")
      .replace(/<!-- headless-only\n([\s\S]*?)-->/g, "$1")
      .replace(/<!--[\s\S]*?-->\n?/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

/* ------------------------------------------------------------------- queue */

interface Slot {
  keyStr: string;
  key: PrKey;
  root: string;
  run?: AgentRun;
  cancelled: boolean;
  /** start over: the first-analysis flow even though units exist */
  fresh: boolean;
}

const running = new Map<string, Slot>();
const pending: Slot[] = [];

/**
 * How many runs may execute at once. Env first (ops override, tests), then the
 * machine config. Each run is a separate agent process; the cap multiplies
 * the rate of spend, not the total.
 */
function concurrencyLimit(root: string): number {
  const env = Number(process.env.PURVIEW_ANALYSIS_CONCURRENCY);
  if (Number.isInteger(env) && env >= 1 && env <= 4) return env;
  try {
    return readConfig(root).analysisConcurrency;
  } catch {
    return 1;
  }
}

/** Only for tests: wait until nothing is queued or running. */
export function analysisIdle(): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (running.size === 0 && pending.length === 0) return resolve();
      setTimeout(check, 10);
    };
    check();
  });
}

export function isBusy(key: PrKey): boolean {
  const keyStr = keyToString(key);
  return running.has(keyStr) || pending.some((s) => s.keyStr === keyStr);
}

export interface AnalyzeOptions {
  /** injectable for tests; defaults to the real timeout */
  timeoutMs?: number;
  /** tests: how long an agent may stay silent mid-turn (the harness default otherwise) */
  stallMs?: number;
  /**
   * Analyze from scratch: the first-analysis flow, whose `set-analysis`
   * replaces every unit and the summary. Without it a PR that already has
   * units gets the incremental flow, which on an unchanged revision has
   * nothing to classify and ends at once.
   */
  fresh?: boolean;
}

/**
 * Queue an analysis run. Throws 409 when one is already queued or running for
 * this PR — a re-trigger is a deliberate act and silently coalescing it would
 * hide that the second request did nothing.
 */
export function startAnalysis(
  key: PrKey,
  root = stateRoot(),
  opts: AnalyzeOptions = {},
): AnalysisJob {
  const existing = readJob(key, root);
  if (existing && (existing.status === "queued" || existing.status === "running") && isBusy(key)) {
    throw new HttpError(
      409,
      "analysis_in_progress",
      `An analysis is already ${existing.status} for ${keyToString(key)}`,
    );
  }
  const state = loadState(key, root);
  const job = writeJob(
    key,
    {
      revision: state.currentRevision,
      status: "queued",
      queuedAt: new Date().toISOString(),
      ...(opts.fresh ? { fresh: true } : {}),
    },
    root,
  );
  // A run for this revision (or a later one) settles any "refresh skipped
  // the analysis" note. Bookkeeping only: it must never block the run.
  try {
    const note = readMeta(key, root).analysisPending;
    if (note && note.revision <= state.currentRevision) {
      updateMeta(key, { analysisPending: undefined }, root);
    }
  } catch {
    /* ignore */
  }
  const slot: Slot = { keyStr: keyToString(key), key, root, cancelled: false, fresh: opts.fresh === true };
  log.info("analysis", `${shortKey(key)}  queued`, { revision: state.currentRevision });
  pending.push(slot);
  queueMicrotask(() => void pump(opts));
  return job;
}

export function cancelAnalysis(key: PrKey, root = stateRoot()): AnalysisJob {
  const keyStr = keyToString(key);
  const job = readJob(key, root);
  if (!job || (job.status !== "queued" && job.status !== "running")) {
    throw new HttpError(
      409,
      "no_analysis_in_progress",
      `No analysis is queued or running for ${keyStr}`,
    );
  }
  const queuedIdx = pending.findIndex((s) => s.keyStr === keyStr);
  if (queuedIdx !== -1) {
    pending.splice(queuedIdx, 1);
    return finish(key, root, job.revision, "cancelled");
  }
  const active = running.get(keyStr);
  if (active) {
    active.cancelled = true;
    active.run?.cancel();
    // The run loop writes the terminal record once the child is gone.
    return writeJob(key, { ...job, progress: "cancelling" }, root);
  }
  // Recorded as in-progress but nothing is running (should be impossible after
  // startup reconciliation): close it out rather than lie to the client.
  return finish(key, root, job.revision, "cancelled");
}

function finish(
  key: PrKey,
  root: string,
  revision: number,
  status: "done" | "failed" | "cancelled",
  error?: string,
  metrics?: AnalysisMetrics,
): AnalysisJob {
  const previous = readJob(key, root);
  const elapsed = previous?.startedAt ? duration(Date.now() - Date.parse(previous.startedAt)) : undefined;
  log[status === "failed" ? "error" : "info"]("analysis", `${shortKey(key)}  ${status === "done" ? "finished" : status}`, { duration: elapsed, cost: metrics?.costUsd === undefined ? undefined : `$${metrics.costUsd.toFixed(2)}`, units: (() => { try { return analysisUnits(loadState(key, root)).length; } catch { return undefined; } })(), reason: error });
  const job = writeJob(
    key,
    {
      ...(previous ?? { revision, status }),
      revision,
      status,
      finishedAt: new Date().toISOString(),
      error,
      progress: undefined,
      metrics,
    },
    root,
  );
  try {
    appendEvent(key, { type: "analysis-finished", revision, status, error, metrics }, root);
  } catch {
    /* never let bookkeeping fail a run that already ended */
  }
  return job;
}

/* ----------------------------------------------------------------- metrics */

function emptyMetrics(): AnalysisMetrics {
  return {
    toolCalls: {},
    // Counted from shell commands and file reads, which no harness has now;
    // kept at zero so old and new records read the same.
    bash: { cli: 0, state: 0, grep: 0, sed: 0, other: 0 },
    reads: { filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 },
  };
}

/** Folds one tool call into the running metrics. */
function recordAction(metrics: AnalysisMetrics, action: AgentAction): void {
  const label = actionLabel(action.name);
  metrics.toolCalls[label] = (metrics.toolCalls[label] ?? 0) + 1;
}

/* ------------------------------------------------------------ run identity */

/**
 * `rerun` when this revision already had an analysis (an `analysis-set` at
 * it, or a run that finished `done` on it); otherwise `refresh` for the
 * incremental flow and `initial` for a full one.
 */
export function analysisRunKind(
  key: PrKey,
  root: string,
  state: State,
  incremental: boolean,
): NonNullable<AnalysisRunInfo["kind"]> {
  const revision = state.currentRevision;
  if (state.analysisRevision === revision) return "rerun";
  try {
    const analyzed = readEvents(key, root).some(
      (e) => e.type === "analysis-finished" && e.revision === revision && e.status === "done",
    );
    if (analyzed) return "rerun";
  } catch {
    /* an unreadable log reads as "never analyzed" */
  }
  return incremental ? "refresh" : "initial";
}

/**
 * The size of the revision being analyzed and, past the first revision, how
 * it migrated from the previous one. Best-effort: unreadable files leave the
 * field out.
 */
export function analysisRunSize(
  key: PrKey,
  root: string,
  state: State,
): Pick<AnalysisRunInfo, "size" | "migration"> {
  const filesOf = (rev: number | undefined) => {
    if (rev === undefined) return undefined;
    try {
      return readFilesJson(key, rev, root).files;
    } catch {
      return undefined;
    }
  };
  const out: Pick<AnalysisRunInfo, "size" | "migration"> = {};
  const files = filesOf(state.currentRevision);
  if (files) {
    const size = { files: files.length, hunks: 0, added: 0, removed: 0 };
    for (const f of files) {
      size.hunks += f.hunks.length;
      for (const h of f.hunks) {
        size.added += h.addedLines.length;
        size.removed += h.removedLines.length;
      }
    }
    out.size = size;
  }
  const report = state.lastMigration;
  if (report && report.revision === state.currentRevision) {
    const changed = changedUnits(state, report, {
      previousFiles: filesOf(report.previousRevision),
      currentFiles: files,
    });
    out.migration = { ...report.counts, changedUnits: changed.length };
  }
  return out;
}

/**
 * Fill free slots from the queue. Synchronous and idempotent: every runOne
 * completion calls it again, so the pool refills as runs finish, and a
 * concurrent call while the pool is full simply returns.
 */
function pump(opts: AnalyzeOptions): void {
  while (pending.length > 0) {
    if (running.size >= concurrencyLimit(pending[0].root)) return;
    const slot = pending.shift()!;
    running.set(slot.keyStr, slot);
    void runOne(slot, opts)
      // runOne records its own failures in the job file; nothing to add here.
      .catch(() => {})
      .finally(() => {
        running.delete(slot.keyStr);
        pump(opts);
      });
  }
}

async function runOne(slot: Slot, opts: AnalyzeOptions): Promise<void> {
  const { key, root } = slot;
  const state = loadState(key, root);
  const revision = state.currentRevision;
  const meta = (() => {
    try {
      return readMeta(key, root);
    } catch {
      return undefined;
    }
  })();

  writeJob(
    key,
    {
      revision,
      status: "running",
      queuedAt: readJob(key, root)?.queuedAt,
      startedAt: new Date().toISOString(),
      progress: "starting",
      ...(slot.fresh ? { fresh: true } : {}),
    },
    root,
  );
  try {
    appendEvent(key, { type: "analysis-started", revision }, root);
  } catch {
    /* non-fatal */
  }

  const cwd = prDir(key, root);
  // Always explicit: an analysis must never inherit the harness's own default
  // model, which is whatever the user happens to have configured. A selection
  // that cannot run (unknown harness, a model it lacks) fails the run with
  // the reason rather than falling back to something else.
  let agent: AgentChoice;
  try {
    agent = effectiveAnalysisAgent(key, root, { meta: meta ?? null });
  } catch (err) {
    finish(key, root, revision, "failed", err instanceof HttpError ? String(err.detail) : (err as Error).message);
    return;
  }
  const harness = getHarness(agent.harness);
  // Said before anything runs, so the banner names the agent doing the work.
  {
    const latest = readJob(key, root);
    if (latest) writeJob(key, { ...latest, harness: harness.manifest.id }, root);
  }
  // Resolved per run, not at set time: the managed checkout is moved to this
  // revision's head, and (when that is unavailable) the worktree holding the
  // PR's branch may have been created or removed since the path was set. The
  // repo path comes from the layered config: PR override, then repo-level.
  const revisionInfo = state.revisions.find((r) => r.revision === revision);
  const checkout = await resolveRunCheckout(key, root, {
    meta: meta ?? null,
    revision: revisionInfo,
    label: "analysis",
    onStep: (detail) => {
      const latest = readJob(key, root);
      if (latest) writeJob(key, { ...latest, progress: detail }, root);
    },
  });
  // One read per revision (cached in the revision dir); best-effort.
  const committed = await loadCommittedConfig(key, root);
  if (slot.cancelled) {
    finish(key, root, revision, "cancelled");
    return;
  }

  if (checkout.error) {
    log.warn("analysis", `${shortKey(key)}  checkout unavailable`, { reason: checkout.error });
  }

  // "none" (pinnable at any layer) means "set no effort at all"; the harness
  // omits it, and every other value passes straight through.
  const { model, effort } = agent;
  // Husks alone are not an analysis to build on: with no live unit left
  // the run must produce a full analysis (which drops the husks). Nor is the
  // generated unit, which Purview builds before any analysis runs.
  const incremental = !slot.fresh && analysisUnits(state).length > 0;
  const instructions = reviewSystemPrompt(key, root, { task: "analysis", incremental, committed });

  const metrics = emptyMetrics();
  // Recorded before the spawn so a run that dies early still says what it was.
  metrics.run = {
    kind: slot.fresh ? "fresh" : analysisRunKind(key, root, state, incremental),
    harness: harness.manifest.id,
    cwd,
    checkout: checkout.path || undefined,
    model,
    effort: effort === "none" ? undefined : effort,
    // What the run was told: two runs with the same value got the same
    // instructions, so metrics can be split by it.
    promptVersion: createHash("sha256").update(instructions).digest("hex").slice(0, 12),
    ...analysisRunSize(key, root, state),
  };

  // Wall-clock bracket of the child process: `durationMs` (the CLI's own
  // number) has been seen to miss long stalls, e.g. 1.3 min reported for a
  // run that took 21.8.
  log.info("analysis", `${shortKey(key)}  started`, { model, effort, units: analysisUnits(state).length, revision });
  const wallStart = Date.now();
  metrics.run.startedAt = new Date(wallStart).toISOString();
  let error: string | undefined;
  let ok = false;
  // A run whose agent went quiet mid-turn (a model response that never came)
  // starts once more with what is left of the time; a second stall fails.
  const budget = opts.timeoutMs ?? 30 * 60_000;
  for (let attempt = 1; ; attempt++) {
  let stalled = false;
  const run = harness.run({
    task: { kind: "analysis" },
    // The stable block (rubric, writing guide, rules) is the instructions;
    // everything specific to this PR/run is the prompt, after it, so the
    // prefix is identical across runs.
    instructions,
    review: { root, key, revision, checkout: checkout.error ? undefined : checkout.path || undefined,
      analysisMode: incremental ? "incremental" : "initial" },
    prompt: reviewRunPrompt(key, root, checkout, incremental),
    cwd,
    model,
    effort,
    timeoutMs: attempt === 1 ? opts.timeoutMs : Math.max(60_000, budget - (Date.now() - wallStart)),
    stallMs: opts.stallMs,
  });
  slot.run = run;

  try {
    for await (const event of run.events) {
      if (event.type === "session") {
        metrics.run = {
          ...metrics.run,
          sessionId: event.session.id,
          resolvedModel: event.resolvedModel,
          harnessVersion: event.harnessVersion,
        };
      } else if (event.type === "action") {
        log.debug("analysis", `${shortKey(key)}  progress`, { action: event.action.name, detail: event.action.summary });
        recordAction(metrics, event.action);
        // Progress is cosmetic: if the record vanished under us, keep running.
        const latest = readJob(key, root);
        if (latest) {
          writeJob(
            key,
            // What the agent is doing, then on its own line what it is doing it to; the banner splits them.
            { ...latest, progress: `${actionGerund(event.action.name)}\n${event.action.summary ?? ""}`.trim().slice(0, 300) },
            root,
          );
        }
      } else if (event.type === "usage") {
        const u = event.usage;
        metrics.turns = u.turns;
        metrics.durationMs = u.durationMs;
        metrics.apiMs = u.apiDurationMs;
        metrics.costUsd = u.costUsd;
        const tokens = {
          input: u.inputTokens,
          cacheCreation: u.cacheCreationInputTokens,
          cacheRead: u.cacheReadInputTokens,
          output: u.outputTokens,
        };
        metrics.usage = Object.values(tokens).some((v) => v !== undefined) ? tokens : undefined;
      } else if (event.type === "completed") {
        ok = event.ok;
        error = event.error;
        stalled = event.stalled === true;
        // A run whose init line never arrived may still know its id here.
        if (event.session && !metrics.run?.sessionId) {
          metrics.run = { ...metrics.run, sessionId: event.session.id };
        }
      }
    }
  } catch (err) {
    ok = false;
    error = (err as Error).message;
  }
  if (ok || !stalled || attempt > 1 || slot.cancelled || Date.now() - wallStart > budget - 60_000) break;
  log.warn("analysis", `${shortKey(key)}  stalled, starting again`, { reason: error });
  {
    const latest = readJob(key, root);
    if (latest) writeJob(key, { ...latest, progress: "The model stopped answering\nStarting again" }, root);
  }
  }
  const wallEnd = Date.now();
  metrics.run = {
    ...metrics.run,
    finishedAt: new Date(wallEnd).toISOString(),
    wallMs: wallEnd - wallStart,
  };

  if (slot.cancelled) {
    finish(key, root, revision, "cancelled", undefined, metrics);
    return;
  }
  // A full analysis that ends without one saved failed, whatever the agent
  // said: every set_analysis it sent was refused, or it never sent one.
  if (ok && !incremental) {
    const since = new Date(wallStart).toISOString();
    let saved = true;
    try {
      saved = readEvents(key, root).some((e) => e.type === "analysis-set" && e.revision === revision && e.ts >= since);
    } catch {
      /* an unreadable log says nothing either way */
    }
    if (!saved) {
      ok = false;
      error = "The run ended without saving an analysis";
    }
  }
  finish(
    key,
    root,
    revision,
    ok ? "done" : "failed",
    ok ? undefined : (error ?? "unknown error"),
    metrics,
  );
}
