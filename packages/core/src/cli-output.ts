import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { keyToString, prCheckoutPath, prDir, stateRoot, type PrKey } from "./paths.js";
import {
  remainingWorkFor,
  setAnalysis,
  setHunksViewed,
  setRevisionSummary,
  setShape,
  setUnits,
  setUnitViewed,
  truncateFindings,
  type InitResult,
  type RefreshResult,
} from "./service.js";
import { loadState, readFilesJson, readMeta, readMigrationReport } from "./store.js";
import { visibleDescription } from "./github.js";
import { formatReport } from "./report.js";
import { renderTriage } from "./triage.js";
import { allSelectedHunks, renderShowHunk, selectHunks, type SelectedHunk } from "./hunk-select.js";
import { renameOnlyHunks } from "./rename-only.js";
import { changedUnits, renderChanges } from "./changes.js";
import { showInlineLimit } from "./inline-limit.js";
import { formatRemaining, needsClassification, renderUnits, type UnitPatchRequest } from "./unit-patch.js";
import { hunkIdsOf } from "./units.js";
import type { FileDiff, FilesJson, MigrationReport, ReviewUnit, State } from "./schemas.js";

/**
 * What `reviewer-state` prints, as strings, shared by the CLI and the
 * server's routes (`?format=text`): an agent reading either gets the same
 * bytes. Each function returns the text the CLI writes to stdout; a refusal
 * is a thrown `CommandError`, whose message is what the CLI writes to stderr.
 */

/**
 * A refusal with a reason the reader acts on. `plain`: the CLI prints the
 * message as is (it is the answer), otherwise with its usual `error: `
 * prefix. `status`/`code` are what the server answers with.
 */
export class CommandError extends Error {
  override name = "CommandError";
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly plain = false,
  ) {
    super(message);
  }
}

/** `console.log` of each line, as one string. */
function lines(...out: string[]): string {
  return out.map((l) => `${l}\n`).join("");
}

export function resolveRevision(state: { currentRevision: number }, rev?: string | number): number {
  if (rev === undefined || rev === "") return state.currentRevision;
  const n = Number(rev);
  if (!Number.isInteger(n)) throw new CommandError(`Invalid --rev "${rev}"`, 400, "invalid_revision");
  return n;
}

/** `L<from>-<to>` plus the line count, as a table-of-contents cell. */
function range(from: number, to: number): string {
  return `L${from}-${to} (${to - from + 1} lines)`;
}

/**
 * `body`, or — above `showInlineLimit()`, unless `inline` — `summary` plus
 * the path of a scratch file in the PR's dir that holds it.
 */
