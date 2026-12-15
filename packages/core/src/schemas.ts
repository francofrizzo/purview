import { z } from "zod";
import { UnitDiagramSchema } from "./diagram.js";
import { ArchitectureSchema } from "./architecture.js";

/* ---------------------------------------------------------------- taxonomy */

export const KindSchema = z.enum([
  "core-logic",
  "connective-tissue",
  "refactor",
  "data",
  "wiring",
  "ripple",
  "tests",
  "docs",
]);
export type Kind = z.infer<typeof KindSchema>;

export const AttentionSchema = z.enum(["must-read", "skim", "skip"]);
export type Attention = z.infer<typeof AttentionSchema>;

export const RiskFlagSchema = z.enum([
  "auth",
  "migration",
  "concurrency",
  "money",
  "external-call",
  "security",
]);
export type RiskFlag = z.infer<typeof RiskFlagSchema>;

/* ------------------------------------------------------------------- hunks */

/**
 * A parsed hunk. The SPEC's `Hunk` fields are all present; `addedLines`,
 * `removedLines` and `text` are additive and are what hunk identity,
 * fuzzy migration and diff-of-diffs are computed from.
 */
export const HunkSchema = z.object({
  id: z.string(),
  file: z.string(),
  oldStart: z.number().int(),
  oldLines: z.number().int(),
  newStart: z.number().int(),
  newLines: z.number().int(),
  header: z.string(),
  addedLines: z.array(z.string()),
  removedLines: z.array(z.string()),
  /** Raw hunk body (without the @@ header), as served by GitHub. */
  text: z.string(),
});
export type Hunk = z.infer<typeof HunkSchema>;

export const FileStatusSchema = z.enum([
  "added",
  "modified",
  "removed",
  "renamed",
]);
export type FileStatus = z.infer<typeof FileStatusSchema>;

/**
 * Why Purview treats a file as generated (or a lockfile), in the order the
 * signals are tried — see generated.ts. `detail` is the matching pattern, the
 * lockfile name or the marker line.
 */
export const GeneratedSourceSchema = z.enum(["repo", "gitattributes", "lockfile", "path", "marker"]);
export type GeneratedSource = z.infer<typeof GeneratedSourceSchema>;

export const GeneratedInfoSchema = z.object({
  source: GeneratedSourceSchema,
  detail: z.string().optional(),
});
export type GeneratedInfo = z.infer<typeof GeneratedInfoSchema>;

export const FileDiffSchema = z.object({
  /** Normalized path: new path, or old path when the file was deleted. */
  path: z.string(),
  oldPath: z.string().optional(),
  status: FileStatusSchema,
  binary: z.boolean().default(false),
  oldMode: z.string().optional(),
  newMode: z.string().optional(),
  similarity: z.number().optional(),
  hunks: z.array(HunkSchema),
  /**
   * Set by Purview when it records the revision (and rewritten when the
   * classification is redone): the file is generated or a lockfile, so its
   * hunks go to the fixed `generated` unit and the analysis never reads them.
   * Absent = not generated (or classified before this existed).
   */
  generated: GeneratedInfoSchema.optional(),
});
export type FileDiff = z.infer<typeof FileDiffSchema>;

/** revisions/<n>/files.json */
export const FilesJsonSchema = z.object({
  revision: z.number().int(),
  baseSha: z.string().optional(),
  headSha: z.string().optional(),
  mergeBase: z.string().optional(),
  files: z.array(FileDiffSchema),
});
export type FilesJson = z.infer<typeof FilesJsonSchema>;

/* ------------------------------------------------------------------- units */

/**
 * A verified observation the analysis made while reading the local checkout.
 *
 * Findings exist to answer the questions a `must-read` rationale raises, so
 * the human does not have to chase them by hand: "do all callers handle the
 * new error path?", "is the old code path still referenced anywhere?". They
 * are *not* review comments — nothing is posted anywhere from them, they never
 * block or approve, and they are only ever produced when a local checkout was
 * available to check the claim in.
 *
 *  - `warning` — something is likely wrong (a caller mishandles a new error
 *    path, a missed update, a real mismatch between the diff and its context).
 *  - `note` — a verified-OK answer ("all 3 callers map both paths to 403").
 *    No longer written: readers skipped them, and the web hides stored ones.
 *    Kept in the enum so older analyses still parse.
 *
 * `evidence` is required and non-empty on purpose: an unsourced finding is
 * indistinguishable from speculation, and speculation is what the discipline
 * in RUBRIC.md exists to keep out.
 */
export const FindingSeveritySchema = z.enum(["warning", "note"]);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

/** Stored-state limits. The CLI truncates to these instead of rejecting (see truncateFindings). */
export const FINDING_TEXT_MAX = 300;
export const FINDING_EVIDENCE_MAX = 200;
/** At most this many places back one finding. */
export const FINDING_PLACES_MAX = 10;

/**
 * One place a finding was verified at: a repo path with an optional line or
 * range (`src/a.ts`, `src/a.ts:12`, `src/a.ts:12-30`), or a glob for where a
 * search found nothing (`internal/jobs/*_test.go`; `.` for the whole
 * checkout). A place, never prose: no spaces, commas or semicolons.
 */
export const EvidencePlaceSchema = z
  .string()
  .min(1)
  .max(FINDING_EVIDENCE_MAX)
  .regex(/^[^\s,;]+$/, "one place per entry: a path, path:line or a glob, with no words around it");

/**
 * What a warning says is wrong (the `findingKinds` experiment; absent on
 * every warning written without it):
 *  - `bug` — the code does the wrong thing: a mishandled path, a missed site.
 *  - `contract` — it may be right here and still break what relies on it: a
 *    caller of a changed signature, a stored or published shape.
 *  - `untested` — a behavior it changes that no test covers.
 * A break with the documented architecture is not a finding: it is a
 * deviation in `architecture`, which the unit shows beside its warnings.
 */
export const FindingKindSchema = z.enum(["bug", "contract", "untested"]);
export type FindingKind = z.infer<typeof FindingKindSchema>;

export const FindingSchema = z.object({
  severity: FindingSeveritySchema,
  kind: FindingKindSchema.optional(),
  text: z.string().min(1).max(FINDING_TEXT_MAX),
  /** concrete location(s) checked, e.g. `internal/api/handler.go:88, internal/vep/client.go:41` */
  evidence: z.array(EvidencePlaceSchema).min(1).max(FINDING_PLACES_MAX),
});
export type Finding = z.infer<typeof FindingSchema>;

/** At most this many findings ride on one unit; beyond it, keep the material ones. */
export const MAX_UNIT_FINDINGS = 5;

/**
 * Stored-state sanity cap for one changelog note. Deliberately far above what
 * a note needs: an earlier 160-char cap clipped real notes mid-sentence
 * ("…"), and a clipped changelog is worse than a slightly long one. The CLI
 * still truncates past it (see truncateFindings), but only runaway output
 * ever gets there.
 */
export const CHANGELOG_TEXT_MAX = 1000;

/**
 * One line about what a revision changed in a unit ("rounding switched to
 * banker's; added a .5 test"). Written by the incremental analysis through a
 * unit patch's `changelogEntry`; at most one per revision.
 */
export const UnitChangelogEntrySchema = z.object({
  revision: z.number().int(),
  text: z.string().min(1).max(CHANGELOG_TEXT_MAX),
});
export type UnitChangelogEntry = z.infer<typeof UnitChangelogEntrySchema>;

/**
 * Longest revision summary (see `RevisionInfo.summary`): one or two
 * sentences, held to the same sanity cap as a unit's changelog note.
 */
export const REVISION_SUMMARY_MAX = CHANGELOG_TEXT_MAX;

/** At most this many hunks of a unit carry a `heart`. */
export const MAX_UNIT_HEART = 3;

/** At most this many heart segments on one hunk. */
export const MAX_HEART_SEGMENTS = 3;

/** Longest `why` of a heart segment: one sentence saying what the code does. */
export const HEART_WHY_MAX = 300;

/** Longest `label` on a hunk entry: a few words saying what the hunk is. */
export const HUNK_LABEL_MAX = 120;

/**
 * A line range of a hunk as `[from, to]` new-side line numbers (the hunk's
 * added and context lines), inclusive, `from <= to`. Not checked against the
 * hunk's extent here; the web clamps.
 */
export const HunkLinesSchema = z
  .tuple([z.number().int().positive(), z.number().int().positive()])
  .refine(([from, to]) => from <= to, { message: "lines must be [from, to] with from <= to" });
export type HunkLines = z.infer<typeof HunkLinesSchema>;

