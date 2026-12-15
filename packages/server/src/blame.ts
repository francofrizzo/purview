import { execFile } from "node:child_process";
import fs from "node:fs";
import { loadState, prCheckoutPath, readFilesJson, type PrKey } from "@reviewer/core";
import { parseBlamePorcelain, type BlameCommit } from "./blame-porcelain.js";
import { effectiveRepoPath } from "./repo-config.js";

export { parseBlamePorcelain };

/* ------------------------------------------------------------- the route */

export type BlameSide = "new" | "old";

export interface BlameResponseCommit extends BlameCommit {
  sha: string;
  /** one of this PR's own commits (in `mergeBase..headSha`) */
  inPr: boolean;
}

export type BlameResponse =
  | {
      available: true;
      /** the commit the file was blamed at */
      sha: string;
      side: BlameSide;
      /** the path blamed, the old one for a renamed file's old side */
      path: string;
      /** `lines[n - 1]`: index into `commits` for line n, null when git gave none */
      lines: (number | null)[];
      commits: BlameResponseCommit[];
    }
  | { available: false; reason: "no_local_repo" | "commit_missing" | "no_file" };

const SHA_RE = /^[0-9a-f]{7,64}$/;
const TIMEOUT_MS = 15_000;
const CACHE_LIMIT = 100;

function git(repo: string, args: string[]): Promise<{ ok: true; out: string } | { ok: false; err: string }> {
  return new Promise((resolve) => {
    execFile("git", ["-C", repo, ...args], { timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve(err ? { ok: false, err: String(stderr || err.message).trim() } : { ok: true, out: stdout }),
    );
  });
}

/** A commit's answers never change: kept by (repo, sha, path) for the life of the process, bounded. */
const cache = new Map<string, Promise<unknown>>();
let runs = 0;
/** How many git processes blame has started; for tests. */
export const blameRuns = () => runs;

/** In-flight and finished answers share one entry, so concurrent hovers run git once. */
function cached<T>(k: string, compute: () => Promise<T>): Promise<T> {
  const hit = cache.get(k);
  if (hit) {
    cache.delete(k);
    cache.set(k, hit);
    return hit as Promise<T>;
  }
  const p = compute();
  cache.set(k, p);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  // A failure (timeout, a fetch that lands later) is not remembered.
  p.catch(() => cache.delete(k));
  return p;
}

function runGit(repo: string, args: string[]) {
  runs++;
  return git(repo, args);
}

async function hasCommit(repo: string, sha: string): Promise<boolean> {
  return cached(`has|${repo}|${sha}`, async () => {
    const res = await runGit(repo, ["cat-file", "-e", `${sha}^{commit}`]);
    if (!res.ok) throw new Error("missing");
    return true;
  }).catch(() => false);
}

/** The PR's own commits, by full sha. */
function prCommits(repo: string, mergeBase: string, headSha: string): Promise<Set<string>> {
  return cached(`revs|${repo}|${mergeBase}|${headSha}`, async () => {
    const res = await runGit(repo, ["rev-list", `${mergeBase}..${headSha}`]);
    if (!res.ok) throw new Error(res.err);
    return new Set(res.out.split("\n").filter(Boolean));
  }).catch(() => new Set<string>());
}

function blameAt(repo: string, sha: string, filePath: string) {
  return cached(`blame|${repo}|${sha}|${filePath}`, async () => {
    const res = await runGit(repo, ["blame", "--porcelain", sha, "--", filePath]);
    if (!res.ok) {
      if (/no such path|does not exist/i.test(res.err)) return null;
      throw new Error(res.err);
    }
    return parseBlamePorcelain(res.out);
  });
}

/**
 * Who last changed each line of a file in the PR, from a local clone only:
 * the new side at the current revision's head, the old side at the merge base
 * (under the file's old path when the PR renames it). Blame reads the object
 * database, so any clone holding the commit answers; the configured repo path
 * first, then the managed checkout, as the local diff does.
 */
export async function blameFile(key: PrKey, filePath: string, side: BlameSide, root: string): Promise<BlameResponse> {
  const state = loadState(key, root);
  const info = state.revisions.find((r) => r.revision === state.currentRevision);
  if (!info) return { available: false, reason: "commit_missing" };
  const mergeBase = info.mergeBase || info.baseSha;
  const sha = side === "new" ? info.headSha : mergeBase;
  if (!sha || !SHA_RE.test(sha)) return { available: false, reason: "commit_missing" };
  let blamedPath = filePath;
  if (side === "old") {
    try {
      const file = readFilesJson(key, state.currentRevision, root).files.find((f) => f.path === filePath);
      if (file?.oldPath) blamedPath = file.oldPath;
    } catch {
      /* no files.json: the path as given */
    }
  }

  const candidates: string[] = [];
  try {
    const repoPath = effectiveRepoPath(key, root);
    if (repoPath && fs.existsSync(repoPath)) candidates.push(repoPath);
  } catch {
    /* unreadable config: the managed checkout alone */
  }
  const managed = prCheckoutPath(key, root);
  if (fs.existsSync(managed) && !candidates.includes(managed)) candidates.push(managed);
  if (!candidates.length) return { available: false, reason: "no_local_repo" };

  let repo: string | undefined;
  for (const dir of candidates) if (await hasCommit(dir, sha)) { repo = dir; break; }
  if (!repo) return { available: false, reason: "commit_missing" };

  const parsed = await blameAt(repo, sha, blamedPath);
  if (!parsed) return { available: false, reason: "no_file" };
  const own = SHA_RE.test(mergeBase) && SHA_RE.test(info.headSha) ? await prCommits(repo, mergeBase, info.headSha) : new Set<string>();

  const index = new Map<string, number>();
  const commits: BlameResponseCommit[] = [];
  for (const [c, meta] of parsed.commits) {
    index.set(c, commits.length);
    commits.push({ sha: c, ...meta, inPr: own.has(c) });
  }
  const lines: (number | null)[] = [];
  for (const row of parsed.rows) {
    while (lines.length < row.line - 1) lines.push(null);
    lines[row.line - 1] = index.get(row.sha) ?? null;
  }
  return { available: true, sha, side, path: blamedPath, lines, commits };
}