export function spillText(
  key: PrKey,
  body: string,
  opts: { summary: string; name: string; inline?: boolean; toc?: string[] },
  root = stateRoot(),
): string {
  if (opts.inline || body.length <= showInlineLimit()) return body;
  const dir = path.join(prDir(key, root), "scratch");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${opts.name}-${Date.now()}.txt`);
  fs.writeFileSync(file, body, "utf8");
  const out = [
    `${opts.summary}, ${Math.round(body.length / 1024)} KB: too large to print inline.`,
    `Written to ${file}`,
  ];
  if (opts.toc && opts.toc.length > 0) {
    out.push("Contents (line ranges in that file; read just the ranges you need):");
    for (const line of opts.toc) out.push(`  ${line}`);
  } else {
    out.push("Read that file with your file-reading tool (by line range if it is very long).");
  }
  out.push("Cite source lines from its gutter (old new │), never the file's own line numbers.");
  return lines(...out);
}

/* ------------------------------------------------------------------ reads */

/** `reviewer-state report` (human form). */
export function reportText(key: PrKey, root = stateRoot()): string {
  const state = loadState(key, root);
  return lines(formatReport(state, readMigrationReport(key, state.currentRevision, root)));
}

/** `reviewer-state triage`: `cliCommand` is the invocation shown on its `bodies:` line. */
export function triageOutput(
  key: PrKey,
  opts: { rev?: string; cliCommand?: string },
  root = stateRoot(),
): { revision: number; filesJson: FilesJson; text: string } {
  const state = loadState(key, root);
  const revision = resolveRevision(state, opts.rev);
  const filesJson = readFilesJson(key, revision, root);
  return { revision, filesJson, text: renderTriage(filesJson, { cliCommand: opts.cliCommand, key: keyToString(key) }) };
}

export interface ShowOptions {
  selectors: string[];
  rev?: string;
  /** every hunk of the revision except generated files', ignoring selectors */
  all?: boolean;
  /** add every hunk that still needs classification */
  needs?: boolean;
  /** never spill to a scratch file */
  inline?: boolean;
}

/**
 * `reviewer-state show`. `unknown`: selectors that matched nothing — the CLI
 * prints them on stderr and exits 1, after printing what did match.
 */
export function showOutput(
  key: PrKey,
  opts: ShowOptions,
  root = stateRoot(),
): { revision: number; hunks: SelectedHunk[]; unknown: string[]; text: string } {
  const state = loadState(key, root);
  const revision = resolveRevision(state, opts.rev);
  const filesJson = readFilesJson(key, revision, root);
  const selectors = opts.selectors;

  if (!opts.all && !opts.needs && selectors.length === 0) {
    throw new CommandError("Pass at least one selector, --needs, or --all to print every hunk.", 400, "missing_selector");
  }
  if ((opts.needs || selectors.some((s) => s.startsWith("unit:"))) && revision !== state.currentRevision) {
    throw new CommandError("--needs and unit:<id> read the current revision's state; drop --rev.", 400, "invalid_revision");
  }

  // unit:<id> and --needs expand to plain hunk ids before selection.
  const unknownUnits: string[] = [];
  const expanded = selectors.flatMap((sel) => {
    if (!sel.startsWith("unit:")) return [sel];
    const unit = state.units.find((u) => u.id === sel.slice("unit:".length));
    if (!unit) {
      unknownUnits.push(sel);
      return [];
    }
    return hunkIdsOf(unit);
  });
  if (opts.needs) expanded.push(...needsClassification(state).map((h) => h.id));

  const { hunks, unknown } = opts.all
    ? { hunks: allSelectedHunks(filesJson), unknown: [] as string[] }
    : selectHunks(filesJson, expanded);
  const renames = renameOnlyHunks(filesJson.files);
  unknown.push(...unknownUnits);

  const files = new Set(hunks.map((sh) => sh.file.path));
  const summary =
    hunks.length === 0 && opts.needs && expanded.length === 0
      ? "-- 0 hunks: nothing needs classification"
      : `-- ${hunks.length} hunks, ${files.size} files`;
  // The body and a per-file table of contents (1-based line ranges), so a
  // spilled result can be Read in pieces instead of paged blindly.
  const toc: string[] = [];
  let body = "";
  let line = 1;
  let group: { path: string; from: number; ids: string[] } | undefined;
  const closeGroup = () => {
    if (group) toc.push(`${range(group.from, line - 1)}  ${group.path}  ${group.ids.join(" ")}`);
  };
  for (const sh of hunks) {
    if (group?.path !== sh.file.path) {
      closeGroup();
      group = { path: sh.file.path, from: line, ids: [] };
    }
    const text = renderShowHunk(sh, renames);
    group.ids.push(`${sh.hunk.id.slice(0, 8)}@L${line}`);
    body += text;
    line += text.split("\n").length - 1;
  }
  closeGroup();
  body += summary + "\n";

  const text = spillText(key, body, { summary, name: "show", inline: opts.inline, toc }, root);
  return { revision, hunks, unknown, text };
}

/** The `unknown` line `show` writes to stderr. */
export function unknownSelectorsLine(unknown: string[]): string {
  return `error: unknown selector(s): ${unknown.join(", ")}`;
}

/**
 * `reviewer-state changes`. `showCommand` is how to fetch one hunk's full
 * body, printed after a capped hunk (the CLI: `<cli> show <key>`).
 */
export function changesOutput(
  key: PrKey,
  opts: { rev?: string; inline?: boolean; showCommand?: string },
  root = stateRoot(),
): {
  revision: number;
  report: MigrationReport | undefined;
  state: State;
  previousFiles?: FileDiff[];
  currentFiles?: FileDiff[];
  summary: string;
  count: number;
  text: string;
} {
  const state = loadState(key, root);
  const revision = resolveRevision(state, opts.rev);
  const report = readMigrationReport(key, revision, root);
  const filesOf = (rev: number | undefined) => {
    if (rev === undefined) return undefined;
    try {
      return readFilesJson(key, rev, root).files;
    } catch {
      return undefined;
    }
  };
  const previousFiles = filesOf(report?.previousRevision);
  const currentFiles = filesOf(revision);
  const { body, summary, count, toc } = renderChanges({
    state,
    report,
    revision,
    previousFiles,
    currentFiles,
    showCommand: opts.showCommand,
  });
  const text = spillText(
    key,
    body,
    { summary, name: "changes", inline: opts.inline, toc: toc.map((t) => `${range(t.from, t.to)}  ${t.label}`) },
    root,
  );
  return { revision, report, state, previousFiles, currentFiles, summary, count, text };
}

/** The units `changes` lists, as data (the JSON form of the same answer). */
export function changedUnitsSummary(out: ReturnType<typeof changesOutput>) {
  return changedUnits(out.state, out.report, { previousFiles: out.previousFiles, currentFiles: out.currentFiles }).map(
    (c) => ({
      unitId: c.unit.id,
      title: c.unit.title,
      reworked: c.reworked.map((e) => e.hunkId),
      archived: c.archived.map((e) => e.hunkId),
      gained: c.gained.map((e) => e.hunkId),
      baseOnly: c.baseOnly,
    }),
  );
}

/** `reviewer-state units`. `unknown`: ids that name no unit (stderr, exit 1 in the CLI). */
export function unitsOutput(
  key: PrKey,
  unitIds: string[],
  root = stateRoot(),
): { units: ReviewUnit[]; unknown: string[]; text: string } {
  const state = loadState(key, root);
  const { text, unknown } = renderUnits(state, unitIds);
  const units = state.units.filter((u) => unitIds.length === 0 || unitIds.includes(u.id));
  return { units, unknown, text };
}

/** The `unknown` line `units` writes to stderr. */
export function unknownUnitsLine(unknown: string[]): string {
  return `error: unknown unit(s): ${unknown.join(", ")}`;
}

/** `reviewer-state description`. `body` is null until a refresh records it. */
export function descriptionOutput(
  key: PrKey,
  root = stateRoot(),
): { title: string; author: string | null; body: string | null; text: string } {
  const meta = readMeta(key, root);
  const title = meta.title ?? keyToString(key);
  const head = `${title}${meta.author ? ` — by ${meta.author}` : ""}`;
  const visible = meta.body === undefined ? null : visibleDescription(meta.body);
  const body =
    visible === null
      ? "(description not fetched yet — it is recorded on the next refresh)"
      : visible || "(no description)";
  return { title, author: meta.author ?? null, body: visible, text: `${head}\n\n${body}\n` };
}

function gitIn(dir: string, args: string[]): Buffer {
  return execFileSync("git", ["-C", dir, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}

function gitOk(dir: string, args: string[]): boolean {
  try {
    gitIn(dir, args);
    return true;
  } catch {
    return false;
  }
}

function requireCheckout(key: PrKey, root: string): string {
  const dir = prCheckoutPath(key, root);
  if (!fs.existsSync(dir)) {
    throw new CommandError(
      `No managed checkout for ${keyToString(key)} at ${dir}. It is created when an analysis ` +
        "or chat runs with a configured local repository (and managedCheckouts on).",
      409,
      "no_checkout",
    );
  }
  return dir;
}

/**
 * `reviewer-state base-file`: a file as it was before the PR (at the
 * revision's merge base), read from the managed checkout. A renamed file
 * asked for by its new path is read at its old one.
 */
export function baseFileOutput(
  key: PrKey,
  filePath: string,
  opts: { rev?: string },
  root = stateRoot(),
): { revision: number; baseSha: string; path: string; content: Buffer } {
  const state = loadState(key, root);
  const revision = resolveRevision(state, opts.rev);
  const info = state.revisions.find((r) => r.revision === revision);
  let files: FilesJson | undefined;
  try {
    files = readFilesJson(key, revision, root);
  } catch {
    files = undefined;
  }
  const baseSha = info?.mergeBase || info?.baseSha || files?.mergeBase || files?.baseSha;
  if (!baseSha) {
    throw new CommandError(`Revision ${revision} of ${keyToString(key)} has no base commit recorded.`, 404, "no_base");
  }
  const dir = requireCheckout(key, root);
  if (!gitOk(dir, ["cat-file", "-e", `${baseSha}^{commit}`])) {
    throw new CommandError(`Base commit ${baseSha.slice(0, 12)} is not available in ${dir}.`, 409, "base_unavailable");
  }
  const cleaned = filePath.replace(/^\.\//, "");
  const renamed = files?.files.find((f) => f.path === cleaned && f.oldPath && f.oldPath !== f.path);
  const basePath = renamed?.oldPath ?? cleaned;
  if (!gitOk(dir, ["cat-file", "-e", `${baseSha}:${basePath}`])) {
    throw new CommandError(`${basePath}: not present at base (added by this PR)`, 404, "not_at_base", true);
  }
  return { revision, baseSha, path: basePath, content: gitIn(dir, ["show", `${baseSha}:${basePath}`]) };
}

/**
 * `reviewer-state history`: the file's commit log in the managed checkout,
 * or blame for `lines` (`40-60` or `42`).
 */
export function historyOutput(
  key: PrKey,
  filePath: string,
  opts: { lines?: string; limit?: string },
  root = stateRoot(),
): string {
  const dir = requireCheckout(key, root);
  const cleaned = filePath.replace(/^\.\//, "");
  let args: string[];
  if (opts.lines !== undefined) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(opts.lines.trim());
    const from = Number(m?.[1]);
    const to = Number(m?.[2] ?? m?.[1]);
    if (!m || from < 1 || to < from) {
      throw new CommandError(`--lines takes a line or a range like 40-60, got "${opts.lines}"`, 400, "invalid_lines", true);
    }
    args = ["blame", "--date=short", "-L", `${from},${to}`, "HEAD", "--", cleaned];
  } else {
    const limit = opts.limit === undefined ? 20 : Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new CommandError(`--limit takes a positive whole number, got "${opts.limit}"`, 400, "invalid_limit", true);
    }
    // --follow: a file this PR (or an earlier commit) renamed keeps its past.
    args = ["log", `-n${limit}`, "--date=short", "--format=%h %ad %an  %s", "--follow", "HEAD", "--", cleaned];
  }
  try {
    return gitIn(dir, args).toString("utf8");
  } catch (err) {
    const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim();
    throw new CommandError(`${cleaned}: ${stderr || (err as Error).message}`, 400, "git_failed", true);
  }
}

/* ----------------------------------------------------------------- writes */

/** `reviewer-state init`. */
export function initText(res: InitResult, root = stateRoot()): string {
  return lines(
    `${res.created ? "Initialized" : "Already initialized"} ${keyToString(res.key)}`,
    `State dir: ${prDir(res.key, root)}`,
    `Current revision: ${res.revision}`,
    `${res.state.files.length} files, ${Object.keys(res.state.hunks).length} hunks`,
  );
}

/** `reviewer-state refresh`. */
export function refreshText(res: RefreshResult): string {
  if (!res.added) {
    return lines(
      res.advanced
        ? `New commits with the same diff; revision ${res.revision} moved to them.`
        : `No change; still at revision ${res.revision}.`,
    );
  }
  return lines(`Added revision ${res.revision}${res.baseOnly ? " (base moved only)" : ""}.`, "", formatReport(res.state, res.report));
}

/** `reviewer-state discard-revision`. */
export function discardText(res: { discarded: number; revision: number }): string {
  return lines(
    `Discarded revision ${res.discarded}; back at revision ${res.revision}.`,
    `Revision ${res.discarded}'s number is not reused: the next refresh adds revision ` +
      `${res.discarded + 1}, migrated from revision ${res.revision}.`,
  );
}

