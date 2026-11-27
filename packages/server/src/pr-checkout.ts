import { log, shortKey } from "./log.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  checkoutsRoot,
  codingCheckoutPath,
  isPrDirName,
  keyToString,
  prCheckoutPath,
  prExists,
  readMeta,
  stateRoot,
  type LocalDiffSource,
  type Meta,
  type PrKey,
  type RevisionInfo,
} from "@reviewer/core";
import { readConfig } from "./config.js";
import { archiveSource, effectiveRepoPath } from "./repo-config.js";
import { ownerRepoFromRemote } from "./repo-path.js";
import { listWorktrees, resolveCheckout, type CheckoutResolution } from "./worktree.js";

/**
 * Purview-owned PR checkouts.
 *
 * Every analysis run and chat turn gets an exact, detached worktree of the
 * PR's head commit at `~/.purview/checkouts/<host>/<owner>/<repo>/<number>`.
 * The reader's own worktrees are never used or touched: they may carry local
 * edits or sit at another commit, which is precisely the staleness this
 * removes. Detached HEAD means git's "branch already checked out elsewhere"
 * rule can never apply.
 *
 * The configured repo path is only a way to *find* the repository (its common
 * git dir). It may be a normal clone, a worktree, a subdirectory of either, or
 * a bare repo that holds worktrees — `git -C <that path> worktree add` works
 * from all of them.
 *
 * All git work here is async (fetch and checkout can take seconds on a large
 * repo) and never throws: failure is an `{ error }` result the caller degrades
 * on, falling back to `resolveCheckout`.
 */

export type PrCheckoutResult =
  | { path: string; headSha: string; baseRef?: string }
  | { error: string };

export interface EnsurePrCheckoutOptions {
  /** the configured repo path (PR override or repo-level); only used to find the repo */
  repoPath?: string;
  headSha?: string;
  mergeBase?: string;
  baseSha?: string;
  root?: string;
  /**
   * Called right before a slow git step (fetching the PR head, moving the
   * tree, creating it) with a sentence naming it. Never called when the tree
   * is already at the head: that path is a few git reads.
   */
  onStep?: (detail: string) => void;
}

/* ------------------------------------------------------------ git (async) */

interface GitOk {
  ok: true;
  out: string;
}
interface GitFail {
  ok: false;
  err: string;
}

const GIT_TIMEOUT_MS = 10 * 60_000;

/**
 * One git invocation. Hooks are switched off (a repo's post-checkout hook must
 * not run `npm install` inside Purview's checkout), LFS smudging is skipped,
 * and a credential prompt can never block the server.
 */
function gitAsync(args: string[], cwd: string): Promise<GitOk | GitFail> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_LFS_SKIP_SMUDGE: "1",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || "git failed").toString().trim().split("\n").pop();
          resolve({ ok: false, err: msg ?? "git failed" });
        } else {
          resolve({ ok: true, out: stdout.toString().trim() });
        }
      },
    );
  });
}

/* ------------------------------------------------------------------ locks */

const locks = new Map<string, Promise<unknown>>();

/**
 * Run `fn` after every earlier holder of `name` has finished. A chat turn and
 * an analysis run on the same PR must not both `checkout` the same worktree;
 * two PRs of one repo must not both `fetch`/`worktree add` into it at once.
 */
function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(name) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(name, settled);
  void settled.then(() => {
    if (locks.get(name) === settled) locks.delete(name);
  });
  return next;
}

/* ---------------------------------------------------------------- helpers */

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The remote whose URL is this PR's owner/repo. `origin` wins a tie, then
 * `upstream` (the usual fork layout), then whichever came first.
 */
async function matchingRemote(repo: string, key: PrKey): Promise<string | undefined> {
  const res = await gitAsync(["-C", repo, "remote", "-v"], repo);
  return res.ok ? pickRemote(res.out, key) : undefined;
}