/**
 * One place in a heart hunk where the unit's logic lives. `why` is one
 * sentence saying what the code there does, shown as a caption under it.
 * `lines` narrows it to a range of the hunk (for a large hunk: one function,
 * one table); absent, the segment is the whole hunk and must be the hunk's
 * only one. Migration drops `lines` unless the hunk came through `identical`,
 * since anything else may have moved the numbering.
 */
export const HeartSegmentSchema = z.object({
  why: z.string().min(1).max(HEART_WHY_MAX),
  lines: HunkLinesSchema.optional(),
});
export const RiskMarkSchema = z.object({
  flag: RiskFlagSchema.describe("The closed risk category at this place."),
  why: z.string().min(1).max(HEART_WHY_MAX).describe("One sentence saying what is at stake at these lines."),
  lines: HunkLinesSchema.optional().describe("Inclusive new-side lines inside the hunk; omit for a mark on the whole hunk."),
});
export type RiskMark = z.infer<typeof RiskMarkSchema>;

export type HeartSegment = z.infer<typeof HeartSegmentSchema>;

/**
 * One hunk of a unit. The unit's `hunks` list is its membership: every hunk
 * it holds is an entry here, and an entry says what the hunk is to the unit.
 * `label`, on any hunk, is a few words of inline markdown saying what the
 * hunk is when its header and path do not (on a skip, why there is nothing
 * to read). `skip` marks a hunk a reader need not read (a re-export, a rename
 * applied everywhere, a block moved unchanged, inside a unit that otherwise
 * matters; import-only hunks get it on save, see import-only.ts): it
 * keeps its own `viewed` flag but counts toward no progress total, Purview
 * shows it muted and Space passes over it; it needs a label. `heart` is one
 * to MAX_HEART_SEGMENTS segments where the unit's logic lives, as opposed to
 * the call sites, tests and plumbing around it; a hunk is not both skip and
 * heart. Migration drops `skip` and a plain `label` unless the hunk came
 * through `identical`: each is a claim about the old body.
 */
export const HunkEntrySchema = z.object({
  id: z.string().min(1),
  label: z
    .string()
    .min(1)
    .max(HUNK_LABEL_MAX)
    .optional()
    .describe("A few words saying what this hunk is to the unit when its header and path do not. Every hunk of a must-read or skim unit gets one; on a skip it says why there is nothing to read."),
  skip: z
    .literal(true)
    .optional()
    .describe("The hunk changes nothing a reviewer could disagree with (a re-export, a rename applied everywhere, a comment that only follows a rename, a block moved unchanged) inside a unit that otherwise matters. Never on a changed condition, a value the program reads (not log or comment words following a rename), a test expectation or a comment directive. Hunks tagged ren A→B are renames Purview checked across the diff. Needs a label saying what the body is; never on a heart; only after reading the body. Import-only hunks are skipped by Purview on save."),
  risks: z.array(RiskMarkSchema).min(1).max(4).optional()
    .describe("Up to four risk marks at the lines concerned, ranges not overlapping; never on a skip. Marks without lines cover the whole hunk and do not mix with ranged ones."),
  heart: z
    .array(HeartSegmentSchema)
    .min(1)
    .max(MAX_HEART_SEGMENTS)
    .optional()
    .describe("Where the unit's logic lives, as opposed to the call sites, tests and plumbing around it: one to three segments with a why and source line ranges."),
});
export type HunkEntry = z.infer<typeof HunkEntrySchema>;

const toHunkEntry = (entry: string | HunkEntry): HunkEntry => (typeof entry === "string" ? { id: entry } : entry);

const HunkEntryInputSchema = z.union([z.string().min(1), HunkEntrySchema]);
export type HunkEntryInput = z.input<typeof HunkEntryInputSchema>;

/** A list of hunk entries as sent: ids or entries, normalized to entries. */
export const HunkListSchema = z
  .array(HunkEntryInputSchema)
  .transform((list) => list.map(toHunkEntry));

/**
 * What is wrong with a unit's hunk list, as messages (empty when nothing):
 * duplicate ids, more than MAX_UNIT_HEART heart hunks, a hunk both skip and
 * heart, a skip without a label, a whole-hunk segment beside another, two
 * segments of one hunk overlapping. `partial` skips the duplicate check and
 * the heart cap (for an `addHunks` list judged on its own, before it is
 * merged into the unit's).
 */
export function hunkListIssues(hunks: readonly HunkEntry[], opts: { partial?: boolean; bounds?: ReadonlyMap<string, { newStart: number; newLines: number }> } = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const dupes: string[] = [];
  let hearts = 0;
  for (const h of hunks) {
    if (seen.has(h.id)) dupes.push(h.id);
    seen.add(h.id);
    if (h.skip && !h.label) out.push(`hunk ${h.id}: a skip needs a label saying why`);
    if (h.skip && h.heart) out.push(`hunk ${h.id}: a hunk is not both skip and heart`);
    if (h.skip && h.risks?.length) out.push(`hunk ${h.id}: a skip never carries a risk`);
    if (h.risks) {
      if (h.risks.length > 4) out.push(`hunk ${h.id}: at most four risk marks`);
      // Whole-hunk marks may stack (two flags on one hunk, or ranges lost to a
      // rework); a ranged mark beside one would be covered twice.
      const whole = h.risks.filter((m) => !m.lines).length;
      if (whole > 0 && whole < h.risks.length) out.push(`hunk ${h.id}: whole-hunk risk marks do not mix with ranged ones`);
      const ranges = h.risks.flatMap((m) => m.lines ? [m.lines] : []);
      const bounds = opts.bounds?.get(h.id);
      if (bounds && ranges.some(([from, to]) => from < bounds.newStart || to >= bounds.newStart + bounds.newLines)) out.push(`hunk ${h.id}: risk lines must be inside the hunk's new-side bounds`);
      for (let i = 0; i < ranges.length; i++) {
        for (let j = i + 1; j < ranges.length; j++) {
          if (ranges[i][0] <= ranges[j][1] && ranges[j][0] <= ranges[i][1]) out.push(`hunk ${h.id}: risk ranges overlap`);
        }
      }
    }
    if (!h.heart) continue;
    hearts++;
    if (h.heart.length > 1 && h.heart.some((seg) => !seg.lines)) {
      out.push(`hunk ${h.id}: a heart segment without \`lines\` is the whole hunk and must be its only segment`);
    }
    const ranges = h.heart.flatMap((seg) => (seg.lines ? [seg.lines] : []));
    for (let i = 0; i < ranges.length; i++) {
      for (let j = i + 1; j < ranges.length; j++) {
        const [aFrom, aTo] = ranges[i];
        const [bFrom, bTo] = ranges[j];
        if (aFrom <= bTo && bFrom <= aTo) {
          out.push(`hunk ${h.id}: heart segments ${aFrom}-${aTo} and ${bFrom}-${bTo} overlap`);
        }
      }
    }
  }
  if (!opts.partial) {
    if (dupes.length > 0) out.push(`hunk id(s) listed twice: ${[...new Set(dupes)].join(", ")}`);
    if (hearts > MAX_UNIT_HEART) out.push(`${hearts} heart hunks; a unit has at most ${MAX_UNIT_HEART}`);
  }
  return out;
}

function refineHunkList(partial: boolean): (hunks: readonly HunkEntry[] | undefined, ctx: z.RefinementCtx) => void {
  return (hunks, ctx) => {
    if (!hunks) return;
    for (const message of hunkListIssues(hunks, { partial })) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }
  };
}

