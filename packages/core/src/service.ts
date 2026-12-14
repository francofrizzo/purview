import { importOnlyHunkIds, withImportSkips } from "./import-only.js";
import fs from "node:fs";
import {
  fetchMergeBaseAsync,
  fetchPullDiffAsync,
  fetchPullRequestAsync,
  fetchRemoteViewedStateAsync,
  fetchReviewStatusAsync,
  setFileViewedOnGithubAsync,
  fetchDefaultBranch,
  fetchDefaultBranchAsync,
  findOpenPrByHeadAsync,
  resolveReviewRequestAsync,
  fetchMergeBase,
  findOpenPrByHead,
  fetchPullDiff,
  fetchPullRequest,
  fetchRemoteViewedState,
  fetchReviewStatus,
  ciChanged,
  reviewersChanged,
  resolveReviewRequest,
  setFileViewedOnGithub,
} from "./github.js";
import { migrate, toRevisionFiles } from "./migration.js";
import { GENERATED_UNIT_ID, generatedFilesOf, isGeneratedUnit } from "./generated.js";
import { classifyFiles, gatherGeneratedFacts, gatherGeneratedFactsAsync, reclassifyGenerated, reclassifyGeneratedAsync } from "./generated-io.js";
import { parseDiff } from "./parse-diff.js";
import { architectureQuoteProblems, type Architecture } from "./architecture.js";
import { analysisJobPath, commentsPath, prDir, repoKeyOf, stateRoot, type PrKey } from "./paths.js";
import { nextRevisionNumber, priorRevisions } from "./reducer.js";
import { planUnitPatches, remainingWork, resolveHunkRef, unitFileIssues, type RemainingWork, type UnitPatchRequest } from "./unit-patch.js";
import {
  appendEvent,
  appendEvents,
  ensureRepoConfig,
  listPrs,
  loadState,
  prExists,
  readEvents,
  readFilesJson,
  readDiff,
  readMeta,
  rewriteFilesJson,
  updateMeta,
  writeGeneratedFacts,
  writeMeta,
  writeMigrationReport,
  writeRevision,
} from "./store.js";
import type {
  Analysis,
  AnalysisJob,
  FileNotes,
  BasePr,
  HunkEntry,
  Meta,
  MigrationReport,
  NewEvent,
  State,
} from "./schemas.js";
import {
  AnalysisJobSchema,
  AnalysisSchema,
  ShapeSchema,
  CHANGELOG_TEXT_MAX,
  REVISION_SUMMARY_MAX,
  FINDING_TEXT_MAX,
  hunkListIssues,
} from "./schemas.js";
import { derivedRiskFlags, hunkIdsOf } from "./units.js";
import { upcastAnalysisPayload } from "./upcast.js";

/**
 * A locally tracked, still-open PR of the same repo whose head is `branch` —
 * the free answer to "which PR is this one stacked on?". Unreadable meta is
 * skipped rather than failing the caller.
 */
export function findTrackedPrByHead(
  key: PrKey,
  branch: string,
  root = stateRoot(),
): BasePr | null {
  const matches: Meta[] = [];
  for (const other of listPrs(root)) {
    if (
      other.host !== key.host ||
      other.owner !== key.owner ||
      other.repo !== key.repo ||
      other.number === key.number
    ) {
      continue;
    }
    try {
      const m = readMeta(other, root);
      if (m.headRef !== branch) continue;
      if (m.prState === "merged" || m.prState === "closed") continue;
      matches.push(m);
    } catch {
      // skip unreadable state
    }
  }
  if (matches.length === 0) return null;
  // Branch names get reused; the newest PR is the live one.
  const m = matches.sort((a, b) => b.number - a.number)[0];
  return { number: m.number, title: m.title ?? "", url: m.url };
}

/**
 * A newly tracked PR joins its stack's tag: the PR it sits on's, or else the
 * one tag the tracked PRs sitting on it share. Untouched when it already has
 * a tag, when no neighbor has one, or when they disagree. Archived PRs are
 * out of the stack, as in the tag editor's "Whole stack".
 *
 * A tag it takes goes on up the stack to the untagged PRs sitting on it, and
 * theirs: a stack added all at once tracks its PRs in no particular order,
 * and one tracked before the PR under it had its tag found nothing to take.
 */
export function inheritStackTag(key: PrKey, root = stateRoot()): void {
  const meta = readMeta(key, root);
  if (meta.tag) return;
  const neighbors: Meta[] = [];
  for (const other of listPrs(root)) {
    if (other.host !== key.host || other.owner !== key.owner || other.repo !== key.repo || other.number === key.number) continue;
    try {
      const m = readMeta(other, root);
      if (!m.archived) neighbors.push(m);
    } catch {
      // skip unreadable state
    }
  }
  const parent = meta.basePr ? neighbors.find((m) => m.number === meta.basePr!.number) : undefined;
  const childTags = new Set(neighbors.filter((m) => m.basePr?.number === key.number && m.tag).map((m) => m.tag!));
  const tag = parent?.tag ?? (childTags.size === 1 ? [...childTags][0] : undefined);
  if (!tag) return;
  updateMeta(key, { tag }, root);
  // Up the stack: each untagged PR on one just tagged, once each.
  const seen = new Set([key.number]);
  const queue = [key.number];
  while (queue.length) {
    const under = queue.shift()!;
    for (const m of neighbors) {
      if (m.basePr?.number !== under || seen.has(m.number)) continue;
      seen.add(m.number);
      if (m.tag) continue;
      updateMeta({ host: key.host, owner: key.owner, repo: key.repo, number: m.number }, { tag }, root);
      queue.push(m.number);
    }
  }
}

const sameBasePr = (a: BasePr | null | undefined, b: BasePr | null | undefined) =>
  (a ?? null) === (b ?? null) ||
  (!!a && !!b && a.number === b.number && a.title === b.title && a.url === b.url);

/**
 * The meta fields that say what a PR targets: `baseRef`, and — when that is
 * not the repo's default branch — `basePr`, the PR it is stacked on. Returns
 * only what changed. Best-effort throughout: an unknown default branch leaves
 * `basePr` alone (cleared if the base itself moved), and a failed `gh` lookup
 * keeps the previous value.
 */
export function resolveBaseMeta(
  key: PrKey,
  meta: Pick<Meta, "baseRef" | "basePr">,
  baseRef: string,
  root = stateRoot(),
): Partial<Meta> {
  const patch: Partial<Meta> = {};
  const moved = meta.baseRef !== baseRef;
  if (moved) patch.baseRef = baseRef;
  const previous = moved ? undefined : meta.basePr;

  let next: BasePr | null | undefined = previous;
  const defaultBranch = fetchDefaultBranch(repoKeyOf(key), root);
  if (defaultBranch !== null) {
    if (baseRef === defaultBranch) {
      next = null;
    } else {
      const local = findTrackedPrByHead(key, baseRef, root);
      if (local) {
        next = local;
      } else {
        const remote = findOpenPrByHead(repoKeyOf(key), baseRef);
        // `undefined` = the lookup failed: keep what we knew.
        if (remote !== undefined) next = remote;
      }
    }
  }
  if (next === undefined) {
    // Unresolved: only a moved base needs its stale basePr dropped.
    if (meta.basePr !== undefined) patch.basePr = undefined;
  } else if (!sameBasePr(next, meta.basePr) || meta.basePr === undefined) {
    patch.basePr = next;
  }
  return patch;
}