/** `reviewer-state set-analysis`: findings over the limit are cut, with a warning line each. */
export function setAnalysisOutput(
  key: PrKey,
  raw: unknown,
  opts: { checkout?: string },
  root = stateRoot(),
): { state: State; warnings: string[]; text: string } {
  const { payload, warnings } = truncateFindings(raw);
  const { state, coverage } = setAnalysis(key, payload, { checkout: opts.checkout }, root);
  const text = lines(
    ...warnings,
    `Analysis set for revision ${state.currentRevision}: ` +
      `${state.units.length} units covering ${coverage.covered.length} hunks` +
      (state.unassignedHunkIds.length > 0 ? `, ${state.unassignedHunkIds.length} explicitly unassigned` : ""),
    formatRemaining(remainingWorkFor(key, root)),
  );
  return { state, warnings, text };
}

/** `reviewer-state set-shape`. */
export function setShapeOutput(
  key: PrKey,
  raw: unknown,
  opts: { checkout?: string },
  root = stateRoot(),
): { state: State; text: string } {
  const state = setShape(key, raw, root, { checkout: opts.checkout });
  const parts = [
    state.fileNotes ? `${Object.keys(state.fileNotes).length} file notes` : "no file notes",
    state.concepts ? `${state.concepts.length} concepts` : "no concepts",
    state.behaviorChanges ? `${state.behaviorChanges.length} behavior changes` : "no behavior changes",
    ...(state.architecture
      ? [`architecture: ${state.architecture.deviations.length} deviations, ${state.architecture.decisions.length} decisions`]
      : []),
  ];
  return { state, text: lines(`Shape for revision ${state.currentRevision}: ${parts.join(", ")}`) };
}