/** `matchingRemote`'s choice, read from `git remote -v` output. */
export function pickRemote(remotes: string, key: PrKey): string | undefined {
  const expected = `${key.owner}/${key.repo}`.toLowerCase();
  const names: string[] = [];
  for (const line of remotes.split("\n")) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/);
    if (m && ownerRepoFromRemote(m[2]) === expected && !names.includes(m[1])) names.push(m[1]);
  }
  return names.find((n) => n === "origin") ?? names.find((n) => n === "upstream") ?? names[0];
}

async function hasCommit(repo: string, sha: string): Promise<boolean> {
  return (await gitAsync(["-C", repo, "cat-file", "-e", `${sha}^{commit}`], repo)).ok;
}

/**
 * Make sure `headSha` is in `repo`, fetching `refs/pull/<n>/head` from
 * `remote` when it is not. Objects only: the fetch updates FETCH_HEAD and
 * nothing else, no branch, work tree or index. Call under the repo lock.
 */
async function ensureHeadCommit(
  repo: string,
  remote: string,
  key: PrKey,
  headSha: string,
  onStep?: (detail: string) => void,
): Promise<{ ok: true } | { error: string }> {
  if (await hasCommit(repo, headSha)) return { ok: true };
  // refs/pull/<n>/head exists for every PR — forks and stacked PRs
  // included — and the merge base, an ancestor, arrives with it.
  onStep?.("fetching the PR head");
  const fetched = await gitAsync(
    ["-C", repo, "fetch", "--no-tags", "--quiet", remote, `+refs/pull/${key.number}/head`],
    repo,
  );
  if (await hasCommit(repo, headSha)) return { ok: true };
  return {
    error:
      `head commit ${headSha.slice(0, 12)} is not in ${repo}` +
      (fetched.ok ? " even after fetching the PR head" : ` and fetching it failed: ${fetched.err}`),
  };
}

/* ------------------------------------------------------------------ ensure */

/**
 * Make `prCheckoutPath(key)` an exact detached checkout of `headSha`:
 * fetch the PR head if the commit is missing, create the worktree if absent,
 * move it if it sits elsewhere, and rebuild it if the directory is stale.
 * Serialized per PR.
 */
export function ensurePrCheckout(
  key: PrKey,
  opts: EnsurePrCheckoutOptions,
): Promise<PrCheckoutResult> {
  return withLock(`pr:${keyToString(key)}`, () => ensureUnlocked(key, opts)).catch(
    (err: unknown) => ({ error: `managed checkout failed: ${(err as Error).message}` }),
  );
}