/**
 * The `reviewRequest` meta patch for a PR in `prState`: a fresh lookup, or
 * nothing at all for a merged/closed PR (nobody is waiting on a review there,
 * and the call would be wasted). A failed lookup keeps the previous value but
 * still stamps `reviewRequestCheckedAt`, so a broken `gh` is not re-asked on
 * every pass.
 */
export function reviewRequestPatch(
  key: PrKey,
  prState: string | undefined,
  root = stateRoot(),
  now: number = Date.now(),
): Partial<Meta> {
  if (prState === "merged" || prState === "closed") return {};
  const patch: Partial<Meta> = { reviewRequestCheckedAt: new Date(now).toISOString() };
  try {
    const next = resolveReviewRequest(key, root);
    if (next !== undefined) patch.reviewRequest = next;
  } catch {
    // best-effort
  }
  return patch;
}

export interface InitResult {
  key: PrKey;
  state: State;
  revision: number;
  created: boolean;
}

/**
 * A PR whose first fetch failed has a meta and no revision: nothing would ever
 * fetch it again (the importer skips PRs it already has) and its view has no
 * diff to show. Dropping it lets the add fail as a whole and be retried.
 */
function forgetUnfetchedPr(key: PrKey, root: string): void {
  fs.rmSync(prDir(key, root), { recursive: true, force: true });
}

/** Fetch PR meta + diff from GitHub and create the state dir (idempotent). */
export function initPr(key: PrKey, root = stateRoot(), opts: RefreshSyncOptions = {}): InitResult {
  const created = !prExists(key, root);
  const pr = fetchPullRequest(key);
  const now = new Date().toISOString();

  // The repo's own config file is created with the first PR of that repo, so
  // it is discoverable (and editable) from the moment the repo is tracked.
  ensureRepoConfig(repoKeyOf(key), root);

  if (created) {
    writeMeta(
      key,
      {
        host: key.host,
        owner: key.owner,
        repo: key.repo,
        number: key.number,
        url: pr.url,
        title: pr.title,
        author: pr.author,
        authorAvatarUrl: pr.authorAvatarUrl,
        body: pr.body,
        headRef: pr.headRef,
        baseRef: pr.baseRef,
        prState: pr.prState,
        ...fetchReviewStatus(key),
        archived: false,
        createdAt: now,
      },
      root,
    );
    appendEvent(
      key,
      {
        type: "pr-initialized",
        host: key.host,
        owner: key.owner,
        repo: key.repo,
        number: key.number,
        url: pr.url,
        title: pr.title,
      },
      root,
    );
  }

  let res: RefreshResult;
  try {
    res = refreshPr(key, root, opts);
  } catch (err) {
    if (created) forgetUnfetchedPr(key, root);
    throw err;
  }
  // After the refresh: it is what finds the PR this one sits on.
  if (created) inheritStackTag(key, root);
  return { key, state: res.state, revision: res.revision, created };
}

/** A diff's text without its `index` lines: blob ids, which a re-commit can change with no line moving. */
function diffBody(patch: string): string {
  return patch
    .split("\n")
    .filter((l) => !l.startsWith("index "))
    .join("\n")
    .trimEnd();
}

/**
 * New commits whose diff is the current revision's, line for line: move the
 * revision to them (a `revision-advanced`, and its files.json's commits)
 * instead of adding one, so the reader is not handed a revision with nothing
 * in it. Null when the diffs differ, or the current one cannot be read: then
 * a revision is added as always.
 */
function advanceIfSameDiff(
  key: PrKey,
  current: { revision: number },
  shas: { baseSha: string; headSha: string; mergeBase: string },
  patch: string,
  root: string,
): State | null {
  let previous: string;
  try {
    previous = readDiff(key, current.revision, root);
  } catch {
    return null;
  }
  if (diffBody(previous) !== diffBody(patch)) return null;
  rewriteFilesJson(key, { ...readFilesJson(key, current.revision, root), ...shas }, root);
  return appendEvent(key, { type: "revision-advanced", revision: current.revision, ...shas }, root);
}

export interface RefreshResult {
  state: State;
  revision: number;
  added: boolean;
  /** new commits with the current revision's diff: the revision moved to them (see `advanceIfSameDiff`) */
  advanced?: boolean;
  baseOnly: boolean;
  report?: MigrationReport;
}

/**
 * A diff of `mergeBase..headSha` read from somewhere other than GitHub — the
 * server reads it from a local clone with git. `null` means "not here"; a
 * throw is treated the same. Either way the refresh falls back to GitHub, so
 * the source must produce exactly GitHub's bytes or nothing.
 */
export type LocalDiffSource = (
  key: PrKey,
  mergeBase: string,
  headSha: string,
) => string | null | Promise<string | null>;

export interface RefreshOptions {
  localDiff?: LocalDiffSource;
}

/** The synchronous refresh (the CLI) can only use a synchronous source. */
export interface RefreshSyncOptions {
  localDiff?: (key: PrKey, mergeBase: string, headSha: string) => string | null;
}

/**
 * GitHub would not hand over the diff (and no local clone could). The message
 * is for the reader; the raw `gh` failure stays on `cause` for the logs.
 */
export class DiffUnavailableError extends Error {
  constructor(key: PrKey, cause: unknown) {
    super(
      `GitHub could not render the diff of ${key.owner}/${key.repo}#${key.number}. ` +
        "Set this repository's local path in its settings so Purview can read the diff from git instead.",
      { cause },
    );
    this.name = "DiffUnavailableError";
  }
}

interface DiffShas {
  baseSha: string;
  headSha: string;
  mergeBase: string;
}

function fetchRevisionDiff(key: PrKey, shas: DiffShas, opts: RefreshSyncOptions): string {
  if (opts.localDiff) {
    try {
      const local = opts.localDiff(key, shas.mergeBase, shas.headSha);
      if (typeof local === "string") return local;
    } catch {
      // the source logs its own failures; GitHub is the fallback
    }
  }
  try {
    return fetchPullDiff(key, shas.baseSha, shas.headSha);
  } catch (err) {
    throw new DiffUnavailableError(key, err);
  }
}

async function fetchRevisionDiffAsync(key: PrKey, shas: DiffShas, opts: RefreshOptions): Promise<string> {
  if (opts.localDiff) {
    try {
      const local = await opts.localDiff(key, shas.mergeBase, shas.headSha);
      if (typeof local === "string") return local;
    } catch {
      // the source logs its own failures; GitHub is the fallback
    }
  }
  try {
    return await fetchPullDiffAsync(key, shas.baseSha, shas.headSha);
  } catch (err) {
    throw new DiffUnavailableError(key, err);
  }
}

/**
 * Fetch the current diff (from `opts.localDiff` when it has it, else GitHub);
 * if (baseSha, headSha, mergeBase) is new, store a revision, run migration and
 * record it as a `revision-added` event.
 */