/**
 * `reviewer-state set-units` (and `set-unit`, a batch of one): `units` is
 * `[{id, ...patch, note?}]`, applied all or nothing.
 */
export function setUnitsOutput(
  key: PrKey,
  raw: { units?: unknown; note?: unknown },
  root = stateRoot(),
): { state: State; unitIds: string[]; warnings: string[]; text: string } {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.units)) {
    throw new CommandError('Expected {"units": [ {"id": "<unitId>", ...patch}, ... ]}', 400, "invalid_body");
  }
  const batchNote = typeof raw.note === "string" ? raw.note : undefined;
  const warnings: string[] = [];
  const requests: UnitPatchRequest[] = raw.units.map((entry, i) => {
    const e = (entry ?? {}) as Record<string, unknown>;
    if (typeof e.id !== "string" || !e.id) {
      throw new CommandError(`units[${i}] has no "id"; nothing was written`, 400, "invalid_body");
    }
    const fixed = truncateFindings(e, e.id);
    warnings.push(...fixed.warnings);
    return { unitId: e.id, payload: fixed.payload, note: typeof e.note === "string" ? e.note : batchNote };
  });
  if (requests.length === 0) throw new CommandError('"units" is empty; nothing to write', 400, "invalid_body");
  const res = setUnits(key, requests, root);
  const out = [...warnings, ...res.warnings];
  for (const id of res.unitIds) {
    const unit = res.state.units.find((u) => u.id === id)!;
    out.push(`Unit ${unit.id} saved: [${unit.attention}/${unit.kind}] ${unit.title} (${unit.hunks.length} hunks)`);
  }
  out.push(formatRemaining(remainingWorkFor(key, root)));
  return { state: res.state, unitIds: res.unitIds, warnings: [...warnings, ...res.warnings], text: lines(...out) };
}

