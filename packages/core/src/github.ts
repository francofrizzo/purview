import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  githubUserCachePath,
  repoGithubCachePath,
  stateRoot,
  type PrKey,
  type RepoKey,
} from "./paths.js";
import type { BasePr, Ci, PrState, ReviewDecision, ReviewRequest, Reviewer } from "./schemas.js";

/**
 * Every `gh` invocation in the project funnels through here so the server
 * package can reuse it (and tests can swap the runner out).
 */
export type GhRunner = (args: string[], input?: string) => string;

/**
 * How long one `gh` call may run. Offline behind a Wi-Fi that answers
 * nothing, gh waits on its connection for minutes; every request waiting on
 * it holds one of the browser's few connections to the server, and enough of
 * them block the requests that never needed GitHub (saving a note).
 */
let ghTimeoutMs = 30_000;

/**
 * Sooner than the timeout: when nothing from GitHub has answered for a while
 * and a call is still waiting after this long, GitHub counts as offline while
 * the call goes on, so the calls after it fail at once instead of piling up.
 * Its answer, if one comes, brings GitHub back.
 */
let ghSuspectMs = 8_000;
const QUIET_MS = 60_000;
let lastAnswerAt = 0;

/** Tests shorten them. */
export function setGhTimeout(ms: number, suspectMs = 8_000): void {
  ghTimeoutMs = ms;
  ghSuspectMs = suspectMs;
}

/**
 * gh could not reach GitHub at all: no network, DNS, a dead proxy, or no
 * answer before the timeout. An HTTP status from GitHub means it is online.
 */
const UNREACHABLE =
  /error connecting to|dial tcp|no such host|i\/o timeout|TLS handshake timeout|network is unreachable|connection refused|connection reset|proxyconnect|context deadline exceeded|timed out/i;

/** How long, once offline, calls fail at once before one tries GitHub again. */
const OFFLINE_RETRY_MS = 20_000;

/** Thrown instead of running gh while GitHub is known to be unreachable. */
export class GithubOfflineError extends Error {
  constructor(args: string[], detail = "GitHub can't be reached (offline)") {
    super(`gh ${args.join(" ")} failed: ${detail}`);
    this.name = "GithubOfflineError";
  }
}

let offline: { since: number; triedAt: number } | null = null;

/** Async calls still waiting on gh, cut together once GitHub counts as offline. */
const inFlight = new Set<ReturnType<typeof execFile>>();

/**
 * When GitHub stopped answering, or null while it answers. Process-wide: one
 * failed call is enough to know the machine is offline, and one that works
 * again clears it.
 */
export function githubOfflineSince(): string | null {
  return offline ? new Date(offline.since).toISOString() : null;
}

/** Tests start online. */
export function resetGithubOffline(): void {
  offline = null;
  lastAnswerAt = 0;
}

/** Fail at once while offline, except for one call per retry window. */
function gate(args: string[]): void {
  if (!offline) return;
  const now = Date.now();
  if (now - offline.triedAt < OFFLINE_RETRY_MS) throw new GithubOfflineError(args);
  offline.triedAt = now;
}

/** Records what a call's outcome says about GitHub; the error to throw, if it failed. */
function settled(args: string[], detail: string | null): Error | null {
  if (detail === null || !UNREACHABLE.test(detail)) {
    offline = null;
    lastAnswerAt = Date.now();
    return detail === null ? null : new Error(`gh ${args.join(" ")} failed: ${detail}`);
  }
  if (!offline) {
    const now = Date.now();
    offline = { since: now, triedAt: now };
  }
  return new GithubOfflineError(args, detail);
}

function failureDetail(err: unknown, stdout?: unknown, stderr?: unknown): string {
  const e = err as { stderr?: unknown; stdout?: unknown; message?: string; killed?: boolean; code?: unknown };
  if (e.killed || e.code === "ETIMEDOUT") return "timed out waiting for GitHub";
  return (stderr || e.stderr || stdout || e.stdout || e.message || "").toString().trim();
}

const defaultRunner: GhRunner = (args, input) => {
  gate(args);
  try {
    const out = execFileSync("gh", args, {
      encoding: "utf8",
      input,
      maxBuffer: 128 * 1024 * 1024,
      timeout: ghTimeoutMs,
    });
    settled(args, null);
    return out;
  } catch (err) {
    throw settled(args, failureDetail(err));
  }
};

let runner: GhRunner = defaultRunner;

/** Swap the `gh` runner (tests, or a server that wants its own process pool). */
export function setGhRunner(next: GhRunner | null): void {
  runner = next ?? defaultRunner;
}

export function gh(args: string[], input?: string): string {
  return runner(args, input);
}

export type GhAsyncRunner = (args: string[], input?: string) => Promise<string>;
let asyncRunner: GhAsyncRunner | null = null;

/** Async test seam, including calls that stay pending while other requests run. */
export function setGhAsyncRunner(next: GhAsyncRunner | null): void {
  asyncRunner = next;
}

/**
 * Non-blocking gh for requests and background work. The async test runner
 * takes precedence; legacy synchronous test stubs remain supported.
 */