export function refreshPr(key: PrKey, root = stateRoot(), opts: RefreshSyncOptions = {}): RefreshResult {
  const meta = readMeta(key, root); // ensures the PR was initialized
  const pr = fetchPullRequest(key);
  // The head branch can be renamed (or was never recorded, on older state), and
  // worktree resolution keys off it, so keep it current on every refresh.
  // State, review decision and CI also ride along on explicit refreshes.
  // A failed GraphQL query leaves the previous CI intact.
  const { reviewDecision, ci, reviewers } = fetchReviewStatus(key);
  const metaPatch: Partial<Meta> = {};
  if (ciChanged(meta.ci, ci)) metaPatch.ci = ci;
  if (reviewersChanged(meta.reviewers, reviewers)) {
    metaPatch.reviewers = reviewers;
    metaPatch.reviewersCheckedAt = new Date().toISOString();
  }
  // What the list compares the stored revision against to say "needs
  // update"; the refresh is about to hold this head, so the mark clears.
  if (pr.headSha && meta.upstreamHeadSha !== pr.headSha) metaPatch.upstreamHeadSha = pr.headSha;
  if (meta.headRef !== pr.headRef) metaPatch.headRef = pr.headRef;
  // Same for the base branch, plus the PR it is stacked on (when it targets
  // anything but the default branch) — the prompts tell Claude about it.
  Object.assign(metaPatch, resolveBaseMeta(key, meta, pr.baseRef, root));
  // Backfills state written before the author was recorded.
  if (pr.author && meta.author !== pr.author) metaPatch.author = pr.author;
  if (pr.authorAvatarUrl && meta.authorAvatarUrl !== pr.authorAvatarUrl) {
    metaPatch.authorAvatarUrl = pr.authorAvatarUrl;
  }
  if (meta.prState !== pr.prState) metaPatch.prState = pr.prState;
  // The author edits these as the PR evolves; the prompts and the PR view
  // read them from meta.
  if (pr.title && meta.title !== pr.title) metaPatch.title = pr.title;
  if (meta.body !== pr.body) metaPatch.body = pr.body;
  if ((meta.reviewDecision ?? null) !== reviewDecision) {
    metaPatch.reviewDecision = reviewDecision;
  }
  // Whether the user's review is still being waited on, and since when.
  Object.assign(metaPatch, reviewRequestPatch(key, pr.prState, root));
  if (Object.keys(metaPatch).length > 0) updateMeta(key, metaPatch, root);
  const mergeBase = fetchMergeBase(key, pr.baseSha, pr.headSha);
  const state = loadState(key, root);
  const current = state.revisions.find(
    (r) => r.revision === state.currentRevision,
  );

  if (
    current &&
    current.headSha === pr.headSha &&
    current.mergeBase === mergeBase &&
    current.baseSha === pr.baseSha
  ) {
    // Same revision: re-apply the generated-file classification, which
    // backfills a revision recorded before it existed (or whose facts read
    // failed) and picks up repo-setting changes. Appends only on a change.
    const re = reclassifyGenerated(key, root, { fetch: true });
    return {
      state: re.state,
      revision: current.revision,
      added: false,
      baseOnly: current.baseOnly,
    };
  }

  const patch = fetchRevisionDiff(key, { baseSha: pr.baseSha, headSha: pr.headSha, mergeBase }, opts);
  if (current && advanceIfSameDiff(key, current, { baseSha: pr.baseSha, headSha: pr.headSha, mergeBase }, patch, root)) {
    // The new head may read its generated files differently (.gitattributes).
    const re = reclassifyGenerated(key, root, { fetch: true });
    return { state: re.state, revision: current.revision, added: false, advanced: true, baseOnly: current.baseOnly };
  }
  const parsed = parseDiff(patch);
  // Not current + 1: a discarded revision's number is never handed out again.
  // The migration below still diffs against `current`, the revision in force.
  const revision = nextRevisionNumber(readEvents(key, root));
  const baseOnly = !!current && current.headSha === pr.headSha;

  // Generated files and lockfiles are decided here, before anything reads the
  // revision: files.json, the triage and the event all carry the verdict.
  const facts = gatherGeneratedFacts(key, parsed, pr.headSha, root);
  const files = classifyFiles(key, parsed, facts, root);

  writeRevision(
    key,
    revision,
    patch,
    files,
    { baseSha: pr.baseSha, headSha: pr.headSha, mergeBase },
    root,
  );

  let report: MigrationReport | undefined;
  if (current) {
    report = migrate({
      revision,
      previousRevision: current.revision,
      previousFiles: readFilesJson(key, current.revision, root).files,
      nextFiles: files,
      hunkStates: state.hunks,
      baseOnly,
    });
    writeMigrationReport(key, report, root);
  }
  writeGeneratedFacts(key, revision, facts, root);

  const next = appendEvent(
    key,
    {
      type: "revision-added",
      revision,
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      mergeBase,
      baseOnly,
      files: toRevisionFiles(files),
      migration: report,
      generated: generatedFilesOf(files),
    },
    root,
  );

  return { state: next, revision, added: true, baseOnly, report };
}

export type DiscardRefusal =
  | "not_latest"
  | "only_revision"
  | "analysis_in_progress"
  | "comments_since";

/** A guard refused `discardRevision`; `code` is what the HTTP layer answers with. */
export class DiscardRefusedError extends Error {
  constructor(
    readonly code: DiscardRefusal,
    message: string,
  ) {
    super(message);
    this.name = "DiscardRefusedError";
  }
}

/**
 * Comments (any status) created at or after `since`, an ISO timestamp.
 * comments.json belongs to the server; all this needs is `createdAt`, so it
 * is read loosely rather than through the server's schema.
 */
export function commentsCreatedSince(key: PrKey, since: string, root = stateRoot()): number {
  const file = commentsPath(key, root);
  if (!fs.existsSync(file)) return 0;
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(raw)) return 0;
  // Submitted comments are public on GitHub and can't be deleted, so counting
  // them would block the discard for good; they stay where GitHub put them.
  return raw.filter(
    (c) => typeof c?.createdAt === "string" && c.createdAt >= since && c.status !== "submitted",
  ).length;
}

function readJobLoosely(key: PrKey, root: string): AnalysisJob | null {
  try {
    return AnalysisJobSchema.parse(JSON.parse(fs.readFileSync(analysisJobPath(key, root), "utf8")));
  } catch {
    return null;
  }
}

export interface DiscardResult {
  state: State;
  discarded: number;
  /** the revision now in force */
  revision: number;
}

/**
 * Throw away the latest revision — a refresh that caught the author
 * mid-rebase — so the next refresh diffs straight against the one before it.
 * Appends `revision-discarded`; the fold then restores exactly the state as it
 * was before `revision` was added, plus whatever was done on GitHub since.
 * `revisions/<n>/` stays on disk and the number is never reused.
 *
 * Refused (DiscardRefusedError) unless `revision` is the current one and there
 * is an earlier one to fall back to, no analysis is queued or running, and no
 * comment was written since it was added: comments are stored by file+line,
 * so one written against this revision's diff has no safe place to go.
 */