/** `reviewer-state set-revision-summary`. `rev` defaults to the current revision. */
export function setRevisionSummaryOutput(
  key: PrKey,
  text: unknown,
  rev: string | number | undefined,
  root = stateRoot(),
): { state: State; revision: number; text: string; output: string } {
  const revision = rev === undefined ? undefined : resolveRevision(loadState(key, root), rev);
  const res = setRevisionSummary(key, text, revision, root);
  return {
    state: res.state,
    revision: res.revision,
    text: res.text,
    output: lines(...res.warnings, `Revision ${res.revision} summary saved: ${res.text}`),
  };
}

/**
 * `reviewer-state view`: each target is a hunk id or `unit:<id>`. Every
 * target is checked before anything is written, so an unknown one records
 * nothing.
 */
export function markViewedOutput(
  key: PrKey,
  targets: string[],
  viewed: boolean,
  root = stateRoot(),
): { state: State; text: string } {
  const before = loadState(key, root);
  for (const target of targets) {
    if (target.startsWith("unit:")) {
      const unitId = target.slice("unit:".length);
      if (!before.units.some((u) => u.id === unitId)) {
        throw new CommandError(
          `No unit "${unitId}" in the current analysis (revision ${before.currentRevision}); nothing was recorded.`,
          404,
          "unknown_unit",
        );
      }
    } else if (!before.hunks[target]) {
      throw new CommandError(
        `Hunk ${target} is not part of revision ${before.currentRevision}; nothing was recorded.`,
        400,
        "unknown_hunk",
      );
    }
  }
  const out: string[] = [];
  const word = viewed ? "viewed" : "unviewed";
  const hunkIds = targets.filter((t) => !t.startsWith("unit:"));
  if (hunkIds.length > 0) setHunksViewed(key, hunkIds, viewed, root);
  for (const target of targets) {
    if (target.startsWith("unit:")) {
      const unitId = target.slice("unit:".length);
      const state = setUnitViewed(key, unitId, viewed, root);
      const unit = state.units.find((u) => u.id === unitId)!;
      out.push(`Unit ${unitId}: ${unit.hunks.length} hunks marked ${word}.`);
    } else {
      out.push(`Hunk ${target} marked ${word}.`);
    }
  }
  const state = loadState(key, root);
  const done = Object.values(state.hunks).filter((h) => h.viewed).length;
  out.push(`${done}/${Object.keys(state.hunks).length} hunks viewed.`);
  return { state, text: lines(...out) };
}