export const ReviewUnitBaseSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  summary: z.string(),
  kind: KindSchema,
  attention: AttentionSchema,
  attentionWhy: z.string(),
  riskFlags: z.array(RiskFlagSchema).default([]).describe("Computed from hunk risks; do not set. Incoming analysis and patch values are ignored; legacy units retain their flags."),
  /**
   * The unit's hunks, in reading order, each saying what it is to the unit
   * (see HunkEntrySchema): ids or entries on input, always entries in state.
   * The rules on the list (see `hunkListIssues`) are checked by
   * ReviewUnitSchema. Whatever takes a hunk out of the unit (a patch, a
   * migration, the generated sweep) takes its entry with it.
   */
  hunks: HunkListSchema.default([]),
  order: z.number().int(),
  /**
   * Optional, and stays optional: every event and state file written before
   * findings existed parses unchanged, and a unit with nothing verified says
   * so by having no `findings` key rather than an empty array.
   */
  findings: z.array(FindingSchema).max(MAX_UNIT_FINDINGS).optional(),
  /**
   * The unit's files in the order to read them, as paths. Optional: absent,
   * Purview orders them itself (heart files first, then diff order). Files
   * the list leaves out follow the listed ones in diff order. The reducer
   * drops a path none of the unit's hunks touch (a file that left the unit,
   * a rename, a typo) rather than rejecting it, and removes the key when
   * nothing is left; a re-analysis or a unit patch sends the whole list.
   */
  fileOrder: z.array(z.string().min(1)).optional(),
  /**
   * Files of the revision with no hunks (a pure rename, a binary, a mode
   * change) that belong to this unit, as paths. A unit's `hunks` cannot hold
   * them, so this is their membership. Optional: absent, the unit holds
   * none. The reducer keeps it to files of the current revision that still
   * have no hunks and are not generated, one unit per file (the first by
   * order), and removes the key when nothing is left; a patch sends the
   * whole list. They are nothing to read: no viewed state, no progress.
   */
  files: z.array(z.string().min(1)).optional(),
  /**
   * What each later revision changed in this unit, oldest first, one entry per
   * revision. Optional like `findings`. Grown by `changelogEntry` on a unit
   * patch (see ReviewUnitPatchSchema); carried through migration and kept on
   * husks. `analysis-set` replaces units wholesale, so a full re-analysis
   * starts fresh changelogs unless its payload carries them.
   */
  changelog: z.array(UnitChangelogEntrySchema).optional(),
  /**
   * Optional: one small Mermaid diagram of
   * the unit's logic where prose struggles (see diagram.ts). A unit patch
   * replaces it whole, and `null` there drops it.
   */
  diagram: UnitDiagramSchema.optional(),
  /**
   * Set by the reducer, never by analysis: the revision in which every hunk
   * of this unit left the PR. Such a unit is a "husk" — kept for exactly one
   * revision so the reader can see a decision was dropped, then deleted on
   * the next `revision-added`. Husks have no hunks and count toward nothing
   * (progress, readiness, effort, numbering). Giving one hunks again revives
   * it and clears both fields.
   */
  removedAtRevision: z.number().int().optional(),
  /** On a husk: every hunk it had was viewed when they left the PR. */
  readBeforeRemoval: z.boolean().optional(),
  /**
   * Set only by Purview (the reducer), never by analysis: `"generated"` marks
   * the one fixed unit holding every hunk of the revision's generated files
   * and lockfiles (id GENERATED_UNIT_ID). It is rebuilt from the
   * classification on every event that could disturb it.
   */
  origin: z.literal("generated").optional(),
});

/** A unit as stored and as `set-analysis` takes it: the base shape plus the hunk-list rules. */
export const ReviewUnitSchema = ReviewUnitBaseSchema.superRefine((u, ctx) => refineHunkList(false)(u.hunks, ctx));
export type ReviewUnit = z.infer<typeof ReviewUnitSchema>;
/** The same unit as it may be sent (bare hunk ids, defaults left out). */
export type ReviewUnitInput = z.input<typeof ReviewUnitSchema>;

/** A unit whose hunks all left the PR (see `removedAtRevision`). */
export function isRemovedUnit(u: { removedAtRevision?: number }): boolean {
  return u.removedAtRevision !== undefined;
}

/**
 * `changelogEntry` is patch-only: the reducer adds it to `changelog` under the
 * state's current revision, replacing that revision's entry if there is one,
 * so a re-run never duplicates.
 */
const changelogEntryField = z.string().min(1).max(CHANGELOG_TEXT_MAX).optional();

/**
 * A patch edits the hunk list one of two ways: `hunks` replaces it whole
 * (ids or entries), or `removeHunkIds` then `addHunks` edit it in place.
 * `addHunks` upserts by id: a new id is appended, an existing id has its
 * entry replaced by the one given, so `{id, heart: [...]}` on an ordinary
 * hunk makes it a heart and a bare `{id}` (or the id as a string) clears its
 * label, skip and heart. `set-unit`/`set-units` resolve short ids
 * and write the list the unit ends up with; the reducer applies all three.
 */
/** The patch's fields before its hunk-list rules (for a tool schema that leaves one out). */
export const ReviewUnitPatchObject = ReviewUnitBaseSchema.partial().extend({
  changelogEntry: changelogEntryField,
  /** replaces the unit's diagram; `null` drops it */
  diagram: UnitDiagramSchema.nullable().optional(),
  addHunks: HunkListSchema.optional(),
  removeHunkIds: z.array(z.string().min(1)).optional(),
});
export const ReviewUnitPatchSchema = ReviewUnitPatchObject
  .superRefine((p, ctx) => {
    refineHunkList(false)(p.hunks, ctx);
    refineHunkList(true)(p.addHunks, ctx);
  });

/** A brand-new unit sent through `set-unit`: the full unit, plus the patch-only field. */
export const NewReviewUnitSchema = ReviewUnitBaseSchema.extend({
  changelogEntry: changelogEntryField,
}).superRefine((u, ctx) => refineHunkList(false)(u.hunks, ctx));
export type ReviewUnitPatch = z.infer<typeof ReviewUnitPatchSchema>;

/* ------------------------------------------------------------------- shape */

/**
 * The shape of the change: what the reader takes in before opening a unit.
 * Where the change lands is drawn by Purview from the file notes; the
 * concepts (below) are the analysis's own words.
 */

/* -------------------------------------------------------------- file notes */

/**
 * Where the change lands, as a shallow tree: one line on what a folder does
 * in the change (when its files share that role) or what a file does (when
 * it has a role of its own: a new file, the heart of the change). Keyed by a
 * path of the revision, a file's or a folder's; Purview draws the tree.
 */
export const FILE_NOTE_MAX = 140;
export const MAX_FILE_NOTES = 40;
export const FileNotesSchema = z
  .record(z.string(), z.string().min(1).max(FILE_NOTE_MAX))
  .refine((r) => Object.keys(r).length <= MAX_FILE_NOTES, `at most ${MAX_FILE_NOTES} file notes`)
  // A folder is keyed without its trailing slash, however the analysis wrote it.
  .transform((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/\/+$/, ""), v])));
export type FileNotes = z.infer<typeof FileNotesSchema>;

/* ------------------------------------------------------------- concepts */

/**
 * A term the PR leans on that a reviewer from outside this area would not
 * know. Purview lists them before the units and explains each wherever the
 * guide uses it (the term, or a name in `aka`), so the units can stay exact.
 */
export const ConceptSchema = z.object({
  /** in the reader's words: "Snapshot source", "Pending record" */
  term: z.string().min(1).max(40),
  /** one plain sentence: what it is, and for a new one why it exists */
  means: z.string().min(1).max(200),
  /** the names the code and the guide use for it (`UNRECONCILED`, `tpk`), matched as written */
  aka: z.array(z.string().min(2).max(60)).max(6).default([]),
  /** the PR introduces it */
  isNew: z.boolean().optional(),
});
export type Concept = z.infer<typeof ConceptSchema>;
export const MAX_CONCEPTS = 8;
export const ConceptsSchema = z.array(ConceptSchema).min(1).max(MAX_CONCEPTS);

/* ------------------------------------------------------ behavior changes */

/**
 * One thing the running system does differently once the PR merges, as the
 * people who use it would notice: what it is, how it behaved, how it
 * behaves. Purview lists them under the summary, a row per change, so a
 * reviewer can check each against the code and catch one nobody asked for.
 */
export const BehaviorChangeSchema = z.object({
  /** the behavior, named as its users would: "Debt month of a late batch" */
  what: z.string().min(1).max(60),
  /** how it behaved before the PR; "—" when the behavior is new */
  before: z.string().min(1).max(160),
  /** how it behaves after; "—" when the PR removes it, "=" when it stays as
   *  `before` says (a behavior a reviewer would fear changed) */
  after: z.string().min(1).max(160),
  /** the unit whose code makes the change, when one does */
  unit: z.string().optional(),
});
export type BehaviorChange = z.infer<typeof BehaviorChangeSchema>;
export const MAX_BEHAVIOR_CHANGES = 10;
/** Empty: the analysis checked and the PR changes no behavior (a refactor). */
export const BehaviorChangesSchema = z.array(BehaviorChangeSchema).max(MAX_BEHAVIOR_CHANGES);

/**
 * Payload of `set-shape`: each key present replaces that view; `null` drops
 * it. `summary` rewrites the PR summary a later revision made untrue.
 */
export const ShapeSchema = z.object({
  summary: z.string().min(1).optional(),
  fileNotes: FileNotesSchema.nullable().optional(),
  concepts: ConceptsSchema.nullable().optional(),
  behaviorChanges: BehaviorChangesSchema.nullable().optional(),
  /** an experiment (`architecture`, see architecture.ts) */
  architecture: ArchitectureSchema.nullable().optional(),
});
export type Shape = z.infer<typeof ShapeSchema>;