export function discardRevision(
  key: PrKey,
  revision: number,
  root = stateRoot(),
): DiscardResult {
  const meta = readMeta(key, root);
  const state = loadState(key, root);
  if (revision !== state.currentRevision) {
    throw new DiscardRefusedError(
      "not_latest",
      `r${revision} is not the current revision (r${state.currentRevision}); only the latest ` +
        `revision can be discarded.`,
    );
  }
  const info = state.revisions.find((r) => r.revision === revision);
  const previous = priorRevisions(state)[0];
  if (!info || previous === undefined) {
    throw new DiscardRefusedError(
      "only_revision",
      `r${revision} is the only revision of this PR; there is nothing to fall back to.`,
    );
  }
  const job = readJobLoosely(key, root);
  if (job && (job.status === "queued" || job.status === "running")) {
    throw new DiscardRefusedError(
      "analysis_in_progress",
      `An analysis is ${job.status} for r${job.revision}; cancel it or let it finish first.`,
    );
  }
  const comments = commentsCreatedSince(key, info.addedAt, root);
  if (comments > 0) {
    throw new DiscardRefusedError(
      "comments_since",
      `${comments} comment${comments === 1 ? " was" : "s were"} written since r${revision} was ` +
        `added. They point at lines of r${revision}'s diff, so delete ${comments === 1 ? "it" : "them"} ` +
        `first ("copy & delete" in the comments drawer keeps the text).`,
    );
  }

  let next = appendEvent(key, { type: "revision-discarded", revision }, root);
  // The revision now in force was classified under the repo settings of its
  // day; a "Not generated" made on the discarded one must still hold. Cached
  // facts only, no network: a discard has to be instant.
  try {
    next = reclassifyGenerated(key, root, { fetch: false }).state;
  } catch {
    /* the classification catches up on the next refresh */
  }

  // What was recorded about the discarded revision outside the log goes too:
  // the "archived, so not analyzed" note, and the last run's record (the log
  // keeps its analysis-finished event; the header would otherwise show a
  // run for a revision that no longer exists).
  if (meta.analysisPending && meta.analysisPending.revision >= revision) {
    updateMeta(key, { analysisPending: undefined }, root);
  }
  if (job && job.revision >= revision) fs.rmSync(analysisJobPath(key, root), { force: true });

  return { state: next, discarded: revision, revision: next.currentRevision };
}

export interface AnalysisCoverage {
  covered: string[];
  missing: string[];
  unknown: string[];
}

/** Which hunks of the current revision the analysis accounts for. */
export function analysisCoverage(
  state: State,
  analysis: Analysis,
): AnalysisCoverage {
  // Generated files' hunks are Purview's (the `generated` unit), never the
  // analysis's to cover; one listed anyway is moved there by the reducer.
  const generated = new Set(state.units.filter(isGeneratedUnit).flatMap(hunkIdsOf));
  const all = new Set(state.files.flatMap((f) => f.hunkIds).filter((id) => !generated.has(id)));
  const claimed = new Set([
    ...analysis.units.flatMap(hunkIdsOf),
    ...(analysis.unassigned ?? []),
  ]);
  return {
    covered: [...all].filter((id) => claimed.has(id)),
    missing: [...all].filter((id) => !claimed.has(id)),
    unknown: [...claimed].filter((id) => !all.has(id) && !generated.has(id)),
  };
}

export interface DuplicateHunk {
  hunkId: string;
  /** unit ids (and `unassigned`) the hunk appears in, in payload order */
  owners: string[];
}

/**
 * Resolve the short ids in every unit's hunk entries (in place) against
 * `pool`, the current revision's hunk ids, and return what is wrong with the
 * lists afterwards: an id that resolves to nothing is left as sent (coverage
 * reports it as unknown), one that names a hunk twice once resolved (a short
 * and a full form of the same id) is a problem here.
 */
export function hunkEntryProblems(
  units: { id: string; hunks: { id: string }[] }[],
  pool: Iterable<string>,
): { unitId: string; problem: string }[] {
  const ids = [...pool];
  const out: { unitId: string; problem: string }[] = [];
  for (const u of units) {
    for (const h of u.hunks) {
      const id = resolveHunkRef(h.id, ids);
      if (id !== undefined) h.id = id;
    }
    for (const message of hunkListIssues(u.hunks as HunkEntry[])) out.push({ unitId: u.id, problem: message });
  }
  return out;
}

/** Hunk ids listed more than once across units' `hunks` and `unassigned`. */
export function duplicateHunks(analysis: {
  units: { id: string; hunks: { id: string }[] }[];
  unassigned?: string[];
}): DuplicateHunk[] {
  const owners = new Map<string, string[]>();
  const add = (id: string, owner: string) => {
    const list = owners.get(id);
    if (list) list.push(owner);
    else owners.set(id, [owner]);
  };
  for (const u of analysis.units) for (const h of u.hunks) add(h.id, u.id);
  for (const id of analysis.unassigned ?? []) add(id, "unassigned");
  return [...owners]
    .filter(([, list]) => list.length > 1)
    .map(([hunkId, list]) => ({ hunkId, owners: list }));
}

/** Cut `s` to at most `max` chars at a word boundary, ending in "…". */
export function truncateAtWord(s: string, max: number): string {
  if (s.length <= max) return s;
  const room = s.slice(0, max - 1);
  const cut = room.search(/\s\S*$/);
  // A single very long token (a path, say): cut mid-word rather than to nothing.
  const kept = cut > max / 2 ? room.slice(0, cut) : room;
  return kept.replace(/[\s,;:.]+$/, "") + "…";
}

/**
 * Pre-schema pass for `set-analysis` / `set-unit` payloads: over-long finding
 * `text`/`evidence`, a unit patch's `changelogEntry` and `changelog[].text`
 * are truncated to the stored-state limits rather than failing the whole
 * payload, and each truncated one yields one warning line. A model trimming prose to fit a char count across several retries
 * costs far more than a clipped sentence. Accepts an analysis (`units[]`) or a
 * single unit/patch (`findings[]`); anything else passes through untouched,
 * and the schema still has the last word on shape.
 */