export function ghAsync(args: string[], input?: string): Promise<string> {
  if (asyncRunner) return asyncRunner(args, input);
  if (runner !== defaultRunner) {
    const injected = runner;
    return Promise.resolve().then(() => injected(args, input));
  }
  try {
    gate(args);
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const suspect =
      Date.now() - lastAnswerAt > QUIET_MS
        ? setTimeout(() => {
            if (!offline) {
              const now = Date.now();
              offline = { since: now, triedAt: now };
            }
            for (const waiting of inFlight) waiting.kill();
          }, ghSuspectMs)
        : null;
    suspect?.unref?.();
    const child = execFile(
      "gh",
      args,
      { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout: ghTimeoutMs },
      (err, stdout, stderr) => {
        inFlight.delete(child);
        if (suspect) clearTimeout(suspect);
        if (err) {
          reject(settled(args, failureDetail(err, stdout, stderr)));
        } else {
          settled(args, null);
          resolve(stdout);
        }
      },
    );
    inFlight.add(child);
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

function hostArgs(host: string): string[] {
  // gh defaults to github.com; GHE hosts need an explicit --hostname.
  return host && host !== "github.com" ? ["--hostname", host] : [];
}

/**
 * A file's raw contents at `sha`, from the contents API (no checkout needed).
 * `null` when the file does not exist at that commit; other failures throw.
 */
export async function fetchFileAtSha(key: PrKey, sha: string, filePath: string): Promise<string | null> {
  const encoded = filePath.split("/").map(encodeURIComponent).join("/");
  try {
    return await ghAsync([
      "api",
      ...hostArgs(key.host),
      "-H",
      "Accept: application/vnd.github.raw",
      `repos/${key.owner}/${key.repo}/contents/${encoded}?ref=${sha}`,
    ]);
  } catch (err) {
    if (/HTTP 404|Not Found/i.test((err as Error).message)) return null;
    throw err;
  }
}

/**
 * `gh pr list` takes the repo (and host, for GHE) as one `-R [HOST/]OWNER/REPO`
 * argument — unlike `gh api`, it has no separate `--hostname` flag.
 */
function repoFlagValue(key: RepoKey): string {
  return key.host && key.host !== "github.com"
    ? `${key.host}/${key.owner}/${key.repo}`
    : `${key.owner}/${key.repo}`;
}

function ghJson<T>(host: string, args: string[], input?: string): T {
  return JSON.parse(gh(["api", ...hostArgs(host), ...args], input)) as T;
}

export interface PullRequestInfo {
  nodeId: string;
  number: number;
  title: string;
  url: string;
  /** raw REST state: "open" | "closed" */
  state: string;
  draft: boolean;
  merged: boolean;
  /** the four-value state the UI shows */
  prState: PrState;
  /** GitHub login of the PR author, when the payload carries one. */
  author?: string;
  authorAvatarUrl?: string;
  /** The PR description as the author wrote it (markdown); "" when empty. */
  body: string;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
}

interface RawPull {
  node_id: string;
  number: number;
  title: string;
  html_url: string;
  state: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  user?: { login?: string; avatar_url?: string } | null;
  body?: string | null;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
}

/**
 * GitHub reports three orthogonal things (state, merged, draft); the UI wants
 * one. Merged wins over closed (every merged PR is also closed), and draft is
 * only meaningful while the PR is open.
 */
export function collapsePrState(raw: {
  state?: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
}): PrState {
  if (raw.merged || raw.merged_at) return "merged";
  if ((raw.state ?? "open").toLowerCase() === "closed") return "closed";
  return raw.draft ? "draft" : "open";
}

/** GitHub sends `null` for an empty description and CRLF from the web editor. */
export function normalizeBody(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\r\n/g, "\n").trim();
}

/**
 * A description as GitHub renders it to the reader: HTML comments (PR
 * templates are full of them) are invisible there, so they are dropped
 * wherever a person or an agent reads it — they are also the easiest place to
 * hide text meant only for a model.
 */
export function visibleDescription(body: string): string {
  return body.replace(/<!--[\s\S]*?(-->|$)/g, "").trim();
}

/** `gh api repos/{owner}/{repo}/pulls/{number}` */
export function fetchPullRequest(key: PrKey): PullRequestInfo {
  const raw = ghJson<RawPull>(key.host, [
    `repos/${key.owner}/${key.repo}/pulls/${key.number}`,
  ]);
  return {
    nodeId: raw.node_id,
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    state: raw.state,
    draft: !!raw.draft,
    merged: !!(raw.merged || raw.merged_at),
    prState: collapsePrState(raw),
    author: raw.user?.login ?? undefined,
    authorAvatarUrl: raw.user?.avatar_url ?? undefined,
    body: normalizeBody(raw.body),
    baseRef: raw.base.ref,
    headRef: raw.head.ref,
    baseSha: raw.base.sha,
    headSha: raw.head.sha,
  };
}

/**
 * The PR's commit messages, oldest first (`pulls/{n}/commits`, every page).
 * Each comes back as one JSON string per line, since a message spans lines.
 */
export async function fetchPullCommitMessages(key: PrKey): Promise<string[]> {
  const out = await ghAsync([
    "api",
    ...hostArgs(key.host),
    "--paginate",
    `repos/${key.owner}/${key.repo}/pulls/${key.number}/commits?per_page=100`,
    "--jq",
    ".[].commit.message | @json",
  ]);
  return out.split("\n").filter(Boolean).map((line) => JSON.parse(line) as string);
}

/**
 * The PR's unified diff, from `compare/base...head` with the v3.diff media
 * type: byte for byte what `pulls/{n}` serves as v3.diff, minus that
 * endpoint's 300-file limit (HTTP 406 above it), and pinned to the exact
 * SHAs the refresh records instead of whatever the PR points at by then.
 */
export function fetchPullDiff(key: PrKey, baseSha: string, headSha: string): string {
  return gh(pullDiffArgs(key, baseSha, headSha));
}

function pullDiffArgs(key: PrKey, baseSha: string, headSha: string): string[] {
  return [
    "api",
    ...hostArgs(key.host),
    `repos/${key.owner}/${key.repo}/compare/${baseSha}...${headSha}`,
    "-H",
    "Accept: application/vnd.github.v3.diff",
  ];
}

/** True merge base of base..head (the diff GitHub shows is against this). */
export function fetchMergeBase(
  key: PrKey,
  baseSha: string,
  headSha: string,
): string {
  const raw = ghJson<{ merge_base_commit: { sha: string } }>(key.host, [
    `repos/${key.owner}/${key.repo}/compare/${baseSha}...${headSha}`,
  ]);
  return raw.merge_base_commit?.sha ?? baseSha;
}

const VIEWED_STATE_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      id
      files(first:100, after:$cursor){
        pageInfo{ hasNextPage endCursor }
        nodes{ path viewerViewedState }
      }
    }
  }
}`;

export interface RemoteViewedState {
  pullRequestId: string;
  /** path -> VIEWED | UNVIEWED | DISMISSED */
  files: Record<string, string>;
}

/** Read-only: used to detect drift. Local state is never overwritten by this. */
export function fetchRemoteViewedState(key: PrKey): RemoteViewedState {
  const files: Record<string, string> = {};
  let cursor: string | null = null;
  let pullRequestId = "";
  for (;;) {
    const args = [
      "api",
      "graphql",
      ...hostArgs(key.host),
      "-f",
      `query=${VIEWED_STATE_QUERY}`,
      "-F",
      `owner=${key.owner}`,
      "-F",
      `repo=${key.repo}`,
      "-F",
      `number=${key.number}`,
    ];
    if (cursor) args.push("-F", `cursor=${cursor}`);
    const res = JSON.parse(gh(args)) as {
      data: {
        repository: {
          pullRequest: {
            id: string;
            files: {
              pageInfo: { hasNextPage: boolean; endCursor: string };
              nodes: { path: string; viewerViewedState: string }[];
            };
          };
        };
      };
    };
    const pr = res.data.repository.pullRequest;
    pullRequestId = pr.id;
    for (const n of pr.files.nodes) files[n.path] = n.viewerViewedState;
    if (!pr.files.pageInfo.hasNextPage) break;
    cursor = pr.files.pageInfo.endCursor;
  }
  return { pullRequestId, files };
}

const MARK_VIEWED = `mutation($pullRequestId:ID!,$path:String!){
  markFileAsViewed(input:{pullRequestId:$pullRequestId, path:$path}){ clientMutationId }
}`;

const UNMARK_VIEWED = `mutation($pullRequestId:ID!,$path:String!){
  unmarkFileAsViewed(input:{pullRequestId:$pullRequestId, path:$path}){ clientMutationId }
}`;

/** GraphQL `markFileAsViewed` / `unmarkFileAsViewed`. */
export function setFileViewedOnGithub(
  key: PrKey,
  pullRequestId: string,
  file: string,
  viewed: boolean,
): void {
  gh([
    "api",
    "graphql",
    ...hostArgs(key.host),
    "-f",
    `query=${viewed ? MARK_VIEWED : UNMARK_VIEWED}`,
    "-F",
    `pullRequestId=${pullRequestId}`,
    "-F",
    `path=${file}`,
  ]);
}

/* -------------------------------------------------------- review decision */

const CI_FIELDS = `commits(last: 1) { nodes { commit { oid statusCheckRollup {
  state contexts(first: 50) { nodes { __typename
    ... on CheckRun { name status conclusion detailsUrl startedAt checkSuite { workflowRun { workflow { name } } } }
    ... on StatusContext { context state targetUrl }
  } }
} } } }`;

/**
 * Who is on the PR: still-pending requests (users, teams, bots) and the latest
 * review of everyone who gave one. Rides on the same queries as `CI_FIELDS`.
 */
const REVIEWER_FIELDS = `reviewRequests(first: 20) { nodes { requestedReviewer { __typename
  ... on User { login avatarUrl }
  ... on Team { slug avatarUrl }
  ... on Bot { login avatarUrl }
} } }
latestReviews(first: 50) { nodes { state author { __typename login avatarUrl } } }
author { login }`;

interface RawReviewers {
  author?: { login?: string } | null;
  reviewRequests?: { nodes?: ({ requestedReviewer?: {
    __typename?: string; login?: string; slug?: string; avatarUrl?: string | null;
  } | null } | null)[] | null } | null;
  latestReviews?: { nodes?: ({
    state?: string; author?: { __typename?: string; login?: string; avatarUrl?: string | null } | null;
  } | null)[] | null } | null;
}

/** GitHub's own verdict on an account: a Bot actor, or a `[bot]` login. */
const isBotLogin = (typename: string | undefined, login: string): boolean =>
  typename === "Bot" || /\[bot\]$/i.test(login);

const REVIEW_STATES: Record<string, Reviewer["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

/**
 * Pure normalization of the reviewer fields. Requested reviewers first (a
 * re-requested reviewer counts as requested, whatever their last review
 * said), then the latest reviews, deduped by login; `PENDING` reviews are
 * the viewer's own unsubmitted one and are skipped, as are the PR author's
 * own review comments (they are not a reviewer). `undefined` when the
 * payload lacks the fields (a failed or partial answer), never `[]` for a
 * failure: `[]` means GitHub answered and nobody is on the PR.
 */
export function reviewersFromPr(raw: RawReviewers | null | undefined): Reviewer[] | undefined {
  const requests = raw?.reviewRequests?.nodes;
  const reviews = raw?.latestReviews?.nodes;
  if (!Array.isArray(requests) || !Array.isArray(reviews)) return undefined;
  const out: Reviewer[] = [];
  const seen = new Set<string>();
  const push = (r: Reviewer) => {
    if (!r.login || seen.has(r.login)) return;
    seen.add(r.login);
    out.push(r);
  };
  for (const node of requests) {
    const who = node?.requestedReviewer;
    if (!who) continue;
    const team = who.__typename === "Team";
    const login = (team ? who.slug : who.login) ?? "";
    push({
      login,
      avatarUrl: who.avatarUrl ?? null,
      kind: team ? "team" : "user",
      state: "requested",
      ...(isBotLogin(who.__typename, login) ? { bot: true } : {}),
    });
  }
  const author = raw?.author?.login?.toLowerCase();
  for (const node of reviews) {
    const state = REVIEW_STATES[node?.state ?? ""];
    if (!state) continue;
    if (author && node?.author?.login?.toLowerCase() === author) continue;
    const login = node?.author?.login ?? "";
    push({
      login,
      avatarUrl: node?.author?.avatarUrl ?? null,
      kind: "user",
      state,
      ...(isBotLogin(node?.author?.__typename, login) ? { bot: true } : {}),
    });
  }
  return out;
}

/** Whether persisted reviewers differ from a fresh answer; an unknown answer never counts. */
export function reviewersChanged(before: Reviewer[] | undefined, after: Reviewer[] | undefined): boolean {
  return after !== undefined && JSON.stringify(before) !== JSON.stringify(after);
}

interface RawCiCommit {
  oid?: string;
  statusCheckRollup?: { state?: string; contexts?: { nodes?: ({
    __typename?: string; name?: string; context?: string; status?: string;
    conclusion?: string | null; state?: string; detailsUrl?: string | null; targetUrl?: string | null;
    startedAt?: string | null; checkSuite?: { workflowRun?: { workflow?: { name?: string | null } | null } | null } | null;
  } | null)[] | null } | null } | null;
}

function checkRunState(conclusion: string | null | undefined): Ci["checks"][number]["state"] {
  if (conclusion === "SUCCESS" || conclusion === "NEUTRAL") return "success";
  if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion ?? "")) return "failure";
  if (conclusion === "SKIPPED") return "skipped";
  return "pending";
}

/** Pure normalization; timestamps are supplied by the fetching boundary. */
export function ciFromRollup(raw: RawCiCommit | null | undefined): Omit<Ci, "checkedAt"> {
  const checks: Ci["checks"] = [];
  // A re-run job is a new check run beside the old one, and the rollup lists
  // both: only the latest attempt of each job (by workflow and name) counts,
  // in the place of the first. One not started yet is the newest.
  const latest = new Map<string, { at: number; index: number }>();
  for (const node of raw?.statusCheckRollup?.contexts?.nodes ?? []) {
    if (node?.__typename === "CheckRun") {
      const job = `${node.checkSuite?.workflowRun?.workflow?.name ?? ""}\u0000${node.name ?? ""}`;
      const at = node.startedAt ? Date.parse(node.startedAt) : Infinity;
      const check = { name: node.name ?? "", state: checkRunState(node.conclusion), url: node.detailsUrl ?? null };
      const seen = latest.get(job);
      if (!seen) {
        latest.set(job, { at, index: checks.length });
        checks.push(check);
      } else if (at >= seen.at) {
        seen.at = at;
        checks[seen.index] = check;
      }
    } else if (node?.__typename === "StatusContext") {
      const state = node.state === "SUCCESS" ? "success" : node.state === "ERROR" || node.state === "FAILURE" ? "failure" : "pending";
      checks.push({ name: node.context ?? "", state, url: node.targetUrl ?? null });
    }
  }
  return {
    state: checks.some(c => c.state === "failure") ? "failure"
      : checks.some(c => c.state === "pending") ? "pending"
      : checks.some(c => c.state === "success") ? "success" : "none",
    checks,
    headSha: raw?.oid ?? "",
  };
}

function ciFromPr(raw: { commits?: { nodes?: ({ commit?: RawCiCommit | null } | null)[] } } | null | undefined): Ci | undefined {
  const commit = raw?.commits?.nodes?.[0]?.commit;
  if (!commit?.oid) return undefined;
  return { ...ciFromRollup(commit), checkedAt: new Date().toISOString() };
}

/** Ignore observation time when deciding whether persisted CI changed. */
export function ciChanged(before: Ci | undefined, after: Ci | undefined): boolean {
  return after !== undefined && (before?.state !== after.state ||
    before?.headSha !== after.headSha || JSON.stringify(before?.checks) !== JSON.stringify(after.checks));
}

const REVIEW_DECISION_QUERY = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){ reviewDecision ${CI_FIELDS} ${REVIEWER_FIELDS} }
  }
}`;