/** Payload accepted by `reviewer-state set-analysis --file <json>`. */
export const AnalysisSchema = z.object({
  summary: z.string(),
  units: z.array(ReviewUnitSchema),
  /** hunk ids deliberately left out of every unit */
  unassigned: z.array(z.string()).default([]),
  /** optional: one line per folder or file worth placing (see FileNotesSchema) */
  fileNotes: FileNotesSchema.optional(),
  /** optional: the terms a reader new to this code needs (see ConceptSchema) */
  concepts: ConceptsSchema.optional(),
  /** optional: what behaves differently once it merges (see BehaviorChangeSchema) */
  behaviorChanges: BehaviorChangesSchema.optional(),
  /** optional, an experiment: the PR against the repo's documented architecture (see architecture.ts); null when it documents none */
  architecture: ArchitectureSchema.nullable().optional(),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

/* ---------------------------------------------------- analysis sharing */

/**
 * Purview-to-Purview analysis export. Versioned so a future shape change can
 * be detected and rejected with a clear message rather than silently
 * misparsed. `pr`/`revision`/`headSha`/`mergeBase` are the exporter's own
 * anchors — informational on import, since hunk ids (not shas) are what
 * re-anchoring uses. Only `units` rides along: viewed state lives elsewhere
 * (hunks/files) and must never travel with the analysis, and `unassigned`
 * hunks are recomputed on import against the importer's own revision.
 */
export const AnalysisExportSchema = z.object({
  format: z.literal("purview-analysis"),
  version: z.literal(1),
  pr: z.object({
    host: z.string(),
    owner: z.string(),
    repo: z.string(),
    number: z.number().int(),
  }),
  revision: z.number().int(),
  headSha: z.string(),
  mergeBase: z.string(),
  exportedAt: z.string(),
  summary: z.string(),
  units: z.array(ReviewUnitSchema),
  /** additive: exports made before the shape existed have none */
  fileNotes: FileNotesSchema.optional(),
  concepts: ConceptsSchema.optional(),
  behaviorChanges: BehaviorChangesSchema.optional(),
  architecture: ArchitectureSchema.optional(),
});
export type AnalysisExport = z.infer<typeof AnalysisExportSchema>;

export const MigrationKindSchema = z.enum([
  "identical",
  "fuzzy",
  "renamed",
  "new",
]);
export type MigrationKind = z.infer<typeof MigrationKindSchema>;

export const HunkStateSchema = z.object({
  viewed: z.boolean().default(false),
  viewedAtRevision: z.number().int().optional(),
  changedSinceViewed: z.boolean().default(false),
  predecessorId: z.string().optional(),
  migration: MigrationKindSchema.optional(),
  /** set for hunks first seen in a baseOnly revision */
  defaultAttention: AttentionSchema.optional(),
  defaultAttentionWhy: z.string().optional(),
});
export type HunkState = z.infer<typeof HunkStateSchema>;

/* ---------------------------------------------------------------- metadata */

/** open / draft / merged / closed — what the UI shows as the PR's status. */
export const PrStateSchema = z.enum(["open", "draft", "merged", "closed"]);
export type PrState = z.infer<typeof PrStateSchema>;

export const ReviewDecisionSchema = z.enum([
  "approved",
  "changes_requested",
  "review_required",
]);
export type ReviewDecision = z.infer<typeof ReviewDecisionSchema>;

/** The PR a stacked PR sits on (see `Meta.basePr`). */
export const BasePrSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
});
export type BasePr = z.infer<typeof BasePrSchema>;

/**
 * A still-pending request for the authenticated user's review (see
 * `Meta.reviewRequest`). `via` is `"you"` for a direct request, or
 * `"team:<slug>"` when it came through one of the user's teams.
 */
export const ReviewRequestSchema = z.object({
  /** ISO timestamp of the `review_requested` event. */
  at: z.string(),
  /** Login of whoever requested it ("" when GitHub does not say). */
  by: z.string(),
  via: z.string(),
});
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

export const CiSchema = z.object({
  state: z.enum(["success", "failure", "pending", "none"]),
  checks: z.array(z.object({
    name: z.string(),
    state: z.enum(["success", "failure", "pending", "skipped"]),
    url: z.string().nullable(),
  })),
  headSha: z.string(),
  checkedAt: z.string(),
});
export type Ci = z.infer<typeof CiSchema>;

/**
 * One reviewer of the PR, as GitHub lists them: still asked (`requested`), or
 * with the state of their latest review. A team shows up with its slug as
 * `login`. Order: requested first, then reviews, as GitHub returned them.
 */
export const ReviewerSchema = z.object({
  login: z.string(),
  avatarUrl: z.string().nullable(),
  kind: z.enum(["user", "team"]),
  state: z.enum(["requested", "approved", "changes_requested", "commented", "dismissed"]),
  /** GitHub's verdict: a Bot actor or a `[bot]` login (CodeRabbit, Copilot…). */
  bot: z.boolean().optional(),
});
export type Reviewer = z.infer<typeof ReviewerSchema>;

export const MetaSchema = z.object({
  host: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
  title: z.string().optional(),
  /** GitHub login/avatar of the PR author; refreshed (and backfilled onto
   *  older state) by every refresh. */
  author: z.string().optional(),
  authorAvatarUrl: z.string().optional(),
  /**
   * The PR description (markdown, as the author wrote it; "" when empty).
   * Kept current by every refresh and the server's status sweep; absent on
   * state written before it was recorded until one of those runs.
   */
  body: z.string().optional(),
  createdAt: z.string(),
  /**
   * The PR's head branch name, refreshed from GitHub on every refresh. Used to
   * pick the right git worktree out of a multi-worktree checkout; optional
   * because state written before this existed simply doesn't have it.
   */
  headRef: z.string().optional(),
  /**
   * The branch the PR targets (GitHub's `base.ref`), refreshed like `headRef`.
   * Optional because state written before it existed doesn't have it; the
   * staleness poll backfills it (server/staleness.ts).
   */
  baseRef: z.string().optional(),
  /**
   * The open PR whose head is `baseRef`, when the PR is stacked (targets a
   * branch other than the repo's default). `null` = not stacked, or stacked on
   * a branch no open PR heads; absent = not resolved yet.
   */
  basePr: BasePrSchema.nullable().optional(),
  /**
   * Absolute path to a local checkout of the PR's repo, when the reader has
   * pointed us at one. Optional and purely additive: everything works without
   * it, but Claude runs get the repo as an extra readable root so they can
   * read code the diff only shows in fragments.
   */
  repoPath: z.string().optional(),
  /**
   * GitHub PR state, collapsed from `state` + `merged` + `draft` into the four
   * values the UI shows. Captured on init and on every refresh; absent on
   * state written before it existed.
   */
  prState: PrStateSchema.optional(),
  /**
   * GitHub's aggregate review decision. Only GraphQL exposes it (the REST
   * pull payload has no such field), so it is fetched with one extra cheap
   * query and is `null` whenever GitHub has no decision — or whenever that
   * query failed, which must never break a refresh.
   */
  reviewDecision: ReviewDecisionSchema.nullable().optional(),
  ci: CiSchema.optional(),
  /**
   * Who was asked to review and what they said (see `Reviewer`). `[]` =
   * GitHub answered and nobody is on it; absent = not fetched yet, or the
   * query failed, which never clears a known list. Kept current by refresh,
   * the status sweep and the staleness poll.
   */
  reviewers: z.array(ReviewerSchema).optional(),
  /** When `reviewers` was last written (ISO). */
  reviewersCheckedAt: z.string().optional(),
  /**
   * The PR head GitHub last reported (sweep, staleness poll, refresh). The
   * list compares it with the current revision's head to say "needs update"
   * without opening the PR; absent until one of those runs.
   */
  upstreamHeadSha: z.string().optional(),
  /**
   * The user's still-pending review request on this PR, folded out of the
   * issue timeline (`github.ts` `foldReviewRequest`). `null` = none pending;
   * absent = not fetched yet. Refreshed on init/refresh, by the staleness
   * poll, and in the background when the PR list is served.
   */
  reviewRequest: ReviewRequestSchema.nullable().optional(),
  /** When `reviewRequest` was last looked up (success or not); rate-limits it. */
  reviewRequestCheckedAt: z.string().optional(),
  /**
   * Archived PRs stay fully readable; they are only kept out of the way (and
   * out of the automatic analysis triggers, which cost money).
   */
  archived: z.boolean().default(false),
  /**
   * When the PR was last archived (ISO); absent while it is not, and on PRs
   * archived before this was kept. The review watch brings an archived PR
   * back when a review request newer than this arrives.
   */
  archivedAt: z.string().optional(),
  /** One global, reader-defined tag; optional metadata needs no event upcast. */
  tag: z.string().transform((s) => s.trim().toLowerCase().replace(/\s+/g, " ")).pipe(z.string().min(1).max(24)).optional(),
  /**
   * Who new comments on this PR are for, when the reader flipped the switch:
   * "github" (part of the review) or "agent" (notes for a coding agent).
   * Absent, the server picks by author: your own PRs get "agent".
   */
  commentAudience: z.enum(["github", "agent"]).optional(),
  /**
   * The reader's switch for sending this PR's notes for agents to its Amp
   * thread (server amp.ts). Absent, Settings' `ampByDefault` decides.
   */
  amp: z.boolean().optional(),
  /**
   * A refresh landed work an analysis should account for (new hunks, reworked
   * units) but no automatic run started, and why. Persisted — not just
   * returned by the refresh — so the PR view can say so after a reload or from
   * another tab. Cleared when an analysis starts for this revision or later,
   * when a later revision leaves no work, or when the reader dismisses it.
   */
  analysisPending: z
    .object({ revision: z.number().int(), reason: z.enum(["archived"]) })
    .optional(),
});
export type Meta = z.infer<typeof MetaSchema>;

