import { CHANGELOG_TEXT_MAX, STATE_SHAPE_VERSION, isRemovedUnit } from "./schemas.js";
import { GENERATED_UNIT_ID, buildGeneratedUnit, isGeneratedUnit } from "./generated.js";
import { filesOf, holdsAnything, hunkIdsOf, normalizeHunks, skipOf, toHunkEntry, upsertHunks } from "./units.js";
import { upcastEvent } from "./upcast.js";
import type { Architecture } from "./architecture.js";
import type {
  BehaviorChange,
  Concept,
  FileNotes,
  ReviewUnit,
  ReviewUnitPatch,
  ReviewerEvent,
  State,
  HunkState,
  FileRollup,
  HunkEntry,
  UnitChangelogEntry,
} from "./schemas.js";

export function initialState(): State {
  return {
    shapeVersion: STATE_SHAPE_VERSION,
    currentRevision: 0,
    revisions: [],
    summary: "",
    units: [],
    hunks: {},
    files: [],
    unassignedHunkIds: [],
    generated: [],
    archived: [],
    reviewSubmissions: [],
    corrections: [],
  };
}

function freshHunkState(): HunkState {
  return { viewed: false, changedSinceViewed: false };
}

/** A unit given hunks (or files without any) again is no longer a husk. */
function reviveIfPopulated(unit: ReviewUnit): ReviewUnit {
  if (!holdsAnything(unit)) return unit;
  if (!isRemovedUnit(unit) && unit.readBeforeRemoval === undefined) return unit;
  const next = { ...unit };
  delete next.removedAtRevision;
  delete next.readBeforeRemoval;
  return next;
}

/**
 * A fresh analysis replaces the units, but the per-revision changelog is
 * history the reader cannot get back: each new unit inherits the entries of
 * the old units that held its hunks (largest overlap first). An entry the
 * payload itself carries for a revision wins; when two old units contributed
 * different notes for one revision, both are kept, joined.
 */
export function carryChangelogs(prev: readonly ReviewUnit[], next: ReviewUnit[]): ReviewUnit[] {
  const byHunk = new Map<string, ReviewUnit>();
  for (const u of prev) for (const id of hunkIdsOf(u)) byHunk.set(id, u);
  if (byHunk.size === 0) return next;
  return next.map((unit) => {
    const overlap = new Map<ReviewUnit, number>();
    for (const id of hunkIdsOf(unit)) {
      const old = byHunk.get(id);
      if (old?.changelog?.length) overlap.set(old, (overlap.get(old) ?? 0) + 1);
    }
    if (overlap.size === 0) return unit;
    const sources = [...overlap.entries()].sort((a, b) => b[1] - a[1]).map(([u]) => u);
    const texts = new Map<number, string[]>();
    for (const src of sources) {
      for (const e of src.changelog ?? []) {
        const list = texts.get(e.revision) ?? [];
        if (!list.includes(e.text)) list.push(e.text);
        texts.set(e.revision, list);
      }
    }
    let changelog = unit.changelog ?? [];
    for (const [revision, list] of texts) {
      if (changelog.some((e) => e.revision === revision)) continue;
      changelog = upsertChangelog(changelog, revision, list.join("; ").slice(0, CHANGELOG_TEXT_MAX));
    }
    return { ...unit, changelog };
  });
}

/**
 * `changelog` with `text` recorded for `revision`: one entry per revision, so
 * a re-run for the same revision replaces its entry instead of adding one.
 * Oldest first.
 */
export function upsertChangelog(
  changelog: UnitChangelogEntry[] | undefined,
  revision: number,
  text: string,
): UnitChangelogEntry[] {
  return [...(changelog ?? []).filter((e) => e.revision !== revision), { revision, text }].sort(
    (a, b) => a.revision - b.revision,
  );
}

/**
 * Merge a unit patch. `hunks` replaces the list; otherwise `removeHunkIds`
 * then `addHunks` (an upsert by id, see ReviewUnitPatchSchema) edit it in
 * place. The patch-only `changelogEntry` lands in `changelog`.
 */
function applyUnitPatch(unit: ReviewUnit, patch: ReviewUnitPatch, revision: number): ReviewUnit {
  const { changelogEntry, hunks, addHunks, removeHunkIds, ...fields } = patch;
  // Bare ids only reach here from an event built by hand (tests), never a parsed one.
  const entries = (list: readonly (string | HunkEntry)[]) => list.map(toHunkEntry);
  let list = hunks ? entries(hunks) : entries(unit.hunks);
  if (removeHunkIds) {
    const gone = new Set(removeHunkIds);
    list = list.filter((h) => !gone.has(h.id));
  }
  if (addHunks) list = upsertHunks(list, entries(addHunks));
  const next = { ...unit, ...fields, hunks: list } as ReviewUnit;
  // `diagram: null` in a patch drops the diagram.
  if (fields.diagram === null) delete next.diagram;
  if (changelogEntry) next.changelog = upsertChangelog(next.changelog, revision, changelogEntry);
  return normalizeHunks(next);
}