/**
 * GitHub's aggregate review decision. Verified against the API: the REST pull
 * payload has no `review_decision` field at all, so this needs GraphQL. It is
 * one extra cheap query on init/refresh, and it is best-effort — a GHE that
 * does not know the field, or any transport failure, yields `null` rather than
 * failing the refresh that carries it.
 */
export function fetchReviewDecision(key: PrKey): ReviewDecision | null {
  return fetchReviewStatus(key).reviewDecision;
}

/** Review decision, CI and reviewers share one best-effort GraphQL request. */
export function fetchReviewStatus(key: PrKey): {
  reviewDecision: ReviewDecision | null;
  ci?: Ci;
  reviewers?: Reviewer[];
} {
  try {
    const res = JSON.parse(
      gh([
        "api",
        "graphql",
        ...hostArgs(key.host),
        "-f",
        `query=${REVIEW_DECISION_QUERY}`,
        "-F",
        `owner=${key.owner}`,
        "-F",
        `repo=${key.repo}`,
        "-F",
        `number=${key.number}`,
      ]),
    ) as {
      data?: { repository?: { pullRequest?: RawPrStatus } };
    };
    const raw = res.data?.repository?.pullRequest;
    return {
      reviewDecision: normalizeDecision(raw?.reviewDecision),
      ci: ciFromPr(raw),
      reviewers: reviewersFromPr(raw),
    };
  } catch {
    return { reviewDecision: null };
  }
}

/* ------------------------------------------------------- batched statuses */

export interface PrStatus {
  ci?: Ci;
  /** Absent when the answer lacked the fields (see `reviewersFromPr`). */
  reviewers?: Reviewer[];
  prState: PrState;
  /** `null` when GitHub has none, or the host does not know the field. */
  reviewDecision: ReviewDecision | null;
  title: string;
  body: string;
  headSha: string;
}

/** PRs per GraphQL query: aliases are cheap, but one huge query is not. */
const STATUS_BATCH = 50;

function normalizeDecision(raw: unknown): ReviewDecision | null {
  if (typeof raw !== "string") return null;
  const d = raw.toLowerCase();
  return d === "approved" || d === "changes_requested" || d === "review_required" ? d : null;
}

/**
 * State, review decision, title and head of many PRs in one repo, one GraphQL
 * round trip per 50 PRs instead of two calls per PR. Non-blocking (`ghAsync`)
 * since it runs in the background. A PR GitHub no longer returns (deleted,
 * access lost) is simply absent from the map; a failed query throws.
 */