export function truncateFindings(
  payload: unknown,
  fallbackUnitId?: string,
): { payload: unknown; warnings: string[] } {
  const warnings: string[] = [];
  const fixChangelog = (u: Record<string, unknown>, unitId: string): Record<string, unknown> => {
    const next = { ...u };
    const entry = u.changelogEntry;
    if (typeof entry === "string" && entry.length > CHANGELOG_TEXT_MAX) {
      next.changelogEntry = truncateAtWord(entry, CHANGELOG_TEXT_MAX);
      warnings.push(
        `warning: unit ${unitId} changelogEntry truncated (${entry.length}->${CHANGELOG_TEXT_MAX} chars)`,
      );
    }
    if (Array.isArray(u.changelog)) {
      next.changelog = u.changelog.map((e) => {
        if (!e || typeof e !== "object") return e;
        const text = (e as Record<string, unknown>).text;
        if (typeof text !== "string" || text.length <= CHANGELOG_TEXT_MAX) return e;
        warnings.push(
          `warning: unit ${unitId} changelog r${(e as Record<string, unknown>).revision} truncated ` +
            `(${text.length}->${CHANGELOG_TEXT_MAX} chars)`,
        );
        return { ...e, text: truncateAtWord(text, CHANGELOG_TEXT_MAX) };
      });
    }
    return next;
  };
  const fixUnit = (unit: unknown): unknown => {
    if (!unit || typeof unit !== "object") return unit;
    const unitId =
      typeof (unit as Record<string, unknown>).id === "string"
        ? ((unit as Record<string, unknown>).id as string)
        : (fallbackUnitId ?? "?");
    const u = fixChangelog(unit as Record<string, unknown>, unitId);
    if (!Array.isArray(u.findings)) return u;
    const findings = u.findings.map((f, i) => {
      if (!f || typeof f !== "object") return f;
      const finding = f as Record<string, unknown>;
      const cut: string[] = [];
      const next = { ...finding };
      // A place is never cut: half a path cites nothing. The schema rejects
      // an over-long one.
      for (const [field, max] of [["text", FINDING_TEXT_MAX]] as const) {
        const v = finding[field];
        if (typeof v === "string" && v.length > max) {
          next[field] = truncateAtWord(v, max);
          cut.push(`${field} ${v.length}->${max}`);
        }
      }
      if (cut.length > 0) {
        warnings.push(`warning: unit ${unitId} finding ${i + 1} truncated (${cut.join(", ")} chars)`);
      }
      return next;
    });
    return { ...u, findings };
  };
  if (!payload || typeof payload !== "object") return { payload, warnings };
  const p = payload as Record<string, unknown>;
  if (Array.isArray(p.units)) return { payload: { ...p, units: p.units.map(fixUnit) }, warnings };
  return { payload: fixUnit(p), warnings };
}

/** The folders a set of paths sits in, at every depth (`a`, `a/b` for `a/b/c.ts`). */
export function foldersOf(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return out;
}

/**
 * What is wrong with file notes: each key must be a file of the revision or a
 * folder holding some, and not generated (those are Purview's, and never read).
 */
export function fileNoteProblems(notes: FileNotes, paths: ReadonlySet<string>, generated: ReadonlySet<string>): string[] {
  const read = foldersOf([...paths].filter((p) => !generated.has(p)));
  const all = foldersOf(paths);
  const problems: string[] = [];
  for (const path of Object.keys(notes)) {
    if (generated.has(path)) problems.push(`"${path}" is a generated file; leave it out`);
    else if (paths.has(path) || read.has(path)) continue;
    else if (all.has(path)) problems.push(`"${path}" holds only generated files; leave it out`);
    else problems.push(`"${path}" is not a file or folder of this revision`);
  }
  return problems;
}

function assertShape(
  shape: { fileNotes?: FileNotes | null; behaviorChanges?: { unit?: string }[] | null; architecture?: Architecture | null },
  ctx: { paths: ReadonlySet<string>; generated: ReadonlySet<string>; unitIds: ReadonlySet<string>; checkout?: string },
): void {
  const problems = shape.fileNotes
    ? fileNoteProblems(shape.fileNotes, ctx.paths, ctx.generated).map((p) => `fileNotes: ${p}`)
    : [];
  (shape.behaviorChanges ?? []).forEach((c, i) => {
    if (c.unit !== undefined && !ctx.unitIds.has(c.unit)) {
      problems.push(`behaviorChanges[${i}]: unit "${c.unit}" is not a unit of this analysis`);
    }
  });
  if (shape.architecture) problems.push(...architectureProblems(shape.architecture, ctx));
  if (problems.length > 0) {
    throw new Error(`The shape of the change does not hold together:\n  ${problems.join("\n  ")}`);
  }
}

/**
 * What is wrong with an `architecture` view: the units and files its rows
 * point at must be this analysis's and this revision's, and every rule must
 * be quoted from its source as written (checked in the checkout).
 */
function architectureProblems(
  arch: Architecture,
  ctx: { paths: ReadonlySet<string>; unitIds: ReadonlySet<string>; checkout?: string },
): string[] {
  const problems: string[] = [];
  arch.deviations.forEach((d, i) => {
    if (!ctx.unitIds.has(d.code.unit)) problems.push(`architecture.deviations[${i}].code: unit "${d.code.unit}" is not a unit of this analysis`);
    if (!ctx.paths.has(d.code.file)) problems.push(`architecture.deviations[${i}].code: "${d.code.file}" is not a file of this revision`);
  });
  arch.decisions.forEach((d, i) => {
    if (d.unit !== undefined && !ctx.unitIds.has(d.unit)) problems.push(`architecture.decisions[${i}]: unit "${d.unit}" is not a unit of this analysis`);
  });
  return [...problems, ...architectureQuoteProblems(arch, ctx.checkout)];
}

/** The revision's file paths, and which of them are generated. */
function revisionPaths(key: PrKey, state: State, root: string) {
  const files = readFilesJson(key, state.currentRevision, root).files;
  return {
    paths: new Set(files.map((f) => f.path)),
    generated: new Set((state.generated ?? []).map((g) => g.path)),
  };
}

/**
 * `set-shape`: replace the summary, the file notes or the concepts without
 * re-sending the analysis (a refresh redraws them this way). Each key present
 * replaces that view; `null` drops a view.
 */
export function setShape(
  key: PrKey,
  input: unknown,
  root = stateRoot(),
  /** `checkout`: the PR's checkout, where an `architecture` view's quotes are checked */
  opts: { checkout?: string } = {},
): State {
  const shape = ShapeSchema.parse(input);
  const state = loadState(key, root);
  assertShape(shape, { ...revisionPaths(key, state, root), unitIds: new Set(state.units.map((u) => u.id)), checkout: opts.checkout });
  return appendEvent(key, { type: "shape-set", revision: state.currentRevision, ...shape }, root);
}

export interface SetAnalysisOptions {
  /** Provenance: set to "import" when the units came from another reader's
   *  exported analysis (see analysis-share.ts) rather than a fresh Claude run. */
  origin?: "import";
  /** the PR's checkout, where an `architecture` view's quotes are checked */
  checkout?: string;
}