function recomputeRollups(state: State): void {
  // Skipped hunks (`skip: true`, see HunkEntrySchema) are not reading work:
  // a file whose hunks are all skipped has nothing to view.
  const skipped = skippedHunkIds(state);
  state.files = state.files.map((f): FileRollup => {
    const counted = f.hunkIds.filter((id) => !skipped.has(id));
    const states = counted.map((id) => state.hunks[id] ?? freshHunkState());
    const viewedCount = states.filter((s) => s.viewed).length;
    return {
      ...f,
      total: counted.length,
      viewedCount,
      viewed: counted.length > 0 && viewedCount === counted.length,
      changedSinceViewed: states.some((s) => s.changedSinceViewed),
    };
  });
}

/**
 * Re-establish the generated-unit invariant on `state` (in place): every hunk
 * of the current revision's generated files (`state.generated`) sits in the
 * one fixed `generated` unit, placed last, and nowhere else — not in another
 * unit, not in `unassignedHunkIds`. The unit is rebuilt from scratch each
 * time, so it can never drift, become a husk, or carry analysis fields; with
 * no generated hunks it does not exist.
 *
 * A unit that only ever held generated hunks (an analysis written before this
 * existed grouped the lockfiles itself) is dropped rather than left empty. A
 * hunk that stops being generated simply leaves the unit: it is then in no
 * unit, exactly like a new hunk, so the incremental analysis classifies it.
 */
function applyGenerated(state: State): void {
  const paths = new Set(state.generated.map((g) => g.path));
  const genIds: string[] = [];
  for (const f of state.files) if (paths.has(f.path)) genIds.push(...f.hunkIds);
  const gen = new Set(genIds);

  const others: ReviewUnit[] = [];
  for (const u of state.units) {
    if (isGeneratedUnit(u)) continue;
    if (isRemovedUnit(u) || !u.hunks.some((h) => gen.has(h.id))) {
      others.push(u);
      continue;
    }
    const hunks = u.hunks.filter((h) => !gen.has(h.id));
    if (holdsAnything({ hunks, files: u.files })) others.push({ ...u, hunks });
  }
  if (genIds.length > 0) {
    const order = others.reduce((m, u) => Math.max(m, u.order + 1), 0);
    others.push(buildGeneratedUnit(state.generated, genIds, order));
  }
  state.units = others;
  if (state.unassignedHunkIds.some((id) => gen.has(id))) {
    state.unassignedHunkIds = state.unassignedHunkIds.filter((id) => !gen.has(id));
  }
}

/** A unit as analysis sends it: Purview's own `origin` never comes from there. */
function fromAnalysis<T extends { origin?: unknown }>(unit: T): Omit<T, "origin"> {
  const { origin: _origin, ...rest } = unit;
  void _origin;
  return rest;
}

/**
 * Apply a shape change: each view present in `shape` is replaced (or dropped
 * on `null`); an absent one is left as it was.
 */
function applyShape(
  state: State,
  shape: { summary?: string; fileNotes?: FileNotes | null; concepts?: Concept[] | null; behaviorChanges?: BehaviorChange[] | null;
    architecture?: Architecture | null },
  revision: number,
): void {
  if (shape.summary !== undefined) state.summary = shape.summary;
  if (shape.fileNotes !== undefined) {
    if (shape.fileNotes) state.fileNotes = shape.fileNotes;
    else delete state.fileNotes;
  }
  if (shape.concepts !== undefined) {
    if (shape.concepts) state.concepts = shape.concepts;
    else delete state.concepts;
  }
  if (shape.behaviorChanges !== undefined) {
    if (shape.behaviorChanges) state.behaviorChanges = shape.behaviorChanges;
    else delete state.behaviorChanges;
  }
  if (shape.architecture !== undefined) {
    if (shape.architecture) state.architecture = shape.architecture;
    else delete state.architecture;
  }
  if (state.fileNotes || state.concepts || state.behaviorChanges || state.architecture) state.shapeRevision = revision;
  else delete state.shapeRevision;
}

/** Apply one event to a state, returning a new state (input is not mutated). */
export function applyEvent(prev: State, event: ReviewerEvent): State {
  return applyEvents(prev, [event]);
}

