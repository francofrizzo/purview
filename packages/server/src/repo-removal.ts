import fs from "node:fs";
import {
  deleteRepoState,
  keyToString,
  listPrs,
  loadState,
  prDir,
  prExists,
  readMeta,
  repoDir,
  repoKeyToString,
  stateRoot,
  type PrKey,
  type RepoKey,
} from "@reviewer/core";
import { isBusy } from "./analysis.js";
import { chatBusy } from "./chat-session.js";
import { readComments } from "./comments.js";
import { HttpError } from "./http-error.js";
import { pruneCheckouts, removeRepoCheckouts } from "./pr-checkout.js";
import { forgetWatchStatus } from "./review-watch.js";
import { clearStalenessCache } from "./staleness.js";

/**
 * Removing a repo, or one PR, from Purview: the destructive counterpart of archiving it.
 * Everything Purview keeps locally for the repo goes — its PR directories,
 * `repo.json` and the local rubric/chat overlays, and its managed checkouts
 * (unregistered from the reader's clones one by one, see pr-checkout.ts).
 * Nothing on GitHub changes: pushed comments stay in their pending reviews.
 */

export interface RepoRemovalSummary {
  /** `host/owner/repo` */
  repo: string;
  prCount: number;
  /** local-only drafts: lost with the repo */
  draftComments: number;
  /** in a pending review on GitHub: they stay there, only Purview's copy goes */
  pushedComments: number;
  /** PRs that block removal right now, and why */
  busy: { key: string; reason: "analysis" | "chat" }[];
}

export interface RepoRemovalResult extends RepoRemovalSummary {
  /** managed checkout directories that were removed */
  removedCheckouts: string[];
}

function prsOf(repo: RepoKey, root: string): PrKey[] {
  return listPrs(root).filter(
    (k) => k.host === repo.host && k.owner === repo.owner && k.repo === repo.repo,
  );
}

function assertTracked(repo: RepoKey, root: string): void {
  if (!fs.existsSync(repoDir(repo, root))) {
    throw new HttpError(404, "not_found", `${repoKeyToString(repo)} is not tracked in Purview`);
  }
}

/**
 * What removing the repo would lose, and whether it can be removed now. What
 * the confirm UI shows, and what `DELETE /api/repos/:rkey` checks and reports.
 */
export function repoRemovalSummary(repo: RepoKey, root = stateRoot()): RepoRemovalSummary {
  assertTracked(repo, root);
  const prs = prsOf(repo, root);
  let draftComments = 0;
  let pushedComments = 0;
  const busy: RepoRemovalSummary["busy"] = [];
  for (const key of prs) {
    try {
      for (const c of readComments(key, root)) {
        if (c.status === "draft") draftComments++;
        else if (c.status === "pushed") pushedComments++;
      }
    } catch {
      /* an unreadable comments file still goes; it just can't be counted */
    }
    if (isBusy(key)) busy.push({ key: keyToString(key), reason: "analysis" });
    else if (chatBusy(key)) busy.push({ key: keyToString(key), reason: "chat" });
  }
  return { repo: repoKeyToString(repo), prCount: prs.length, draftComments, pushedComments, busy };
}

/**
 * Delete all local state for the repo. Refuses (409) while any of its PRs has
 * a queued or running analysis or a streaming chat reply — either would write
 * into a directory that is about to disappear, and the analysis holds a
 * managed checkout open.
 *
 * The state directory goes first, synchronously, right after the busy check:
 * from then on nothing can start a run for these PRs (they no longer exist),
 * so the slower checkout cleanup that follows cannot race a new one.
 */
export async function removeRepo(repo: RepoKey, root = stateRoot()): Promise<RepoRemovalResult> {
  const summary = repoRemovalSummary(repo, root);
  if (summary.busy.length > 0) {
    const first = summary.busy[0];
    throw new HttpError(
      409,
      "repo_busy",
      first.reason === "analysis"
        ? `An analysis is queued or running for ${first.key}; cancel it or let it finish first.`
        : `A chat reply is still streaming for ${first.key}; wait for it to finish.`,
    );
  }
  const prs = prsOf(repo, root);
  deleteRepoState(repo, root);
  for (const key of prs) clearStalenessCache(key, root);
  forgetWatchStatus(repoKeyToString(repo));
  const removedCheckouts = await removeRepoCheckouts(
    repo,
    prs.map((k) => k.number),
    root,
  );
  return { ...summary, removedCheckouts };
}

export interface PrRemovalSummary {
  /** `host/owner/repo/number` */
  key: string;
  /** local-only drafts for GitHub: lost with the PR */
  draftComments: number;
  /** in a pending review on GitHub: they stay there, only Purview's copy goes */
  pushedComments: number;
  /** notes for a coding agent (never sent to GitHub): lost with the PR */
  agentNotes: number;
  /** what blocks removing it right now, if anything */
  busy: "analysis" | "chat" | null;
}

/** What `removePr` would lose, and whether it can run now. Read-only. */
export function prRemovalSummary(key: PrKey, root = stateRoot()): PrRemovalSummary {
  if (!prExists(key, root)) throw new HttpError(404, "not_found", `${keyToString(key)} is not tracked in Purview`);
  let draftComments = 0;
  let pushedComments = 0;
  let agentNotes = 0;
  try {
    for (const c of readComments(key, root)) {
      if (c.audience === "agent") agentNotes++;
      else if (c.status === "draft") draftComments++;
      else if (c.status === "pushed") pushedComments++;
    }
  } catch {
    /* an unreadable comments file still goes; it just can't be counted */
  }
  const busy = isBusy(key) ? "analysis" : chatBusy(key) ? "chat" : null;
  return { key: keyToString(key), draftComments, pushedComments, agentNotes, busy };
}