/** Validates coverage, then emits `analysis-set`. Throws on gaps. */
export function setAnalysis(
  key: PrKey,
  input: unknown,
  opts: SetAnalysisOptions = {},
  root = stateRoot(),
): { state: State; coverage: AnalysisCoverage } {
  const payload = upcastAnalysisPayload(input) as Record<string, unknown>;
  if (opts.origin !== "import" && Array.isArray(payload.units)) {
    payload.units = payload.units.map((unit) => {
      const { riskFlags: _ignored, ...rest } = unit;
      return rest;
    });
  }
  const analysis = AnalysisSchema.parse(payload);
  const state = loadState(key, root);
  // Short ids in the entries are resolved against the revision before
  // coverage looks at them; an imported analysis (another reader's, possibly
  // older, CLI; re-anchored mechanically) is taken as it is otherwise.
  const problems = hunkEntryProblems(
    analysis.units,
    state.files.flatMap((f) => f.hunkIds),
  );
  if (opts.origin !== "import" && problems.length > 0) {
    throw new Error(
      `A unit's hunks list is invalid:\n  ` + problems.map((p) => `${p.unitId}: ${p.problem}`).join("\n  "),
    );
  }
  for (const unit of analysis.units) {
    if (opts.origin !== "import") unit.riskFlags = state.units.find((u) => u.id === unit.id)?.riskFlags ?? [];
    unit.riskFlags = derivedRiskFlags(unit);
  }
  validateRiskBounds(analysis.units, readFilesJson(key, state.currentRevision, root).files);
  const coverage = analysisCoverage(state, analysis);
  if (coverage.missing.length > 0) {
    throw new Error(
      `Analysis does not cover ${coverage.missing.length} hunk(s) of revision ` +
        `${state.currentRevision}; assign them to a unit or list them in ` +
        `"unassigned":\n  ${coverage.missing.join("\n  ")}`,
    );
  }
  if (coverage.unknown.length > 0) {
    throw new Error(
      `Analysis references ${coverage.unknown.length} hunk id(s) that are not in ` +
        `revision ${state.currentRevision}:\n  ${coverage.unknown.join("\n  ")}`,
    );
  }
  if (opts.origin !== "import" && analysis.units.some((u) => u.id === GENERATED_UNIT_ID)) {
    throw new Error(
      `Unit id "${GENERATED_UNIT_ID}" is reserved: Purview keeps generated files and lockfiles in ` +
        `its own unit. Leave those hunks out and give your unit another id.`,
    );
  }
  // An imported analysis comes from another reader's (possibly older) CLI and
  // is re-anchored mechanically; it is taken as it is rather than refused.
  if (opts.origin !== "import") {
    const dupes = duplicateHunks(analysis);
    if (dupes.length > 0) {
      throw new Error(
        `Analysis lists ${dupes.length} hunk id(s) in more than one place; each hunk ` +
          `belongs to exactly one unit (or "unassigned"):\n  ` +
          dupes.map((d) => `${d.hunkId}: ${d.owners.join(", ")}`).join("\n  "),
      );
    }
    // Files without hunks are placed by path; one missing is left to the
    // remaining work (`filesToPlace`), a wrong or doubled one is refused.
    const fileProblems = analysis.units.flatMap((u) => unitFileIssues(state, u.files ?? []).map((p) => `${u.id}: ${p}`));
    const fileOwners = new Map<string, string[]>();
    for (const u of analysis.units) for (const p of new Set(u.files ?? [])) fileOwners.set(p, [...(fileOwners.get(p) ?? []), u.id]);
    for (const [p, owners] of fileOwners) if (owners.length > 1) fileProblems.push(`file "${p}" is in more than one unit: ${owners.join(", ")}`);
    if (fileProblems.length > 0) {
      throw new Error(`A unit's files list is invalid:\n  ` + fileProblems.join("\n  "));
    }
    assertShape(analysis, { ...revisionPaths(key, state, root), unitIds: new Set(analysis.units.map((u) => u.id)), checkout: opts.checkout });
  }
  // Imports are a fact, not a judgment: Purview skips them where the run
  // did not (a third of them, in practice).
  if (opts.origin !== "import") {
    const importOnly = importOnlyHunkIds(readFilesJson(key, state.currentRevision, root).files);
    for (const unit of analysis.units) if (unit.attention !== "skip") unit.hunks = withImportSkips(unit.hunks, importOnly);
  }
  const next = appendEvent(
    key,
    {
      type: "analysis-set",
      revision: state.currentRevision,
      summary: analysis.summary,
      units: analysis.units,
      unassigned: analysis.unassigned ?? [],
      origin: opts.origin,
      fileNotes: analysis.fileNotes,
      concepts: analysis.concepts,
      behaviorChanges: analysis.behaviorChanges,
      architecture: analysis.architecture ?? undefined,
    },
    root,
  );
  return { state: next, coverage };
}

/**
 * Upsert one unit. Reclassifying kind/attention on an existing unit also logs
 * `classification-corrected` for each of its hunks (the skill's feedback loop).
 *
 * Semantics are explicit about which "mode" a call is in, because the two
 * are dangerously easy to conflate: `unit-updated` events are always a merge
 * patch (see reducer.ts), so a caller creating a brand-new unit but missing
 * a field (e.g. forgetting `kind`) would otherwise silently get the
 * reducer's fallback defaults (kind "wiring", attention "skim", ...) baked
 * in instead of a validation error.
 *   - unit does not exist yet -> payload must satisfy the full ReviewUnit
 *     schema; missing/invalid fields are a hard error naming them.
 *   - unit exists -> payload is a partial patch of only the provided
 *     fields; no defaults are ever injected for fields left out.
 */
export function setUnit(
  key: PrKey,
  unitId: string,
  patchInput: unknown,
  opts: { note?: string } = {},
  root = stateRoot(),
): State {
  return setUnits(key, [{ unitId, payload: patchInput, note: opts.note }], root).state;
}

/**
 * Upsert several units in one batch (`set-units`). Every patch is validated
 * first — schema, hunk ids, one-owner-per-hunk on the state the whole batch
 * produces — and only then are all events appended in a single write, so an
 * invalid patch anywhere means nothing is written. Each patch may use
 * `addHunks`/`removeHunkIds` instead of a full `hunks` list (see unit-patch.ts).
 */
export function setUnits(
  key: PrKey,
  requests: UnitPatchRequest[],
  root = stateRoot(),
): { state: State; warnings: string[]; unitIds: string[] } {
  const state = loadState(key, root);
  const planned = planUnitPatches(state, requests);
  const importOnly = importOnlyHunkIds(readFilesJson(key, state.currentRevision, root).files);
  for (const e of planned.events) {
    if (e.type !== "unit-updated" || !e.patch.hunks) continue;
    const attention = e.patch.attention ?? state.units.find((u) => u.id === e.unitId)?.attention;
    if (attention !== "skip") e.patch.hunks = withImportSkips(e.patch.hunks, importOnly);
  }
  validateRiskBounds(planned.events.flatMap((e) => e.type === "unit-updated" && e.patch.hunks ? [{ hunks: e.patch.hunks }] : []), readFilesJson(key, state.currentRevision, root).files);
  const next = appendEvents(key, planned.events, root);
  return { state: next, warnings: planned.warnings, unitIds: planned.unitIds };
}

/**
 * Record what `revision` (default: the current one) changed across the PR
 * (`set-revision-summary`). Replaces an earlier summary of the same revision.
 * Refused for revision 1 — the PR summary already describes it — and for a
 * revision the state does not hold; an over-long text is clipped at a word
 * with a warning rather than refused, like a changelog note.
 */
export function setRevisionSummary(
  key: PrKey,
  text: unknown,
  revision?: number,
  root = stateRoot(),
): { state: State; revision: number; text: string; warnings: string[] } {
  const state = loadState(key, root);
  const rev = revision ?? state.currentRevision;
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new Error("A revision summary must be a non-empty string; nothing was recorded.");
  }
  if (!Number.isInteger(rev) || !state.revisions.some((r) => r.revision === rev)) {
    throw new Error(
      `No revision ${rev} on this PR (it has ${state.revisions.map((r) => `r${r.revision}`).join(", ") || "none"}); nothing was recorded.`,
    );
  }
  if (rev === 1) {
    throw new Error("Revision 1 takes no summary: the PR summary already describes it; nothing was recorded.");
  }
  const warnings: string[] = [];
  let clean = text.trim();
  if (clean.length > REVISION_SUMMARY_MAX) {
    clean = truncateAtWord(clean, REVISION_SUMMARY_MAX);
    warnings.push(`warning: revision ${rev} summary truncated (${text.trim().length}->${REVISION_SUMMARY_MAX} chars)`);
  }
  const next = appendEvent(key, { type: "revision-summarized", revision: rev, text: clean }, root);
  return { state: next, revision: rev, text: clean, warnings };
}