/** Apply a batch without mutating either the snapshot or its event payloads. */
export function applyEvents(prev: State, events: ReviewerEvent[]): State {
  const [state, ownedEvents] = structuredClone([prev, events]) as [State, ReviewerEvent[]];
  return ownedEvents.reduce(applyEventInPlace, state);
}

/** Private mutable step: callers must own the state and event payloads. */
/** `path:12`, `path:~12`, `path:12-40` as a finding cites a place (an en dash too). */
const CITATION = /((?:\.\/)?[^\s:`,;()'"]+):(~?)(\d+)(?:(\s*[-–]\s*~?)(\d+))?/g;

/**
 * A kept finding's citations of lines inside a hunk that moved, renumbered to
 * where that code sits now. A line outside the unit's moved hunks is left as
 * written: nothing records where it went.
 */
function shiftCitations(
  findings: NonNullable<ReviewUnit["findings"]>,
  moves: { file: string; from: [number, number]; by: number }[],
): NonNullable<ReviewUnit["findings"]> {
  if (moves.length === 0) return findings;
  const moveOf = (written: string, line: number) =>
    moves.find(
      (m) =>
        (m.file === written.replace(/^\.\//, "") || m.file.endsWith(`/${written}`)) &&
        line >= m.from[0] &&
        line <= m.from[1],
    );
  const renumber = (text: string) =>
    text.replace(CITATION, (whole, p: string, tilde: string, a: string, dash?: string, b?: string) => {
      const start = Number(a);
      const by = moveOf(p, start)?.by ?? 0;
      if (b === undefined) return by ? `${p}:${tilde}${start + by}` : whole;
      const endBy = moveOf(p, Number(b))?.by ?? by;
      return by || endBy ? `${p}:${tilde}${start + by}${dash}${Number(b) + endBy}` : whole;
    });
  return findings.map((f) => ({ ...f, text: renumber(f.text), evidence: f.evidence.map(renumber) }));
}

function applyEventInPlace(state: State, event: ReviewerEvent): State {
  switch (event.type) {
    case "pr-initialized": {
      state.pr = {
        host: event.host,
        owner: event.owner,
        repo: event.repo,
        number: event.number,
        url: event.url,
        title: event.title,
      };
      break;
    }

    case "pr-retitled": {
      if (state.pr) state.pr.title = event.title;
      break;
    }

    case "revision-added": {
      state.revisions = state.revisions.filter(
        (r) => r.revision !== event.revision,
      );
      state.revisions.push({
        revision: event.revision,
        baseSha: event.baseSha,
        headSha: event.headSha,
        mergeBase: event.mergeBase,
        baseOnly: event.baseOnly ?? false,
        addedAt: event.ts,
      });
      state.revisions.sort((a, b) => a.revision - b.revision);
      const fromRevision = state.currentRevision;
      state.currentRevision = event.revision;

      // A husk (see ReviewUnit.removedAtRevision) lives for exactly one
      // revision: the one that emptied it. Any later revision deletes it.
      // Re-adding the *same* revision keeps it, so a replayed event is a no-op.
      state.units = state.units.filter(
        (u) =>
          !(isRemovedUnit(u) && !holdsAnything(u) && u.removedAtRevision !== event.revision),
      );

      const previousHunks = state.hunks;
      const nextHunks: Record<string, HunkState> = {};
      /**
       * old hunk id -> every new hunk whose predecessor it is. Usually one; a
       * containment match (MigrationEntry.match) can give an old hunk several
       * successors — the halves of a split hunk.
       */
      const idRemap = new Map<string, string[]>();
      /**
       * old hunk id -> how it migrated; used for the findings staleness rule.
       * With several successors, any non-identical one wins: the code under
       * the finding moved for at least part of it.
       */
      const statusByOldId = new Map<string, string>();
      /**
       * old hunk id -> where it sat and how far it moved (MigrationEntry.moved).
       * Only from the revision the report moved from: a replayed revision
       * already moved its marks.
       */
      const movedByOldId = new Map<string, { file: string; from: [number, number]; by: number }>();
      const fromHere = event.migration?.previousRevision === fromRevision;
      for (const entry of fromHere ? event.migration!.entries : []) {
        if (entry.moved && entry.previousHunkId) movedByOldId.set(entry.previousHunkId, { file: entry.file, ...entry.moved });
      }
      const noteStatus = (oldId: string, status: string) => {
        const had = statusByOldId.get(oldId);
        if (had === undefined || had === "identical") statusByOldId.set(oldId, status);
      };

      // Which live unit held each outgoing hunk, so an archived hunk remembers
      // the unit it left (`changedUnits` reads it back).
      const unitOfOldHunk = new Map<string, string>();
      for (const u of state.units) {
        if (isRemovedUnit(u)) continue;
        for (const h of u.hunks) unitOfOldHunk.set(h.id, u.id);
      }

      if (event.migration) {
        for (const entry of event.migration.entries) {
          if (entry.status === "archived") noteStatus(entry.hunkId, "archived");
          else if (entry.previousHunkId) noteStatus(entry.previousHunkId, entry.status);
          if (entry.status === "archived") {
            state.archived.push({
              hunkId: entry.hunkId,
              file: entry.file,
              archivedAtRevision: event.revision,
              wasViewed: entry.wasViewed ?? false,
              unitId: unitOfOldHunk.get(entry.hunkId),
            });
            continue;
          }
          if (entry.status === "new") {
            const s = freshHunkState();
            s.migration = "new";
            if (event.baseOnly) {
              s.defaultAttention = "skip";
              s.defaultAttentionWhy = "base moved";
            }
            nextHunks[entry.hunkId] = s;
            continue;
          }
          const old = entry.previousHunkId
            ? previousHunks[entry.previousHunkId]
            : undefined;
          const carried: HunkState = {
            ...(old ?? freshHunkState()),
            predecessorId: entry.previousHunkId,
            migration: entry.status,
            changedSinceViewed:
              entry.changedSinceViewed ?? old?.changedSinceViewed ?? false,
          };
          // A changed-since-viewed hunk is no longer viewed: the reader saw
          // an earlier version of it, and "viewed" gating (readiness, the
          // progress bar, space-to-next-unviewed) must bring them back. The
          // flag itself stays on so the UI can say *why* it needs a re-read;
          // re-viewing clears both (see "hunk-viewed"). `viewedAtRevision` is
          // kept: it is the baseline the diff-of-diffs view compares against,
          // i.e. the version the reader actually read.
          if (carried.changedSinceViewed && carried.viewed) {
            carried.viewed = false;
          }
          nextHunks[entry.hunkId] = carried;
          if (entry.previousHunkId) {
            const successors = idRemap.get(entry.previousHunkId) ?? [];
            successors.push(entry.hunkId);
            idRemap.set(entry.previousHunkId, successors);
          }
        }
      } else {
        for (const f of event.files) {
          for (const id of f.hunkIds) {
            nextHunks[id] = previousHunks[id] ?? freshHunkState();
          }
        }
      }

      // Any hunk listed in the revision but missing from the migration report
      // (defensive) gets a fresh state.
      for (const f of event.files) {
        for (const id of f.hunkIds) nextHunks[id] ??= freshHunkState();
      }

      state.hunks = nextHunks;

      if (idRemap.size > 0 || event.migration) {
        const live = new Set(Object.keys(nextHunks));
        // Successors of one old hunk go in new-revision order, at its place.
        const position = new Map<string, number>();
        for (const f of event.files) for (const id of f.hunkIds) position.set(id, position.size);
        for (const successors of idRemap.values()) {
          if (successors.length > 1)
            successors.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));
        }
        // Each new hunk has exactly one predecessor (MigrationEntry.previousHunkId),
        // so remapping never puts one new hunk in two units: in a merge, the
        // unit of the recorded predecessor (the larger contributor) keeps it
        // and the other unit's old hunk is archived.
        const remap = (ids: string[]) =>
          Array.from(
            new Set(ids.flatMap((id) => idRemap.get(id) ?? [id]).filter((id) => live.has(id))),
          );
        // Findings are verified against a specific hunk body. A hunk that
        // migrated `identical` is byte-for-byte the same code, so what was
        // verified about it is still true and the findings carry. Anything
        // else — fuzzy, renamed, archived, or a hunk the report never
        // mentioned — means the code under the finding moved, so the finding
        // is stale and is dropped rather than re-asserted; the incremental
        // re-analysis of the new/changed hunks re-verifies it if it still
        // holds. Simplest rule that can never leave a stale claim on screen.
        const findingsSurvive = (unit: ReviewUnit): boolean =>
          event.migration !== undefined &&
          unit.hunks.every((h) => statusByOldId.get(h.id) === "identical");
        // An entry follows its hunk to the successor (the first of several
        // keeps the entry; the rest are ordinary hunks); one whose hunk left
        // the PR goes with it. What it says survives only as far as the code
        // it was said about did: a heart stays the heart (its why may need a
        // refresh, which the incremental run does for changed units) but a
        // segment's line range is dropped unless the hunk is byte-for-byte
        // the same, since anything else may have moved the numbering; `skip`
        // and a label are claims about the body ("nothing to read here",
        // "what this is"), so like findings they survive only an `identical`
        // match.
        const remapEntry = (e: HunkEntry): HunkEntry[] => {
          const successors = (idRemap.get(e.id) ?? [e.id]).filter((id) => live.has(id));
          const identical = statusByOldId.get(e.id) === "identical";
          // The same code on other lines: its ranges move with it.
          const by = movedByOldId.get(e.id)?.by ?? 0;
          const shift = <T extends { lines?: [number, number] }>(s: T): T =>
            s.lines && by ? { ...s, lines: [s.lines[0] + by, s.lines[1] + by] } : s;
          return successors.map((id, i) => {
            if (i > 0) return { id };
            const entry: HunkEntry = { id };
            if (identical) {
              if (e.label) entry.label = e.label;
              if (e.skip) entry.skip = true;
              if (e.heart) entry.heart = e.heart.map(shift);
            } else if (e.heart) {
              // Ranges gone, the segments collapse to one whole-hunk segment
              // carrying the first why.
              entry.heart = [{ why: e.heart[0].why }];
            }
            if (e.risks) entry.risks = identical ? e.risks.map(shift) : e.risks.map(({ flag, why }) => ({ flag, why }));
            return entry;
          });
        };
        // A file without hunks stays in its unit while it still has none.
        const bare = new Set(event.files.filter((f) => f.hunkIds.length === 0).map((f) => f.path));
        state.units = state.units.map((u) => {
          const keepFindings = u.findings?.length ? findingsSurvive(u) : false;
          const next: ReviewUnit = normalizeHunks({ ...u, hunks: u.hunks.flatMap(remapEntry) });
          if (u.files) {
            const files = u.files.filter((p) => bare.has(p));
            if (files.length) next.files = files;
            else delete next.files;
          }
          if (!keepFindings) delete next.findings;
          else next.findings = shiftCitations(next.findings!, u.hunks.flatMap((h) => movedByOldId.get(h.id) ?? []));
          // Every hunk of the unit left the PR: keep it as a visible husk for
          // this one revision (title, summary, kind, attention intact) so the
          // reader sees the decision was dropped rather than it vanishing.
          // `readBeforeRemoval` is judged on the hunk states *before* this
          // revision — afterwards those hunks no longer exist.
          if (holdsAnything(u) && !holdsAnything(next)) {
            next.removedAtRevision = event.revision;
            next.readBeforeRemoval = u.hunks.every((h) => previousHunks[h.id]?.viewed === true);
          }
          return next;
        });
        state.unassignedHunkIds = remap(state.unassignedHunkIds);
      }

      const previousRollups = new Map(state.files.map((f) => [f.path, f]));
      state.files = event.files.map((f) => ({
        path: f.path,
        hunkIds: f.hunkIds,
        viewedCount: 0,
        total: f.hunkIds.length,
        viewed: false,
        changedSinceViewed: false,
        syncedToGithub: previousRollups.get(f.path)?.syncedToGithub,
      }));
      state.lastMigration = event.migration;
      state.generated = event.generated ?? [];
      if (event.generated) state.generatedRevision = event.revision;
      else delete state.generatedRevision;
      applyGenerated(state);
      break;
    }

    case "analysis-set": {
      state.summary = event.summary;
      // A full analysis replaces every unit, so husks drop out unless re-sent;
      // one re-sent with hunks is a live unit again.
      // The generated unit is Purview's, not the analysis's: one in the
      // payload (an import, a model echoing it) is dropped and rebuilt.
      state.units = carryChangelogs(
        state.units,
        event.units
          .filter((u) => !isGeneratedUnit(u))
          .map((u) => normalizeHunks(reviveIfPopulated(fromAnalysis(u) as ReviewUnit))),
      );
      state.unassignedHunkIds = [...(event.unassigned ?? [])];
      state.analysisRevision = event.revision;
      state.analysisOrigin = event.origin;
      // A full analysis replaces the shape too: a view it drew none of is gone.
      applyShape(
        state,
        {
          fileNotes: event.fileNotes ?? null,
          concepts: event.concepts ?? null,
          behaviorChanges: event.behaviorChanges ?? null,
          architecture: event.architecture ?? null,
        },
        event.revision,
      );
      applyGenerated(state);
      break;
    }

    case "shape-set": {
      applyShape(state, event, event.revision);
      break;
    }

    case "unit-updated": {
      // Never patched: it is rebuilt from the classification (and the CLI
      // refuses such a patch before it gets here).
      if (event.unitId === GENERATED_UNIT_ID) break;
      const patch = fromAnalysis(event.patch);
      const idx = state.units.findIndex((u) => u.id === event.unitId);
      if (idx === -1) {
        const blank: ReviewUnit = {
          id: event.unitId,
          title: "",
          summary: "",
          kind: "wiring",
          attention: "skim",
          attentionWhy: "",
          riskFlags: [],
          hunks: [],
          order: state.units.length,
        };
        state.units.push(reviveIfPopulated(applyUnitPatch(blank, patch, state.currentRevision)));
      } else {
        state.units[idx] = reviveIfPopulated(applyUnitPatch(state.units[idx], patch, state.currentRevision));
      }
      // A patch may have claimed a generated hunk, or appended a unit after
      // the generated one; both are put right.
      if (state.generated.length > 0) applyGenerated(state);
      break;
    }

    case "hunk-viewed": {
      const s = state.hunks[event.hunkId] ?? freshHunkState();
      state.hunks[event.hunkId] = {
        ...s,
        viewed: true,
        viewedAtRevision: event.revision,
        changedSinceViewed: false,
      };
      break;
    }

    case "hunk-unviewed": {
      const s = state.hunks[event.hunkId] ?? freshHunkState();
      state.hunks[event.hunkId] = {
        ...s,
        viewed: false,
        viewedAtRevision: undefined,
        changedSinceViewed: false,
      };
      break;
    }

    case "unit-viewed": {
      const unit = state.units.find((u) => u.id === event.unitId);
      if (unit) {
        for (const id of hunkIdsOf(unit)) {
          const s = state.hunks[id] ?? freshHunkState();
          state.hunks[id] = {
            ...s,
            viewed: true,
            viewedAtRevision: event.revision ?? state.currentRevision,
            changedSinceViewed: false,
          };
        }
      }
      break;
    }

    case "classification-corrected": {
      state.corrections.push({
        hunkId: event.hunkId,
        from: event.from,
        to: event.to,
        note: event.note ?? "",
        ts: event.ts,
      });
      break;
    }

    case "file-synced-github": {
      const f = state.files.find((x) => x.path === event.file);
      if (f) f.syncedToGithub = event.viewed;
      break;
    }

    case "analysis-started": {
      state.analysisRun = {
        revision: event.revision,
        status: "running",
        startedAt: event.ts,
      };
      break;
    }

    case "analysis-finished": {
      // A finish with no matching start (log truncated, or the start predates
      // this event type) still records a terminal run rather than dropping it.
      state.analysisRun = {
        revision: event.revision,
        status: event.status,
        startedAt: state.analysisRun?.startedAt ?? event.ts,
        finishedAt: event.ts,
        error: event.error,
      };
      break;
    }

    case "review-submitted": {
      // Append-only: a PR can be reviewed several times (approve, then a new
      // round after a force-push). `reviewSubmissions` may be absent on a
      // state built before this event existed, so default it here too.
      state.reviewSubmissions = [
        ...(state.reviewSubmissions ?? []),
        {
          event: event.event,
          url: event.url,
          commentCount: event.commentCount ?? 0,
          ts: event.ts,
          revision: state.currentRevision,
        },
      ];
      break;
    }

    case "revision-discarded":
      // Consumed by `withoutDiscarded` before the fold reaches the reducer.
      break;

    case "revision-advanced": {
      // Only the revision in force moves; its hunks, units and reading stay.
      if (event.revision !== state.currentRevision) break;
      const rev = state.revisions.find((r) => r.revision === event.revision);
      if (!rev) break;
      rev.baseSha = event.baseSha;
      rev.headSha = event.headSha;
      rev.mergeBase = event.mergeBase;
      rev.advances = (rev.advances ?? 0) + 1;
      rev.advancedAt = event.ts;
      break;
    }

    case "revision-summarized": {
      // A summary for a revision the (filtered) log never added is dropped:
      // there is no entry to hang it on.
      const rev = state.revisions.find((r) => r.revision === event.revision);
      if (rev) rev.summary = event.text;
      break;
    }

    case "generated-classified": {
      if (event.revision !== state.currentRevision) break;
      state.generated = event.files;
      state.generatedRevision = event.revision;
      applyGenerated(state);
      break;
    }
  }

  recomputeRollups(state);
  pruneUnitFiles(state);
  return state;
}

/**
 * After any event, a unit's `files` (ReviewUnit.files) names only files of
 * the current revision that have no hunks and are not generated, each in one
 * unit (the first by order; husks and the generated unit hold none), and its
 * `fileOrder` only files it holds, a hunk's or its own. Paths that no longer
 * qualify (the file left the unit, was renamed, gained hunks, or was never
 * there) are dropped, lists deduped, and an emptied key removed. Units are
 * replaced only when something changes, so untouched state keeps its identity.
 */
export function pruneUnitFiles(state: State): void {
  const owners = new Map<string, string>();
  for (const f of state.files) for (const id of f.hunkIds) owners.set(id, f.path);
  const generated = new Set(state.generated.map((g) => g.path));
  const bare = new Set(state.files.filter((f) => f.hunkIds.length === 0 && !generated.has(f.path)).map((f) => f.path));
  const claimed = new Set<string>();
  const byOrder = state.units
    .filter((u) => u.files && !isRemovedUnit(u) && !isGeneratedUnit(u))
    .sort((a, b) => a.order - b.order);
  const filesFor = new Map<ReviewUnit, string[]>();
  for (const u of byOrder) {
    const kept = u.files!.filter((p) => bare.has(p) && !claimed.has(p) && claimed.add(p));
    filesFor.set(u, kept);
  }
  state.units = state.units.map((u) => {
    let next = u;
    if (u.files) {
      const kept = filesFor.get(u) ?? [];
      if (kept.length !== u.files.length || kept.length === 0) {
        next = { ...next, files: kept };
        if (kept.length === 0) delete next.files;
      }
    }
    if (!next.fileOrder) return next;
    const touched = new Set(next.hunks.map((h) => owners.get(h.id)).filter((p): p is string => p !== undefined));
    for (const p of filesOf(next)) touched.add(p);
    const order = next.fileOrder;
    const kept = order.filter((p, i) => touched.has(p) && order.indexOf(p) === i);
    if (kept.length === order.length && kept.length > 0) return next;
    next = { ...next, fileOrder: kept };
    if (kept.length === 0) delete next.fileOrder;
    return next;
  });
}

/**
 * Events that record something that already happened on GitHub. Discarding a
 * revision cannot undo them, so they survive it (see `withoutDiscarded`).
 */
const SURVIVES_DISCARD: ReadonlySet<ReviewerEvent["type"]> = new Set([
  "review-submitted",
  "file-synced-github",
]);

/**
 * The log as if every discarded revision had never been added: a
 * `revision-discarded {revision: N}` drops everything from N's (last)
 * `revision-added` up to itself, except SURVIVES_DISCARD events. Position is
 * what counts, not per-event revision fields — `unit-updated` and
 * `classification-corrected` carry none. Runs over the already-filtered list,
 * so discarding N and then N-1 unwinds both, and a discard naming a revision
 * that is not in the (filtered) log is a no-op. The discard events themselves
 * are consumed here; the reducer never sees them.
 */
export function withoutDiscarded(events: ReviewerEvent[]): ReviewerEvent[] {
  const out: ReviewerEvent[] = [];
  for (const event of events) {
    if (event.type !== "revision-discarded") {
      out.push(event);
      continue;
    }
    let from = out.length - 1;
    while (from >= 0) {
      const e = out[from];
      if (e.type === "revision-added" && e.revision === event.revision) break;
      from--;
    }
    if (from === -1) continue;
    const kept = out.slice(from).filter((e) => SURVIVES_DISCARD.has(e.type));
    out.splice(from, out.length - from, ...kept);
  }
  return out;
}

/**
 * The number the next `revision-added` gets: one past every revision the log
 * ever added, discarded ones included. Analysis jobs, caches and the
 * `revisions/<n>/` dirs are keyed by number, so a number is never reused.
 */
export function nextRevisionNumber(events: ReviewerEvent[]): number {
  let max = 0;
  for (const e of events) {
    if (e.type === "revision-added" || e.type === "revision-discarded") {
      max = Math.max(max, e.revision);
    }
  }
  return max + 1;
}

/**
 * Pure fold: events -> state.json. state.json is always rebuildable from
 * this. Every event goes through the upcaster first (cheap, idempotent), so
 * a literal event in an older shape folds like one read from the log.
 */
export function fold(events: ReviewerEvent[]): State {
  const current = events.map((e) => upcastEvent(e) as ReviewerEvent);
  return applyEvents(initialState(), withoutDiscarded(current));
}

/**
 * Revisions before the current one that are still on record, newest first —
 * what to walk when looking back through history. Never counts down by
 * number: a discarded revision's files stay on disk but are not history.
 */
export function priorRevisions(state: Pick<State, "revisions" | "currentRevision">): number[] {
  return state.revisions
    .map((r) => r.revision)
    .filter((n) => n < state.currentRevision)
    .sort((a, b) => b - a);
}

/* --------------------------------------------------------------- selectors */

export interface UnitProgress {
  unitId: string;
  title: string;
  attention: string;
  kind: string;
  viewed: number;
  total: number;
  complete: boolean;
  changed: boolean;
}

/** Units still in the PR — everything but husks (see ReviewUnit.removedAtRevision). */
export function liveUnits(state: Pick<State, "units">): ReviewUnit[] {
  return state.units.filter((u) => !isRemovedUnit(u));
}

/**
 * Live units the analysis wrote: everything but husks and Purview's own
 * `generated` unit. "Has this PR been analyzed?" is whether this is empty —
 * the generated unit exists before any analysis runs.
 */
export function analysisUnits(state: Pick<State, "units">): ReviewUnit[] {
  return state.units.filter((u) => !isRemovedUnit(u) && !isGeneratedUnit(u));
}

/** Husks: units every hunk of which left the PR in the current revision. */
export function removedUnits(state: Pick<State, "units">): ReviewUnit[] {
  return state.units.filter(isRemovedUnit);
}

/** Hunk ids in Purview's generated unit (generated files and lockfiles). */
export function generatedHunkIds(state: Pick<State, "units">): Set<string> {
  return new Set(state.units.filter((u) => !isRemovedUnit(u) && isGeneratedUnit(u)).flatMap(hunkIdsOf));
}

/**
 * Hunk ids the analysis marked skippable (`skip: true`) across live units:
 * the reader need not read them, so no progress total counts them. They keep
 * their own `viewed` flag.
 */
export function skippedHunkIds(state: Pick<State, "units">): Set<string> {
  return new Set(liveUnits(state).flatMap((u) => skipOf(u).map((h) => h.id)));
}

/**
 * Hunks no progress total owes: generated ones, ones a unit marks skip, and
 * the hunks of skip units. Skip, a hunk or a whole unit, is never owed; it
 * keeps its own `viewed` flag and shows where it lives (the Skip group, the
 * progress bar's skip part). A hunk a must-read or skim unit also claims
 * unmarked is owed.
 */
export function unowedHunkIds(state: Pick<State, "units">): Set<string> {
  const out = generatedHunkIds(state);
  const owed = new Set<string>();
  for (const u of analysisUnits(state)) {
    for (const h of u.hunks) {
      if (h.skip || u.attention === "skip") out.add(h.id);
      else owed.add(h.id);
    }
  }
  for (const id of owed) out.delete(id);
  return out;
}

/**
 * Per-unit progress over the analysis's units; husks count toward nothing,
 * and neither does the generated unit (it is not reading work, and a PR
 * whose only unit it is has not been analyzed). Skipped hunks are left out of
 * every unit's total: one whose hunks are all skipped has total 0 and is not
 * complete, like an empty unit.
 */
export function unitProgress(state: State): UnitProgress[] {
  return analysisUnits(state)
    .sort((a, b) => a.order - b.order)
    .map((u) => {
      const counted = u.hunks.filter((h) => !h.skip).map((h) => h.id);
      const states = counted.map((id) => state.hunks[id]).filter(Boolean);
      const viewed = states.filter((s) => s!.viewed).length;
      return {
        unitId: u.id,
        title: u.title,
        attention: u.attention,
        kind: u.kind,
        viewed,
        total: counted.length,
        complete: counted.length > 0 && viewed === counted.length,
        changed: states.some((s) => s!.changedSinceViewed),
      };
    });
}

/** The most recent submitted review, if the reader has finished one. */
export function lastReviewSubmission(state: State) {
  const all = state.reviewSubmissions ?? [];
  return all.length > 0 ? all[all.length - 1] : undefined;
}

/**
 * "Am I done reading?" — the numbers the finish-review panel shows before it
 * lets the reader submit. must-read units are the ones worth blocking on.
 */
export interface ReadinessSummary {
  hunks: { viewed: number; total: number };
  units: { complete: number; total: number };
  mustRead: { complete: number; total: number; unviewed: number };
  changedSinceViewed: number;
  ready: boolean;
}

export function readiness(state: State): ReadinessSummary {
  const progress = unitProgress(state);
  const mustRead = progress.filter((u) => u.attention === "must-read");
  // Generated files and lockfiles are not part of the read; neither is skip.
  const unowed = unowedHunkIds(state);
  const hunkStates = Object.entries(state.hunks)
    .filter(([id]) => !unowed.has(id))
    .map(([, h]) => h);
  const mustReadUnviewed = mustRead.filter((u) => !u.complete).length;
  return {
    hunks: {
      viewed: hunkStates.filter((h) => h.viewed).length,
      total: hunkStates.length,
    },
    units: {
      complete: progress.filter((u) => u.complete).length,
      total: progress.length,
    },
    mustRead: {
      complete: mustRead.filter((u) => u.complete).length,
      total: mustRead.length,
      unviewed: mustReadUnviewed,
    },
    changedSinceViewed: hunkStates.filter((h) => h.changedSinceViewed).length,
    ready: mustReadUnviewed === 0,
  };
}

/** Files whose hunks are all viewed — the set to project onto GitHub. */
export function viewedFiles(state: State): string[] {
  return state.files.filter((f) => f.viewed).map((f) => f.path);
}
