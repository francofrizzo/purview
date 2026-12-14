/**
 * Hunks of the current revision that no live unit claims — the "Not in any
 * unit" group. Two ways to end up here: the analysis explicitly left a hunk
 * unassigned, or (far more common) a refresh landed new hunks and no analysis
 * has placed them yet, e.g. because the PR is archived and auto-analysis
 * skipped it. Either way the hunk exists in `files` and in no unit's
 * `hunks`, so one set difference covers both.
 *
 * Husks (`state.removedUnits`) never cover anything: their hunks left the PR.
 */

import { isRemovedUnit, type FileEntry, type PrDetail } from "../api/types";
import { filesOf } from "./units";

/**
 * Reserved selection id for the pseudo-unit. Real unit ids are the skill's
 * kebab-case slugs, so the underscores can never collide with one.
 */
export const UNPLACED_ID = "__unplaced__";

/**
 * Files with no hunks (a pure rename, a binary, a mode change) no live unit
 * holds in its `files`, in file order. Generated ones are Purview's and never
 * unplaced.
 */
export function unplacedFiles(detail: Pick<PrDetail, "files" | "state">): FileEntry[] {
  const held = new Set(detail.state.units.filter((u) => !isRemovedUnit(u)).flatMap(filesOf));
  return detail.files.files.filter((f) => f.hunks.length === 0 && !f.generated && !held.has(f.path));
}

/** Unplaced hunk ids, in file order (the order the files view shows them). */
export function unplacedHunkIds(detail: Pick<PrDetail, "files" | "state">): string[] {
  const covered = new Set<string>();
  // `state.units` is live-only already (the client adapter splits husks off);
  // the filter is the backstop, same as unitDisplayOrder's.
  for (const u of detail.state.units) {
    if (isRemovedUnit(u)) continue;
    for (const { id } of u.hunks) covered.add(id);
  }
  const out: string[] = [];
  for (const f of detail.files.files) {
    for (const h of f.hunks) if (!covered.has(h.id)) out.push(h.id);
  }
  return out;
}