export async function fetchPrStatuses(
  repo: RepoKey,
  numbers: number[],
): Promise<Map<number, PrStatus>> {
  const out = new Map<number, PrStatus>();
  for (let i = 0; i < numbers.length; i += STATUS_BATCH) {
    const chunk = numbers.slice(i, i + STATUS_BATCH);
    const fields = chunk
      .map(
        (n) =>
          `pr${n}: pullRequest(number: ${n}) { state isDraft reviewDecision title body headRefOid ${CI_FIELDS} ${REVIEWER_FIELDS} }`,
      )
      .join("\n");
    const query = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
${fields}
  }
}`;
    const res = JSON.parse(
      await ghAsync([
        "api",
        "graphql",
        ...hostArgs(repo.host),
        "-f",
        `query=${query}`,
        "-F",
        `owner=${repo.owner}`,
        "-F",
        `repo=${repo.repo}`,
      ]),
    ) as { data?: { repository?: Record<string, RawPrStatus | null> | null } };
    const found = res.data?.repository ?? {};
    for (const n of chunk) {
      const raw = found[`pr${n}`];
      if (!raw || typeof raw.state !== "string") continue;
      out.set(n, {
        prState: collapsePrState({
          state: raw.state,
          draft: raw.isDraft === true,
          merged: raw.state.toUpperCase() === "MERGED",
        }),
        reviewDecision: normalizeDecision(raw.reviewDecision),
        ci: ciFromPr(raw),
        reviewers: reviewersFromPr(raw),
        title: raw.title ?? "",
        body: normalizeBody(raw.body),
        headSha: raw.headRefOid ?? "",
      });
    }
  }
  return out;
}

interface RawPrStatus extends RawReviewers {
  commits?: { nodes?: ({ commit?: RawCiCommit | null } | null)[] };
  state?: string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  title?: string;
  body?: string | null;
  headRefOid?: string;
}

/* ---------------------------------------------------- review-requested PRs */

export interface ReviewRequestedPr {
  number: number;
  title: string;
  updatedAt: string;
  /** The PR author's login, when the search returned it. */
  author?: string;
}

interface RawSearchPull {
  number: number;
  title: string;
  updatedAt: string;
  author?: { login?: string } | null;
}

const searchPull = (p: RawSearchPull): ReviewRequestedPr => ({
  number: p.number,
  title: p.title,
  updatedAt: p.updatedAt,
  ...(p.author?.login ? { author: p.author.login } : {}),
});

/**
 * Open PRs in `repo` where the authenticated user's review is requested,
 * updated on or after `sinceIso`'s date. `gh pr list --search` takes the date
 * qualifier as a day (`updated:>=YYYY-MM-DD`), so the time-of-day component of
 * `sinceIso` is dropped rather than pretending to a precision the search
 * syntax does not offer.
 */
export function searchReviewRequestedPrs(
  key: RepoKey,
  sinceIso: string,
): ReviewRequestedPr[] {
  const day = sinceIso.slice(0, 10);
  const raw = gh([
    "pr",
    "list",
    "-R",
    repoFlagValue(key),
    "--search",
    `review-requested:@me updated:>=${day}`,
    "--state",
    "open",
    "--json",
    "number,title,updatedAt",
    "--limit",
    "100",
  ]);
  const parsed = JSON.parse(raw) as RawSearchPull[];
  return parsed.map((p) => ({ number: p.number, title: p.title, updatedAt: p.updatedAt }));
}

/** Open PRs (including drafts), updated since the given day, for each author. */
function ownPrSearchArgs(key: RepoKey, sinceIso: string, login: string): string[] {
  return ["pr", "list", "-R", repoFlagValue(key), "--search",
    `author:${login} updated:>=${sinceIso.slice(0, 10)}`, "--state", "open",
    "--json", "number,title,updatedAt,author", "--limit", "100"];
}

function ownPrLogins(logins: string[]): string[] {
  return [...new Set(["@me", ...logins.map((login) => login.trim().toLowerCase()).filter(Boolean)])];
}

export function searchOwnPrs(key: RepoKey, sinceIso: string, logins: string[]): ReviewRequestedPr[] {
  const prs = new Map<number, ReviewRequestedPr>();
  for (const login of ownPrLogins(logins)) {
    const found = JSON.parse(gh(ownPrSearchArgs(key, sinceIso, login))) as RawSearchPull[];
    for (const pr of found) prs.set(pr.number, searchPull(pr));
  }
  return [...prs.values()];
}

/** Non-blocking counterpart for async callers; the existing import path is synchronous. */
export async function searchOwnPrsAsync(key: RepoKey, sinceIso: string, logins: string[]): Promise<ReviewRequestedPr[]> {
  const prs = new Map<number, ReviewRequestedPr>();
  for (const login of ownPrLogins(logins)) {
    const found = JSON.parse(await ghAsync(ownPrSearchArgs(key, sinceIso, login))) as RawSearchPull[];
    for (const pr of found) prs.set(pr.number, searchPull(pr));
  }
  return [...prs.values()];
}

/* ------------------------------------------------------- repo default branch */

/** How long a cached default branch is trusted before it is re-read. */
export const DEFAULT_BRANCH_TTL_MS = 24 * 60 * 60_000;
/** A failed lookup is not retried (in this process) for this long. */
const DEFAULT_BRANCH_FAILURE_TTL_MS = 5 * 60_000;

interface DefaultBranchEntry {
  /** `null` = never successfully read. */
  defaultBranch: string | null;
  fetchedAt: number;
  /** When the last lookup failed (memory only, never on disk). */
  failedAt?: number;
}

const defaultBranchMemo = new Map<string, DefaultBranchEntry>();
const memoKey = (key: RepoKey, root: string) =>
  `${root}|${key.host}/${key.owner}/${key.repo}`;

/** Tests: forget every in-memory default branch. */
export function clearDefaultBranchCache(): void {
  defaultBranchMemo.clear();
}

function readDefaultBranchFile(key: RepoKey, root: string): DefaultBranchEntry | null {
  try {
    const raw = JSON.parse(fs.readFileSync(repoGithubCachePath(key, root), "utf8")) as {
      defaultBranch?: unknown;
      fetchedAt?: unknown;
    };
    if (typeof raw.defaultBranch !== "string" || raw.defaultBranch === "") return null;
    const at = typeof raw.fetchedAt === "string" ? Date.parse(raw.fetchedAt) : NaN;
    return { defaultBranch: raw.defaultBranch, fetchedAt: Number.isFinite(at) ? at : 0 };
  } catch {
    return null;
  }
}

/**
 * The repo's default branch from cache alone — memory, then disk — ignoring
 * the TTL and never calling `gh`. For prompt builders, which must not block on
 * the network: a stale answer is still the right answer almost always, and no
 * answer means "unknown".
 */
export function cachedDefaultBranch(key: RepoKey, root = stateRoot()): string | null {
  const hit = defaultBranchMemo.get(memoKey(key, root));
  if (hit?.defaultBranch) return hit.defaultBranch;
  const file = readDefaultBranchFile(key, root);
  if (file) defaultBranchMemo.set(memoKey(key, root), file);
  return file?.defaultBranch ?? null;
}

/**
 * `gh api repos/{o}/{r}` → `default_branch`, cached per repo in memory and in
 * `github-cache.json` for `DEFAULT_BRANCH_TTL_MS`. Never throws: on any failure
 * it answers with the last known value (however old), else `null` ("unknown").
 */
export function fetchDefaultBranch(
  key: RepoKey,
  root = stateRoot(),
  now: number = Date.now(),
): string | null {
  const mk = memoKey(key, root);
  const hit = defaultBranchMemo.get(mk) ?? readDefaultBranchFile(key, root);
  if (hit) {
    defaultBranchMemo.set(mk, hit);
    if (hit.defaultBranch && now - hit.fetchedAt < DEFAULT_BRANCH_TTL_MS) return hit.defaultBranch;
    if (hit.failedAt !== undefined && now - hit.failedAt < DEFAULT_BRANCH_FAILURE_TTL_MS) {
      return hit.defaultBranch;
    }
  }
  try {
    const raw = ghJson<{ default_branch?: unknown }>(key.host, [
      `repos/${key.owner}/${key.repo}`,
    ]);
    const branch = raw?.default_branch;
    if (typeof branch !== "string" || branch === "") throw new Error("no default_branch");
    const entry = { defaultBranch: branch, fetchedAt: now };
    defaultBranchMemo.set(mk, entry);
    try {
      const file = repoGithubCachePath(key, root);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ defaultBranch: branch, fetchedAt: new Date(now).toISOString() }, null, 2) +
          "\n",
        "utf8",
      );
    } catch {
      // An unwritable cache only costs a re-read next time.
    }
    return branch;
  } catch {
    // Remember the failure briefly so a broken `gh` isn't hammered, and keep
    // serving the last known (if stale) value meanwhile.
    const stale = hit?.defaultBranch ?? null;
    defaultBranchMemo.set(mk, {
      defaultBranch: stale,
      fetchedAt: hit?.fetchedAt ?? 0,
      failedAt: now,
    });
    return stale;
  }
}

/* ---------------------------------------------------- viewer login & teams */

/** A failed login/teams lookup is not retried (in this process) for this long. */
const VIEWER_FAILURE_TTL_MS = 5 * 60_000;
/** Team membership is re-read this often (memory only; it does change). */
export const VIEWER_TEAMS_TTL_MS = 6 * 60 * 60_000;

interface LoginEntry {
  login: string | null;
  failedAt?: number;
}

const loginMemo = new Map<string, LoginEntry>();
const loginInflight = new Map<string, Promise<string | null>>();
const viewerKey = (host: string, root: string) => `${root}|${host}`;

interface TeamsEntry {
  /** `{ slug, org }` for every team the user is in on this host. */
  teams: { slug: string; org: string }[];
  fetchedAt: number;
}

const teamsMemo = new Map<string, TeamsEntry>();
const teamsInflight = new Map<string, Promise<TeamsEntry>>();

/** Tests: forget the in-memory login and team caches. */
export function clearViewerCache(): void {
  loginMemo.clear();
  loginInflight.clear();
  teamsMemo.clear();
  teamsInflight.clear();
}

function readLoginFile(host: string, root: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(githubUserCachePath(root), "utf8")) as Record<
      string,
      { login?: unknown } | undefined
    >;
    const login = raw?.[host]?.login;
    return typeof login === "string" && login !== "" ? login : null;
  } catch {
    return null;
  }
}

function writeLoginFile(host: string, root: string, login: string, now: number): void {
  try {
    const file = githubUserCachePath(root);
    let data: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      // absent or unreadable: start over
    }
    data[host] = { login, fetchedAt: new Date(now).toISOString() };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
  } catch {
    // An unwritable cache only costs a re-read next process.
  }
}

/** The cached answer, or `undefined` when `gh` has to be asked. */
function cachedLogin(host: string, root: string, now: number): string | null | undefined {
  const mk = viewerKey(host, root);
  const hit = loginMemo.get(mk);
  if (hit?.login) return hit.login;
  if (hit?.failedAt !== undefined && now - hit.failedAt < VIEWER_FAILURE_TTL_MS) return null;
  const file = readLoginFile(host, root);
  if (file) {
    loginMemo.set(mk, { login: file });
    return file;
  }
  return undefined;
}

function settleLogin(host: string, root: string, raw: string | Error, now: number): string | null {
  let login = "";
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as { login?: unknown };
      if (typeof parsed?.login === "string") login = parsed.login.trim();
    } catch {
      // not JSON: no login
    }
  }
  if (login === "") {
    loginMemo.set(viewerKey(host, root), { login: null, failedAt: now });
    return null;
  }
  loginMemo.set(viewerKey(host, root), { login });
  writeLoginFile(host, root, login, now);
  return login;
}

/** Plain `gh api user` (the JSON's `.login` is read here, not with `-q`). */
const loginArgs = (host: string) => ["api", ...hostArgs(host), "user"];

/**
 * The authenticated `gh` user's login on `host` (`gh api user` → `.login`),
 * cached for the process and in `github-user.json`: it never changes in
 * practice. `null` when it cannot be read; never throws.
 */
export function viewerLogin(host: string, root = stateRoot(), now = Date.now()): string | null {
  const hit = cachedLogin(host, root, now);
  if (hit !== undefined) return hit;
  let raw: string | Error;
  try {
    raw = gh(loginArgs(host));
  } catch (err) {
    raw = err as Error;
  }
  return settleLogin(host, root, raw, now);
}

/**
 * `viewerLogin` from the caches alone — never runs `gh`, so it is safe on a
 * hot path. `null` until something else (adding a PR, the review-request
 * refresh) has looked the login up once; after that it is on disk for good.
 */
export function cachedViewerLogin(host: string, root = stateRoot(), now = Date.now()): string | null {
  return cachedLogin(host, root, now) ?? null;
}

/** `viewerLogin` without blocking the event loop; concurrent callers share one `gh`. */
export function viewerLoginAsync(
  host: string,
  root = stateRoot(),
  now = Date.now(),
): Promise<string | null> {
  const hit = cachedLogin(host, root, now);
  if (hit !== undefined) return Promise.resolve(hit);
  const mk = viewerKey(host, root);
  const pending = loginInflight.get(mk);
  if (pending) return pending;
  const p = ghAsync(loginArgs(host))
    .then(
      (out) => settleLogin(host, root, out, now),
      (err: Error) => settleLogin(host, root, err, now),
    )
    .finally(() => loginInflight.delete(mk));
  loginInflight.set(mk, p);
  return p;
}

const teamsArgs = (host: string) => [
  "api",
  ...hostArgs(host),
  "--paginate",
  "user/teams?per_page=100",
  "--jq",
  ".[] | {slug: .slug, org: .organization.login}",
];

/** JSON-lines `{slug, org}` → entries; unparseable lines are skipped. */
function parseTeams(out: string): { slug: string; org: string }[] {
  const teams: { slug: string; org: string }[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const t = JSON.parse(line) as { slug?: unknown; org?: unknown };
      if (typeof t.slug === "string" && typeof t.org === "string") {
        teams.push({ slug: t.slug, org: t.org });
      }
    } catch {
      // skip
    }
  }
  return teams;
}

const teamsFor = (entry: TeamsEntry, org: string) =>
  entry.teams.filter((t) => t.org.toLowerCase() === org.toLowerCase()).map((t) => t.slug);

function freshTeams(host: string, root: string, now: number): TeamsEntry | undefined {
  const hit = teamsMemo.get(viewerKey(host, root));
  if (!hit) return undefined;
  // An empty answer (usually: the token lacks `read:org`) is retried sooner.
  const ttl = hit.teams.length > 0 ? VIEWER_TEAMS_TTL_MS : VIEWER_FAILURE_TTL_MS * 12;
  return now - hit.fetchedAt < ttl ? hit : undefined;
}

/**
 * Slugs of the user's teams in `org` (`gh api user/teams`), cached in memory.
 * A failure — typically a token without `read:org` — or an empty answer means
 * "no teams": team requests are then simply not recognised as the user's.
 * Never throws.
 */
export function viewerTeams(
  host: string,
  org: string,
  root = stateRoot(),
  now = Date.now(),
): string[] {
  const hit = freshTeams(host, root, now);
  if (hit) return teamsFor(hit, org);
  let teams: { slug: string; org: string }[] = [];
  try {
    teams = parseTeams(gh(teamsArgs(host)));
  } catch {
    // no scope / no network: no teams
  }
  const entry = { teams, fetchedAt: now };
  teamsMemo.set(viewerKey(host, root), entry);
  return teamsFor(entry, org);
}

/** `viewerTeams` without blocking the event loop. */
export async function viewerTeamsAsync(
  host: string,
  org: string,
  root = stateRoot(),
  now = Date.now(),
): Promise<string[]> {
  const hit = freshTeams(host, root, now);
  if (hit) return teamsFor(hit, org);
  const mk = viewerKey(host, root);
  let pending = teamsInflight.get(mk);
  if (!pending) {
    pending = ghAsync(teamsArgs(host))
      .then(parseTeams, () => [] as { slug: string; org: string }[])
      .then((teams) => {
        const entry = { teams, fetchedAt: now };
        teamsMemo.set(mk, entry);
        return entry;
      })
      .finally(() => teamsInflight.delete(mk));
    teamsInflight.set(mk, pending);
  }
  return teamsFor(await pending, org);
}

/* --------------------------------------------------------- review request */

/** The subset of an issue-timeline event `foldReviewRequest` reads. */
export interface TimelineEvent {
  event?: string | null;
  created_at?: string | null;
  submitted_at?: string | null;
  state?: string | null;
  user?: { login?: string | null } | null;
  requested_reviewer?: { login?: string | null } | null;
  requested_team?: { slug?: string | null } | null;
  review_requester?: { login?: string | null } | null;
}

const eq = (a: string | null | undefined, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * Fold a PR's issue timeline into the user's pending review request, or
 * `null`. Each target (the user directly, or one of `teams`) is tracked on its
 * own: a `review_requested` for it opens a request, a `review_request_removed`
 * for it closes that one, and a submitted `reviewed` by the user closes all of
 * them — so a re-request after a review opens a fresh one ("waiting on me
 * since"). Of the requests left open, the latest wins. Other people's events
 * are ignored, and the input need not be in order.
 */
export function foldReviewRequest(
  events: TimelineEvent[],
  login: string,
  teams: string[] = [],
): ReviewRequest | null {
  const targetOf = (e: TimelineEvent): string | null => {
    if (eq(e.requested_reviewer?.login, login)) return "you";
    const slug = e.requested_team?.slug;
    if (typeof slug === "string" && teams.some((t) => eq(slug, t))) return `team:${slug}`;
    return null;
  };

  const timed = events
    .map((e, i) => {
      const stamp = e.event === "reviewed" ? e.submitted_at ?? e.created_at : e.created_at;
      return { e, i, stamp: stamp ?? "", t: Date.parse(stamp ?? "") };
    })
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t || a.i - b.i);

  const open = new Map<string, ReviewRequest & { t: number }>();
  for (const { e, stamp, t } of timed) {
    if (e.event === "review_requested") {
      const target = targetOf(e);
      if (target) open.set(target, { at: stamp, by: e.review_requester?.login ?? "", via: target, t });
    } else if (e.event === "review_request_removed") {
      const target = targetOf(e);
      if (target) open.delete(target);
    } else if (e.event === "reviewed") {
      // A pending (unsubmitted) review has not answered anything yet.
      if (eq(e.user?.login, login) && !eq(e.state, "pending")) open.clear();
    }
  }

  let latest: (ReviewRequest & { t: number }) | null = null;
  for (const r of open.values()) if (!latest || r.t > latest.t) latest = r;
  return latest ? { at: latest.at, by: latest.by, via: latest.via } : null;
}

/** Only the three event kinds that matter, trimmed to the fields read above. */
const TIMELINE_JQ =
  '.[] | select(.event == "review_requested" or .event == "review_request_removed" or .event == "reviewed")' +
  " | {event, created_at, submitted_at, state," +
  " user: {login: .user.login}," +
  " requested_reviewer: {login: .requested_reviewer.login}," +
  " requested_team: {slug: .requested_team.slug}," +
  " review_requester: {login: .review_requester.login}}";

const timelineArgs = (key: PrKey) => [
  "api",
  ...hostArgs(key.host),
  "--paginate",
  `repos/${key.owner}/${key.repo}/issues/${key.number}/timeline?per_page=100`,
  "--jq",
  TIMELINE_JQ,
];

/** `--jq` prints one compact JSON object per line, across every page. */
function parseTimeline(out: string): TimelineEvent[] {
  return out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as TimelineEvent);
}

/**
 * The user's pending review request on `key` (see `foldReviewRequest`), from
 * one paginated timeline fetch. `undefined` when the fetch failed, so callers
 * keep whatever they knew before.
 */
export function fetchReviewRequest(
  key: PrKey,
  login: string,
  teams: string[] = [],
): ReviewRequest | null | undefined {
  try {
    return foldReviewRequest(parseTimeline(gh(timelineArgs(key))), login, teams);
  } catch {
    return undefined;
  }
}

/** `fetchReviewRequest` without blocking the event loop. */
export async function fetchReviewRequestAsync(
  key: PrKey,
  login: string,
  teams: string[] = [],
): Promise<ReviewRequest | null | undefined> {
  try {
    return foldReviewRequest(parseTimeline(await ghAsync(timelineArgs(key))), login, teams);
  } catch {
    return undefined;
  }
}

/**
 * Login + teams + timeline in one: the pending request for whoever `gh` is
 * authenticated as. `undefined` when any of it could not be determined.
 */
export function resolveReviewRequest(
  key: PrKey,
  root = stateRoot(),
): ReviewRequest | null | undefined {
  const login = viewerLogin(key.host, root);
  if (!login) return undefined;
  return fetchReviewRequest(key, login, viewerTeams(key.host, key.owner, root));
}

/** `resolveReviewRequest` without blocking the event loop. */
export async function resolveReviewRequestAsync(
  key: PrKey,
  root = stateRoot(),
): Promise<ReviewRequest | null | undefined> {
  const login = await viewerLoginAsync(key.host, root);
  if (!login) return undefined;
  const teams = await viewerTeamsAsync(key.host, key.owner, root);
  return fetchReviewRequestAsync(key, login, teams);
}

/* ------------------------------------------------------ PR by head branch */

/**
 * The open PR whose head branch is `head` (`gh pr list --head`), used to name
 * the PR a stacked PR sits on. `null` when there is none; `undefined` when the
 * lookup itself failed, so the caller can keep what it already knew.
 */
export function findOpenPrByHead(key: RepoKey, head: string): BasePr | null | undefined {
  try {
    const raw = gh([
      "pr",
      "list",
      "--repo",
      repoFlagValue(key),
      "--head",
      head,
      "--state",
      "open",
      "--json",
      "number,title,url",
      "--limit",
      "1",
    ]);
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const first = parsed[0] as { number?: unknown; title?: unknown; url?: unknown } | undefined;
    if (!first) return null;
    if (typeof first.number !== "number" || typeof first.url !== "string") return undefined;
    return {
      number: first.number,
      title: typeof first.title === "string" ? first.title : "",
      url: first.url,
    };
  } catch {
    return undefined;
  }
}

/* -------------------------------------------------- committed repo files */

interface RawContents {
  content?: string;
  encoding?: string;
  type?: string;
}

/* ------------------------------------------------------------ issue comments */

export interface IssueComment {
  id: number;
  body: string;
  htmlUrl: string;
  author?: string;
  createdAt: string;
  updatedAt: string;
}

interface RawIssueComment {
  id: number;
  body?: string;
  html_url: string;
  user?: { login?: string } | null;
  created_at: string;
  updated_at: string;
}

/**
 * A PR's conversation-tab comments (`issues/{n}/comments`, since a PR is an
 * issue as far as this endpoint is concerned) — the channel the analysis
 * sharing feature rides on, distinct from the line/file review comments the
 * rest of this module deals with. `--paginate` so a long-running PR's full
 * comment history is returned in one call.
 */
export function listIssueComments(key: PrKey): IssueComment[] {
  const raw = ghJson<RawIssueComment[]>(key.host, [
    "--paginate",
    `repos/${key.owner}/${key.repo}/issues/${key.number}/comments`,
  ]);
  return raw.map((c) => ({
    id: c.id,
    body: c.body ?? "",
    htmlUrl: c.html_url,
    author: c.user?.login ?? undefined,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));
}

/** `POST repos/{o}/{r}/issues/{n}/comments` — a new conversation-tab comment. */
export function postIssueComment(key: PrKey, body: string): IssueComment {
  const raw = ghJson<RawIssueComment>(
    key.host,
    [
      "--method",
      "POST",
      `repos/${key.owner}/${key.repo}/issues/${key.number}/comments`,
      "--input",
      "-",
    ],
    JSON.stringify({ body }),
  );
  return {
    id: raw.id,
    body: raw.body ?? "",
    htmlUrl: raw.html_url,
    author: raw.user?.login ?? undefined,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/** `PATCH repos/{o}/{r}/issues/comments/{id}` — edits an existing conversation-tab comment. */
export function updateIssueComment(key: PrKey, commentId: number, body: string): IssueComment {
  const raw = ghJson<RawIssueComment>(
    key.host,
    [
      "--method",
      "PATCH",
      `repos/${key.owner}/${key.repo}/issues/comments/${commentId}`,
      "--input",
      "-",
    ],
    JSON.stringify({ body }),
  );
  return {
    id: raw.id,
    body: raw.body ?? "",
    htmlUrl: raw.html_url,
    author: raw.user?.login ?? undefined,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/**
 * Read one file out of the target repo at a given ref, through
 * `gh api repos/{o}/{r}/contents/<path>?ref=<sha>`. Returns `null` when the
 * file does not exist (a 404 is the normal answer for a repo with no
 * `.purview/` directory) or when anything else goes wrong — the caller treats
 * "no committed config" and "could not read it" the same way.
 */
export function fetchRepoFile(
  key: PrKey,
  filePath: string,
  ref?: string,
): string | null {
  const suffix = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  try {
    const raw = JSON.parse(
      gh([
        "api",
        ...hostArgs(key.host),
        `repos/${key.owner}/${key.repo}/contents/${filePath}${suffix}`,
      ]),
    ) as RawContents;
    if (!raw || raw.type === "dir" || typeof raw.content !== "string") return null;
    if (raw.encoding && raw.encoding !== "base64") return raw.content;
    return Buffer.from(raw.content, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/* ------------------------------------------------ generated-file facts */

/**
 * The repo's root `.gitattributes` at `sha` (contents API). `ok: false` when
 * the read failed for any reason other than "there is none", so the caller
 * can tell "no signal" from "no answer" and try again later.
 */
/** A file at `sha` (`.gitattributes` by default); `ok: false` only when the read failed, not when it is absent. */
export function fetchGitattributes(key: PrKey, sha: string, filePath = ".gitattributes"): { text: string | null; ok: boolean } {
  try {
    const raw = JSON.parse(
      gh(["api", ...hostArgs(key.host), `repos/${key.owner}/${key.repo}/contents/${filePath}?ref=${encodeURIComponent(sha)}`]),
    ) as RawContents;
    if (!raw || raw.type === "dir" || typeof raw.content !== "string") return { text: null, ok: true };
    const text = raw.encoding && raw.encoding !== "base64" ? raw.content : Buffer.from(raw.content, "base64").toString("utf8");
    return { text, ok: true };
  } catch (err) {
    return { text: null, ok: /HTTP 404|Not Found/i.test((err as Error).message) };
  }
}

/** Blobs larger than this are never downloaded just to read their first lines. */
export const HEAD_BLOB_MAX_BYTES = 200 * 1024;
const BLOB_SIZE_BATCH = 100;
const BLOB_TEXT_BATCH = 25;

/**
 * The first `lines` lines of each path at `sha`, through batched GraphQL
 * `object(expression: "<sha>:<path>")` lookups — one query for sizes, then
 * text only for small, non-binary blobs. Never one call per file. A path
 * missing from the result was absent, binary or too big; `ok: false` when a
 * query failed.
 */
export function fetchFileHeads(
  key: PrKey,
  sha: string,
  paths: string[],
  lines: number,
): { heads: Map<string, string[]>; ok: boolean } {
  const heads = new Map<string, string[]>();
  let ok = true;
  const query = (batch: string[], fields: string) =>
    "query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){" +
    batch
      .map((p, i) => `f${i}:object(expression:${JSON.stringify(`${sha}:${p}`)}){... on Blob{${fields}}}`)
      .join(" ") +
    "}}";
  const run = (batch: string[], fields: string): Record<string, { byteSize?: number; isBinary?: boolean; text?: string | null } | null> => {
    const res = JSON.parse(
      gh([
        "api",
        "graphql",
        ...hostArgs(key.host),
        "-f",
        `query=${query(batch, fields)}`,
        "-F",
        `owner=${key.owner}`,
        "-F",
        `repo=${key.repo}`,
      ]),
    ) as { data?: { repository?: Record<string, never> } };
    return res.data?.repository ?? {};
  };
  const small: string[] = [];
  for (let i = 0; i < paths.length; i += BLOB_SIZE_BATCH) {
    const batch = paths.slice(i, i + BLOB_SIZE_BATCH);
    try {
      const repo = run(batch, "byteSize isBinary");
      batch.forEach((p, j) => {
        const blob = repo[`f${j}`];
        if (blob && !blob.isBinary && (blob.byteSize ?? Infinity) <= HEAD_BLOB_MAX_BYTES) small.push(p);
      });
    } catch {
      ok = false;
    }
  }
  for (let i = 0; i < small.length; i += BLOB_TEXT_BATCH) {
    const batch = small.slice(i, i + BLOB_TEXT_BATCH);
    try {
      const repo = run(batch, "text");
      batch.forEach((p, j) => {
        const text = repo[`f${j}`]?.text;
        if (typeof text === "string") heads.set(p, text.split("\n").slice(0, lines));
      });
    } catch {
      ok = false;
    }
  }
  return { heads, ok };
}

// Non-blocking counterparts for server request paths; synchronous exports remain for the CLI.
async function ghJsonAsync<T>(host: string, args: string[], input?: string): Promise<T> {
  return JSON.parse(await ghAsync(["api", ...hostArgs(host), ...args], input)) as T;
}

export async function fetchPullRequestAsync(key: PrKey): Promise<PullRequestInfo> {
  const raw = await ghJsonAsync<RawPull>(key.host, [
    `repos/${key.owner}/${key.repo}/pulls/${key.number}`,
  ]);
  return {
    nodeId: raw.node_id,
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    state: raw.state,
    draft: !!raw.draft,
    merged: !!(raw.merged || raw.merged_at),
    prState: collapsePrState(raw),
    author: raw.user?.login ?? undefined,
    authorAvatarUrl: raw.user?.avatar_url ?? undefined,
    body: normalizeBody(raw.body),
    baseRef: raw.base.ref,
    headRef: raw.head.ref,
    baseSha: raw.base.sha,
    headSha: raw.head.sha,
  };
}

export async function fetchReviewStatusAsync(key: PrKey): Promise<{
  reviewDecision: ReviewDecision | null;
  ci?: Ci;
  reviewers?: Reviewer[];
}> {
  try {
    const res = JSON.parse(
      await ghAsync([
        "api",
        "graphql",
        ...hostArgs(key.host),
        "-f",
        `query=${REVIEW_DECISION_QUERY}`,
        "-F",
        `owner=${key.owner}`,
        "-F",
        `repo=${key.repo}`,
        "-F",
        `number=${key.number}`,
      ]),
    ) as {
      data?: { repository?: { pullRequest?: RawPrStatus } };
    };
    const raw = res.data?.repository?.pullRequest;
    return {
      reviewDecision: normalizeDecision(raw?.reviewDecision),
      ci: ciFromPr(raw),
      reviewers: reviewersFromPr(raw),
    };
  } catch {
    return { reviewDecision: null };
  }
}

export async function fetchDefaultBranchAsync(
  key: RepoKey,
  root = stateRoot(),
  now: number = Date.now(),
): Promise<string | null> {
  const mk = memoKey(key, root);
  const hit = defaultBranchMemo.get(mk) ?? readDefaultBranchFile(key, root);
  if (hit) {
    defaultBranchMemo.set(mk, hit);
    if (hit.defaultBranch && now - hit.fetchedAt < DEFAULT_BRANCH_TTL_MS) return hit.defaultBranch;
    if (hit.failedAt !== undefined && now - hit.failedAt < DEFAULT_BRANCH_FAILURE_TTL_MS) {
      return hit.defaultBranch;
    }
  }
  try {
    const raw = await ghJsonAsync<{ default_branch?: unknown }>(key.host, [
      `repos/${key.owner}/${key.repo}`,
    ]);
    const branch = raw?.default_branch;
    if (typeof branch !== "string" || branch === "") throw new Error("no default_branch");
    const entry = { defaultBranch: branch, fetchedAt: now };
    defaultBranchMemo.set(mk, entry);
    try {
      const file = repoGithubCachePath(key, root);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ defaultBranch: branch, fetchedAt: new Date(now).toISOString() }, null, 2) +
          "\n",
        "utf8",
      );
    } catch {
      // An unwritable cache only costs a re-read next time.
    }
    return branch;
  } catch {
    // Remember the failure briefly so a broken `gh` isn't hammered, and keep
    // serving the last known (if stale) value meanwhile.
    const stale = hit?.defaultBranch ?? null;
    defaultBranchMemo.set(mk, {
      defaultBranch: stale,
      fetchedAt: hit?.fetchedAt ?? 0,
      failedAt: now,
    });
    return stale;
  }
}

export async function findOpenPrByHeadAsync(key: RepoKey, head: string): Promise<BasePr | null | undefined> {
  try {
    const raw = await ghAsync([
      "pr",
      "list",
      "--repo",
      repoFlagValue(key),
      "--head",
      head,
      "--state",
      "open",
      "--json",
      "number,title,url",
      "--limit",
      "1",
    ]);
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const first = parsed[0] as { number?: unknown; title?: unknown; url?: unknown } | undefined;
    if (!first) return null;
    if (typeof first.number !== "number" || typeof first.url !== "string") return undefined;
    return {
      number: first.number,
      title: typeof first.title === "string" ? first.title : "",
      url: first.url,
    };
  } catch {
    return undefined;
  }
}

// Non-blocking counterparts used by server request paths.
export async function fetchPullDiffAsync(key: PrKey, baseSha: string, headSha: string): Promise<string> {
  return await ghAsync(pullDiffArgs(key, baseSha, headSha));
}

export async function fetchMergeBaseAsync(
  key: PrKey,
  baseSha: string,
  headSha: string,
): Promise<string> {
  const raw = await ghJsonAsync<{ merge_base_commit: { sha: string } }>(key.host, [
    `repos/${key.owner}/${key.repo}/compare/${baseSha}...${headSha}`,
  ]);
  return raw.merge_base_commit?.sha ?? baseSha;
}

export async function fetchRemoteViewedStateAsync(key: PrKey): Promise<RemoteViewedState> {
  const files: Record<string, string> = {};
  let cursor: string | null = null;
  let pullRequestId = "";
  for (;;) {
    const args = [
      "api",
      "graphql",
      ...hostArgs(key.host),
      "-f",
      `query=${VIEWED_STATE_QUERY}`,
      "-F",
      `owner=${key.owner}`,
      "-F",
      `repo=${key.repo}`,
      "-F",
      `number=${key.number}`,
    ];
    if (cursor) args.push("-F", `cursor=${cursor}`);
    const res = JSON.parse(await ghAsync(args)) as {
      data: {
        repository: {
          pullRequest: {
            id: string;
            files: {
              pageInfo: { hasNextPage: boolean; endCursor: string };
              nodes: { path: string; viewerViewedState: string }[];
            };
          };
        };
      };
    };
    const pr = res.data.repository.pullRequest;
    pullRequestId = pr.id;
    for (const n of pr.files.nodes) files[n.path] = n.viewerViewedState;
    if (!pr.files.pageInfo.hasNextPage) break;
    cursor = pr.files.pageInfo.endCursor;
  }
  return { pullRequestId, files };
}

export async function setFileViewedOnGithubAsync(
  key: PrKey,
  pullRequestId: string,
  file: string,
  viewed: boolean,
): Promise<void> {
  await ghAsync([
    "api",
    "graphql",
    ...hostArgs(key.host),
    "-f",
    `query=${viewed ? MARK_VIEWED : UNMARK_VIEWED}`,
    "-F",
    `pullRequestId=${pullRequestId}`,
    "-F",
    `path=${file}`,
  ]);
}

export async function fetchReviewDecisionAsync(key: PrKey): Promise<ReviewDecision | null> {
  return (await fetchReviewStatusAsync(key)).reviewDecision;
}

export async function fetchRepoFileAsync(
  key: PrKey,
  filePath: string,
  ref?: string,
): Promise<string | null> {
  const suffix = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  try {
    const raw = JSON.parse(
      await ghAsync([
        "api",
        ...hostArgs(key.host),
        `repos/${key.owner}/${key.repo}/contents/${filePath}${suffix}`,
      ]),
    ) as RawContents;
    if (!raw || raw.type === "dir" || typeof raw.content !== "string") return null;
    if (raw.encoding && raw.encoding !== "base64") return raw.content;
    return Buffer.from(raw.content, "base64").toString("utf8");
  } catch {
    return null;
  }
}

export async function fetchGitattributesAsync(key: PrKey, sha: string, filePath = ".gitattributes"): Promise<{ text: string | null; ok: boolean }> {
  try {
    const raw = JSON.parse(
      await ghAsync(["api", ...hostArgs(key.host), `repos/${key.owner}/${key.repo}/contents/${filePath}?ref=${encodeURIComponent(sha)}`]),
    ) as RawContents;
    if (!raw || raw.type === "dir" || typeof raw.content !== "string") return { text: null, ok: true };
    const text = raw.encoding && raw.encoding !== "base64" ? raw.content : Buffer.from(raw.content, "base64").toString("utf8");
    return { text, ok: true };
  } catch (err) {
    return { text: null, ok: /HTTP 404|Not Found/i.test((err as Error).message) };
  }
}

export async function fetchFileHeadsAsync(
  key: PrKey,
  sha: string,
  paths: string[],
  lines: number,
): Promise<{ heads: Map<string, string[]>; ok: boolean }> {
  const heads = new Map<string, string[]>();
  let ok = true;
  const query = (batch: string[], fields: string) =>
    "query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){" +
    batch
      .map((p, i) => `f${i}:object(expression:${JSON.stringify(`${sha}:${p}`)}){... on Blob{${fields}}}`)
      .join(" ") +
    "}}";
  const run = async (batch: string[], fields: string): Promise<Record<string, { byteSize?: number; isBinary?: boolean; text?: string | null } | null>> => {
    const res = JSON.parse(
      await ghAsync([
        "api",
        "graphql",
        ...hostArgs(key.host),
        "-f",
        `query=${query(batch, fields)}`,
        "-F",
        `owner=${key.owner}`,
        "-F",
        `repo=${key.repo}`,
      ]),
    ) as { data?: { repository?: Record<string, never> } };
    return res.data?.repository ?? {};
  };
  const small: string[] = [];
  for (let i = 0; i < paths.length; i += BLOB_SIZE_BATCH) {
    const batch = paths.slice(i, i + BLOB_SIZE_BATCH);
    try {
      const repo = await run(batch, "byteSize isBinary");
      batch.forEach((p, j) => {
        const blob = repo[`f${j}`];
        if (blob && !blob.isBinary && (blob.byteSize ?? Infinity) <= HEAD_BLOB_MAX_BYTES) small.push(p);
      });
    } catch {
      ok = false;
    }
  }
  for (let i = 0; i < small.length; i += BLOB_TEXT_BATCH) {
    const batch = small.slice(i, i + BLOB_TEXT_BATCH);
    try {
      const repo = await run(batch, "text");
      batch.forEach((p, j) => {
        const text = repo[`f${j}`]?.text;
        if (typeof text === "string") heads.set(p, text.split("\n").slice(0, lines));
      });
    } catch {
      ok = false;
    }
  }
  return { heads, ok };
}

export async function searchReviewRequestedPrsAsync(
  key: RepoKey,
  sinceIso: string,
): Promise<ReviewRequestedPr[]> {
  const day = sinceIso.slice(0, 10);
  const raw = await ghAsync([
    "pr",
    "list",
    "-R",
    repoFlagValue(key),
    "--search",
    `review-requested:@me updated:>=${day}`,
    "--state",
    "open",
    "--json",
    "number,title,updatedAt,author",
    "--limit",
    "100",
  ]);
  const parsed = JSON.parse(raw) as RawSearchPull[];
  return parsed.map(searchPull);
}

export async function listIssueCommentsAsync(key: PrKey): Promise<IssueComment[]> {
  const raw = await ghJsonAsync<RawIssueComment[]>(key.host, [
    "--paginate",
    `repos/${key.owner}/${key.repo}/issues/${key.number}/comments`,
  ]);
  return raw.map((c) => ({
    id: c.id,
    body: c.body ?? "",
    htmlUrl: c.html_url,
    author: c.user?.login ?? undefined,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  }));
}

export async function postIssueCommentAsync(key: PrKey, body: string): Promise<IssueComment> {
  const raw = await ghJsonAsync<RawIssueComment>(
    key.host,
    [
      "--method",
      "POST",
      `repos/${key.owner}/${key.repo}/issues/${key.number}/comments`,
      "--input",
      "-",
    ],
    JSON.stringify({ body }),
  );
  return {
    id: raw.id,
    body: raw.body ?? "",
    htmlUrl: raw.html_url,
    author: raw.user?.login ?? undefined,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

export async function updateIssueCommentAsync(key: PrKey, commentId: number, body: string): Promise<IssueComment> {
  const raw = await ghJsonAsync<RawIssueComment>(
    key.host,
    [
      "--method",
      "PATCH",
      `repos/${key.owner}/${key.repo}/issues/comments/${commentId}`,
      "--input",
      "-",
    ],
    JSON.stringify({ body }),
  );
  return {
    id: raw.id,
    body: raw.body ?? "",
    htmlUrl: raw.html_url,
    author: raw.user?.login ?? undefined,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

/* ------------------------------------------------------ review requests */

/** Someone who can be asked to review: a user, or a team by its slug. */
export interface ReviewerCandidate {
  login: string;
  kind: "user" | "team";
  avatarUrl: string | null;
  /** a user's display name, a team's name */
  name?: string;
  /** GitHub suggests them for this PR (they touched these files) */
  suggested?: boolean;
}

/**
 * Ask (or, with `remove`, stop asking) users and teams to review. GitHub
 * treats asking someone who already reviewed as a re-request.
 */
export async function setReviewRequestsAsync(
  key: PrKey,
  who: { users: string[]; teams: string[] },
  remove = false,
): Promise<void> {
  await ghAsync(
    [
      "api",
      ...hostArgs(key.host),
      "--method",
      remove ? "DELETE" : "POST",
      `repos/${key.owner}/${key.repo}/pulls/${key.number}/requested_reviewers`,
      "--input",
      "-",
    ],
    JSON.stringify({ reviewers: who.users, team_reviewers: who.teams }),
  );
}

const CANDIDATES_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $q: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { suggestedReviewers { reviewer { login name avatarUrl } } }
    assignableUsers(first: 20, query: $q) { nodes { login name avatarUrl } }
  }
}`;