async function ensureUnlocked(key: PrKey, opts: EnsurePrCheckoutOptions): Promise<PrCheckoutResult> {
  const root = opts.root ?? stateRoot();
  const { repoPath, headSha } = opts;
  if (!repoPath) return { error: "no local repository is configured" };
  if (!fs.existsSync(repoPath)) return { error: `configured repository ${repoPath} no longer exists` };
  if (!headSha || !SHA_RE.test(headSha)) {
    return { error: `the PR's head commit is unknown (${headSha ?? "none"})` };
  }

  // Works for a clone, a worktree (its `.git` is a file) and a bare repo.
  const common = await gitAsync(
    ["-C", repoPath, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    repoPath,
  );
  if (!common.ok) return { error: `configured path ${repoPath} is not a git repository` };

  const remote = await matchingRemote(repoPath, key);
  if (!remote) {
    return {
      error: `no remote of ${repoPath} points at ${key.owner}/${key.repo}`,
    };
  }

  const target = prCheckoutPath(key, root);
  const baseRef = opts.mergeBase || opts.baseSha || undefined;

  return withLock(`repo:${realpath(common.out)}`, async () => {
    const head = await ensureHeadCommit(repoPath, remote, key, headSha, opts.onStep);
    if ("error" in head) return head;

    const targetReal = fs.existsSync(target) ? realpath(target) : undefined;
    const registered = targetReal
      ? (await listWorktrees(repoPath)).find((w) => !w.bare && realpath(w.path) === targetReal)
      : undefined;

    if (registered) {
      if (registered.head !== headSha) {
        // Purview owns this tree and nothing edits it, so --force is safe.
        opts.onStep?.("moving the checkout to the new head");
        const moved = await gitAsync(
          ["-C", target, "checkout", "--quiet", "--detach", "--force", headSha],
          target,
        );
        if (!moved.ok) return { error: `could not move ${target} to ${headSha.slice(0, 12)}: ${moved.err}` };
      }
      if (registered.head !== headSha) log.info("checkout", `${shortKey(key)}  moved`, { path: targetReal, head: headSha.slice(0, 12) });
      return { path: targetReal!, headSha, baseRef };
    }

    // Either nothing is there, or a directory git no longer recognises as a
    // worktree of this repo (deleted metadata, an older repo path, a crash
    // mid-add). Start clean; only ever inside checkoutsRoot.
    if (fs.existsSync(target)) {
      if (!isUnder(target, checkoutsRoot(root))) {
        return { error: `refusing to remove ${target}: outside ${checkoutsRoot(root)}` };
      }
      fs.rmSync(target, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    opts.onStep?.("creating the checkout");
    // `--force` only overrides the "path is registered but missing" safeguard
    // here (with --detach the "branch checked out elsewhere" rule never
    // applies), so a stale entry for *this* path is reused. Never a global
    // `git worktree prune`: that would also drop the user's own missing
    // worktrees (say, on an unmounted drive) from their repository.
    const added = await gitAsync(
      ["-C", repoPath, "worktree", "add", "--quiet", "--force", "--detach", target, headSha],
      repoPath,
    );
    if (!added.ok) return { error: `git worktree add failed: ${added.err}` };
    log.info("checkout", `${shortKey(key)}  created`, { path: target });
    return { path: realpath(target), headSha, baseRef };
  });
}

function isUnder(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/* ------------------------------------------------ user-owned coding trees */

export type CodingCheckoutResult =
  | {
      path: string;
      branch: string;
      startSha: string;
      headSha: string;
      /** false: the reader's own checkout of their PR branch, not Purview's tree */
      owned: boolean;
    }
  | { error: string };

export interface CodingCheckoutOptions extends Pick<EnsurePrCheckoutOptions, "repoPath" | "headSha" | "root"> {
  /** the PR's head branch when the reader wrote the PR: fixes belong on it, not on a side branch */
  ownBranch?: string;
}

export const codingBranch = (key: PrKey) => `purview/fix/${key.number}`;

interface CodingMarker {
  commonDir: string;
  startSha: string;
}

function readCodingMarker(marker: string): CodingMarker | undefined {
  try {
    const saved = JSON.parse(fs.readFileSync(marker, "utf8")) as Partial<CodingMarker>;
    if (saved.commonDir && saved.startSha && SHA_RE.test(saved.startSha)) return saved as CodingMarker;
  } catch {
    /* absent or unreadable */
  }
  return undefined;
}

/**
 * A durable editing workspace, not a review snapshot: nothing here ever
 * resets, cleans or deletes. An existing tree is reused as it stands. A
 * missing one is built from its branch when the branch still exists (a tree
 * removed by hand loses only its uncommitted files, never its commits), else
 * created at the reviewed head. On the reader's own PR the branch is the PR's
 * own, and a checkout of it they already have is used in place.
 */
export function ensureCodingCheckout(key: PrKey, opts: CodingCheckoutOptions): Promise<CodingCheckoutResult> {
  const root = opts.root ?? stateRoot();
  const target = codingCheckoutPath(key, root);
  const marker = `${target}.json`;
  return withLock(`coding:${target}`, async (): Promise<CodingCheckoutResult> => {
    if (fs.existsSync(target)) {
      // Never adopt, rebuild or delete an occupied path: without a valid
      // marker it may be anything, and only the reader can say what.
      const saved = readCodingMarker(marker);
      if (!saved) {
        return { error: `${target} exists but Purview did not create it. Move it aside and try again; nothing was changed.` };
      }
      const common = await gitAsync(["rev-parse", "--path-format=absolute", "--git-common-dir"], target);
      const top = await gitAsync(["rev-parse", "--show-toplevel"], target);
      if (!common.ok || !top.ok || realpath(top.out) !== realpath(target) || realpath(common.out) !== saved.commonDir) {
        return { error: `${target} is no longer a worktree of its repository. Move it aside and try again; nothing was changed.` };
      }
      const branch = await gitAsync(["symbolic-ref", "--quiet", "--short", "HEAD"], target);
      const head = await gitAsync(["rev-parse", "HEAD"], target);
      if (!branch.ok || !head.ok) {
        return { error: `${target} has no branch checked out. Check out your fix branch there and try again.` };
      }
      return { path: realpath(target), branch: branch.out, startSha: saved.startSha, headSha: head.out, owned: true };
    }

    const { repoPath, headSha } = opts;
    if (!repoPath || !fs.existsSync(repoPath)) {
      return { error: "Set an existing local repository in this PR's or repository's settings before opening Claude Code." };
    }
    if (!headSha || !SHA_RE.test(headSha)) return { error: "The reviewed head commit is unknown. Refresh the PR first." };
    const common = await gitAsync(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoPath);
    if (!common.ok) return { error: `Configured path ${repoPath} is not a git repository.` };
    const remote = await matchingRemote(repoPath, key);
    if (!remote) return { error: `No remote of ${repoPath} points at ${key.owner}/${key.repo}. Check the repository settings.` };

    return withLock(`repo:${realpath(common.out)}`, async (): Promise<CodingCheckoutResult> => {
      const branch = opts.ownBranch ?? codingBranch(key);
      const holder = (await listWorktrees(repoPath)).find(
        (w) => w.branch === branch && fs.existsSync(w.path) && realpath(w.path) !== realpath(target),
      );
      if (holder) {
        const head = await gitAsync(["rev-parse", "HEAD"], holder.path);
        if (opts.ownBranch && head.ok) {
          return { path: realpath(holder.path), branch, startSha: headSha, headSha: head.out, owned: false };
        }
        return { error: `${branch} is checked out at ${holder.path}. Work there, or remove that worktree and try again.` };
      }

      const existing = await gitAsync(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath);
      let startSha = headSha;
      if (existing.ok) {
        const base = await gitAsync(["merge-base", existing.out, headSha], repoPath);
        startSha = readCodingMarker(marker)?.startSha ?? (base.ok ? base.out : existing.out);
      } else if (!(await hasCommit(repoPath, headSha))) {
        const fetched = await gitAsync(["fetch", "--no-tags", "--quiet", remote, `refs/pull/${key.number}/head`], repoPath);
        if (!(await hasCommit(repoPath, headSha))) {
          return { error: `Reviewed commit ${headSha.slice(0, 12)} is unavailable${fetched.ok ? " after fetching the PR head" : `: ${fetched.err}`}. Refresh the PR or fetch that commit locally.` };
        }
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // An existing branch is checked out as it stands: never -B, reset or
      // clean. --force only overrides the registration a tree deleted by hand
      // leaves behind at this path; a live checkout of the branch elsewhere
      // was ruled out above.
      const added = await gitAsync(
        ["worktree", "add", "--quiet", "--force", ...(existing.ok ? [target, branch] : ["-b", branch, target, headSha])],
        repoPath,
      );
      if (!added.ok) return { error: `Could not create the coding worktree: ${added.err}. Existing branches and files were left alone.` };
      if (!existing.ok && opts.ownBranch) {
        // Best effort: lets a plain `git push` / `git pull` reach the PR branch.
        await gitAsync(["branch", "--quiet", `--set-upstream-to=${remote}/${branch}`, branch], repoPath);
      }
      fs.writeFileSync(marker, JSON.stringify({ commonDir: realpath(common.out), startSha } satisfies CodingMarker));
      const head = await gitAsync(["rev-parse", "HEAD"], target);
      log.info("checkout", `${shortKey(key)}  coding worktree ${existing.ok ? "rebuilt" : "created"}`, { path: target, branch });
      return { path: realpath(target), branch, startSha, headSha: head.ok ? head.out : startSha, owned: true };
    });
  }).catch((err: unknown) => ({ error: `Coding worktree failed: ${(err as Error).message}` }));
}

/* ------------------------------------------------------ diff from local git */

/**
 * Pins every setting that changes `git diff`'s bytes to git's defaults, which
 * is what GitHub's v3.diff is: whatever the reader set globally or in the
 * repo (no prefixes, patience, colour, a smaller rename limit…) is overridden.
 */
const DIFF_CONFIG = [
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.srcPrefix=a/",
  "diff.dstPrefix=b/",
  "diff.relative=false",
  "diff.renames=true",
  "diff.renameLimit=1000",
  "diff.algorithm=myers",
  "diff.indentHeuristic=true",
  "diff.context=3",
  "diff.interHunkContext=0",
  "diff.suppressBlankEmpty=false",
  "diff.orderFile=/dev/null",
  "diff.submodule=short",
  "core.quotePath=true",
].flatMap((kv) => ["-c", kv]);

const DIFF_MAX_BUFFER = 512 * 1024 * 1024;

/** `git diff mergeBase head`, untrimmed: the trailing newline is part of the patch. */
function gitDiff(repo: string, mergeBase: string, headSha: string): Promise<GitOk | GitFail> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        ...DIFF_CONFIG,
        "-C",
        repo,
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--abbrev=11",
        mergeBase,
        headSha,
        "--",
      ],
      {
        cwd: repo,
        encoding: "utf8",
        maxBuffer: DIFF_MAX_BUFFER,
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || "git diff failed").toString().trim().split("\n").pop();
          resolve({ ok: false, err: msg ?? "git diff failed" });
        } else {
          resolve({ ok: true, out: stdout.toString() });
        }
      },
    );
  });
}