/** What is left to do on the current revision (printed after every write). */
export function remainingWorkFor(key: PrKey, root = stateRoot()): RemainingWork {
  const state = loadState(key, root);
  const filesOf = (rev: number | undefined) => {
    if (rev === undefined) return undefined;
    try {
      return readFilesJson(key, rev, root).files;
    } catch {
      return undefined;
    }
  };
  const report = state.lastMigration;
  return remainingWork(state, readEvents(key, root), {
    previous: filesOf(report?.previousRevision),
    current: filesOf(state.currentRevision),
  });
}

export function setHunkViewed(
  key: PrKey,
  hunkId: string,
  viewed: boolean,
  root = stateRoot(),
): State {
  const state = loadState(key, root);
  return appendEvent(
    key,
    {
      type: viewed ? "hunk-viewed" : "hunk-unviewed",
      hunkId,
      revision: state.currentRevision,
    },
    root,
  );
}

/**
 * Mark several hunks viewed (or not) in one append: one request, one event
 * batch, one state rebuild. Used by the diff pane's per-file checkbox. Every
 * id must belong to the current revision; an unknown id rejects the whole
 * batch rather than recording part of it.
 */
export function setHunksViewed(
  key: PrKey,
  hunkIds: string[],
  viewed: boolean,
  root = stateRoot(),
): State {
  const state = loadState(key, root);
  const unknown = hunkIds.filter((id) => !state.hunks[id]);
  if (unknown.length > 0) {
    throw new Error(
      `Hunk(s) not in revision ${state.currentRevision}: ${unknown.join(", ")}; nothing was recorded.`,
    );
  }
  const ids = [...new Set(hunkIds)];
  if (ids.length === 0) return state;
  return appendEvents(
    key,
    ids.map((hunkId) => ({
      type: viewed ? ("hunk-viewed" as const) : ("hunk-unviewed" as const),
      hunkId,
      revision: state.currentRevision,
    })),
    root,
  );
}

export function setUnitViewed(
  key: PrKey,
  unitId: string,
  viewed: boolean,
  root = stateRoot(),
): State {
  const state = loadState(key, root);
  const unit = state.units.find((u) => u.id === unitId);
  if (!unit) {
    throw new Error(
      `No unit "${unitId}" in the current analysis (revision ${state.currentRevision}); nothing was recorded.`,
    );
  }
  if (viewed) {
    return appendEvent(
      key,
      { type: "unit-viewed", unitId, revision: state.currentRevision },
      root,
    );
  }
  return appendEvents(
    key,
    hunkIdsOf(unit).map((hunkId) => ({
      type: "hunk-unviewed" as const,
      hunkId,
      revision: state.currentRevision,
    })),
    root,
  );
}

export interface SyncResult {
  pushed: { file: string; viewed: boolean }[];
  drift: { file: string; local: boolean; remote: string }[];
  state: State;
}

/**
 * Push the viewed-file projection to GitHub. Local is the source of truth;
 * remote state is only read to report drift.
 */
export function syncPr(key: PrKey, root = stateRoot()): SyncResult {
  const state = loadState(key, root);
  const remote = fetchRemoteViewedState(key);
  const pushed: SyncResult["pushed"] = [];
  const drift: SyncResult["drift"] = [];
  const events: NewEvent[] = [];

  for (const file of state.files) {
    const remoteState = remote.files[file.path];
    const remoteViewed = remoteState === "VIEWED";
    if (remoteState && remoteViewed !== file.viewed) {
      drift.push({ file: file.path, local: file.viewed, remote: remoteState });
    }
    // GitHub already matches the local projection (unknown remote == unviewed).
    if (remoteViewed === file.viewed) continue;
    setFileViewedOnGithub(key, remote.pullRequestId, file.path, file.viewed);
    pushed.push({ file: file.path, viewed: file.viewed });
    events.push({
      type: "file-synced-github",
      file: file.path,
      viewed: file.viewed,
    });
  }

  const next = events.length > 0 ? appendEvents(key, events, root) : state;
  return { pushed, drift, state: next };
}

function validateRiskBounds(units: { hunks: HunkEntry[] }[], files: import("./schemas.js").FileDiff[]): void {
  const bounds = new Map(files.flatMap((f) => f.hunks.map((h) => [h.id, h] as const)));
  const issues = units.flatMap((u) => hunkListIssues(u.hunks, { bounds }));
  if (issues.length) throw new Error(issues.join("\n"));
}

// Non-blocking counterparts for server request paths; synchronous exports remain for the CLI.
export async function resolveBaseMetaAsync(
  key: PrKey,
  meta: Pick<Meta, "baseRef" | "basePr">,
  baseRef: string,
  root = stateRoot(),
): Promise<Partial<Meta>> {
  const patch: Partial<Meta> = {};
  const moved = meta.baseRef !== baseRef;
  if (moved) patch.baseRef = baseRef;
  const previous = moved ? undefined : meta.basePr;

  let next: BasePr | null | undefined = previous;
  const defaultBranch = await fetchDefaultBranchAsync(repoKeyOf(key), root);
  if (defaultBranch !== null) {
    if (baseRef === defaultBranch) {
      next = null;
    } else {
      const local = findTrackedPrByHead(key, baseRef, root);
      if (local) {
        next = local;
      } else {
        const remote = await findOpenPrByHeadAsync(repoKeyOf(key), baseRef);
        // `undefined` = the lookup failed: keep what we knew.
        if (remote !== undefined) next = remote;
      }
    }
  }
  if (next === undefined) {
    // Unresolved: only a moved base needs its stale basePr dropped.
    if (meta.basePr !== undefined) patch.basePr = undefined;
  } else if (!sameBasePr(next, meta.basePr) || meta.basePr === undefined) {
    patch.basePr = next;
  }
  return patch;
}

export async function reviewRequestPatchAsync(
  key: PrKey,
  prState: string | undefined,
  root = stateRoot(),
  now: number = Date.now(),
): Promise<Partial<Meta>> {
  if (prState === "merged" || prState === "closed") return {};
  const patch: Partial<Meta> = { reviewRequestCheckedAt: new Date(now).toISOString() };
  try {
    const next = await resolveReviewRequestAsync(key, root);
    if (next !== undefined) patch.reviewRequest = next;
  } catch {
    // best-effort
  }
  return patch;
}