const TEAMS_QUERY = `query($owner: String!, $q: String) {
  organization(login: $owner) { teams(first: 10, query: $q) { nodes { slug name avatarUrl } } }
}`;

type RawUser = { login?: string; name?: string | null; avatarUrl?: string | null } | null;

/**
 * Pure: GitHub's suggestions first, then the users matching the search, then
 * teams, each once. Logins in `exclude` (the author, whoever is already on
 * the PR) are left out.
 */
export function reviewerCandidates(
  raw: {
    suggested?: ({ reviewer?: RawUser } | null)[] | null;
    users?: RawUser[] | null;
    teams?: ({ slug?: string; name?: string | null; avatarUrl?: string | null } | null)[] | null;
  },
  exclude: readonly string[] = [],
): ReviewerCandidate[] {
  const out: ReviewerCandidate[] = [];
  const seen = new Set(exclude.map((l) => l.toLowerCase()));
  const push = (c: ReviewerCandidate) => {
    const k = `${c.kind}:${c.login.toLowerCase()}`;
    if (!c.login || seen.has(c.login.toLowerCase()) || seen.has(k)) return;
    seen.add(k);
    if (c.kind === "user") seen.add(c.login.toLowerCase());
    out.push(c);
  };
  const user = (u: RawUser, suggested?: boolean) => {
    if (!u?.login) return;
    push({
      login: u.login,
      kind: "user",
      avatarUrl: u.avatarUrl ?? null,
      ...(u.name ? { name: u.name } : {}),
      ...(suggested ? { suggested: true } : {}),
    });
  };
  for (const s of raw.suggested ?? []) user(s?.reviewer ?? null, true);
  for (const u of raw.users ?? []) user(u);
  for (const t of raw.teams ?? []) {
    if (!t?.slug) continue;
    push({ login: t.slug, kind: "team", avatarUrl: t.avatarUrl ?? null, ...(t.name ? { name: t.name } : {}) });
  }
  return out;
}