/* ------------------------------------------------------- repo-level config */

/**
 * Claude Code on its own native tools, the harness every record written
 * before harness ids existed belongs to: old `*Model`/`*Effort` settings,
 * chat sessions and analysis runs were all its. It was removed (see
 * `AGENT_SETTINGS_VERSION`); records keep naming it as history.
 */
export const LEGACY_HARNESS = "claude-code";

/**
 * Which agent runs one kind of work: a harness, and optionally that harness's
 * model and effort. Model and effort only mean something to the harness named
 * next to them, which is why they are stored together — the server resolves
 * them layer by layer and validates them against the harness's own manifest.
 */
export const AgentSelectionSchema = z.object({
  harness: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
});
export type AgentSelection = z.infer<typeof AgentSelectionSchema>;

/** A chat has no effort setting. */
export const ChatAgentSelectionSchema = AgentSelectionSchema.omit({ effort: true });
export type ChatAgentSelection = z.infer<typeof ChatAgentSelectionSchema>;

/**
 * The Claude model aliases the old `analysisModel`/`chatModel` fields took.
 * Only legacy reads use it now; a selection's model is validated against its
 * harness's manifest instead.
 */
export const ClaudeModelSchema = z.enum(["sonnet", "opus", "haiku"]);
export type ClaudeModel = z.infer<typeof ClaudeModelSchema>;

export const CLAUDE_MODELS = ClaudeModelSchema.options;

/**
 * The Claude effort levels the old `analysisEffort` field took (`"none"`
 * meaning "omit `--effort`"). Legacy reads only, like `ClaudeModelSchema`.
 */
export const AnalysisEffortSchema = z.enum(["low", "medium", "high", "none"]);
export type AnalysisEffort = z.infer<typeof AnalysisEffortSchema>;

export const ANALYSIS_EFFORTS = AnalysisEffortSchema.options;

/**
 * An old model/effort pair as a selection: Claude Code's, keeping whichever
 * of the two was valid. `null` when neither was set.
 */
export function legacyAgentSelection(model: unknown, effort?: unknown): AgentSelection | null {
  const m = ClaudeModelSchema.safeParse(model).data;
  const e = AnalysisEffortSchema.safeParse(effort).data;
  if (!m && !e) return null;
  return { harness: LEGACY_HARNESS, ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}) };
}

/**
 * A settings object as written before selections: its `analysisModel`,
 * `analysisEffort` and `chatModel` become `analysisAgent`/`chatAgent`
 * (unless those are already there, which win), and the old keys go. Every
 * other key is left alone.
 */
export function migrateAgentFields(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const { analysisModel, analysisEffort, chatModel, ...rest } = raw as Record<string, unknown>;
  if (analysisModel === undefined && analysisEffort === undefined && chatModel === undefined) return raw;
  const out: Record<string, unknown> = { ...rest };
  if (!("analysisAgent" in rest)) out.analysisAgent = legacyAgentSelection(analysisModel, analysisEffort);
  if (!("chatAgent" in rest)) {
    const chat = legacyAgentSelection(chatModel);
    out.chatAgent = chat ? { harness: chat.harness, model: chat.model } : null;
  }
  return out;
}

/**
 * What the harness ids in a settings file mean. A file without it was written
 * while Claude Code's own tools were the only harness, so its "claude-code"
 * was never a choice, and version 2 read it as the new default, Claude Code on
 * Purview's tools (`claude-shared`), while a pick of "Claude Code (Legacy)"
 * made since stayed put. Version 3 removed Legacy: every "claude-code" below
 * it reads as `claude-shared`, with its model and effort (the two share their
 * model ids).
 */
export const AGENT_SETTINGS_VERSION = 3;
const DEFAULT_CLAUDE_HARNESS = "claude-shared";

export function migrateHarnessDefault(raw: unknown, fields = ["analysisAgent", "chatAgent"]): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.agentsVersion === "number" && obj.agentsVersion >= AGENT_SETTINGS_VERSION) return raw;
  const out: Record<string, unknown> = { ...obj, agentsVersion: AGENT_SETTINGS_VERSION };
  for (const field of fields) {
    const s = obj[field];
    if (s && typeof s === "object" && (s as { harness?: unknown }).harness === LEGACY_HARNESS) {
      out[field] = { ...s, harness: DEFAULT_CLAUDE_HARNESS };
    }
  }
  return out;
}

/**
 * `~/.purview/<host>/<owner>/<repo>/repo.json` — settings that apply to every
 * PR of one repository.
 *
 * `null` means "inherit" and is not the same as `false`: it is what lets a
 * repo sit between the committed team config and the global config without
 * pinning a value. Every field is nullable-with-a-null-default, so an empty
 * `{}` is a complete, valid, fully-inheriting config.
 */
export const GeneratedPatternsSchema = z.object({
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
});
export type GeneratedPatterns = z.infer<typeof GeneratedPatternsSchema>;