/** One checkout's attempt: the diff, or why this checkout could not give it. */
async function diffIn(
  dir: string,
  key: PrKey,
  mergeBase: string,
  headSha: string,
): Promise<{ diff: string } | { error: string }> {
  const common = await gitAsync(["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], dir);
  if (!common.ok) return { error: `${dir} is not a git repository` };
  if (!(await hasCommit(dir, headSha))) {
    const remote = await matchingRemote(dir, key);
    if (!remote) return { error: `head ${headSha.slice(0, 12)} is not in ${dir} and no remote points at ${key.owner}/${key.repo}` };
    const head = await withLock(`repo:${realpath(common.out)}`, () => ensureHeadCommit(dir, remote, key, headSha));
    if ("error" in head) return head;
  }
  if (!(await hasCommit(dir, mergeBase))) return { error: `merge base ${mergeBase.slice(0, 12)} is not in ${dir}` };
  const res = await gitDiff(dir, mergeBase, headSha);
  return res.ok ? { diff: res.out } : { error: `git diff failed in ${dir}: ${res.err}` };
}

/**
 * The PR diff (`mergeBase..headSha`) from a clone Purview already knows, so a
 * refresh needs no GitHub diff at all: the configured repo path first, then
 * the managed checkout. Only reads, plus fetching the PR head when it is
 * missing; never a checkout, reset or branch move. `null` (logged, never
 * thrown) when no clone could produce it, and the caller asks GitHub.
 */
export async function localPrDiff(
  key: PrKey,
  mergeBase: string,
  headSha: string,
  opts: { root?: string; repoPath?: string } = {},
): Promise<string | null> {
  const root = opts.root ?? stateRoot();
  if (!SHA_RE.test(mergeBase) || !SHA_RE.test(headSha)) return null;
  const candidates: string[] = [];
  if (opts.repoPath && fs.existsSync(opts.repoPath)) candidates.push(opts.repoPath);
  const managed = prCheckoutPath(key, root);
  if (fs.existsSync(managed)) candidates.push(managed);
  if (candidates.length === 0) return null;

  const reasons: string[] = [];
  for (const dir of candidates) {
    try {
      const res = await diffIn(dir, key, mergeBase, headSha);
      if ("diff" in res) {
        log.debug("diff", `${shortKey(key)}  read from local git`, { path: dir, head: headSha.slice(0, 12) });
        return res.diff;
      }
      reasons.push(res.error);
    } catch (err) {
      reasons.push(`${dir}: ${(err as Error).message}`);
    }
  }
  log.warn("diff", `${shortKey(key)}  local git diff unavailable, asking GitHub`, { reason: reasons.join("; ") });
  return null;
}

/** The `localDiff` source core's refresh takes: this PR's configured repo path, then its managed checkout. */
export function localDiffSource(root: string): LocalDiffSource {
  return (key, mergeBase, headSha) => {
    let repoPath: string | undefined;
    try {
      repoPath = effectiveRepoPath(key, root);
    } catch (err) {
      log.warn("diff", `${shortKey(key)}  repo path unreadable, checking the managed checkout only`, { reason: (err as Error).message });
    }
    return localPrDiff(key, mergeBase, headSha, { root, repoPath });
  };
}

/* ------------------------------------------------- per-run checkout choice */

/**
 * The checkout a run hands Claude: the managed one when it can be made, else
 * exactly the pre-managed behavior (`resolveCheckout`: configured path,
 * sibling worktree, mismatch note). `managedCheckouts: false` in the machine
 * config skips straight to the old behavior.
 */
export async function resolveRunCheckout(
  key: PrKey,
  root: string,
  input: {
    meta?: Meta | null;
    revision?: RevisionInfo;
    label: string;
    /** called before each slow git step of the managed checkout, with a sentence naming it */
    onStep?: (detail: string) => void;
  },
): Promise<CheckoutResolution> {
  const { meta, revision, label } = input;
  const repoPath = effectiveRepoPath(key, root, { meta: meta ?? null });
  const headSha = revision?.headSha;
  const fallback = () => resolveCheckout(repoPath, { headRef: meta?.headRef, headSha });

  let managed = true;
  try {
    managed = readConfig(root).managedCheckouts;
  } catch {
    /* defaults */
  }
  if (!managed || !repoPath) return fallback();

  const result = await ensurePrCheckout(key, {
    repoPath,
    headSha,
    mergeBase: revision?.mergeBase,
    baseSha: revision?.baseSha,
    root,
    onStep: input.onStep,
  });
  if ("error" in result) {
    log.warn("checkout", `${shortKey(key)}  managed checkout unavailable`, { task: label, reason: result.error });
    return fallback();
  }
  return {
    path: result.path,
    resolvedWorktree: true,
    managed: { headSha: result.headSha, baseRef: result.baseRef },
  };
}

/* ------------------------------------------------------------------ prune */

/**
 * Remove managed checkouts whose PR no longer needs one: untracked, archived,
 * or merged/closed. Walks exactly `checkoutsRoot/<host>/<owner>/<repo>/<n>`
 * and never touches anything outside it. Returns the removed paths.
 */
export async function pruneCheckouts(root = stateRoot()): Promise<string[]> {
  const base = checkoutsRoot(root);
  if (!fs.existsSync(base)) return [];
  const dirs = (p: string) => {
    try {
      return fs
        .readdirSync(p, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink())
        .map((d) => d.name);
    } catch {
      return [];
    }
  };
  const removed: string[] = [];
  for (const host of dirs(base)) {
    for (const owner of dirs(path.join(base, host))) {
      for (const repo of dirs(path.join(base, host, owner))) {
        for (const num of dirs(path.join(base, host, owner, repo))) {
          if (!isPrDirName(num)) continue;
          const key: PrKey = { host, owner, repo, number: Number(num) };
          const why = pruneReason(key, root);
          if (!why) continue;
          const dir = prCheckoutPath(key, root);
          await withLock(`pr:${keyToString(key)}`, () => removeCheckout(dir, base));
          if (!fs.existsSync(dir)) {
            log.info("checkout", "removed", { path: dir, reason: why });
            removed.push(dir);
          }
        }
        removeIfEmpty(path.join(base, host, owner, repo));
      }
      removeIfEmpty(path.join(base, host, owner));
    }
    removeIfEmpty(path.join(base, host));
  }
  return removed;
}

/**
 * Remove every managed checkout of one repo — the ones of `prNumbers` (its
 * tracked PRs) plus any other numbered checkout left under
 * `checkoutsRoot/<host>/<owner>/<repo>/` — each one through the same path
 * `pruneCheckouts` uses: `git worktree remove` against the checkout's own
 * repository, else an rm plus `dropWorktreeEntry` for exactly that path. The
 * reader's clones lose nothing but Purview's own worktree entries, and no
 * global `git worktree prune` ever runs. Non-PR entries in that directory are
 * left alone. Returns the removed paths.
 */
export async function removeRepoCheckouts(
  repo: { host: string; owner: string; repo: string },
  prNumbers: number[],
  root = stateRoot(),
): Promise<string[]> {
  const base = checkoutsRoot(root);
  const repoBase = path.join(base, repo.host, repo.owner, repo.repo);
  if (!isUnder(repoBase, base)) return [];
  const numbers = new Set(prNumbers);
  try {
    for (const d of fs.readdirSync(repoBase, { withFileTypes: true })) {
      if (d.isDirectory() && !d.isSymbolicLink() && isPrDirName(d.name)) numbers.add(Number(d.name));
    }
  } catch {
    /* no checkouts for this repo at all */
  }
  const removed: string[] = [];
  for (const number of [...numbers].sort((a, b) => a - b)) {
    const key: PrKey = { ...repo, number };
    const dir = prCheckoutPath(key, root);
    if (!fs.existsSync(dir)) continue;
    await withLock(`pr:${keyToString(key)}`, () => removeCheckout(dir, base));
    if (!fs.existsSync(dir)) {
      log.info("checkout", "removed", { path: dir, reason: "repo removed" });
      removed.push(dir);
    }
  }
  removeIfEmpty(repoBase);
  removeIfEmpty(path.dirname(repoBase));
  removeIfEmpty(path.dirname(path.dirname(repoBase)));
  return removed;
}

function pruneReason(key: PrKey, root: string): string | undefined {
  if (!prExists(key, root)) return "PR not tracked";
  try {
    const meta = readMeta(key, root);
    const archived = archiveSource(key, root, { meta });
    if (archived) return archived === "repo" ? "repo archived" : "PR archived";
    if (meta.prState === "merged" || meta.prState === "closed") return `PR ${meta.prState}`;
  } catch {
    return undefined; // unreadable meta: leave it alone rather than guess
  }
  return undefined;
}

async function removeCheckout(dir: string, base: string): Promise<void> {
  if (!isUnder(dir, base) || !fs.existsSync(dir)) return;
  const common = await gitAsync(
    ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    dir,
  );
  if (common.ok) {
    const res = await gitAsync(
      ["--git-dir", common.out, "worktree", "remove", "--force", dir],
      path.dirname(dir),
    );
    if (res.ok && !fs.existsSync(dir)) return;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  if (common.ok) dropWorktreeEntry(common.out, dir);
}

/**
 * Remove git's admin entry for exactly one worktree path — the targeted
 * equivalent of `git worktree prune`, which would also forget every other
 * missing worktree in the user's repository. An entry lives at
 * `<common>/worktrees/<name>/` and its `gitdir` file points at
 * `<worktree>/.git`.
 */
export function dropWorktreeEntry(commonDir: string, worktreePath: string): void {
  const adminRoot = path.join(commonDir, "worktrees");
  let names: string[];
  try {
    names = fs.readdirSync(adminRoot);
  } catch {
    return;
  }
  const want = path.resolve(worktreePath, ".git");
  for (const name of names) {
    try {
      const gitdir = fs.readFileSync(path.join(adminRoot, name, "gitdir"), "utf8").trim();
      if (path.resolve(gitdir) === want || safeRealpath(path.dirname(gitdir)) === safeRealpath(worktreePath)) {
        fs.rmSync(path.join(adminRoot, name), { recursive: true, force: true });
      }
    } catch {
      /* not a worktree entry we can read; leave it */
    }
  }
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function removeIfEmpty(dir: string): void {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    /* already gone or not empty */
  }
}