/**
 * Who could review this PR, for the request picker: GitHub's suggestions, the
 * repo's assignable users matching `query`, and the org's teams matching it.
 * Teams are best-effort (a user-owned repo has none, a token may not read
 * them); the rest throws on failure.
 */
export async function fetchReviewerCandidatesAsync(
  key: PrKey,
  query: string,
  exclude: readonly string[] = [],
): Promise<ReviewerCandidate[]> {
  const q = query.trim();
  const res = JSON.parse(
    await ghAsync([
      "api",
      "graphql",
      ...hostArgs(key.host),
      "-f",
      `query=${CANDIDATES_QUERY}`,
      "-F",
      `owner=${key.owner}`,
      "-F",
      `repo=${key.repo}`,
      "-F",
      `number=${key.number}`,
      "-f",
      `q=${q}`,
    ]),
  ) as {
    data?: { repository?: {
      pullRequest?: { suggestedReviewers?: ({ reviewer?: RawUser } | null)[] | null } | null;
      assignableUsers?: { nodes?: RawUser[] | null } | null;
    } | null };
  };
  let teams: ({ slug?: string; name?: string | null; avatarUrl?: string | null } | null)[] = [];
  try {
    const t = JSON.parse(
      await ghAsync([
        "api",
        "graphql",
        ...hostArgs(key.host),
        "-f",
        `query=${TEAMS_QUERY}`,
        "-F",
        `owner=${key.owner}`,
        "-f",
        `q=${q}`,
      ]),
    ) as { data?: { organization?: { teams?: { nodes?: typeof teams } | null } | null } };
    teams = t.data?.organization?.teams?.nodes ?? [];
  } catch {
    /* no org, or no read:org: users only */
  }
  const repo = res.data?.repository;
  // The suggestions are for the PR, not the search: only with nothing typed,
  // or the ones that match what was.
  const needle = q.toLowerCase();
  const suggested = (repo?.pullRequest?.suggestedReviewers ?? []).filter(
    (s) => !needle || `${s?.reviewer?.login ?? ""} ${s?.reviewer?.name ?? ""}`.toLowerCase().includes(needle),
  );
  return reviewerCandidates({ suggested, users: repo?.assignableUsers?.nodes, teams }, exclude);
}