export const RepoConfigSchema = z.object({
  autoAnalyze: z.boolean().nullable().default(null),
  repoPath: z.string().nullable().default(null),
  /** Who runs analyses for this repo; `null` inherits. */
  analysisAgent: AgentSelectionSchema.nullable().default(null),
  /** Who answers the review chat for this repo; `null` inherits. */
  chatAgent: ChatAgentSelectionSchema.nullable().default(null),
  /**
   * Poll GitHub every few minutes for review requests and import them
   * automatically (see review-watch.ts). Machine behavior, not team policy —
   * this field never participates in the committed `.purview/config.json`
   * layer, so it is resolved as `local.watchReviews === true` directly rather
   * than through `effectiveConfig`. `null` (the default) is off.
   */
  watchReviews: z.boolean().nullable().default(null),
  /** Same machine-local semantics; imports PRs by the viewer and extraAuthors. */
  watchOwn: z.boolean().nullable().default(null),
  /**
   * The whole repo is on the shelf: every PR in it behaves as archived (no
   * automatic analysis, no background lookups, no managed checkout) and the
   * review watcher stops importing for it — without touching any PR's own
   * `meta.archived`, so unarchiving the repo restores each PR exactly as it
   * was. Machine-local state, never layered: read it as `archived === true`
   * (server `isRepoArchived`). `null` (the default) is not archived.
   */
  archived: z.boolean().nullable().default(null),
  /**
   * Per-repo overrides of generated-file detection (see generated.ts), one
   * glob per entry: `include` marks matching files generated, `exclude`
   * un-marks them and beats every other signal. A pattern without a `/`
   * matches a file name anywhere; one with a `/` matches from the repo root.
   * Machine-local, never layered.
   */
  generated: GeneratedPatternsSchema.default({ include: [], exclude: [] }),
  /**
   * The docs that hold this repo's architecture, repo-relative paths (the
   * `architecture` experiment). Set, an analysis reads these and looks for no
   * others; empty, it looks for them itself. Machine-local, never layered.
   */
  architectureDocs: z.array(z.string().min(1).max(200)).max(8).default([]),
  /** See `migrateHarnessDefault`. */
  agentsVersion: z.number().int().default(AGENT_SETTINGS_VERSION),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export const EMPTY_REPO_CONFIG: RepoConfig = RepoConfigSchema.parse({});

/**
 * `.purview/config.json` committed in the *target* repo: the team's shared
 * defaults. Unknown keys are ignored (zod strips them), so a newer team config
 * never breaks an older client.
 *
 * Teams keep committing the old `analysisModel`/`chatModel`/`analysisEffort`
 * keys (their repos are not ours to migrate), so both spellings are read;
 * the selections win when both are present. The parsed value only has the
 * selections.
 */
export const TeamConfigSchema = z
  .object({
    autoAnalyze: z.boolean().optional(),
    analysisAgent: AgentSelectionSchema.optional(),
    chatAgent: ChatAgentSelectionSchema.optional(),
    analysisModel: ClaudeModelSchema.optional(),
    chatModel: ClaudeModelSchema.optional(),
    analysisEffort: AnalysisEffortSchema.optional(),
    /** The docs that hold the repo's architecture (the `architecture` experiment); a local list replaces them. */
    architectureDocs: z.array(z.string().min(1).max(200)).max(8).optional(),
    /** Generated-file patterns the team shares; the local ones take precedence (generated.ts). */
    generated: GeneratedPatternsSchema.optional(),
    /** See `migrateHarnessDefault`. */
    agentsVersion: z.number().int().optional(),
  })
  .transform(({ autoAnalyze, analysisAgent, chatAgent, analysisModel, chatModel, analysisEffort, architectureDocs, generated, agentsVersion }) => {
    const lifted = migrateHarnessDefault({
      analysisAgent: analysisAgent ?? legacyAgentSelection(analysisModel, analysisEffort),
      chatAgent: chatAgent ?? legacyAgentSelection(chatModel),
      agentsVersion,
    }) as { analysisAgent: AgentSelection | null; chatAgent: AgentSelection | null };
    const analysis = lifted.analysisAgent;
    const chat = lifted.chatAgent;
    return {
      ...(autoAnalyze !== undefined ? { autoAnalyze } : {}),
      ...(analysis ? { analysisAgent: analysis } : {}),
      ...(chat ? { chatAgent: { harness: chat.harness, ...(chat.model ? { model: chat.model } : {}) } } : {}),
      ...(architectureDocs?.length ? { architectureDocs } : {}),
      ...(generated && (generated.include.length || generated.exclude.length) ? { generated } : {}),
    };
  });
export type TeamConfig = z.infer<typeof TeamConfigSchema>;

/**
 * `revisions/<n>/team-config.json` — the committed config as read for one
 * revision, so the network round-trip happens once per revision rather than
 * once per prompt. `ref` is the head sha it was read at; a mismatch (or an
 * explicit refresh) invalidates it.
 */
export const TeamConfigCacheSchema = z.object({
  ref: z.string().default(""),
  fetchedAt: z.string(),
  source: z.enum(["checkout", "github", "none"]).default("none"),
  present: z.boolean().default(false),
  config: TeamConfigSchema.nullable().default(null),
  rubric: z.string().nullable().default(null),
  // Added after the initial cache shape shipped; a cache file written before
  // this field existed simply has no chat instructions on record, which the
  // default here reads as identical to "the committed repo has none" — a
  // re-read on the next revision fills it in, no migration needed.
  chatInstructions: z.string().nullable().default(null),
});
export type TeamConfigCache = z.infer<typeof TeamConfigCacheSchema>;

/* -------------------------------------------------------- analysis jobs */

export const AnalysisJobStatusSchema = z.enum([
  "queued",
  "running",
  "done",
  "failed",
  "cancelled",
]);
export type AnalysisJobStatus = z.infer<typeof AnalysisJobStatusSchema>;

/**
 * An analysis run's identity and settings, recorded so past runs can be
 * compared after the fact (scripts/analysis-metrics.mjs). Every field is
 * optional: a run that fails before a value is known simply omits it.
 */
const AnalysisRunInfoFields = z.object({
  /**
   * `initial` = no analysis to build on (full set-analysis); `refresh` =
   * incremental, after a new revision; `rerun` = this revision already had
   * an analysis and is analyzed again.
   */
  kind: z.enum(["initial", "refresh", "rerun", "fresh"]).optional(),
  /** the agent harness that ran it (e.g. "claude-shared") */
  harness: z.string().optional(),
  /** the harness's own version, as it reported it */
  harnessVersion: z.string().optional(),
  /** the harness's session id — opaque; only the harness knows where it keeps it */
  sessionId: z.string().optional(),
  /** the agent process's working directory (the PR state dir) */
  cwd: z.string().optional(),
  /** the checkout/worktree the run could read, when one resolved */
  checkout: z.string().optional(),
  /** the model as requested */
  model: z.string().optional(),
  /** the model the harness reported it resolved to, when it did */
  resolvedModel: z.string().optional(),
  /** the effort as requested; absent when none was set */
  effort: z.string().optional(),
  /** legacy spelling of `harnessVersion`; read, never written (see below) */
  claudeVersion: z.string().optional(),
  /** first 12 hex of sha256 over the prompt-building code and skill files */
  promptVersion: z.string().optional(),
  /** wall-clock start of the agent process (ISO) */
  startedAt: z.string().optional(),
  /** wall-clock end: when its event stream ended (ISO) */
  finishedAt: z.string().optional(),
  /**
   * finishedAt - startedAt in ms. The real elapsed time, stalls included;
   * the result line's `durationMs` has been seen to under-report it badly.
   */
  wallMs: z.number().optional(),
  /** size of the analyzed revision's diff */
  size: z
    .object({
      files: z.number().int(),
      hunks: z.number().int(),
      added: z.number().int(),
      removed: z.number().int(),
    })
    .optional(),
  /** refresh/rerun only: the migration into this revision and its fallout */
  migration: z
    .object({
      identical: z.number().int(),
      fuzzy: z.number().int(),
      renamed: z.number().int(),
      archived: z.number().int(),
      new: z.number().int(),
      /** live units `changedUnits` reports for this revision */
      changedUnits: z.number().int(),
    })
    .optional(),
});

/**
 * Run info as stored, normalized on read: records from before harness ids
 * existed name Claude Code and carry `claudeVersion`, which becomes
 * `harnessVersion`. The event log is append-only, so old lines are never
 * rewritten — every reader sees them through this.
 */
export const AnalysisRunInfoSchema = AnalysisRunInfoFields.transform(({ claudeVersion, ...run }) => {
  const harnessVersion = run.harnessVersion ?? claudeVersion;
  return { ...run, harness: run.harness ?? LEGACY_HARNESS, ...(harnessVersion ? { harnessVersion } : {}) };
});
export type AnalysisRunInfo = z.infer<typeof AnalysisRunInfoSchema>;

/**
 * One Claude analysis run for a (PR, revision), persisted as
 * `analysis-job.json` in the PR's state dir so its status survives a server
 * restart (a "running" record with no process behind it is reconciled to
 * "failed" on startup).
 */
/**
 * Where an analysis run's wall time went, derived from the `claude -p
 * --output-format stream-json` event stream (see claude-runner.ts's `result`
 * event and analysis.ts's `runOne`). Every field is best-effort: a run that
 * never reaches a phase simply omits its key.
 */
export const AnalysisMetricsSchema = z.object({
  /** `num_turns` from the result line */
  turns: z.number().int().optional(),
  /** `duration_ms` from the result line */
  durationMs: z.number().optional(),
  /** `duration_api_ms` from the result line */
  apiMs: z.number().optional(),
  /** `total_cost_usd` from the result line */
  costUsd: z.number().optional(),
  usage: z
    .object({
      input: z.number().int().optional(),
      cacheCreation: z.number().int().optional(),
      cacheRead: z.number().int().optional(),
      output: z.number().int().optional(),
    })
    .optional(),
  /** count of tool calls per tool name (Read, Bash, Write, Edit, Glob, Grep …) */
  toolCalls: z.record(z.string(), z.number().int()).default({}),
  /** Bash calls, classified by what the command does; a call may count in
   *  several. `state` = touches the PR's state dir (files.json, diff.patch,
   *  events.jsonl) — the triage reads, however they are spelled. */
  bash: z
    .object({
      cli: z.number().int().default(0),
      state: z.number().int().default(0),
      grep: z.number().int().default(0),
      sed: z.number().int().default(0),
      other: z.number().int().default(0),
    })
    .default({ cli: 0, state: 0, grep: 0, sed: 0, other: 0 }),
  /** Read calls, classified by what path they read. */
  reads: z
    .object({
      filesJson: z.number().int().default(0),
      diffPatch: z.number().int().default(0),
      skill: z.number().int().default(0),
      checkout: z.number().int().default(0),
      other: z.number().int().default(0),
    })
    .default({ filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 }),
  /** 1-based index of the tool call at which each phase first began. */
  phases: z
    .object({
      firstInvestigationAt: z.number().int().optional(),
      firstWriteAt: z.number().int().optional(),
      setAnalysisAt: z.number().int().optional(),
    })
    .optional(),
  /** What the run was, as opposed to what it spent; absent on older runs. */
  run: AnalysisRunInfoSchema.optional(),
});
export type AnalysisMetrics = z.infer<typeof AnalysisMetricsSchema>;

export const AnalysisJobSchema = z.object({
  revision: z.number().int(),
  status: AnalysisJobStatusSchema,
  queuedAt: z.string().optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  error: z.string().optional(),
  progress: z.string().optional(),
  /** asked to start over: the first-analysis flow, replacing every unit */
  fresh: z.boolean().optional(),
  /** the harness the run is on, written as it starts so a running job can say who is working */
  harness: z.string().optional(),
  metrics: AnalysisMetricsSchema.optional(),
});
export type AnalysisJob = z.infer<typeof AnalysisJobSchema>;

/* --------------------------------------------------------------- migration */

export const MigrationEntrySchema = z.object({
  status: z.enum(["identical", "fuzzy", "renamed", "archived", "new"]),
  hunkId: z.string(),
  previousHunkId: z.string().optional(),
  file: z.string(),
  previousFile: z.string().optional(),
  score: z.number().optional(),
  wasViewed: z.boolean().optional(),
  changedSinceViewed: z.boolean().optional(),
  /**
   * How a `fuzzy` entry was matched, when not by Jaccard similarity:
   * `containment` = most of this hunk's lines were already in
   * `previousHunkId` (a split or merged hunk; `score` is that share, and the
   * predecessor may precede other new hunks too). Absent in older reports.
   */
  match: z.enum(["containment"]).optional(),
  /**
   * An `identical` hunk that moved: its new-side lines in the previous
   * revision, and how many lines down (or up, negative) it sits now. Absent
   * when it stayed put. The line marks and finding citations inside it follow
   * it (reducer).
   */
  moved: z.object({ from: z.tuple([z.number().int(), z.number().int()]), by: z.number().int() }).optional(),
});
export type MigrationEntry = z.infer<typeof MigrationEntrySchema>;

export const MigrationReportSchema = z.object({
  revision: z.number().int(),
  previousRevision: z.number().int().optional(),
  baseOnly: z.boolean().default(false),
  counts: z.object({
    identical: z.number().int(),
    fuzzy: z.number().int(),
    renamed: z.number().int(),
    archived: z.number().int(),
    new: z.number().int(),
  }),
  entries: z.array(MigrationEntrySchema),
  /**
   * Set once the entries say where identical hunks moved (`moved`). Reports
   * written before that have it filled from the revisions' files.json when
   * the log is read (store.ts), so their marks follow too.
   */
  positions: z.boolean().optional(),
});
export type MigrationReport = z.infer<typeof MigrationReportSchema>;

/* ------------------------------------------------------------------ events */

const base = { ts: z.string() };

/**
 * One generated file of a revision as the event log records it: enough to
 * rebuild the `generated` unit (its hunks come from the revision's `files`)
 * and its summary without reading files.json.
 */
export const GeneratedFileSchema = z.object({
  path: z.string(),
  source: GeneratedSourceSchema,
  detail: z.string().optional(),
  added: z.number().int().default(0),
  removed: z.number().int().default(0),
});
export type GeneratedFile = z.infer<typeof GeneratedFileSchema>;

export const RevisionFilesSchema = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  hunkIds: z.array(z.string()),
});
export type RevisionFiles = z.infer<typeof RevisionFilesSchema>;