export interface PrRemovalResult {
  /** `host/owner/repo/number` */
  key: string;
  /** local-only drafts: lost with the PR */
  draftComments: number;
  /** in a pending review on GitHub: they stay there, only Purview's copy goes */
  pushedComments: number;
}

/**
 * Delete one PR's local state, the way `removeRepo` does for a whole repo:
 * 404 when it is not tracked, 409 while an analysis is queued or running or a
 * chat reply is streaming for it. Its managed checkout goes in the background
 * (a checkout whose PR is no longer tracked is what the prune removes).
 * Nothing on GitHub changes, and the review watcher may import the PR again
 * when it is next updated; archiving is what keeps it out.
 */
export function removePr(key: PrKey, root = stateRoot()): PrRemovalResult {
  if (!prExists(key, root)) throw new HttpError(404, "not_found", `${keyToString(key)} is not tracked in Purview`);
  if (isBusy(key)) {
    throw new HttpError(409, "pr_busy", `An analysis is queued or running for ${keyToString(key)}; cancel it or let it finish first.`);
  }
  if (chatBusy(key)) {
    throw new HttpError(409, "pr_busy", `A chat reply is still streaming for ${keyToString(key)}; wait for it to finish.`);
  }
  let draftComments = 0;
  let pushedComments = 0;
  try {
    for (const c of readComments(key, root)) {
      if (c.status === "draft") draftComments++;
      else if (c.status === "pushed") pushedComments++;
    }
  } catch {
    /* an unreadable comments file still goes; it just can't be counted */
  }
  fs.rmSync(prDir(key, root), { recursive: true, force: true });
  clearStalenessCache(key, root);
  void pruneCheckouts(root).catch(() => undefined);
  return { key: keyToString(key), draftComments, pushedComments };
}

export interface ArchivedCleanupResult {
  /** ISO: PRs archived before this go */
  cutoff: string;
  /** what went (or, in a dry run, what would go), oldest archive first */
  removed: { key: string; title: string; archivedAt: string }[];
  /** archived before the cutoff but analysing or chatting right now: kept */
  skippedBusy: { key: string; title: string; reason: "analysis" | "chat" }[];
  /** archived PRs with no `archivedAt` (archived before it was kept): never removed */
  skippedUndated: number;
  dryRun: boolean;
}

/**
 * Remove every PR archived before `cutoff`, each exactly as `removePr` does.
 * Only a PR's own `archived` flag counts: a PR that is hidden only because its
 * repo is archived keeps its state (unarchiving the repo restores it as it
 * was). Age is `meta.archivedAt`; a PR archived before that was kept has no
 * date to judge, so it is left alone and counted. A busy PR is skipped, not
 * a reason to refuse the rest. `onRemoved` runs after each removal, for the
 * caller's caches.
 */
export function cleanupArchivedPrs(
  cutoff: Date,
  opts: { dryRun?: boolean; onRemoved?: (key: PrKey) => void } = {},
  root = stateRoot(),
): ArchivedCleanupResult {
  const dryRun = opts.dryRun === true;
  const due: { key: PrKey; title: string; archivedAt: string }[] = [];
  const skippedBusy: ArchivedCleanupResult["skippedBusy"] = [];
  let skippedUndated = 0;
  for (const key of listPrs(root)) {
    let meta;
    try {
      meta = readMeta(key, root);
    } catch {
      continue; // unreadable metadata: not ours to judge
    }
    if (meta.archived !== true) continue;
    const at = meta.archivedAt ? Date.parse(meta.archivedAt) : NaN;
    if (Number.isNaN(at)) {
      skippedUndated++;
      continue;
    }
    if (at >= cutoff.getTime()) continue;
    let title = meta.title ?? "";
    if (!title) {
      try {
        title = loadState(key, root).pr?.title ?? "";
      } catch {
        /* a title is only for the report */
      }
    }
    if (isBusy(key)) skippedBusy.push({ key: keyToString(key), title, reason: "analysis" });
    else if (chatBusy(key)) skippedBusy.push({ key: keyToString(key), title, reason: "chat" });
    else due.push({ key, title, archivedAt: meta.archivedAt! });
  }
  due.sort((a, b) => a.archivedAt.localeCompare(b.archivedAt));
  const removed: ArchivedCleanupResult["removed"] = [];
  for (const d of due) {
    const entry = { key: keyToString(d.key), title: d.title, archivedAt: d.archivedAt };
    if (dryRun) {
      removed.push(entry);
      continue;
    }
    try {
      removePr(d.key, root);
    } catch (err) {
      // Went busy (or went away) between the scan and now.
      if (err instanceof HttpError && err.status === 409) {
        skippedBusy.push({ key: entry.key, title: d.title, reason: chatBusy(d.key) ? "chat" : "analysis" });
        continue;
      }
      if (err instanceof HttpError && err.status === 404) continue;
      throw err;
    }
    opts.onRemoved?.(d.key);
    removed.push(entry);
  }
  return { cutoff: cutoff.toISOString(), removed, skippedBusy, skippedUndated, dryRun };
}
