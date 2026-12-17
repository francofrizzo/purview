/**
 * What a code span in a chat reply points at, if anything the PR view can
 * open. The model already writes units as `unit-id`, places as
 * `path/to/file.go:23` (or `file.go:~551-567`, `file.go`) and hunks by the id
 * the review tools gave it (`33f3566ed5be27f2`), so these are read straight
 * from what it writes rather than taught a link syntax.
 */

import type { ArchitectureDeviation, ChatRef, FileEntry, FilesJson, Finding, FindingKind, Hunk, PrDetail, ReviewUnit } from "../api/types";
import type { CodeLink } from "../components/Markdown";
import { isLineInDiff } from "./comments";
import { hunkIdsOf } from "./units";
import { unitDisplayNumbers } from "./unitOrder";

export type CodeTarget =
  | { kind: "unit"; unitId: string }
  | { kind: "file"; path: string; line?: number };

/** `path` or `path:12`, `path:~12`, `path:12-40` (an en dash too). */
const PATH_REF = /^(?:\.\/)?([^\s:`]+?)(?::~?(\d+)(?:\s*[-–]\s*~?\d+)?)?$/;

/**
 * The diff file a written path names: an exact path, else the one file whose
 * path ends with it (`intermediary.go`, `llm/chatbot.go`). Ambiguous or
 * unknown paths name nothing, so a link never guesses.
 */
export function resolveDiffPath(written: string, files: Pick<FileEntry, "path">[]): string | null {
  if (!written.includes(".") && !written.includes("/")) return null;
  const exact = files.find((f) => f.path === written);
  if (exact) return exact.path;
  const tail = `/${written}`;
  const matches = files.filter((f) => f.path.endsWith(tail));
  return matches.length === 1 ? matches[0].path : null;
}

export function resolveCodeTarget(
  text: string,
  ctx: { unitIds: ReadonlySet<string>; files: Pick<FileEntry, "path">[] },
): CodeTarget | null {
  const t = text.trim();
  if (ctx.unitIds.has(t)) return { kind: "unit", unitId: t };
  const m = PATH_REF.exec(t);
  if (!m) return null;
  const path = resolveDiffPath(m[1], ctx.files);
  if (!path) return null;
  return m[2] ? { kind: "file", path, line: Number(m[2]) } : { kind: "file", path };
}

/** What a gutter mark says: a warning of a kind, or an architecture deviation. */
export type LineFlagKind = FindingKind | "deviation";
/** One warning or deviation on a line, with what its popover needs to show, copy and cite it. */
export type LineFlag =
  | { text: string; kind?: LineFlagKind; ref: ChatRef; unit: { id: string; title: string }; finding: Finding }
  | { text: string; kind: "deviation"; ref: ChatRef; index: number; deviation: ArchitectureDeviation };

/** A finding's chat ref: it has no id of its own, so its unit and its place in that unit's list. */
export function findingRef(unitId: string, index: number): ChatRef {
  return { kind: "finding", id: `${unitId}#${index}` };
}

/**
 * The diff lines a finding cites, as `path:line` (new side), once each, in its
 * evidence's order. With `site` (finding kinds on), only where the problem is:
 * its first place in the PR's files. The analysis lists that place first and
 * the places it read to confirm it after, which are links, not marks.
 */
function citedLines(f: Pick<Finding, "evidence">, files: Pick<FileEntry, "path">[], site = false): Set<string> {
  const places = new Set<string>();
  for (const place of f.evidence) {
    const t = resolveCodeTarget(place, { unitIds: new Set(), files });
    if (t?.kind === "file" && t.line !== undefined) {
      places.add(`${t.path}:${t.line}`);
      if (site) break;
    }
  }
  return places;
}

/**
 * The diff lines the units' warnings cite, as `path:line` (new side) to the
 * warnings, so the diff can mark each one in its gutter. A place the diff
 * does not show (a caller outside the PR) has no line to mark; the unit's
 * findings list still carries it. `deviations` (finding kinds with
 * architecture on) mark the line of their code too.
 */
export function warningLines(
  units: Pick<ReviewUnit, "id" | "title" | "findings">[],
  files: Pick<FileEntry, "path">[],
  deviations: ArchitectureDeviation[] = [],
  site = false,
): Map<string, LineFlag[]> {
  const out = new Map<string, LineFlag[]>();
  const add = (key: string, flag: LineFlag) => out.set(key, [...(out.get(key) ?? []), flag]);
  for (const u of units) {
    (u.findings ?? []).forEach((f, i) => {
      if (f.severity !== "warning") return;
      const flag: LineFlag = { text: f.text, ...(f.kind ? { kind: f.kind } : {}), ref: findingRef(u.id, i), unit: { id: u.id, title: u.title }, finding: f };
      for (const key of citedLines(f, files, site)) add(key, flag);
    });
  }
  deviations.forEach((d, index) => {
    const path = resolveDiffPath(d.code.file, files);
    if (path) add(`${path}:${d.code.line}`, { text: d.what, kind: "deviation", ref: { kind: "deviation", id: String(index) }, index, deviation: d });
  });
  return out;
}

/**
 * Warnings of other units that cite a line of this unit's hunks: a finding
 * belongs to the unit whose change causes it, but the line it points at may
 * sit in another, which shows it too.
 */
export function citingFindings(
  detail: Pick<PrDetail, "files"> & { state: { units: ReviewUnit[] } },
  unit: ReviewUnit,
  site = false,
): { unit: ReviewUnit; index: number; finding: Finding }[] {
  const own = new Set(hunkIdsOf(unit));
  const files = detail.files.files;
  const out: { unit: ReviewUnit; index: number; finding: Finding }[] = [];
  for (const u of detail.state.units) {
    if (u.id === unit.id) continue;
    (u.findings ?? []).forEach((f, index) => {
      if (f.severity !== "warning") return;
      const here = [...citedLines(f, files, site)].some((key) => {
        const at = key.lastIndexOf(":");
        const file = files.find((x) => x.path === key.slice(0, at));
        const hunk = file ? hunkAtLine(file.hunks, Number(key.slice(at + 1))) : null;
        return hunk !== null && own.has(hunk);
      });
      if (here) out.push({ unit: u, index, finding: f });
    });
  }
  return out;
}

/** One kind when every flag on the line shares it; mixed or unkinded, none. */
export function lineFlagKind(flags: Pick<LineFlag, "kind">[]): LineFlagKind | undefined {
  const kind = flags[0]?.kind;
  return kind && flags.every((f) => f.kind === kind) ? kind : undefined;
}

/** The hunk showing `line` on the new side, if the diff shows it at all. */
export function hunkAtLine(
  hunks: Pick<Hunk, "id" | "newStart" | "newLines">[],
  line: number,
): string | null {
  const h = hunks.find((x) => line >= x.newStart && line < x.newStart + Math.max(x.newLines, 1));
  return h?.id ?? null;
}

/** The hunk closest to a line outside every hunk: the one whose new-side
 *  range ends nearest to it, before or after. */
export function nearestHunk(hunks: Pick<Hunk, "id" | "newStart" | "newLines">[], line: number): string | null {
  let best: { id: string; d: number } | null = null;
  for (const h of hunks) {
    const end = h.newStart + Math.max(h.newLines, 1) - 1;
    const d = line < h.newStart ? h.newStart - line : Math.max(0, line - end);
    if (!best || d < best.d) best = { id: h.id, d };
  }
  return best?.id ?? null;
}

/** A line of the diff a draft can sit on. */
export interface CommentPlace {
  file: string;
  line: number;
  side: "LEFT" | "RIGHT";
}

/**
 * Where a comment from a finding goes: the first of its places that is a
 * line of the diff, on the new side, or on the old one where only a removed
 * line has it. None when no place is a diff line (a caller outside the PR, a
 * whole file, a glob).
 */
export function commentPlace(places: string[], files: FilesJson): CommentPlace | null {
  for (const place of places) {
    if (place.includes("*")) continue;
    const t = resolveCodeTarget(place, { unitIds: new Set(), files: files.files });
    if (t?.kind !== "file" || t.line === undefined) continue;
    if (isLineInDiff(files, t.path, t.line, "RIGHT")) return { file: t.path, line: t.line, side: "RIGHT" };
    if (isLineInDiff(files, t.path, t.line, "LEFT")) return { file: t.path, line: t.line, side: "LEFT" };
  }
  return null;
}

/**
 * The marked lines in reading order, as `path:line` keys of `warningLines`:
 * each unit's warnings (in `units`' order, each at its site: the first place
 * in the PR's files), then its deviations; a deviation whose unit is not listed comes
 * last. A line marked twice is one stop, where it first comes.
 */
export function findingStops(
  units: Pick<ReviewUnit, "id" | "findings">[],
  files: Pick<FileEntry, "path">[],
  deviations: ArchitectureDeviation[] = [],
): string[] {
  const out = new Set<string>();
  const deviationKey = (d: ArchitectureDeviation) => {
    const path = resolveDiffPath(d.code.file, files);
    return path ? `${path}:${d.code.line}` : null;
  };
  const ids = new Set(units.map((u) => u.id));
  for (const u of units) {
    for (const f of u.findings ?? []) {
      if (f.severity !== "warning") continue;
      for (const key of citedLines(f, files, true)) out.add(key);
    }
    for (const d of deviations) {
      const key = d.code.unit === u.id ? deviationKey(d) : null;
      if (key) out.add(key);
    }
  }
  for (const d of deviations) {
    const key = ids.has(d.code.unit) ? null : deviationKey(d);
    if (key) out.add(key);
  }
  return [...out];
}

/** Unit ids, for the linker's exact-match lookup. */
export const unitIdSet = (units: Pick<ReviewUnit, "id">[]) => new Set(units.map((u) => u.id));

/** A hunk id of the current revision, to the file and first new-side line it opens at. */
export function hunkPlaces(files: Pick<FileEntry, "path" | "hunks">[]): Map<string, { path: string; line: number }> {
  const out = new Map<string, { path: string; line: number }>();
  for (const f of files) for (const h of f.hunks) out.set(h.id, { path: f.path, line: h.newStart });
  return out;
}

/**
 * The CodeLinkContext provider for one PR: code spans naming a unit id open
 * that unit and read as its number and title; spans naming a diff file (with
 * an optional line) open the file; a hunk id reads as `file.go:18` and opens
 * that hunk. Used by the chat and by the brief and
 * sidebar, where a ripple unit's summary names its driving unit by id.
 */
export function codeLinker(
  detail: PrDetail | undefined,
  open: { onOpenUnit?: (unitId: string) => void; onOpenFile?: (path: string, line?: number) => void },
): ((text: string) => CodeLink | null) | null {
  const { onOpenUnit, onOpenFile } = open;
  if (!detail || (!onOpenUnit && !onOpenFile)) return null;
  const units = new Map(detail.state.units.map((u) => [u.id, u]));
  const numbers = unitDisplayNumbers(detail.state.units);
  const ctx = { unitIds: onOpenUnit ? unitIdSet(detail.state.units) : new Set<string>(), files: detail.files.files };
  const hunks = onOpenFile ? hunkPlaces(detail.files.files) : new Map<string, { path: string; line: number }>();
  return (text: string): CodeLink | null => {
    const hunk = hunks.get(text.trim());
    if (hunk && onOpenFile) {
      const at = `${hunk.path.split("/").pop()}:${hunk.line}`;
      return {
        kind: "hunk",
        title: `Hunk at ${hunk.path}, line ${hunk.line}`,
        code: at,
        onOpen: () => onOpenFile(hunk.path, hunk.line),
      };
    }
    const target = resolveCodeTarget(text, ctx);
    if (target?.kind === "unit" && onOpenUnit) {
      const unit = units.get(target.unitId)!;
      const n = numbers.get(unit.id);
      const title = unit.title.replace(/`/g, "");
      return {
        kind: "unit",
        title: `${n !== undefined ? `Unit ${n}` : "Unit"}: ${title}`,
        label: { number: n, text: title },
        onOpen: () => onOpenUnit(unit.id),
      };
    }
    if (target?.kind === "file" && onOpenFile) {
      return {
        kind: "file",
        title: target.line !== undefined ? `${target.path}, line ${target.line}` : target.path,
        onOpen: () => onOpenFile(target.path, target.line),
      };
    }
    return null;
  };
}