export const PrInitializedEventSchema = z.object({
  ...base,
  type: z.literal("pr-initialized"),
  host: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
  title: z.string().optional(),
});

export const RevisionAddedEventSchema = z.object({
  ...base,
  type: z.literal("revision-added"),
  revision: z.number().int(),
  baseSha: z.string(),
  headSha: z.string(),
  mergeBase: z.string(),
  baseOnly: z.boolean().default(false),
  /** file -> hunk ids of this revision; makes state.json foldable from events alone */
  files: z.array(RevisionFilesSchema).default([]),
  /** how the previous revision's hunks map onto this one */
  migration: MigrationReportSchema.optional(),
  /**
   * The revision's generated files (see generated.ts). Absent on events
   * written before the classification existed: such a revision simply has no
   * generated unit until a `generated-classified` event supplies one.
   */
  generated: z.array(GeneratedFileSchema).optional(),
});

export const AnalysisSetEventSchema = z.object({
  ...base,
  type: z.literal("analysis-set"),
  revision: z.number().int(),
  summary: z.string(),
  units: z.array(ReviewUnitSchema),
  unassigned: z.array(z.string()).default([]),
  /**
   * Provenance: absent/undefined for a normal skill-produced analysis,
   * `"import"` when the units came from another reader's exported analysis
   * (see analysis-share.ts) rather than a fresh Claude run. Additive and
   * optional, so every event written before this existed parses unchanged.
   */
  origin: z.literal("import").optional(),
  /** the shape of the change; each absent when the analysis drew none */
  fileNotes: FileNotesSchema.optional(),
  concepts: ConceptsSchema.optional(),
  behaviorChanges: BehaviorChangesSchema.optional(),
  architecture: ArchitectureSchema.optional(),
});

/**
 * `set-shape`: the summary, the file notes or the concepts, without
 * re-sending the analysis (how a refresh redraws them). A key that is present
 * replaces that view whole; `null` drops it; an absent key leaves it as it
 * was. `summary` is additive and optional: older events parse unchanged.
 */
export const ShapeSetEventSchema = z.object({
  ...base,
  type: z.literal("shape-set"),
  revision: z.number().int(),
  summary: z.string().min(1).optional(),
  fileNotes: FileNotesSchema.nullable().optional(),
  concepts: ConceptsSchema.nullable().optional(),
  behaviorChanges: BehaviorChangesSchema.nullable().optional(),
  architecture: ArchitectureSchema.nullable().optional(),
});

export const UnitUpdatedEventSchema = z.object({
  ...base,
  type: z.literal("unit-updated"),
  unitId: z.string(),
  patch: ReviewUnitPatchSchema,
});

export const HunkViewedEventSchema = z.object({
  ...base,
  type: z.literal("hunk-viewed"),
  hunkId: z.string(),
  revision: z.number().int(),
});

export const HunkUnviewedEventSchema = z.object({
  ...base,
  type: z.literal("hunk-unviewed"),
  hunkId: z.string(),
  revision: z.number().int(),
});

export const UnitViewedEventSchema = z.object({
  ...base,
  type: z.literal("unit-viewed"),
  unitId: z.string(),
  revision: z.number().int().optional(),
});

export const ClassificationCorrectedEventSchema = z.object({
  ...base,
  type: z.literal("classification-corrected"),
  hunkId: z.string(),
  from: z.string(),
  to: z.string(),
  note: z.string().default(""),
});

export const FileSyncedGithubEventSchema = z.object({
  ...base,
  type: z.literal("file-synced-github"),
  file: z.string(),
  viewed: z.boolean(),
});

export const ReviewEventSchema = z.enum([
  "APPROVE",
  "REQUEST_CHANGES",
  "COMMENT",
]);
export type ReviewEventKind = z.infer<typeof ReviewEventSchema>;

/**
 * The reader finished the review and submitted it on GitHub. Terminal for a
 * round of review; a later round appends another one (the log keeps them all).
 */
export const ReviewSubmittedEventSchema = z.object({
  ...base,
  type: z.literal("review-submitted"),
  event: ReviewEventSchema,
  url: z.string().optional(),
  commentCount: z.number().int().default(0),
});

/**
 * A Claude analysis run started for a revision. Recorded in the log (rather
 * than only in analysis-job.json) so the history of "when was this analyzed,
 * and did it succeed" folds into state like everything else.
 */
export const AnalysisStartedEventSchema = z.object({
  ...base,
  type: z.literal("analysis-started"),
  revision: z.number().int(),
});

export const AnalysisFinishedEventSchema = z.object({
  ...base,
  type: z.literal("analysis-finished"),
  revision: z.number().int(),
  /** terminal states only */
  status: z.enum(["done", "failed", "cancelled"]),
  error: z.string().optional(),
  metrics: AnalysisMetricsSchema.optional(),
});