// Non-blocking counterparts used by server request paths.
export async function initPrAsync(key: PrKey, root = stateRoot(), opts: RefreshOptions = {}): Promise<InitResult> {
  const created = !prExists(key, root);
  const pr = await fetchPullRequestAsync(key);
  const now = new Date().toISOString();

  // The repo's own config file is created with the first PR of that repo, so
  // it is discoverable (and editable) from the moment the repo is tracked.
  ensureRepoConfig(repoKeyOf(key), root);

  if (created) {
    writeMeta(
      key,
      {
        host: key.host,
        owner: key.owner,
        repo: key.repo,
        number: key.number,
        url: pr.url,
        title: pr.title,
        author: pr.author,
        authorAvatarUrl: pr.authorAvatarUrl,
        body: pr.body,
        headRef: pr.headRef,
        baseRef: pr.baseRef,
        prState: pr.prState,
        ...await fetchReviewStatusAsync(key),
        archived: false,
        createdAt: now,
      },
      root,
    );
    appendEvent(
      key,
      {
        type: "pr-initialized",
        host: key.host,
        owner: key.owner,
        repo: key.repo,
        number: key.number,
        url: pr.url,
        title: pr.title,
      },
      root,
    );
  }

  let res: RefreshResult;
  try {
    res = await refreshPrAsync(key, root, opts);
  } catch (err) {
    if (created) forgetUnfetchedPr(key, root);
    throw err;
  }
  if (created) inheritStackTag(key, root);
  return { key, state: res.state, revision: res.revision, created };
}

export async function refreshPrAsync(
  key: PrKey,
  root = stateRoot(),
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  const meta = readMeta(key, root); // ensures the PR was initialized
  const pr = await fetchPullRequestAsync(key);
  // The head branch can be renamed (or was never recorded, on older state), and
  // worktree resolution keys off it, so keep it current on every refresh.
  // State, review decision and CI also ride along on explicit refreshes.
  // A failed GraphQL query leaves the previous CI intact.
  const { reviewDecision, ci, reviewers } = await fetchReviewStatusAsync(key);
  const metaPatch: Partial<Meta> = {};
  if (ciChanged(meta.ci, ci)) metaPatch.ci = ci;
  if (reviewersChanged(meta.reviewers, reviewers)) {
    metaPatch.reviewers = reviewers;
    metaPatch.reviewersCheckedAt = new Date().toISOString();
  }
  // What the list compares the stored revision against to say "needs
  // update"; the refresh is about to hold this head, so the mark clears.
  if (pr.headSha && meta.upstreamHeadSha !== pr.headSha) metaPatch.upstreamHeadSha = pr.headSha;
  if (meta.headRef !== pr.headRef) metaPatch.headRef = pr.headRef;
  // Same for the base branch, plus the PR it is stacked on (when it targets
  // anything but the default branch) — the prompts tell Claude about it.
  Object.assign(metaPatch, await resolveBaseMetaAsync(key, meta, pr.baseRef, root));
  // Backfills state written before the author was recorded.
  if (pr.author && meta.author !== pr.author) metaPatch.author = pr.author;
  if (pr.authorAvatarUrl && meta.authorAvatarUrl !== pr.authorAvatarUrl) {
    metaPatch.authorAvatarUrl = pr.authorAvatarUrl;
  }
  if (meta.prState !== pr.prState) metaPatch.prState = pr.prState;
  // The author edits these as the PR evolves; the prompts and the PR view
  // read them from meta.
  if (pr.title && meta.title !== pr.title) metaPatch.title = pr.title;
  if (meta.body !== pr.body) metaPatch.body = pr.body;
  if ((meta.reviewDecision ?? null) !== reviewDecision) {
    metaPatch.reviewDecision = reviewDecision;
  }
  // Whether the user's review is still being waited on, and since when.
  Object.assign(metaPatch, await reviewRequestPatchAsync(key, pr.prState, root));
  if (Object.keys(metaPatch).length > 0) updateMeta(key, metaPatch, root);
  const mergeBase = await fetchMergeBaseAsync(key, pr.baseSha, pr.headSha);
  const state = loadState(key, root);
  const current = state.revisions.find(
    (r) => r.revision === state.currentRevision,
  );

  if (
    current &&
    current.headSha === pr.headSha &&
    current.mergeBase === mergeBase &&
    current.baseSha === pr.baseSha
  ) {
    // Same revision: re-apply the generated-file classification, which
    // backfills a revision recorded before it existed (or whose facts read
    // failed) and picks up repo-setting changes. Appends only on a change.
    const re = await reclassifyGeneratedAsync(key, root, { fetch: true });
    return {
      state: re.state,
      revision: current.revision,
      added: false,
      baseOnly: current.baseOnly,
    };
  }

  const patch = await fetchRevisionDiffAsync(key, { baseSha: pr.baseSha, headSha: pr.headSha, mergeBase }, opts);
  if (current && advanceIfSameDiff(key, current, { baseSha: pr.baseSha, headSha: pr.headSha, mergeBase }, patch, root)) {
    // The new head may read its generated files differently (.gitattributes).
    const re = await reclassifyGeneratedAsync(key, root, { fetch: true });
    return { state: re.state, revision: current.revision, added: false, advanced: true, baseOnly: current.baseOnly };
  }
  const parsed = parseDiff(patch);
  // Not current + 1: a discarded revision's number is never handed out again.
  // The migration below still diffs against `current`, the revision in force.
  const revision = nextRevisionNumber(readEvents(key, root));
  const baseOnly = !!current && current.headSha === pr.headSha;

  // Generated files and lockfiles are decided here, before anything reads the
  // revision: files.json, the triage and the event all carry the verdict.
  const facts = await gatherGeneratedFactsAsync(key, parsed, pr.headSha, root);
  const files = classifyFiles(key, parsed, facts, root);

  writeRevision(
    key,
    revision,
    patch,
    files,
    { baseSha: pr.baseSha, headSha: pr.headSha, mergeBase },
    root,
  );

  let report: MigrationReport | undefined;
  if (current) {
    report = migrate({
      revision,
      previousRevision: current.revision,
      previousFiles: readFilesJson(key, current.revision, root).files,
      nextFiles: files,
      hunkStates: state.hunks,
      baseOnly,
    });
    writeMigrationReport(key, report, root);
  }
  writeGeneratedFacts(key, revision, facts, root);

  const next = appendEvent(
    key,
    {
      type: "revision-added",
      revision,
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      mergeBase,
      baseOnly,
      files: toRevisionFiles(files),
      migration: report,
      generated: generatedFilesOf(files),
    },
    root,
  );

  return { state: next, revision, added: true, baseOnly, report };
}

export async function syncPrAsync(key: PrKey, root = stateRoot()): Promise<SyncResult> {
  const state = loadState(key, root);
  const remote = await fetchRemoteViewedStateAsync(key);
  const pushed: SyncResult["pushed"] = [];
  const drift: SyncResult["drift"] = [];
  const events: NewEvent[] = [];

  for (const file of state.files) {
    const remoteState = remote.files[file.path];
    const remoteViewed = remoteState === "VIEWED";
    if (remoteState && remoteViewed !== file.viewed) {
      drift.push({ file: file.path, local: file.viewed, remote: remoteState });
    }
    // GitHub already matches the local projection (unknown remote == unviewed).
    if (remoteViewed === file.viewed) continue;
    await setFileViewedOnGithubAsync(key, remote.pullRequestId, file.path, file.viewed);
    pushed.push({ file: file.path, viewed: file.viewed });
    events.push({
      type: "file-synced-github",
      file: file.path,
      viewed: file.viewed,
    });
  }

  const next = events.length > 0 ? appendEvents(key, events, root) : state;
  return { pushed, drift, state: next };
}