/**
 * The reader threw away revision `revision` — typically a refresh that caught
 * the author mid-rebase. Append-only like everything else: the log is never
 * rewritten; instead the fold skips every event from that revision's
 * `revision-added` up to this one, except the ones recording something that
 * already happened on GitHub (see `withoutDiscarded` in reducer.ts). Its
 * number is never handed out again (`nextRevisionNumber`).
 */
export const RevisionDiscardedEventSchema = z.object({
  ...base,
  type: z.literal("revision-discarded"),
  revision: z.number().int(),
});

/**
 * A refresh found new commits whose diff is the current revision's, line for
 * line (an empty commit, the same tree force-pushed, a rebase that left the
 * PR's lines alone): the revision moves to them instead of a new one being
 * added, a fast-forward. Only the commits change; what the reader has read,
 * the analysis and every anchor stay as they are. A no-op when `revision` is
 * not the current one.
 */
export const RevisionAdvancedEventSchema = z.object({
  ...base,
  type: z.literal("revision-advanced"),
  revision: z.number().int(),
  baseSha: z.string(),
  headSha: z.string(),
  mergeBase: z.string(),
});

/**
 * The current revision's generated files were classified again: a repo
 * setting changed (the UI's "Not generated" / "Treat as generated", the
 * settings page), or a revision recorded before classification existed was
 * backfilled. Replaces the revision's classification wholesale; a no-op when
 * `revision` is not the current one.
 */
export const GeneratedClassifiedEventSchema = z.object({
  ...base,
  type: z.literal("generated-classified"),
  revision: z.number().int(),
  files: z.array(GeneratedFileSchema),
});

/**
 * One short note about what a revision changed across the whole PR ("stop
 * timeout constant moved to shared.go; queue mapping failure model moved to
 * models/communication.go"). Written by the refresh analysis after its unit
 * patches, through `set-revision-summary`; the newest one for a revision
 * wins. Never for revision 1: the PR summary already describes it.
 */
export const RevisionSummarizedEventSchema = z.object({
  ...base,
  type: z.literal("revision-summarized"),
  revision: z.number().int(),
  text: z.string().min(1).max(REVISION_SUMMARY_MAX),
});

/**
 * The PR's title on GitHub moved. `state.pr.title` is set at init and would
 * otherwise keep the original forever while meta follows every refresh;
 * `updateMeta` appends this whenever a title patch lands.
 */
export const PrRetitledEventSchema = z.object({
  ...base,
  type: z.literal("pr-retitled"),
  title: z.string(),
});

export const EventSchema = z.discriminatedUnion("type", [
  PrInitializedEventSchema,
  RevisionAddedEventSchema,
  AnalysisSetEventSchema,
  ShapeSetEventSchema,
  UnitUpdatedEventSchema,
  HunkViewedEventSchema,
  HunkUnviewedEventSchema,
  UnitViewedEventSchema,
  ClassificationCorrectedEventSchema,
  FileSyncedGithubEventSchema,
  ReviewSubmittedEventSchema,
  AnalysisStartedEventSchema,
  AnalysisFinishedEventSchema,
  RevisionDiscardedEventSchema,
  RevisionAdvancedEventSchema,
  GeneratedClassifiedEventSchema,
  RevisionSummarizedEventSchema,
  PrRetitledEventSchema,
]);
export type ReviewerEvent = z.infer<typeof EventSchema>;
export type EventType = ReviewerEvent["type"];
export type EventOfType<T extends EventType> = Extract<
  ReviewerEvent,
  { type: T }
>;
/** An event as authored (ts filled in by the store). */
export type NewEvent = DistributiveOmit<ReviewerEvent, "ts">;
type DistributiveOmit<T, K extends keyof any> = T extends any
  ? Omit<T, K>
  : never;

/* ------------------------------------------------------------------- state */

export const RevisionInfoSchema = z.object({
  revision: z.number().int(),
  baseSha: z.string(),
  headSha: z.string(),
  mergeBase: z.string(),
  baseOnly: z.boolean().default(false),
  addedAt: z.string(),
  /** what this revision changed across the PR, from `revision-summarized`; absent until written */
  summary: z.string().optional(),
  /** how many times it was fast-forwarded to new commits with the same diff (`revision-advanced`) */
  advances: z.number().int().optional(),
  /** when it last was */
  advancedAt: z.string().optional(),
});
export type RevisionInfo = z.infer<typeof RevisionInfoSchema>;

export const FileRollupSchema = z.object({
  path: z.string(),
  hunkIds: z.array(z.string()),
  viewedCount: z.number().int(),
  total: z.number().int(),
  viewed: z.boolean(),
  changedSinceViewed: z.boolean(),
  syncedToGithub: z.boolean().optional(),
});
export type FileRollup = z.infer<typeof FileRollupSchema>;

/** One entry per `review-submitted` event, oldest first. */
export const ReviewSubmissionSchema = z.object({
  event: ReviewEventSchema,
  url: z.string().optional(),
  commentCount: z.number().int().default(0),
  ts: z.string(),
  /** revision that was current when the review was submitted */
  revision: z.number().int(),
});
export type ReviewSubmission = z.infer<typeof ReviewSubmissionSchema>;

export const ArchivedHunkSchema = z.object({
  hunkId: z.string(),
  file: z.string(),
  archivedAtRevision: z.number().int(),
  wasViewed: z.boolean(),
  /** the live unit that held this hunk when it was archived (see `changedUnits`) */
  unitId: z.string().optional(),
});
export type ArchivedHunk = z.infer<typeof ArchivedHunkSchema>;

/**
 * Bumped whenever the reducer's output for an existing event log changes
 * (a new derived field, a new rule). `loadState` re-folds any state.json
 * written under an older version, so stored PRs pick the change up on their
 * next read instead of only on their next appended event. 9 is skipped: the
 * feat/inline-review-signals branch stamped it on stored PRs.
 */
export const STATE_SHAPE_VERSION = 11;

export const StateSchema = z.object({
  /** see STATE_SHAPE_VERSION; absent on every state.json written before it existed */
  shapeVersion: z.number().int().optional(),
  pr: z
    .object({
      host: z.string(),
      owner: z.string(),
      repo: z.string(),
      number: z.number().int(),
      url: z.string(),
      title: z.string().optional(),
    })
    .optional(),
  currentRevision: z.number().int(),
  revisions: z.array(RevisionInfoSchema).default([]),
  summary: z.string().default(""),
  analysisRevision: z.number().int().optional(),
  /** provenance of the current analysis; absent = produced by a normal Claude run */
  analysisOrigin: z.literal("import").optional(),
  /** the shape of the change, from the analysis or a later `set-shape` */
  fileNotes: FileNotesSchema.optional(),
  /** the terms the PR leans on, explained wherever the guide uses them */
  concepts: ConceptsSchema.optional(),
  /** what behaves differently once the PR merges */
  behaviorChanges: BehaviorChangesSchema.optional(),
  /** the PR against the repo's documented architecture (an experiment; see architecture.ts) */
  architecture: ArchitectureSchema.optional(),
  /** the revision the shape was last drawn for */
  shapeRevision: z.number().int().optional(),
  units: z.array(ReviewUnitSchema).default([]),
  hunks: z.record(z.string(), HunkStateSchema).default({}),
  files: z.array(FileRollupSchema).default([]),
  unassignedHunkIds: z.array(z.string()).default([]),
  /** the current revision's generated files (empty when none, or never classified) */
  generated: z.array(GeneratedFileSchema).default([]),
  /**
   * The revision `generated` was classified for. Absent, or behind
   * `currentRevision`, on a revision recorded before classification existed
   * (it gets backfilled on the next refresh).
   */
  generatedRevision: z.number().int().optional(),
  archived: z.array(ArchivedHunkSchema).default([]),
  /** every review submitted from the app, oldest first (empty on old logs) */
  reviewSubmissions: z.array(ReviewSubmissionSchema).default([]),
  /**
   * The most recent Claude analysis run folded from the log. Absent on logs
   * written before the analysis events existed — every consumer must treat
   * "no analysis run on record" and "never analyzed" as the same thing.
   */
  analysisRun: z
    .object({
      revision: z.number().int(),
      status: z.enum(["running", "done", "failed", "cancelled"]),
      startedAt: z.string(),
      finishedAt: z.string().optional(),
      error: z.string().optional(),
    })
    .optional(),
  corrections: z
    .array(
      z.object({
        hunkId: z.string(),
        from: z.string(),
        to: z.string(),
        note: z.string(),
        ts: z.string(),
      }),
    )
    .default([]),
  lastMigration: MigrationReportSchema.optional(),
});
export type State = z.infer<typeof StateSchema>;
