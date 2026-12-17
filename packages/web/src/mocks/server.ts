import { hydrateFiles } from "../lib/hunkBodies";
import { stackOf } from "../lib/prList";
import { ApiError, CONFIRM_REQUIRED_PUBLIC_EDIT } from "../api/errors";
import { noteGithubOffline } from "../lib/offline";
import { isFileComment, isGeneratedUnit, isRemovedUnit } from "../api/types";
import { skippedHunkIds, unowedHunkIds } from "../lib/diffModel";
import type {
  AgentSelection,
  BlameResponse,
  Reviewer,
  ReviewerCandidate,
  AgentsInfo,
  Attachment,
  ChatAgentSelection,
  ConfigSource,
  ResolvedAgent,
  AnalysisImportReport,
  AnalysisJob,
  AnalysisPending,
  ChatMessage,
  ChatRef,
  ChatState,
  DiscardPendingResult,
  AddCommentInput,
  DeletedComment,
  ArchivedComment,
  ArchiveCommentsResult,
  DraftComment,
  EditCommentResult,
  ImportFromPrResult,
  ImportCandidate,
  ImportCandidatesResult,
  ImportReviewsRequest,
  ImportReviewsResult,
  ImportSource,
  MigrationReport,
  PrDetail,
  PrListEntry,
  ChatHandoff,
  StopChatResult,
  ChatAgentResult,
  GlobalConfig,
  GlobalConfigPatch,
  LanAccess,
  ReanchorResult,
  RepoConfig,
  RepoConfigPatch,
  SetGeneratedResult,
  RemoteThread,
  ResolveThreadResult,
  ReactionContent,
  ReactResult,
  ThreadsResponse,
  RepoRemovalSummary,
  PrRemovalResult,
  ArchivedCleanupResult,
  RepoSummary,
  RewindChatResult,
  ReviewEvent,
  ReviewStatus,
  ReviewUnit,
  RevisionLineChanges,
  ShareAnalysisResult,
  SharedAnalysisProbe,
  Staleness,
  StalenessReason,
  SubmitReviewResult,
  SubmitStep,
  SyncResult,
  ChangelogEntry,
  VersionInfo,
  SkillManifest,
  SkillTarget,
  SkillTargets,
  CommentAudience,
  PublishCommentResult,
  DiffSize,
  AmpStatus,
} from "../api/types";
import {
  mockConversation,
  mockDetail,
  mockDrafts,
  mockList,
  mockRepoConfigs,
  mockRepos,
  mockReviews,
  mockThreads,
} from "./fixture";
import { buildGeneratedUnit } from "./generated";
import { loginListed } from "../lib/threads";
import { isForAgent } from "../lib/comments";
import { diffTotals } from "../lib/prList";

/** The server's list size: the totals, and the generated files' share of them. */
function mockDiffSize(files: PrDetail["files"]["files"]): DiffSize {
  const generated = files.filter((f) => f.generated);
  return { ...diffTotals(files), ...(generated.length ? { generated: diffTotals(generated) } : {}) };
}

/** In-memory mutable copy so the UI behaves like a real backend under VITE_MOCK=1. */
const detail: PrDetail = structuredClone(mockDetail);
// reviewer.mockUnread "1" starts the fixture PR with nothing read.
try {
  if (localStorage.getItem("reviewer.mockUnread") === "1") {
    for (const hunk of Object.values(detail.state.hunks)) hunk.viewed = false;
  }
  // reviewer.mockNoBehavior "1": the analysis found no behavior changes (a refactor).
  if (localStorage.getItem("reviewer.mockNoBehavior") === "1") detail.state.behaviorChanges = [];
  // reviewer.mockArchitecture "empty": the PR follows its documented architecture.
  if (localStorage.getItem("reviewer.mockArchitecture") === "empty" && detail.state.architecture) {
    detail.state.architecture = { ...detail.state.architecture, deviations: [], decisions: [] };
  }
  // reviewer.mockFindings "none": no unit found anything; "unplaced": the
  // reconciliation also has an untested warning whose only place is outside
  // the diff.
  const findings = localStorage.getItem("reviewer.mockFindings");
  if (findings === "none") for (const u of detail.state.units) u.findings = [];
  if (findings === "unplaced") {
    const reconcile = detail.state.units.find((u) => u.id === "ledger-reconciliation");
    reconcile?.findings?.push({ severity: "warning", kind: "untested", text: "No test covers the paged read.", evidence: ["test/billing/reconcile.test.ts"] });
  }
  // reviewer.mockBareFiles "1": two pure renames (files with no hunks), one
  // held by the wiring unit's `files`, one in no unit.
  if (localStorage.getItem("reviewer.mockBareFiles") === "1") {
    detail.files.files.push(
      { path: "src/billing/retryPolicy.ts", oldPath: "src/billing/retry.ts", status: "renamed", additions: 0, deletions: 0, hunks: [] },
      { path: "src/billing/legacy/gateway.ts", oldPath: "src/billing/gateway.ts", status: "renamed", additions: 0, deletions: 0, hunks: [] },
    );
    const wiring = detail.state.units.find((u) => u.id === "wiring-and-docs");
    if (wiring) wiring.files = ["src/billing/retryPolicy.ts"];
  }
} catch {
  // No storage: the fixture stays as it is.
}
const list: PrListEntry[] = structuredClone(mockList);
/**
 * Mirrors meta.archivedAt: when each archived PR was archived. The fixture's
 * #468 went 40 days ago; terraform-modules#61 has none (archived before
 * Purview kept the date), so the cleanup leaves it alone.
 */
const archivedAt = new Map<string, string>([
  ["github.com/acme/billing/468", new Date(Date.now() - 40 * 86_400_000).toISOString()],
]);
const drafts: DraftComment[] = structuredClone(mockDrafts);
const pickedUpNote = drafts.find((c) => c.id === "draft-agent-1");
if (pickedUpNote) pickedUpNote.pickedUp = { at: new Date(Date.now() - 5 * 60_000).toISOString(), by: "Claude Code" };
const deletedDrafts: DeletedComment[] = [];
const archivedDrafts: ArchivedComment[] = [];
const threads: RemoteThread[] = structuredClone(mockThreads);
let nextGithubId = 95000;
const aiReviewer = (login: string) => loginListed(login, globalConfig.aiReviewers);

/**
 * Mock GitHub's side of a push: each draft going out gets a comment id, and
 * lands either at the end of the thread it replies to or as a new thread.
 */
function mirrorPushed(d: DraftComment) {
  const githubCommentId = nextGithubId++;
  d.githubCommentId = githubCommentId;
  const comment = {
    id: `PRRC_${githubCommentId}`,
    databaseId: githubCommentId,
    author: { login: "franco", bot: false },
    body: d.body,
    createdAt: new Date().toISOString(),
    url: `${detail.meta.url}#discussion_r${githubCommentId}`,
    reviewState: "PENDING" as const,
    isMine: true,
  };
  const target = d.inReplyTo ? threads.find((t) => t.id === d.inReplyTo) : undefined;
  if (target) {
    target.comments.push(comment);
    d.githubThreadId = target.id;
    return;
  }
  const id = `PRRT_mock_${githubCommentId}`;
  d.githubThreadId = id;
  const fileLevel = isFileComment(d);
  threads.push({
    id,
    path: d.file,
    subjectType: fileLevel ? "file" : "line",
    line: fileLevel ? null : d.line,
    originalLine: fileLevel ? null : d.line,
    startLine: fileLevel ? null : d.startLine ?? null,
    originalStartLine: fileLevel ? null : d.startLine ?? null,
    startSide: fileLevel || d.startLine == null ? null : d.side ?? "RIGHT",
    side: d.side ?? "RIGHT",
    isResolved: false,
    isOutdated: false,
    viewerCanResolve: true,
    viewerCanUnresolve: false,
    viewerCanReply: true,
    comments: [comment],
  });
}
/**
 * Mock attachment store: the blobs live in memory as object URLs. A "push"
 * rewrites each referenced `purview-attachment:` to a made-up GitHub asset
 * URL and remembers it, exactly as the server does.
 */
const attachments: (Attachment & { objectUrl: string })[] = [];
const ATTACHMENT_REF = /!\[([^\]\n]*)\]\(purview-attachment:([0-9a-f-]{36})\)/g;
const mockUuid = () =>
  (globalThis.crypto?.randomUUID?.() ??
    "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => Math.floor(Math.random() * 16).toString(16)));
function githubBody(body: string): string {
  return body.replace(ATTACHMENT_REF, (whole, alt: string, id: string) => {
    const a = attachments.find((x) => x.id === id);
    if (!a) return whole;
    a.githubUrl ??= `https://github.com/user-attachments/assets/mock-${id.slice(0, 8)}`;
    a.uploadedAt ??= new Date().toISOString();
    return a.mime.startsWith("video/") ? a.githubUrl : `![${alt}](${a.githubUrl})`;
  });
}

const repos: RepoSummary[] = structuredClone(mockRepos);
const repoConfigs: Record<string, RepoConfig> = structuredClone(mockRepoConfigs);

const delay = (ms = 120) => new Promise((r) => setTimeout(r, ms));

/** The built-in fallback the server applies when nothing overrides it. */
const DEFAULT_AUTO_ANALYZE = false;

const CLAUDE_MANIFEST = {
  agentName: "Claude",
  models: [
    { id: "sonnet", label: "Sonnet" },
    { id: "opus", label: "Opus" },
    { id: "haiku", label: "Haiku" },
  ],
  efforts: ["low", "medium", "high", "none"],
  defaults: { model: "opus", effort: "medium" },
  capabilities: { resume: true, handoff: true },
};

/** `/api/agents`: Claude Code on Purview's tools by default, and Codex. */
export const MOCK_AGENTS: AgentsInfo = {
  default: "claude-shared",
  harnesses: [
    { id: "claude-shared", name: "Claude Code", ...CLAUDE_MANIFEST },
    {
      id: "codex",
      name: "Codex (experimental)",
      agentName: "Codex",
      models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }],
      efforts: ["low", "medium", "high"],
      defaults: { model: "gpt-6.1-sol", effort: "medium" },
      capabilities: { resume: true, handoff: false },
    },
  ],
};

/** `~/.purview/config.json`, the outermost layer. */
const globalConfig: {
  analysisAgent: AgentSelection | null;
  chatAgent: ChatAgentSelection | null;
  editor: GlobalConfig["editor"];
  editorConfirmed: boolean;
  analysisLanguage: string | null;
  managedCheckouts: boolean;
  aiReviewers: string[];
  extraAuthors: string[];
  updateCheck: boolean;
  ampByDefault: boolean;
  agentGithubDrafts: boolean;
  experiments: NonNullable<GlobalConfig["experiments"]>;
} = {
  analysisAgent: null,
  chatAgent: null,
  editor: null,
  editorConfirmed: false,
  analysisLanguage: "English",
  managedCheckouts: true,
  aiReviewers: [],
  // The fixture's bot-opened PR (billing #502) lands under "Your PRs" through this.
  extraAuthors: ["acme-agent[bot]"],
  updateCheck: true,
  // reviewer.mockAmp=on: your PRs send notes to their Amp thread by default.
  ampByDefault: (() => {
    try {
      return localStorage.getItem("reviewer.mockAmp") === "on";
    } catch {
      return false;
    }
  })(),
  agentGithubDrafts: false,
  // reviewer.mockExperiments: a comma list of experiments that start on.
  experiments: (() => {
    try {
      const on = (localStorage.getItem("reviewer.mockExperiments") ?? "").split(",").filter(Boolean);
      return Object.fromEntries(on.map((id) => [id, true]));
    } catch {
      return {};
    }
  })(),
};

/**
 * `/api/lan`. The mock has no network to be on and no command line to have
 * been started from, so it plays the `--lan` case: a stand-in address and QR,
 * enough for the Settings section to render.
 */
let lanToken = "m0ckT0ken-not-a-real-secret";

const MOCK_QR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges">' +
  '<rect width="8" height="8" fill="#fff"/>' +
  '<path fill="#000" d="M0 0h3v3H0zM5 0h3v3H5zM0 5h3v3H0zM4 4h1v1H4zM6 6h1v1H6z"/>' +
  '<path fill="#fff" d="M1 1h1v1H1zM6 1h1v1H6zM1 6h1v1H1z"/></svg>';

function lanPayload(): LanAccess {
  return {
    active: true,
    url: `http://192.168.1.24:4779/?token=${lanToken}`,
    qrSvg: MOCK_QR_SVG,
    warning:
      "Anyone on this network who has that URL has full control of this Purview — " +
      "it can run agents on your account and post to GitHub on your behalf.",
  };
}

/** Per-conversation agent pins, keyed like the transcripts. */
const chatAgents: Record<string, ChatAgentSelection | null> = {};

/**
 * Mirrors repo-config.ts's `resolveAgent`: the harness is the first one any
 * layer names, and a model or effort counts only from a layer naming it too.
 */
function resolveMockAgent(
  candidates: [ConfigSource, AgentSelection | null | undefined][],
  withEffort: boolean,
): ResolvedAgent {
  const named = candidates.find(([, sel]) => sel);
  const harness = named ? named[1]!.harness : MOCK_AGENTS.default;
  const manifest = MOCK_AGENTS.harnesses.find((h) => h.id === harness);
  const same = candidates.filter(([, sel]) => sel?.harness === harness);
  const pick = (field: "model" | "effort") => {
    const hit = same.find(([, sel]) => sel?.[field] !== undefined);
    return hit
      ? { value: hit[1]![field]!, source: hit[0] }
      : { value: manifest?.defaults[field] ?? "", source: "default" as const };
  };
  const model = pick("model");
  const effort = withEffort ? pick("effort") : undefined;
  return {
    harness,
    model: model.value,
    ...(effort ? { effort: effort.value } : {}),
    sources: {
      harness: named ? named[0] : "default",
      model: model.source,
      ...(effort ? { effort: effort.source } : {}),
    },
    ...(manifest ? {} : { problem: `The agent "${harness}" is not available here.` }),
  };
}

function committedAgents(rkey: string): { analysisAgent?: AgentSelection; chatAgent?: ChatAgentSelection } {
  return (repoConfigs[rkey]?.committed.config ?? {}) as {
    analysisAgent?: AgentSelection;
    chatAgent?: ChatAgentSelection;
  };
}

function resolveRepoAgent(rkey: string, kind: "analysis" | "chat", pin?: ChatAgentSelection | null): ResolvedAgent {
  const field = kind === "analysis" ? "analysisAgent" : "chatAgent";
  return resolveMockAgent(
    [
      ...(pin !== undefined ? [["chat", pin] as [ConfigSource, AgentSelection | null]] : []),
      ["repo", repoConfigs[rkey]?.local[field]],
      ["committed", committedAgents(rkey)[field]],
      ["global", globalConfig[field]],
    ],
    kind === "analysis",
  );
}

/** Two entries, the older one already seen, so the home page shows one "What's new". */
const MOCK_LATEST = "2026.10.15.1";

const MOCK_CHANGELOG: ChangelogEntry[] = [
  {
    version: "2026.10.14.1",
    date: "2026-10-14",
    items: [
      "The PR header and every home row show GitHub's size stat: files changed, lines added, lines removed.",
      "Purview has a version, defined by the changelog, and shows what's new after an update.",
    ],
  },
  {
    version: "2026.10.9.1",
    date: "2026-10-09",
    items: ["The diff is the desk: the sidebar, the unit brief and the side panels rest on it as bordered panes."],
  },
];
// Survives a reload within the tab, the way the real server remembers it.
const LAST_SEEN_KEY = "purview-mock-last-seen";
let mockLastSeen: string | null = (() => {
  try {
    return sessionStorage.getItem(LAST_SEEN_KEY) ?? "2026.10.9.1";
  } catch {
    return "2026.10.9.1";
  }
})();

function globalPayload(): GlobalConfig {
  return {
    ...structuredClone(globalConfig),
    effective: {
      analysisAgent: resolveMockAgent([["global", globalConfig.analysisAgent]], true),
      chatAgent: resolveMockAgent([["global", globalConfig.chatAgent]], false),
    },
  };
}

/**
 * Recompute a repo's `effective`/`sources` blocks. On the real server this is
 * the resolver's job, so the mock has to do it too — the UI reads these
 * fields and never re-derives precedence itself.
 */
function relayer(rkey: string): void {
  const config = repoConfigs[rkey];
  if (!config) return;
  const committed = config.committed.config as { autoAnalyze?: boolean } | null;
  config.effective = {
    autoAnalyze: config.local.autoAnalyze ?? committed?.autoAnalyze ?? DEFAULT_AUTO_ANALYZE,
    repoPath: config.local.repoPath,
    analysisAgent: resolveRepoAgent(rkey, "analysis"),
    chatAgent: resolveRepoAgent(rkey, "chat"),
  };
  config.sources = {
    autoAnalyze:
      config.local.autoAnalyze !== null
        ? "repo"
        : committed?.autoAnalyze !== undefined
          ? "committed"
          : "default",
    repoPath: config.local.repoPath ? "repo" : "default",
  };
}

/**
 * Like the server's: a note an agent holds whose body changed keeps what it
 * was handed in `previousPickup` (pending again); back to that body, it is
 * picked up as it was.
 */
function settlePickup(c: DraftComment, before: string) {
  const held = c.previousPickup ?? (c.pickedUp ? { ...c.pickedUp, body: before } : undefined);
  delete c.pickedUp;
  delete c.previousPickup;
  if (!held) return;
  if (isForAgent(c) && held.body === c.body) c.pickedUp = { at: held.at, by: held.by };
  else c.previousPickup = held;
}

/** `host/owner/repo` out of a `host/owner/repo/number` PR key. */
function repoKeyOfPr(key: string): string {
  return key.split("/").slice(0, 3).join("/");
}

/** Keep the repo rollups honest after an archive/unarchive or an added PR. */
function syncRepoCounts() {
  const seen = new Set<string>();
  for (const pr of list) {
    const { host, owner, repo } = pr.meta;
    const rkey = `${host}/${owner}/${repo}`;
    seen.add(rkey);
    let summary = repos.find((r) => `${r.host}/${r.owner}/${r.repo}` === rkey);
    if (!summary) {
      summary = {
        host,
        owner,
        repo,
        prCount: 0,
        archivedCount: 0,
        hasLocalConfig: false,
        hasCommittedConfig: false,
        repoPath: null,
        watchReviews: false,
        watchOwn: false,
        watch: null,
      };
      repos.push(summary);
      repoConfigs[rkey] ??= {
        local: {
          autoAnalyze: null,
          repoPath: null,
          analysisAgent: null,
          chatAgent: null,
          watchReviews: null,
          watchOwn: null,
          rubric: "",
          chatInstructions: "",
        },
        committed: { present: false, config: null, rubric: null, chat: null },
        effective: {
          autoAnalyze: DEFAULT_AUTO_ANALYZE,
          repoPath: null,
          analysisAgent: resolveMockAgent([["global", globalConfig.analysisAgent]], true),
          chatAgent: resolveMockAgent([["global", globalConfig.chatAgent]], false),
        },
        sources: { autoAnalyze: "default", repoPath: "default" },
      };
    }
  }
  for (const summary of repos) {
    const rkey = `${summary.host}/${summary.owner}/${summary.repo}`;
    const mine = list.filter((p) => `${p.meta.host}/${p.meta.owner}/${p.meta.repo}` === rkey);
    summary.prCount = mine.filter((p) => !p.archived).length;
    summary.archivedCount = mine.filter((p) => p.archived).length;
  }
}

/* ------------------------------------------------------------------------ */
/* Analysis jobs                                                             */
/*                                                                           */
/* The second fixture PR ships with no analysis at all, which is what makes  */
/* the live "queued → running → done" banner reachable in mock mode: running */
/* a job on it fills in units/hunks (borrowed from the analyzed fixture) so   */
/* the sidebar populates exactly the way it does against the real server.     */
/* ------------------------------------------------------------------------ */

const UNANALYZED_KEY = "github.com/acme/platform/1190";

// Not analyzed, but its generated files are already classified: the server
// builds the generated unit when the revision is recorded, before any
// analysis, so this PR shows that unit alone under the analysis banner.
const unanalyzedFiles = structuredClone(mockDetail.files.files.filter((f) => f.generated));
const unanalyzed: PrDetail = {
  key: UNANALYZED_KEY,
  meta: list.find((p) => p.key === UNANALYZED_KEY)!.meta,
  state: {
    revision: 1,
    summary: "",
    units: [buildGeneratedUnit(unanalyzedFiles)!],
    hunks: {},
    files: {},
  },
  files: { files: unanalyzedFiles },
  diff: "",
  analysisJob: null,
};

const details: Record<string, PrDetail> = { [detail.key]: detail, [UNANALYZED_KEY]: unanalyzed };

/**
 * Who new comments are for, like the server: your own PRs (author "you" in
 * the fixture) default to notes for an agent, anyone else's to your review;
 * the reader's flip is kept per PR.
 */
const audienceOverrides = new Map<string, CommentAudience>();
function audienceInfo(key: string): { effective: CommentAudience; override: CommentAudience | null } {
  const override = audienceOverrides.get(key) ?? null;
  if (override) return { effective: override, override };
  const author = details[key]?.meta.author ?? list.find((p) => p.key === key)?.meta.author;
  return { effective: author === "you" ? "agent" : "github", override: null };
}

const jobs: Record<string, AnalysisJob | null> = {};
const jobTimers: Record<string, ReturnType<typeof setTimeout>[]> = {};
const jobSubscribers: Record<string, Set<(job: AnalysisJob) => void>> = {};

const PROGRESS_STEPS = [
  "reading revision 1 diff (9 hunks, 8 files)…",
  "bucketing files: 3 must-read candidates…",
  "Reading the diff\nsrc/billing/charge.ts:120 · unit:charge",
  "deep-reading src/billing/charge.ts…",
  "grouping hunks into review units…",
];

/* ------------------------------------------------------------- staleness */

/**
 * Upstream drift is faked from two localStorage keys, in the same spirit as
 * `reviewer.mockAnalysisFail`:
 *
 *   reviewer.mockStale     "1" (⇒ new-commits) or a comma-separated reason list
 *   reviewer.mockStaleSha  optional upstream head sha; changing it is what
 *                          makes the result *distinct* again after a dismiss
 */
function readStaleFlag(): { reasons: StalenessReason[]; sha: string } | null {
  let raw: string | null = null;
  let sha: string | null = null;
  try {
    raw = localStorage.getItem("reviewer.mockStale");
    sha = localStorage.getItem("reviewer.mockStaleSha");
  } catch {
    return null;
  }
  if (!raw || raw === "0") return null;
  const reasons = (raw === "1" ? ["new-commits"] : raw.split(","))
    .map((r) => r.trim())
    .filter((r): r is StalenessReason =>
      r === "new-commits" || r === "base-moved",
    );
  if (reasons.length === 0) return null;
  return { reasons, sha: sha || `upstream-${reasons.join("-")}` };
}

/** Shas a mock refresh has already "fetched"; they stop reading as stale. */
const acknowledgedSha: Record<string, string> = {};

/** Flip this in the console/devtools to exercise the failure banner. */
function failureRequested(): boolean {
  try {
    return localStorage.getItem("reviewer.mockAnalysisFail") === "1";
  } catch {
    return false;
  }
}

function emitJob(key: string, job: AnalysisJob) {
  jobs[key] = job;
  const entry = list.find((p) => p.key === key);
  if (entry) entry.analysisJob = job;
  const target = details[key];
  if (target) target.analysisJob = job;
  for (const fn of jobSubscribers[key] ?? []) fn(structuredClone(job));
}

function clearJobTimers(key: string) {
  for (const t of jobTimers[key] ?? []) clearTimeout(t);
  jobTimers[key] = [];
}

function schedule(key: string, ms: number, fn: () => void) {
  (jobTimers[key] ??= []).push(setTimeout(fn, ms));
}

/** Copy the analyzed fixture's units/hunks onto a PR whose job just finished. */
function applyAnalysisResult(key: string) {
  const target = details[key];
  if (!target || target.state.units.some((u) => !isGeneratedUnit(u))) return;
  const source = structuredClone(mockDetail);
  target.state = { ...source.state, revision: target.state.revision };
  target.files = source.files;
  target.diff = source.diff;
  const entry = list.find((p) => p.key === key);
  if (entry) {
    entry.unitCount = target.state.units.length;
    entry.totalHunks = Object.keys(target.state.hunks).filter((id) => !unowedHunkIds(target.state.units).has(id)).length;
    entry.viewedHunks = 0;
    entry.summary = target.state.summary;
  }
}

function runJob(key: string) {
  const revision = details[key]?.state.revision ?? 1;
  const meta = details[key]?.meta;
  const harness = meta ? resolveRepoAgent(`${meta.host}/${meta.owner}/${meta.repo}`, "analysis").harness : undefined;
  const startedAt = new Date().toISOString();
  emitJob(key, { revision, status: "queued", startedAt });
  clearJobTimers(key);

  schedule(key, 700, () =>
    emitJob(key, { revision, status: "running", startedAt, progress: PROGRESS_STEPS[0], harness }),
  );
  PROGRESS_STEPS.slice(1).forEach((progress, i) => {
    schedule(key, 1600 + i * 1100, () =>
      emitJob(key, { revision, status: "running", startedAt, progress, harness }),
    );
  });
  schedule(key, 1600 + PROGRESS_STEPS.length * 1100, () => {
    if (failureRequested()) {
      emitJob(key, {
        revision,
        status: "failed",
        startedAt,
        finishedAt: new Date().toISOString(),
        error: "claude exited with status 1: no repo path configured for this PR",
      });
      return;
    }
    applyAnalysisResult(key);
    const agent = meta ? resolveRepoAgent(`${meta.host}/${meta.owner}/${meta.repo}`, "analysis") : undefined;
    emitJob(key, {
      revision,
      status: "done",
      startedAt,
      finishedAt: new Date().toISOString(),
      // What the run stats in the ⋯ menu show.
      metrics: {
        durationMs: 224_900,
        turns: 38,
        ...(harness === "codex" ? {} : { costUsd: 4.39 }),
        usage: { output: 18_200 },
        toolCalls: { review_diff: 7, read_code: 12, search_code: 4, write_units: 1 },
        bash: { cli: 0, state: 0, grep: 0, sed: 0, other: 0 },
        reads: { filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 },
        run: { kind: "refresh", harness, model: agent?.model, effort: agent?.effort },
      },
    });
  });
}

/** Mock counterpart of review.json. */
const review: {
  body: string;
  pending: boolean;
  lastSubmission?: ReviewStatus["lastSubmission"];
} = { body: "", pending: false };

function recomputeFileRollups() {
  const rollups: PrDetail["state"]["files"] = {};
  // As the server: hunks the analysis marked skippable are not reading work.
  const skip = skippedHunkIds(detail.state.units);
  for (const f of detail.files.files) {
    const counted = f.hunks.filter((h) => !skip.has(h.id));
    const viewedHunks = counted.filter((h) => detail.state.hunks[h.id]?.viewed).length;
    rollups[f.path] = {
      viewed: viewedHunks === counted.length && counted.length > 0,
      viewedHunks,
      totalHunks: counted.length,
      syncedToGitHub: detail.state.files?.[f.path]?.syncedToGitHub,
    };
  }
  detail.state.files = rollups;
}

/* ------------------------------------------------------------------------ */
/* Chat                                                                      */
/* ------------------------------------------------------------------------ */

const chats: Record<string, ChatMessage[]> = {};

/** See `clearChat`: a transcript with "keep" in it cannot be cleared or rewound. */
function refuseIfKept(messages: ChatMessage[]) {
  if (messages.some((m) => /\bkeep\b/i.test(m.text))) {
    throw new ApiError("transcript_locked", 409, {
      error: "transcript_locked",
      detail: "the transcript is being written by another process (mock failure)",
    });
  }
}

/**
 * The turn streaming for a PR, while there is one: `stopChat` flags it and
 * waits for the stream to finalize, the way the server's stop waits for the
 * child to exit and the transcript to be written.
 */
const liveTurns: Record<string, { stopped: boolean; done: Promise<ChatMessage | null> } | undefined> = {};

/**
 * In-memory stand-in for the one canonical `purview-analysis` comment on a
 * PR's conversation tab. Keyed by PR key; absent = nothing shared yet.
 */
interface MockSharedComment {
  author: string;
  postedAt: string;
  headSha: string;
  envelope: {
    format: "purview-analysis";
    version: 1;
    pr: { host: string; owner: string; repo: string; number: number };
    revision: number;
    headSha: string;
    mergeBase: string;
    exportedAt: string;
    summary: string;
    units: ReviewUnit[];
  };
}
const sharedComments: Record<string, MockSharedComment> = {};

/** A canned answer, written to exercise every markdown feature the panel renders. */
const CANNED_REPLY = `The riskiest change here is the **ledger write ordering** in \`charge()\`. The
idempotency key is derived before the gateway call, but the ledger row is only
written *after* it returns — so a crash between the two leaves no record of an
in-flight charge, and the retry wrapper will happily charge again.

Three things I would push on:

- \`idempotencyKey(order.id, order.total, order.currency)\` concatenates fields
  with a separator that can itself appear in an id. Two different orders can
  collide (hunk \`a1b2c3d4e5f60003\`).
- The retry wrapper's jitter is applied *after* the attempt counter check, so
  the final attempt has no backoff at all (see \`transient-retry-backoff\`).
- \`charge_ledger\` (created in \`idempotency.ts:3\`) has no index on \`key\`, and the replay lookup is on the hot
  path of every payment (\`src/billing/ledger.ts:40\`).

The write-before-call shape looks like this:

\`\`\`typescript
const key = idempotencyKey(order.id, order.total, order.currency);
const existing = await this.ledger.findByKey(key);
if (existing) return existing.result;

await this.ledger.reserve(key);           // durable marker, before the call
const res = await this.gateway.charge(order.total, order.currency, {
  idempotencyKey: key,
});
await this.ledger.record(key, res);
\`\`\`

The states a charge moves through:

\`\`\`mermaid
flowchart LR
  A[new order] --> B{ledger row?}
  B -- yes --> C[return stored result]
  B -- no --> D[reserve key]
  D --> E[gateway.charge]
  E -- ok --> F[record result]
  E -- crash --> G[stuck: reconcile]
\`\`\`

That turns a crash into a *stuck* charge (recoverable by reconciliation) rather
than a *double* charge, which is the tradeoff you want on money paths. See the
notes in [docs/billing.md](https://example.com/docs/billing) for the reconciliation
job that would sweep reserved-but-unrecorded rows.`;

/** Sent for a message that mentions a "broken diagram": a mermaid fence that does not parse. */
const BROKEN_DIAGRAM_REPLY = `This one does not parse:

\`\`\`mermaid
flowchart LR
  A[new order] -->> B{ledger row?
\`\`\`

The rest of the reply stays in place.`;

const TOOL_CALLS: { name: string; detail: string; kind: string; at: number }[] = [
  { name: "Reading code", detail: "src/billing/charge.ts:120", kind: "read", at: 0 },
  { name: "Searching code", detail: "idempotencyKey, orderId · src/**/*.ts", kind: "search", at: 3 },
  { name: "Reading code", detail: "src/billing/ledger.ts", kind: "read", at: 9 },
];

const encoder = new TextEncoder();

const frame = (event: string, data: unknown) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

/** Split into delta-sized pieces the way a real token stream arrives. */
function chunkReply(text: string): string[] {
  const out: string[] = [];
  const words = text.split(/(\s+)/);
  let buf = "";
  for (const w of words) {
    buf += w;
    if (buf.length >= 14) {
      out.push(buf);
      buf = "";
    }
  }
  if (buf) out.push(buf);
  return out;
}

/** Mirrors meta.analysisPending: "a refresh skipped the analysis because the PR is archived". */
const analysisPending: Record<string, AnalysisPending> = {};

/** Mirrors repo.json's `archived`: repo keys whose whole repo is on the shelf. */
const archivedRepos = new Set<string>();

/** Untracked PRs the mock's import search finds, per repo. */
const IMPORT_POOL: Record<string, Omit<ImportCandidate, "tracked" | "archived">[]> = {
  "github.com/acme/billing": [
    { number: 505, title: "Reject refunds above the captured amount", updatedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), author: "dana", sources: ["requests"] },
    { number: 507, title: "Bump the ledger client to 4.2", updatedAt: new Date(Date.now() - 26 * 3_600_000).toISOString(), author: "you", sources: ["own"] },
  ],
};

/** What the mock's import search finds: the pool, plus tracked rows that match. */
function importCandidatesFor(rkey: string, sources: ImportSource[]): ImportCandidate[] {
  const out = new Map<number, ImportCandidate>();
  for (const c of IMPORT_POOL[rkey] ?? []) {
    const hits = c.sources.filter((s) => sources.includes(s));
    if (!hits.length) continue;
    const tracked = list.find((p) => p.key === `${rkey}/${c.number}`);
    out.set(c.number, { ...c, sources: hits, tracked: Boolean(tracked), archived: tracked?.archived ?? false });
  }
  for (const p of list) {
    if (!p.key.startsWith(`${rkey}/`) || (p.state !== "open" && p.state !== "draft")) continue;
    const hits: ImportSource[] = [];
    if (sources.includes("requests") && p.reviewRequest) hits.push("requests");
    if (sources.includes("own") && p.authoredByYou) hits.push("own");
    if (!hits.length || !p.meta) continue;
    out.set(p.meta.number, {
      number: p.meta.number,
      title: p.title ?? p.meta.title ?? "",
      updatedAt: p.addedAt,
      author: p.meta.author,
      sources: hits,
      tracked: true,
      archived: p.archived,
    });
  }
  return [...out.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** The PR's own Amp switch; null follows Settings. */
let ampOverride: boolean | null = null;
let ampStatus: AmpStatus = {
  mine: true,
  thread: { id: "T-0a1b2c3d-1111-4222-8333-444455556666", url: "https://ampcode.com/threads/T-0a1b2c3d-1111-4222-8333-444455556666", source: "commit" },
  sending: false,
};

/** The skill's home targets in the mock: one up to date, one older, one with no folder. */
const MOCK_SKILL_REVISION = "0f3c9a1b7e2d";
const mockSkillTargets: SkillTarget[] = [
  { id: "claude", label: "Claude Code", dir: "/Users/dana/.claude/skills/purview", exists: true, installed: true, installedRevision: MOCK_SKILL_REVISION, current: true },
  { id: "codex", label: "Codex", dir: "/Users/dana/.codex/skills/purview", exists: true, installed: true, installedRevision: "7a1e44c09b3d", current: false },
  { id: "agents", label: "Other agents (~/.agents)", dir: "/Users/dana/.agents/skills/purview", exists: false, installed: false, installedRevision: null, current: false },
];

export const mockApi = {
  async getSkillTargets(): Promise<SkillTargets> {
    await delay(40);
    return { revision: MOCK_SKILL_REVISION, targets: structuredClone(mockSkillTargets) };
  },

  async installSkill(ids: SkillTarget["id"][]): Promise<SkillTargets> {
    await delay(150);
    for (const t of mockSkillTargets) {
      if (!ids.includes(t.id)) continue;
      Object.assign(t, { exists: true, installed: true, installedRevision: MOCK_SKILL_REVISION, current: true });
    }
    return { revision: MOCK_SKILL_REVISION, targets: structuredClone(mockSkillTargets) };
  },

  async getSkillManifest(): Promise<SkillManifest> {
    return {
      name: "purview",
      version: "2026.10.20.1",
      revision: "0f3c9a1b7e2d",
      files: ["SKILL.md", "references/api.md"],
      installPrompt: "Install the Purview skill for your coding agent. Fetch http://localhost:4779/api/skill/manifest.json, then download each file listed in the manifest from http://localhost:4779/api/skill/<path>. Save them under a purview directory in your own skills folder, preserving relative paths. Read SKILL.md and use the skill to track, list, refresh and re-analyze PRs in Purview and read the analysis findings; never write my review.",
    };
  },

  async listPrs(): Promise<PrListEntry[]> {
    await delay(80);
    return structuredClone(
      list.map((p) => ({
        ...p,
        meta: listMeta(p.meta),
        analysisJob: p.analysisJob ? listJob(p.analysisJob) : null,
        // as the server: yours when you opened it, or a login in extraAuthors did
        authoredByYou: p.authoredByYou || loginListed(p.meta?.author, globalConfig.extraAuthors),
        repoArchived: archivedRepos.has(repoKeyOfPr(p.key)),
        // As the server: summed from the PR's files when it has them.
        diffSize: details[p.key] ? mockDiffSize(details[p.key].files.files) : (p.diffSize ?? null),
      })),
    );
  },

  async addPr(url: string): Promise<PrListEntry> {
    await delay(300);
    const m = /https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url.trim());
    if (!m) throw new Error("Not a recognizable pull request URL");
    const [, host, owner, repo, number] = m;
    const key = `${host}/${owner}/${repo}/${number}`;
    const existing = list.find((p) => p.key === key);
    if (existing) {
      // as the server: adding a PR you archived brings it back
      if (existing.archived) {
        existing.archived = false;
        syncRepoCounts();
      }
      return existing;
    }
    const entry: PrListEntry = {
      key,
      meta: { host, owner, repo, number: Number(number), url, title: `${repo}#${number}` },
      title: `${repo}#${number}`,
      unitCount: 0,
      viewedHunks: 0,
      totalHunks: 0,
      effort: null,
      state: "open",
      reviewDecision: null,
      addedAt: new Date().toISOString(),
      archived: false,
    };
    list.unshift(entry);
    syncRepoCounts();
    return entry;
  },

  /** Local-only, exactly as the tooltip in the UI claims. */
  async setPrTag(key: string, tag: string | null, stack = false) {
    await delay(80);
    const normalized = tag === null ? null : tag.trim().toLowerCase().replace(/\s+/g, " ");
    if (normalized !== null && (!normalized.length || normalized.length > 24)) throw new Error("Tag must be 1–24 characters");
    const entry = list.find((p) => p.key === key);
    if (!entry) throw new Error(`No PR "${key}" in the fixture.`);
    const keys = stack ? stackOf(list, key) : [key];
    for (const k of keys) {
      const row = list.find((p) => p.key === k)!;
      for (const meta of [row.meta, details[k]?.meta].filter(Boolean)) {
        if (normalized === null) delete meta!.tag;
        else meta!.tag = normalized;
      }
    }
    return { ...structuredClone(entry.meta), stack: keys };
  },

  async renameTag(from: string, to: string) {
    await delay(80);
    const norm = (t: string) => t.trim().toLowerCase().replace(/\s+/g, " ");
    const old = norm(from);
    const tag = norm(to);
    if (!tag.length || tag.length > 24) throw new Error("Tag must be 1–24 characters");
    let renamed = 0;
    for (const row of list) {
      if (row.meta.tag !== old || old === tag) continue;
      for (const meta of [row.meta, details[row.key]?.meta].filter(Boolean)) meta!.tag = tag;
      renamed++;
    }
    return { tag, renamed };
  },

  async reviewerCandidates(key: string, q: string): Promise<ReviewerCandidate[]> {
    await delay(120);
    const entry = list.find((p) => p.key === key);
    const on = new Set((entry?.reviewers ?? []).map((r) => r.login));
    const people: ReviewerCandidate[] = [
      { login: "maria", kind: "user", avatarUrl: null, name: "María Gómez", suggested: true },
      { login: "kai", kind: "user", avatarUrl: null, name: "Kai Tanaka", suggested: true },
      { login: "dana", kind: "user", avatarUrl: null, name: "Dana Ruiz" },
      { login: "sam", kind: "user", avatarUrl: null, name: "Sam Ortiz" },
      { login: "payments", kind: "team", avatarUrl: null, name: "Payments" },
    ];
    const needle = q.trim().toLowerCase();
    return people.filter(
      (p) =>
        !on.has(p.login) &&
        (needle ? `${p.login} ${p.name ?? ""}`.toLowerCase().includes(needle) : p.suggested),
    );
  },

  async setReviewRequests(key: string, who: { users: string[]; teams: string[] }, remove = false): Promise<Reviewer[]> {
    await delay(150);
    const entry = list.find((p) => p.key === key);
    if (!entry) throw new ApiError("not_found", 404, `No PR "${key}"`);
    const names = [...who.users, ...who.teams];
    const rest = (entry.reviewers ?? []).filter((r) => !names.includes(r.login));
    entry.reviewers = remove
      ? rest
      : [
          ...who.users.map((login): Reviewer => ({ login, avatarUrl: null, kind: "user", state: "requested" })),
          ...who.teams.map((login): Reviewer => ({ login, avatarUrl: null, kind: "team", state: "requested" })),
          ...rest,
        ];
    return entry.reviewers;
  },

  async setPrCommentAudience(
    key: string,
    audience: CommentAudience | null,
  ): Promise<{ effective: CommentAudience; override: CommentAudience | null }> {
    await delay(120);
    if (audience) audienceOverrides.set(key, audience);
    else audienceOverrides.delete(key);
    return audienceInfo(key);
  },

  async setArchived(key: string, archived: boolean): Promise<void> {
    await delay(120);
    const entry = list.find((p) => p.key === key);
    if (!entry) throw new ApiError("not_found", 404, `No PR "${key}"`);
    if (archived && !entry.archived) archivedAt.set(key, new Date().toISOString());
    if (!archived) archivedAt.delete(key);
    entry.archived = archived;
    syncRepoCounts();
  },

  async cleanupArchivedPrs(body: { archivedBefore: string; dryRun: boolean }): Promise<ArchivedCleanupResult> {
    await delay(120);
    const cutoff = Date.parse(body.archivedBefore);
    if (Number.isNaN(cutoff)) throw new ApiError("invalid_body", 400, "archivedBefore must be an ISO date");
    const result: ArchivedCleanupResult = {
      cutoff: new Date(cutoff).toISOString(),
      removed: [],
      skippedBusy: [],
      skippedUndated: 0,
      dryRun: body.dryRun,
    };
    const due: { key: string; title: string; archivedAt: string }[] = [];
    for (const p of list) {
      if (!p.archived) continue;
      const at = archivedAt.get(p.key);
      if (!at) {
        result.skippedUndated++;
        continue;
      }
      if (Date.parse(at) >= cutoff) continue;
      if (isLive(jobs[p.key])) result.skippedBusy.push({ key: p.key, title: p.title ?? "", reason: "analysis" });
      else if (liveTurns[p.key]) result.skippedBusy.push({ key: p.key, title: p.title ?? "", reason: "chat" });
      else due.push({ key: p.key, title: p.title ?? "", archivedAt: at });
    }
    due.sort((a, b) => a.archivedAt.localeCompare(b.archivedAt));
    for (const d of due) {
      if (!body.dryRun) {
        list.splice(list.findIndex((p) => p.key === d.key), 1);
        delete details[d.key];
        archivedAt.delete(d.key);
      }
      result.removed.push(d);
    }
    if (!body.dryRun) syncRepoCounts();
    return result;
  },

  async deletePr(key: string): Promise<PrRemovalResult> {
    await delay(120);
    const at = list.findIndex((p) => p.key === key);
    if (at === -1) throw new ApiError("not_found", 404, `${key} is not tracked in Purview`);
    if (isLive(jobs[key])) {
      throw new ApiError("pr_busy", 409, `An analysis is queued or running for ${key}; cancel it or let it finish first.`);
    }
    if (liveTurns[key]) {
      throw new ApiError("pr_busy", 409, `A chat reply is still streaming for ${key}; wait for it to finish.`);
    }
    const mine = key === detail.key ? drafts : [];
    list.splice(at, 1);
    delete details[key];
    syncRepoCounts();
    return {
      ok: true,
      key,
      draftComments: mine.filter((d) => (d.status ?? "draft") === "draft").length,
      pushedComments: mine.filter((d) => d.status === "pushed").length,
    };
  },

  /* ----------------------------------------------------------------- repos */

  async listRepos(): Promise<RepoSummary[]> {
    await delay(80);
    syncRepoCounts();
    return structuredClone(
      repos.map((r) => ({ ...r, archived: archivedRepos.has(`${r.host}/${r.owner}/${r.repo}`) })),
    );
  },

  async setRepoArchived(rkey: string, archived: boolean): Promise<void> {
    await delay(120);
    if (!repoConfigs[rkey]) throw new ApiError("not_found", 404, `No repo "${rkey}" is tracked locally.`);
    if (archived) archivedRepos.add(rkey);
    else archivedRepos.delete(rkey);
  },

  async repoRemoval(rkey: string): Promise<RepoRemovalSummary> {
    await delay(100);
    if (!repoConfigs[rkey]) throw new ApiError("not_found", 404, `No repo "${rkey}" is tracked locally.`);
    const prs = list.filter((p) => repoKeyOfPr(p.key) === rkey);
    const mine = prs.some((p) => p.key === detail.key) ? drafts : [];
    return {
      repo: rkey,
      prCount: prs.length,
      draftComments: mine.filter((d) => (d.status ?? "draft") === "draft").length,
      pushedComments: mine.filter((d) => d.status === "pushed").length,
      busy: prs
        .filter((p) => isLive(jobs[p.key]))
        .map((p) => ({ key: p.key, reason: "analysis" as const })),
    };
  },

  async removeRepo(rkey: string): Promise<void> {
    const summary = await mockApi.repoRemoval(rkey);
    if (summary.busy.length) {
      throw new ApiError("repo_busy", 409, `An analysis is queued or running for ${summary.busy[0].key}.`);
    }
    for (let i = list.length - 1; i >= 0; i--) if (repoKeyOfPr(list[i].key) === rkey) list.splice(i, 1);
    const at = repos.findIndex((r) => `${r.host}/${r.owner}/${r.repo}` === rkey);
    if (at !== -1) repos.splice(at, 1);
    delete repoConfigs[rkey];
    archivedRepos.delete(rkey);
  },

  async getRepoConfig(rkey: string): Promise<RepoConfig> {
    await delay(100);
    const config = repoConfigs[rkey];
    if (!config) throw new ApiError("not_found", 404, `No repo "${rkey}" is tracked locally.`);
    // The global layer may have moved since this repo was last written.
    relayer(rkey);
    return structuredClone(config);
  },

  /* ---------------------------------------------------------- global config */

  async getAgents(): Promise<AgentsInfo> {
    await delay(40);
    return structuredClone(MOCK_AGENTS);
  },

  async getEditors() {
    return [{ id: "code", name: "Visual Studio Code", available: true, command: "code {path}" }];
  },
  async openInEditor(key: string, _editor?: NonNullable<GlobalConfig["editor"]>) {
    await delay(1500);
    return { path: `~/.purview/checkouts/${key.replaceAll("--", "/")}` };
  },
  async getConfig(): Promise<GlobalConfig> {
    await delay(80);
    return globalPayload();
  },

  async saveConfig(patch: GlobalConfigPatch): Promise<GlobalConfig> {
    await delay(180);
    if (patch.analysisAgent !== undefined) globalConfig.analysisAgent = patch.analysisAgent;
    if (patch.chatAgent !== undefined) globalConfig.chatAgent = patch.chatAgent;
    if (patch.analysisLanguage !== undefined) globalConfig.analysisLanguage = patch.analysisLanguage;
    if (patch.managedCheckouts !== undefined) globalConfig.managedCheckouts = patch.managedCheckouts;
    if (patch.aiReviewers !== undefined) globalConfig.aiReviewers = patch.aiReviewers;
    if (patch.editor !== undefined) globalConfig.editor = patch.editor;
    if (patch.editorConfirmed !== undefined) globalConfig.editorConfirmed = patch.editorConfirmed;
    if (patch.extraAuthors !== undefined) globalConfig.extraAuthors = patch.extraAuthors;
    if (patch.experiments !== undefined) globalConfig.experiments = { ...globalConfig.experiments, ...patch.experiments };
    if (patch.updateCheck !== undefined) globalConfig.updateCheck = patch.updateCheck;
    if (patch.ampByDefault !== undefined) globalConfig.ampByDefault = patch.ampByDefault;
    if (patch.agentGithubDrafts !== undefined) globalConfig.agentGithubDrafts = patch.agentGithubDrafts;
    for (const rkey of Object.keys(repoConfigs)) relayer(rkey);
    return globalPayload();
  },

  async getVersion(): Promise<VersionInfo> {
    await delay(60);
    const entries = MOCK_CHANGELOG;
    // Numeric, segment by segment, like the server: 2026.10.14.1 is newer than 2026.10.9.1.
    const newer = (a: string, b: string) => {
      const pa = a.split(".").map(Number);
      const pb = b.split(".").map(Number);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
      }
      return false;
    };
    const unseen = mockLastSeen === null ? [entries[0]] : entries.filter((e) => newer(e.version, mockLastSeen!));
    // A release ahead of the fixture's version, so the home shows the update chip.
    return structuredClone({
      version: entries[0].version,
      sha: "m0ck5ha",
      lastSeen: mockLastSeen,
      unseen,
      entries,
      latest: globalConfig.updateCheck ? MOCK_LATEST : null,
      checkedAt: globalConfig.updateCheck ? new Date().toISOString() : null,
      updateCheck: globalConfig.updateCheck,
    });
  },

  async checkForUpdate(): Promise<{ latest: string | null; checkedAt: string | null }> {
    await delay(300);
    return { latest: globalConfig.updateCheck ? MOCK_LATEST : null, checkedAt: new Date().toISOString() };
  },

  async markVersionSeen(version: string): Promise<{ lastSeen: string }> {
    await delay(40);
    mockLastSeen = version;
    try {
      sessionStorage.setItem(LAST_SEEN_KEY, version);
    } catch {
      // private mode or blocked storage: the in-memory value still works for this load
    }
    return { lastSeen: version };
  },

  async getLan(): Promise<LanAccess> {
    await delay(80);
    return lanPayload();
  },

  async regenerateLanToken(): Promise<LanAccess> {
    await delay(180);
    lanToken = `m0ckT0ken-${Math.random().toString(36).slice(2, 10)}`;
    return lanPayload();
  },

  /**
   * A partial PUT, answered with the whole re-layered config — including the
   * `effective` block, which is the server's job to recompute (local wins over
   * committed, committed over the built-in default).
   */
  async saveRepoConfig(rkey: string, patch: RepoConfigPatch): Promise<RepoConfig> {
    await delay(220);
    const config = repoConfigs[rkey];
    if (!config) throw new ApiError("not_found", 404, `No repo "${rkey}" is tracked locally.`);
    if (patch.autoAnalyze !== undefined) config.local.autoAnalyze = patch.autoAnalyze;
    if (patch.repoPath !== undefined) config.local.repoPath = patch.repoPath || null;
    if (patch.analysisAgent !== undefined) config.local.analysisAgent = patch.analysisAgent;
    if (patch.chatAgent !== undefined) config.local.chatAgent = patch.chatAgent;
    if (patch.watchReviews !== undefined) config.local.watchReviews = patch.watchReviews;
    if (patch.watchOwn !== undefined) config.local.watchOwn = patch.watchOwn;
    if (patch.rubric !== undefined) config.local.rubric = patch.rubric;
    if (patch.chatInstructions !== undefined) config.local.chatInstructions = patch.chatInstructions;
    if (patch.generated !== undefined) config.local.generated = structuredClone(patch.generated);
    if (patch.architectureDocs !== undefined) config.local.architectureDocs = [...patch.architectureDocs];
    relayer(rkey);
    const summary = repos.find((r) => `${r.host}/${r.owner}/${r.repo}` === rkey);
    if (summary) {
      summary.repoPath = config.effective.repoPath;
      summary.watchReviews = config.local.watchReviews === true;
      summary.watchOwn = config.local.watchOwn === true;
      summary.hasLocalConfig =
        config.local.autoAnalyze !== null ||
        Boolean(config.local.repoPath) ||
        Boolean(config.local.analysisAgent) ||
        Boolean(config.local.chatAgent) ||
        config.local.watchReviews !== null ||
        config.local.watchOwn !== null ||
        Boolean(config.local.rubric.trim()) ||
        Boolean(config.local.chatInstructions.trim()) ||
        Boolean(config.local.generated?.include.length || config.local.generated?.exclude.length);
    }
    return structuredClone(config);
  },

  /**
   * The real search's stand-in: a small pool of untracked PRs per repo, plus
   * the tracked rows that would match (waiting on you, or yours).
   */
  async getImportCandidates(rkey: string, days: number, sources: ImportSource[]): Promise<ImportCandidatesResult> {
    await delay(200);
    if (!repoConfigs[rkey]) throw new ApiError("not_found", 404, `No repo "${rkey}" is tracked locally.`);
    return { candidates: importCandidatesFor(rkey, sources), days, sources };
  },

  async importReviews(rkey: string, body: ImportReviewsRequest): Promise<ImportReviewsResult> {
    await delay(250);
    if (!repoConfigs[rkey]) throw new ApiError("not_found", 404, `No repo "${rkey}" is tracked locally.`);
    const picked = body.numbers
      ? body.numbers
      : importCandidatesFor(rkey, body.sources ?? ["requests"]).map((c) => c.number);
    const result: ImportReviewsResult = { imported: [], alreadyTracked: [], failed: [], sharedImports: [], unarchived: [], days: body.days };
    const [host, owner, repo] = rkey.split("/");
    for (const number of picked) {
      const key = `${rkey}/${number}`;
      const existing = list.find((p) => p.key === key);
      if (existing) {
        result.alreadyTracked.push(key);
        if (existing.archived && body.numbers) {
          existing.archived = false;
          result.unarchived!.push(key);
        }
        continue;
      }
      const found = IMPORT_POOL[rkey]?.find((c) => c.number === number);
      const title = found?.title ?? `${repo}#${number}`;
      list.unshift({
        key,
        meta: { host, owner, repo, number, url: `https://${host}/${owner}/${repo}/pull/${number}`, title, author: found?.author },
        title,
        unitCount: 0,
        viewedHunks: 0,
        totalHunks: 0,
        effort: null,
        state: "open",
        reviewDecision: null,
        authoredByYou: found?.sources.includes("own") ?? false,
        addedAt: new Date().toISOString(),
        archived: false,
      });
      result.imported.push(key);
    }
    syncRepoCounts();
    return result;
  },

  async getPr(key: string): Promise<PrDetail> {
    await delay(120);
    const withAudience = (d: PrDetail): PrDetail => ({ ...d, commentAudience: audienceInfo(key) });
    let target = details[key];
    if (!target) {
      const entry = list.find((p) => p.key === key);
      if (!entry) throw new ApiError("not_found", 404, { error: "not_found", detail: `No PR state at ~/.purview/${key}` });
      // The extra fixture rows exist to populate the home screen's groups; they
      // get an empty detail so opening one is a no-op rather than an error.
      target = details[key] = {
        key,
        meta: entry.meta,
        state: { revision: 1, summary: "", units: [], hunks: {}, files: {} },
        files: { files: [] },
        diff: "",
        analysisJob: null,
      };
    }
    if (target === detail) recomputeFileRollups();
    target.analysisJob = jobs[key] ?? null;
    target.analysisHarness = resolveRepoAgent(`${target.meta.host}/${target.meta.owner}/${target.meta.repo}`, "analysis").harness;
    const basePr = target.meta.basePr;
    const { host, owner, repo } = target.meta;
    target.basePrTracked =
      !!basePr && list.some((p) => p.key === `${host}/${owner}/${repo}/${basePr.number}`);
    const entry = list.find((p) => p.key === key);
    target.reviewRequest = entry?.reviewRequest;
    target.authoredByYou = entry?.authoredByYou || loginListed(entry?.meta?.author, globalConfig.extraAuthors);
    target.meta = { ...target.meta, archived: entry?.archived ?? false, reviewers: entry?.reviewers };
    target.repoArchived = archivedRepos.has(`${host}/${owner}/${repo}`);
    target.analysisPending = analysisPending[key] ?? null;
    // Exercise the same slim detail wire shape and hydration as the real server.
    const result = structuredClone(target);
    result.files.files = hydrateFiles(result.files.files.map((file) => ({
      ...file,
      hunks: file.hunks.map(({ lines, addedLines, removedLines, ...hunk }) => hunk),
    })), result.diff);
    return withAudience(result);
  },

  /**
   * The server's override, minus glob matching: the exact path goes into the
   * repo's include/exclude (and out of the other), the file is re-classified,
   * and the generated unit is rebuilt. An un-marked file's hunks land in no
   * unit (the "not in any unit" group); a marked file's hunks are pulled out
   * of whichever unit held them.
   */
  async setGenerated(key: string, path: string, generated: boolean): Promise<SetGeneratedResult> {
    await delay(260);
    const target = details[key];
    const file = target?.files.files.find((f) => f.path === path);
    if (!target || !file) throw new ApiError("not_found", 404, `No file "${path}" in this revision.`);
    const config = repoConfigs[repoKeyOfPr(key)];
    if (config) {
      const lists = config.local.generated ?? { include: [], exclude: [] };
      const add = generated ? lists.include : lists.exclude;
      const drop = generated ? lists.exclude : lists.include;
      config.local.generated = {
        include: generated ? [...new Set([...add, path])] : drop.filter((p) => p !== path),
        exclude: generated ? drop.filter((p) => p !== path) : [...new Set([...add, path])],
      };
    }
    if (generated) file.generated = { source: "repo", detail: path };
    else delete file.generated;

    const ids = new Set(file.hunks.map((h) => h.id));
    const previous = target.state.units.find(isGeneratedUnit);
    const rest = target.state.units
      .filter((u) => !isGeneratedUnit(u))
      .map((u) => (generated ? { ...u, hunks: u.hunks.filter((h) => !ids.has(h.id)) } : u))
      // A unit the move emptied would be a confusing shell; the mock drops it.
      .filter((u) => u.hunks.length > 0);
    const unit = buildGeneratedUnit(target.files.files, previous?.order);
    target.state.units = unit ? [...rest, unit] : rest;
    if (target === detail) recomputeFileRollups();
    return { ok: true, generated: target.files.files.filter((f) => f.generated).map((f) => f.path) };
  },

  async setHunkViewed(_key: string, hunkId: string, viewed: boolean): Promise<void> {
    await delay(60);
    const prev = detail.state.hunks[hunkId] ?? { viewed: false, changedSinceViewed: false };
    detail.state.hunks[hunkId] = {
      ...prev,
      viewed,
      viewedAtRevision: viewed ? detail.state.revision : undefined,
      changedSinceViewed: viewed ? prev.changedSinceViewed : false,
    };
    recomputeFileRollups();
  },

  async setHunksViewed(_key: string, hunkIds: string[], viewed: boolean): Promise<void> {
    await delay(60);
    for (const hunkId of hunkIds) {
      const prev = detail.state.hunks[hunkId] ?? { viewed: false, changedSinceViewed: false };
      detail.state.hunks[hunkId] = {
        ...prev,
        viewed,
        viewedAtRevision: viewed ? detail.state.revision : undefined,
        changedSinceViewed: viewed ? prev.changedSinceViewed : false,
      };
    }
    recomputeFileRollups();
  },

  async setUnitViewed(_key: string, unitId: string): Promise<void> {
    await delay(90);
    const unit = detail.state.units.find((u) => u.id === unitId);
    if (!unit) return;
    for (const { id } of unit.hunks) {
      const prev = detail.state.hunks[id] ?? { viewed: false, changedSinceViewed: false };
      detail.state.hunks[id] = { ...prev, viewed: true, viewedAtRevision: detail.state.revision };
    }
    recomputeFileRollups();
  },

  async patchUnit(_key: string, unitId: string, patch: Partial<ReviewUnit>): Promise<void> {
    await delay(80);
    const unit = detail.state.units.find((u) => u.id === unitId);
    if (unit) Object.assign(unit, patch);
  },

  async refresh(key: string): Promise<MigrationReport> {
    await delay(700);
    // reviewer.mockOffline "1": the request gets no answer, as when the
    // server restarts mid-refresh (the browser's own TypeError).
    if (localStorage.getItem("reviewer.mockOffline") === "1") throw new TypeError("Failed to fetch");
    // reviewer.mockGithubOffline "1": the server answers but gh can't reach
    // GitHub, so the answer carries the offline header (see lib/offline.ts).
    if (localStorage.getItem("reviewer.mockGithubOffline") === "1") {
      noteGithubOffline(new Date().toISOString());
      throw new ApiError("GitHub can't be reached. Purview works offline; this needs GitHub.", 503, { error: "github_offline" });
    }
    noteGithubOffline(null);
    // Mirrors the server: a refresh that lands new hunks on a PR with no
    // analysis auto-queues one, and the UI picks that up over /events.
    // An archived PR never auto-analyzes; the server records the skip instead
    // (the report below always carries a new hunk).
    if (details[key] && list.find((p) => p.key === key)?.archived) {
      analysisPending[key] = { revision: details[key].state.revision, reason: "archived" };
    } else if (details[key] && !details[key].state.units.length && !isLive(jobs[key])) {
      runJob(key);
    }
    // A real refresh fetches whatever upstream had, so the drift it was
    // reporting is gone until upstream moves again.
    const flag = readStaleFlag();
    if (flag) acknowledgedSha[key] = flag.sha;
    // The new revision holds the head GitHub had, so the list's "update" goes.
    const entry = list.find((p) => p.key === key);
    if (entry) entry.needsUpdate = false;
    return {
      revision: detail.state.revision,
      baseOnly: false,
      counts: { carried: 7, fuzzy: 1, renamed: 0, archived: 1, new: 1 },
      fuzzy: [
        {
          hunkId: "a1b2c3d4e5f60001",
          file: "src/billing/charge.ts",
          predecessorId: "a1b2c3d4e5f6ff01",
          note: "currency added to key derivation",
        },
      ],
      archived: [
        { hunkId: "a1b2c3d4e5f6fe07", file: "src/billing/legacy.ts", note: "file deleted upstream" },
      ],
      new: [
        { hunkId: "a1b2c3d4e5f60004", file: "migrations/0042_charge_ledger.sql", note: "unassigned" },
      ],
    };
  },

  async staleness(key: string): Promise<Staleness> {
    await delay(80);
    const flag = readStaleFlag();
    const localState = list.find((p) => p.key === key)?.state ?? "open";
    const base: Staleness = {
      stale: false,
      reasons: [],
      upstreamHeadSha: flag?.sha ?? "local-head",
      localHeadSha: "local-head",
      upstreamState: localState,
      localState,
      checkedAt: new Date().toISOString(),
    };
    if (!flag || acknowledgedSha[key] === flag.sha) return base;
    return {
      ...base,
      stale: true,
      reasons: flag.reasons,
    };
  },

  async sync(_key: string): Promise<SyncResult> {
    await delay(600);
    const pushed = drafts.filter((d) => d.status === "draft" && !isForAgent(d)).length;
    for (const d of drafts) {
      if (d.status !== "draft" || isForAgent(d)) continue;
      d.status = "pushed";
      d.body = githubBody(d.body);
      mirrorPushed(d);
    }
    review.pending = true;
    return {
      filesSynced: Object.values(detail.state.files ?? {}).filter((f) => f.viewed).length,
      commentsPosted: pushed,
      reviewUrl: `${detail.meta.url}#pullrequestreview-mock`,
      message: "Mock sync: nothing left the machine.",
    };
  },

  /**
   * Plausible line changes for the fixture's changelog unit
   * (idempotent-charge-path, changelog r2 + r3), picked out of the fixture
   * hunks' own lines so the highlight lands on real rows.
   */
  async revisionLineChanges(_key: string, n: number): Promise<RevisionLineChanges> {
    await delay(120);
    const current = detail.state.revision;
    if (!Number.isInteger(n) || n < 1 || n > current) {
      throw new ApiError("not_found", 404, `No revision ${n} on record`);
    }
    const linesOf = (id: string) =>
      detail.files.files.flatMap((f) => f.hunks).find((hk) => hk.id === id)?.lines ?? [];
    // positions (body line indexes) of the fixture hunk's own lines
    const pick = (id: string, test: (l: string) => boolean) =>
      linesOf(id).flatMap((l, i) => (test(l) ? [i] : []));
    const plus = (id: string, count: number) => pick(id, (l) => l.startsWith("+")).slice(0, count);
    const change = (
      id: string,
      status: "fuzzy" | "new",
      lines: number[],
      removed: { count: number; at?: number },
      exactAtCurrent: boolean,
      rewrittenSince = 0,
    ) => ({
      currentHunkId: id,
      originHunkId: `${id.slice(0, 12)}ff${n}0`,
      file: "",
      status,
      lines,
      removedCount: removed.count,
      removedAt: removed.at === undefined ? [] : [{ line: removed.at, count: removed.count }],
      rewrittenSince,
      exactAtCurrent,
    });
    const result: RevisionLineChanges = { revision: n, currentRevision: current, hunks: [], goneCount: 0, gone: [] };
    if (n === 3) {
      result.hunks = [
        change("a1b2c3d4e5f60001", "fuzzy", pick("a1b2c3d4e5f60001", (l) => l.startsWith("+") && l.includes("idempotencyKey")), { count: 1, at: 1 }, true),
        change("a1b2c3d4e5f60005", "fuzzy", plus("a1b2c3d4e5f60005", 4), { count: 0 }, true),
      ];
    } else if (n === 2) {
      result.hunks = [
        change("a1b2c3d4e5f60001", "fuzzy", pick("a1b2c3d4e5f60001", (l) => l.startsWith("+") && l.includes("ledger")), { count: 0 }, false, 1),
        change("a1b2c3d4e5f60003", "new", plus("a1b2c3d4e5f60003", 3), { count: 0 }, true),
      ];
      result.gone = [
        {
          originHunkId: "a1b2c3d4e5f6ee02",
          lastHunkId: "a1b2c3d4e5f6ee02",
          file: "src/billing/legacy.ts",
          goneAtRevision: 3,
          unitId: "idempotent-charge-path",
        },
      ];
      result.goneCount = 1;
    }
    for (const hc of result.hunks) {
      hc.file = detail.files.files.find((f) => f.hunks.some((hk) => hk.id === hc.currentHunkId))?.path ?? "";
    }
    return result;
  },

  /**
   * The fixture carries hunks, not files: fill a plausible file around them
   * (numbered placeholder lines) so expanding context has something to show.
   */
  async fileLines(key: string, path: string): Promise<{ sha: string; lines: string[] | null }> {
    await delay(150);
    const file = details[key]?.files.files.find((f) => f.path === path);
    if (!file || file.status === "removed") return { sha: "mock", lines: null };
    const end = Math.max(0, ...file.hunks.map((h) => h.newStart + h.newLines - 1));
    const lines = Array.from({ length: end + 30 }, (_, i) => `  // ${path.split("/").pop()} line ${i + 1}`);
    return { sha: "mock", lines };
  },

  /**
   * Blame from a fixed handful of commits: every fourth line is the PR's
   * own, the rest spread over three older ones. A path with "nolocal" in it
   * answers as a PR with no local clone.
   */
  async blame(key: string, path: string, side: "new" | "old"): Promise<BlameResponse> {
    await delay(120);
    if (path.includes("nolocal")) return { available: false, reason: "no_local_repo" };
    const file = details[key]?.files.files.find((f) => f.path === path);
    if (!file) return { available: false, reason: "no_file" };
    const end = Math.max(0, ...file.hunks.map((h) => (side === "new" ? h.newStart + h.newLines : h.oldStart + h.oldLines))) + 30;
    const day = 86400;
    const now = Math.floor(Date.now() / 1000);
    const commits = [
      { sha: "4f1c2e9a7b3d5e6f8091a2b3c4d5e6f708192a3b", author: "Ada Byron", time: now - 2 * day, summary: "Charge through the ledger first", inPr: true },
      { sha: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807", author: "Grace Hopper", time: now - 95 * day, summary: "Retry declined charges with backoff (#118)", inPr: false },
      { sha: "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d", author: "Edsger Dijkstra", time: now - 400 * day, summary: "Split billing out of the checkout module", inPr: false },
      { sha: "0f9e8d7c6b5a49382716a5b4c3d2e1f0a9b8c7d6", author: "Barbara Liskov", time: now - 900 * day, summary: "Initial import", inPr: false },
    ];
    const lines = Array.from({ length: end }, (_, i) => (side === "new" && i % 4 === 1 ? 0 : 1 + (i % 3)));
    return { available: true, sha: side === "new" ? "mock-head-sha" : "mock-base-sha", side, path, lines, commits };
  },

  /**
   * The fixture's threads, with what GitHub would say about Purview's own
   * comments: a mirror points back at its draft (localId), and a pending
   * mirror whose draft was deleted is gone from the review.
   */
  async listThreads(_key: string): Promise<ThreadsResponse> {
    await delay(150);
    const byGithubId = new Map(drafts.filter((d) => d.githubCommentId).map((d) => [d.githubCommentId!, d]));
    const out = threads
      .map((t) => ({
        ...structuredClone(t),
        comments: t.comments
          .filter((c) => !(c.isMine && c.reviewState === "PENDING" && !byGithubId.has(c.databaseId)))
          .map((c) => ({
            ...structuredClone(c),
            // the server's verdict: GitHub's bots, plus the logins in aiReviewers
            author: { ...c.author, bot: c.author.bot || aiReviewer(c.author.login) },
            localId: byGithubId.get(c.databaseId)?.id,
          })),
      }))
      .filter((t) => t.comments.length);
    const asServer = <T extends { author: { login: string; bot: boolean } }>(x: T): T => ({
      ...structuredClone(x),
      author: { ...x.author, bot: x.author.bot || aiReviewer(x.author.login) },
    });
    return {
      threads: out,
      reviews: mockReviews.map(asServer),
      conversation: mockConversation.map(asServer),
      fetchedAt: new Date().toISOString(),
    };
  },

  async setReaction(_key: string, commentId: string, content: ReactionContent, on: boolean): Promise<ReactResult> {
    await delay(250);
    const comment = threads.flatMap((t) => t.comments).find((c) => c.id === commentId);
    if (!comment) throw new ApiError("not_found", 404, `No comment "${commentId}"`);
    const reactions = comment.reactions ?? [];
    const existing = reactions.find((r) => r.content === content);
    if (existing) {
      existing.count += Number(on) - Number(existing.mine);
      existing.mine = on;
    } else if (on) {
      reactions.push({ content, count: 1, mine: true });
    }
    comment.reactions = reactions.filter((r) => r.count > 0 || r.mine);
    return { comment: { id: commentId, reactions: structuredClone(comment.reactions) } };
  },

  async setThreadResolved(_key: string, id: string, resolved: boolean): Promise<ResolveThreadResult> {
    await delay(250);
    const t = threads.find((x) => x.id === id);
    if (!t) throw new ApiError("not_found", 404, `No thread "${id}"`);
    t.isResolved = resolved;
    t.resolvedBy = resolved ? "franco" : undefined;
    t.viewerCanResolve = !resolved;
    t.viewerCanUnresolve = resolved;
    const { isResolved, resolvedBy, viewerCanResolve, viewerCanUnresolve } = t;
    return { thread: { id, isResolved, resolvedBy, viewerCanResolve, viewerCanUnresolve } };
  },

  // Amp: the fixture's PR names a thread in its commits. reviewer.mockAmpCli=missing: no amp CLI here.
  async ampStatus(_key: string): Promise<AmpStatus> {
    await delay(40);
    let cli = true;
    try {
      cli = localStorage.getItem("reviewer.mockAmpCli") !== "missing";
    } catch {
      /* storage blocked: the CLI is there */
    }
    return structuredClone({ ...ampStatus, on: ampOverride ?? globalConfig.ampByDefault, override: ampOverride, cli });
  },

  async setAmp(key: string, on: boolean | null): Promise<AmpStatus> {
    ampOverride = on;
    return mockApi.ampStatus(key);
  },

  async sendToAmp(_key: string): Promise<AmpStatus> {
    await delay(60);
    const at = new Date().toISOString();
    const pending = drafts.filter((d) => d.audience === "agent" && !d.pickedUp);
    for (const d of pending) {
      d.pickedUp = { at, by: "Amp" };
      delete d.previousPickup;
    }
    ampStatus = { ...ampStatus, sending: false, sentAt: at, sent: pending.length, error: undefined };
    return mockApi.ampStatus(_key);
  },

  async listComments(_key: string): Promise<DraftComment[]> {
    await delay(60);
    return structuredClone(drafts);
  },

  /**
   * Mirrors the real endpoint's subject handling: a POST with no line is a
   * file-level comment, and file-level comments carry a null line *and* a null
   * side so nothing downstream can mistake them for line 0.
   */
  /** A body with the word "fail" is refused, the way the chat's is, so the composer's error row is reachable. */
  async addComment(_key: string, input: AddCommentInput): Promise<DraftComment> {
    await delay(120);
    if (!input.body.trim()) throw new ApiError("invalid_body", 400, "Body must be non-empty");
    if (/\bfail\b/i.test(input.body)) {
      throw new ApiError("write_failed", 500, { error: "write_failed", detail: "comments.json is read-only (mock failure)" });
    }
    const fileLevel = input.subjectType === "file";
    // Like the server: a range starts before its line, on the same side.
    const startLine = !fileLevel && input.startLine !== undefined && input.startLine < input.line ? input.startLine : undefined;
    const draft: DraftComment = {
      revision: detail.state.currentRevision ?? detail.state.revision,
      id: `draft-${drafts.length + 1}-${Date.now()}`,
      file: input.file,
      body: input.body,
      line: fileLevel ? null : input.line,
      side: fileLevel ? null : input.side,
      ...(startLine !== undefined && !fileLevel ? { startLine, startSide: input.side } : {}),
      subjectType: fileLevel ? "file" : "line",
      createdAt: new Date().toISOString(),
      status: "draft",
      audience: input.audience ?? audienceInfo(_key).effective,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
    };
    drafts.push(draft);
    return draft;
  },

  /** Like the server: only a draft moves between the two audiences. */
  async setCommentAudience(_key: string, id: string, audience: CommentAudience): Promise<EditCommentResult> {
    await delay(120);
    const target = drafts.find((d) => d.id === id);
    if (!target) throw new ApiError("not_found", 404, `No comment "${id}"`);
    if ((target.status ?? "draft") !== "draft") {
      throw new ApiError("not_draft", 400, "Only a draft can change who it is for");
    }
    target.audience = audience;
    if (audience === "github") delete target.pickedUp;
    return { comment: structuredClone(target), remote: null };
  },

  /** A GitHub draft posted as a public comment at once; the mock just stamps it submitted. */
  async publishComment(_key: string, id: string): Promise<PublishCommentResult> {
    await delay(500);
    const target = drafts.find((d) => d.id === id);
    if (!target) throw new ApiError("not_found", 404, `No comment "${id}"`);
    if ((target.status ?? "draft") !== "draft") throw new ApiError("not_draft", 400, "Only a draft can be published");
    if (isForAgent(target)) throw new ApiError("agent_comment", 400, "This is a note for an agent; move it to GitHub first");
    if (target.inReplyTo) throw new ApiError("reply_not_publishable", 400, "A reply is posted with its thread");
    target.status = "submitted";
    target.githubCommentId = nextGithubId++;
    target.body = githubBody(target.body);
    return { comment: structuredClone(target), url: `${detail.meta.url}#discussion_r${target.githubCommentId}` };
  },

  /**
   * Mirrors the server's PATCH semantics exactly: draft edits are local-only,
   * pushed/submitted edits report a `remote` outcome, an already-public
   * comment needs `confirm`, and an unchanged body is a no-op.
   */
  async editComment(
    _key: string,
    input: { id: string; body: string; confirm?: boolean },
  ): Promise<EditCommentResult> {
    await delay(180);
    if (!input.body.trim()) throw new ApiError("invalid_body", 400, "Body must be non-empty");
    const target = drafts.find((d) => d.id === input.id);
    if (!target) throw new ApiError("not_found", 404, `No comment "${input.id}"`);
    if (target.body === input.body) return { comment: structuredClone(target), remote: null };
    if (target.status === "submitted" && input.confirm !== true) {
      throw new ApiError(
        CONFIRM_REQUIRED_PUBLIC_EDIT,
        400,
        "Editing a submitted (public) comment is visible to others; resend with { confirm: true }",
      );
    }
    const before = target.body;
    target.body = input.body;
    settlePickup(target, before);
    const comment = structuredClone(target);
    if (target.status === "draft") return { comment, remote: null };
    // Mock GitHub: comments we never got an id back for cannot be mirrored.
    if (target.githubCommentId === undefined) {
      return {
        comment,
        remote: {
          ok: false,
          reason:
            "No GitHub comment id on record for this comment, so the edit could not be mirrored " +
            "remotely. Discard the pending review and re-sync to pick up an id, then retry.",
        },
      };
    }
    return { comment, remote: { ok: true } };
  },

  /** A draft with the word "keep" in it refuses to go, so a card's error row is reachable. */
  async deleteComment(_key: string, id: string): Promise<void> {
    await delay(80);
    const i = drafts.findIndex((d) => d.id === id);
    if (i >= 0 && /\bkeep\b/i.test(drafts[i].body)) {
      throw new ApiError("write_failed", 500, { error: "write_failed", detail: "comments.json is read-only (mock failure)" });
    }
    if (i >= 0) {
      const [gone] = drafts.splice(i, 1);
      if ((gone.status ?? "draft") === "draft") {
        deletedDrafts.push({ ...gone, deletedAt: new Date().toISOString(), deletedBy: "you" });
      }
    }
  },

  /* ---------------------------------------------------------- attachments */

  async listAttachments(_key: string): Promise<Attachment[]> {
    await delay(30);
    return attachments.map(({ objectUrl: _u, ...a }) => structuredClone(a));
  },

  async uploadAttachment(_key: string, file: File): Promise<Attachment> {
    await delay(250);
    const name = file.name || "image.png";
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : ".png";
    const a = {
      id: mockUuid(),
      name: name.includes(".") ? name : `${name}${ext}`,
      mime: file.type || "image/png",
      ext,
      size: file.size,
      createdAt: new Date().toISOString(),
      objectUrl: URL.createObjectURL(file),
    };
    attachments.push(a);
    const { objectUrl: _u, ...out } = a;
    return out;
  },

  async deleteAttachment(_key: string, id: string): Promise<void> {
    await delay(40);
    const i = attachments.findIndex((a) => a.id === id);
    if (i < 0) throw new ApiError("not_found", 404, `No attachment "${id}"`);
    const inUse = [...drafts, ...deletedDrafts, ...archivedDrafts].some((d) => d.body.includes(`purview-attachment:${id})`));
    if (inUse) throw new ApiError("attachment_in_use", 409, "A comment still refers to this attachment");
    URL.revokeObjectURL(attachments[i].objectUrl);
    attachments.splice(i, 1);
  },

  attachmentSrc(_key: string, id: string): string {
    return attachments.find((a) => a.id === id)?.objectUrl ?? "";
  },

  async listDeletedComments(_key: string): Promise<DeletedComment[]> {
    await delay(40);
    return structuredClone(deletedDrafts);
  },

  async restoreComment(_key: string, id: string): Promise<DraftComment> {
    await delay(80);
    const i = deletedDrafts.findIndex((d) => d.id === id);
    if (i < 0) throw new ApiError("not_found", 404, `No deleted comment "${id}" to restore`);
    const [{ deletedAt: _at, deletedBy: _by, ...comment }] = deletedDrafts.splice(i, 1);
    drafts.push(comment);
    return structuredClone(comment);
  },

  async listArchivedComments(_key: string): Promise<ArchivedComment[]> {
    await delay(40);
    return structuredClone(archivedDrafts);
  },

  async archiveComments(_key: string, ids: string[]): Promise<ArchiveCommentsResult> {
    await delay(80);
    const result: ArchiveCommentsResult = { archived: [], skipped: [], remoteErrors: [] };
    const archivedAt = new Date().toISOString();
    for (const id of ids) {
      const i = drafts.findIndex((d) => d.id === id);
      if (i < 0) continue;
      if (drafts[i].status === "submitted") {
        result.skipped.push(id);
        continue;
      }
      const [gone] = drafts.splice(i, 1);
      archivedDrafts.push({ ...gone, status: "draft", archivedAt });
      result.archived.push(id);
    }
    return result;
  },

  async restoreArchivedComment(_key: string, id: string): Promise<DraftComment> {
    await delay(80);
    const i = archivedDrafts.findIndex((d) => d.id === id);
    if (i < 0) throw new ApiError("not_found", 404, `No archived comment "${id}"`);
    const [{ archivedAt: _at, ...comment }] = archivedDrafts.splice(i, 1);
    drafts.push(comment);
    return structuredClone(comment);
  },

  async deleteArchivedComment(_key: string, id: string): Promise<void> {
    await delay(60);
    const i = archivedDrafts.findIndex((d) => d.id === id);
    if (i < 0) throw new ApiError("not_found", 404, `No archived comment "${id}"`);
    archivedDrafts.splice(i, 1);
  },

  async undoCommentEdit(_key: string, id: string): Promise<DraftComment> {
    await delay(80);
    const target = drafts.find((d) => d.id === id);
    if (!target) throw new ApiError("not_found", 404, `No comment "${id}"`);
    const last = target.history?.pop();
    if (!last) throw new ApiError("no_history", 409, "This comment has no earlier body to go back to");
    const before = target.body;
    target.body = last.body;
    settlePickup(target, before);
    target.lastEditedBy = target.history?.[target.history.length - 1]?.replacedBy;
    return structuredClone(target);
  },

  /** Mirrors the server's { line?, file? } PATCH: draft line comments only. */
  async moveComment(
    _key: string,
    input: { id: string; line?: number; file?: string },
  ): Promise<EditCommentResult> {
    await delay(120);
    const target = drafts.find((d) => d.id === input.id);
    if (!target) throw new ApiError("not_found", 404, `No comment "${input.id}"`);
    if (target.status !== "draft") {
      throw new ApiError("not_draft", 400, "Only draft comments can be repositioned");
    }
    if (isFileComment(target)) {
      throw new ApiError("not_line_comment", 400, "Only line comments can be repositioned");
    }
    if (input.line !== undefined) {
      // A range moves as a whole, like the server's updateCommentPosition.
      if (target.startLine != null && target.line != null) target.startLine += input.line - target.line;
      target.line = input.line;
    }
    if (input.file !== undefined) target.file = input.file;
    return { comment: structuredClone(target), remote: null };
  },

  /** A canned, always-applicable proposal — good enough for exercising the UI. */
  async proposeReanchor(_key: string, id: string): Promise<ReanchorResult> {
    await delay(500);
    const target = drafts.find((d) => d.id === id);
    if (!target) throw new ApiError("not_found", 404, `No comment "${id}"`);
    return {
      ok: true,
      proposal: {
        applicable: true,
        file: target.file,
        line: (target.line ?? 0) + 1,
        side: "RIGHT",
        reason: "Mock: the surrounding code still matches, just a few lines down.",
      },
    };
  },

  /* ------------------------------------------------------ review lifecycle */

  async getReview(_key: string): Promise<ReviewStatus> {
    await delay(80);
    const units = detail.state.units;
    // As the server: hunks the analysis marked skippable count toward nothing.
    const skip = skippedHunkIds(units);
    const complete = (u: (typeof units)[number]) => {
      const counted = u.hunks.map((h) => h.id).filter((id) => !skip.has(id));
      return counted.length > 0 && counted.every((id) => detail.state.hunks[id]?.viewed);
    };
    const mustRead = units.filter((u) => u.attention === "must-read");
    // Nor is skip ever owed: a skip unit's hunks count toward no total.
    const unowed = unowedHunkIds(units.filter((u) => !isRemovedUnit(u)));
    const hunks = Object.entries(detail.state.hunks)
      .filter(([id]) => !unowed.has(id))
      .map(([, h]) => h);
    const mustReadUnviewed = mustRead.filter((u) => !complete(u)).length;
    return {
      body: review.body,
      counts: {
        draft: drafts.filter((d) => d.status === "draft" && !isForAgent(d)).length,
        pushed: drafts.filter((d) => d.status === "pushed").length,
        submitted: drafts.filter((d) => d.status === "submitted").length,
        agent: drafts.filter(isForAgent).length,
      },
      included: drafts
        .filter((d) => d.status !== "submitted" && !isForAgent(d))
        .map((d) => ({
          revision: d.revision,
          outdated: d.outdated,
          id: d.id,
          file: d.file,
          line: d.line,
          side: d.side,
          ...(d.startLine != null ? { startLine: d.startLine } : {}),
          body: d.body,
          status: d.status ?? "draft",
          subjectType: d.subjectType ?? "line",
        })),
      pending: { known: true, exists: review.pending },
      readiness: {
        hunks: { viewed: hunks.filter((h) => h.viewed).length, total: hunks.length },
        units: { complete: units.filter(complete).length, total: units.length },
        mustRead: {
          complete: mustRead.filter(complete).length,
          total: mustRead.length,
          unviewed: mustReadUnviewed,
        },
        changedSinceViewed: hunks.filter((h) => h.changedSinceViewed).length,
        ready: mustReadUnviewed === 0,
      },
      lastSubmission: review.lastSubmission,
      submittedAt: review.lastSubmission?.ts,
      submittedEvent: review.lastSubmission?.event,
      submittedUrl: review.lastSubmission?.url,
    };
  },

  async saveReviewBody(_key: string, body: string): Promise<void> {
    await delay(60);
    review.body = body;
  },

  async submitReview(
    _key: string,
    input: { event: ReviewEvent; body?: string },
    onStep?: (step: SubmitStep) => void,
  ): Promise<SubmitReviewResult> {
    const included = drafts.filter((d) => d.status !== "submitted" && d.audience !== "agent");
    onStep?.({ step: "post", count: included.filter((d) => d.status === "draft").length });
    await delay(400);
    onStep?.({ step: "submit" });
    await delay(300);
    onStep?.({ step: "status" });
    await delay(200);
    for (const d of included) d.status = "submitted";
    for (const t of threads) for (const c of t.comments) if (c.reviewState === "PENDING") c.reviewState = "SUBMITTED";
    review.pending = false;
    review.lastSubmission = {
      event: input.event,
      url: `${detail.meta.url}#pullrequestreview-mock`,
      commentCount: included.length,
      ts: new Date().toISOString(),
      revision: detail.state.revision,
    };
    return {
      event: input.event,
      url: review.lastSubmission.url,
      commentCount: included.length,
    };
  },

  async discardPendingReview(_key: string): Promise<DiscardPendingResult> {
    await delay(200);
    const reset = drafts.filter((d) => d.status === "pushed");
    for (const d of reset) {
      d.status = "draft";
      d.githubCommentId = undefined;
      d.githubThreadId = undefined;
    }
    for (const t of threads) t.comments = t.comments.filter((c) => c.reviewState !== "PENDING");
    threads.splice(0, threads.length, ...threads.filter((t) => t.comments.length));
    const discarded = review.pending;
    review.pending = false;
    return { discarded, resetToDraft: reset.length };
  },

  /* -------------------------------------------------------- analysis jobs */

  async getAnalysisJob(key: string): Promise<AnalysisJob | null> {
    await delay(50);
    return jobs[key] ? structuredClone(jobs[key]!) : null;
  },

  async startAnalysis(key: string, opts: { fresh?: boolean } = {}): Promise<AnalysisJob> {
    await delay(120);
    if (isLive(jobs[key])) {
      throw new ApiError("already_running", 409, "An analysis is already queued for this PR");
    }
    delete analysisPending[key];
    runJob(key);
    if (opts.fresh) jobs[key] = { ...jobs[key]!, fresh: true };
    return structuredClone(jobs[key]!);
  },

  /** Mirrors the server's guards that a mock can meaningfully hit. */
  async discardRevision(key: string, revision: number): Promise<{ discarded: number; revision: number }> {
    await delay(200);
    const target = details[key];
    if (!target) throw new ApiError("not_found", 404, { error: "not_found", detail: `No PR "${key}"` });
    const refuse = (code: string, detail: string) => new ApiError(code, 409, { error: code, detail });
    if (revision !== target.state.revision) {
      throw refuse(
        "not_latest",
        `r${revision} is not the current revision (r${target.state.revision}); only the latest revision can be discarded.`,
      );
    }
    const prior = (target.state.revisions ?? []).filter((r) => r.revision < revision);
    if (prior.length === 0) {
      throw refuse("only_revision", `r${revision} is the only revision of this PR; there is nothing to fall back to.`);
    }
    if (isLive(jobs[key])) {
      throw refuse("analysis_in_progress", "An analysis is queued or running; cancel it or let it finish first.");
    }
    const back = prior[prior.length - 1].revision;
    target.state = {
      ...target.state,
      revision: back,
      revisions: (target.state.revisions ?? []).filter((r) => r.revision !== revision),
    };
    return { discarded: revision, revision: back };
  },

  async dismissAnalysisPending(key: string): Promise<void> {
    await delay(60);
    delete analysisPending[key];
  },

  async cancelAnalysis(key: string): Promise<AnalysisJob> {
    await delay(80);
    clearJobTimers(key);
    const current = jobs[key];
    const cancelled: AnalysisJob = {
      revision: current?.revision ?? details[key]?.state.revision ?? 1,
      status: "cancelled",
      startedAt: current?.startedAt,
      finishedAt: new Date().toISOString(),
    };
    emitJob(key, cancelled);
    return structuredClone(cancelled);
  },

  subscribeAnalysis(key: string, onJob: (job: AnalysisJob, replay?: boolean) => void): () => void {
    (jobSubscribers[key] ??= new Set()).add(onJob);
    if (jobs[key]) onJob(structuredClone(jobs[key]!), true);
    return () => {
      jobSubscribers[key]?.delete(onJob);
    };
  },

  /* ------------------------------------------------- Purview-to-Purview share */

  async exportAnalysis(key: string): Promise<{ filename: string; blob: Blob }> {
    await delay(150);
    const target = details[key];
    if (!target || target.state.units.length === 0) {
      throw new ApiError("no_analysis", 409, "No analysis to export — run an analysis first.");
    }
    const envelope = {
      format: "purview-analysis",
      version: 1,
      pr: {
        host: target.meta.host,
        owner: target.meta.owner,
        repo: target.meta.repo,
        number: target.meta.number,
      },
      revision: target.state.revision,
      headSha: "mock-head-sha",
      mergeBase: "mock-merge-base",
      exportedAt: new Date().toISOString(),
      summary: target.state.summary,
      units: target.state.units,
    };
    const filename = `${target.meta.owner}-${target.meta.repo}-${target.meta.number}-analysis.json`;
    return { filename, blob: new Blob([JSON.stringify(envelope, null, 2)], { type: "application/json" }) };
  },

  async importAnalysis(key: string, input: unknown): Promise<AnalysisImportReport> {
    await delay(200);
    const envelope = input as {
      format?: string;
      version?: number;
      pr?: { host?: string; owner?: string; repo?: string; number?: number };
      revision?: number;
      summary?: string;
      units?: ReviewUnit[];
    } | null;
    if (!envelope || envelope.format !== "purview-analysis" || envelope.version !== 1) {
      throw new ApiError("validation_error", 400, "Not a Purview analysis export.");
    }
    const target = details[key];
    if (!target) throw new ApiError("not_found", 404, `No PR "${key}" in the fixture.`);
    const meta = target.meta;
    if (
      envelope.pr?.host !== meta.host ||
      envelope.pr?.owner !== meta.owner ||
      envelope.pr?.repo !== meta.repo ||
      envelope.pr?.number !== meta.number
    ) {
      throw new ApiError("wrong_pr", 400, "This export is for a different pull request.");
    }

    const currentIds = new Set(target.files.files.flatMap((f) => f.hunks.map((h) => h.id)));
    let unitsDropped = 0;
    const matched = new Set<string>();
    const units: ReviewUnit[] = [];
    for (const unit of envelope.units ?? []) {
      const hunks = unit.hunks.filter((h) => currentIds.has(h.id));
      if (hunks.length === 0) {
        unitsDropped++;
        continue;
      }
      for (const { id } of hunks) matched.add(id);
      units.push({ ...unit, hunks });
    }
    const unassigned = [...currentIds].filter((id) => !matched.has(id));

    target.state.units = units;
    // An import is a full analysis-set: husks drop out, as in core's reducer.
    target.state.removedUnits = [];
    target.state.summary = envelope.summary ?? target.state.summary;
    if (target === detail) recomputeFileRollups();

    return {
      unitsImported: units.length,
      unitsDropped,
      hunksMatched: matched.size,
      hunksUnassigned: unassigned.length,
      sameRevision: envelope.revision === target.state.revision,
    };
  },

  /* --------------------------------------------------- PR-comment channel */

  async shareAnalysisToPr(key: string): Promise<ShareAnalysisResult> {
    await delay(300);
    const target = details[key];
    if (!target || target.state.units.length === 0) {
      throw new ApiError("no_analysis", 409, "No analysis to share — run an analysis first.");
    }
    const existing = sharedComments[key];
    const updated = !!existing;
    sharedComments[key] = {
      author: "you",
      postedAt: new Date().toISOString(),
      headSha: "mock-head-sha",
      envelope: {
        format: "purview-analysis",
        version: 1,
        pr: {
          host: target.meta.host,
          owner: target.meta.owner,
          repo: target.meta.repo,
          number: target.meta.number,
        },
        revision: target.state.revision,
        headSha: "mock-head-sha",
        mergeBase: "mock-merge-base",
        exportedAt: new Date().toISOString(),
        summary: target.state.summary ?? "",
        units: target.state.units,
      },
    };
    return {
      commentUrl: `https://github.com/${target.meta.owner}/${target.meta.repo}/pull/${target.meta.number}#issuecomment-${updated ? "1" : "2"}`,
      updated,
    };
  },

  async importAnalysisFromPr(key: string): Promise<ImportFromPrResult> {
    await delay(250);
    const target = details[key];
    if (!target) throw new ApiError("not_found", 404, `No PR "${key}" in the fixture.`);
    const shared = sharedComments[key];
    if (!shared) {
      throw new ApiError(
        "no_shared_analysis",
        404,
        `No shared Purview analysis comment found on this PR.`,
      );
    }
    const currentIds = new Set(target.files.files.flatMap((f) => f.hunks.map((h) => h.id)));
    let unitsDropped = 0;
    const matched = new Set<string>();
    const units: ReviewUnit[] = [];
    for (const unit of shared.envelope.units) {
      const hunks = unit.hunks.filter((h) => currentIds.has(h.id));
      if (hunks.length === 0) {
        unitsDropped++;
        continue;
      }
      for (const { id } of hunks) matched.add(id);
      units.push({ ...unit, hunks });
    }
    const unassigned = [...currentIds].filter((id) => !matched.has(id));

    target.state.units = units;
    target.state.removedUnits = [];
    target.state.summary = shared.envelope.summary;
    if (target === detail) recomputeFileRollups();

    return {
      report: {
        unitsImported: units.length,
        unitsDropped,
        hunksMatched: matched.size,
        hunksUnassigned: unassigned.length,
        sameRevision: shared.envelope.revision === target.state.revision,
      },
      author: shared.author,
      postedAt: shared.postedAt,
      commentUrl: `https://github.com/${target.meta.owner}/${target.meta.repo}/pull/${target.meta.number}#issuecomment-1`,
    };
  },

  async getSharedAnalysis(key: string): Promise<SharedAnalysisProbe> {
    await delay(180);
    const target = details[key];
    const shared = sharedComments[key];
    if (!target || !shared) return { found: false };
    return {
      found: true,
      author: shared.author,
      postedAt: shared.postedAt,
      headSha: shared.headSha,
      sameCommit: true,
    };
  },

  /* ------------------------------------------------------------------ chat */

  async getChat(key: string): Promise<ChatState> {
    await delay(60);
    const messages = chats[key] ?? [];
    const rkey = repoKeyOfPr(key);
    const pin = chatAgents[key] ?? null;
    return {
      messages: structuredClone(messages),
      sessionId: messages.length ? `mock-session-${key}` : null,
      sessionHarness: messages.length ? MOCK_AGENTS.default : null,
      busy: false,
      agent: resolveRepoAgent(rkey, "chat", pin),
      configuredAgent: resolveRepoAgent(rkey, "chat"),
      sessionAgent: structuredClone(pin),
    };
  },

  async setChatAgent(key: string, agent: ChatAgentSelection | null): Promise<ChatAgentResult> {
    await delay(140);
    if (agent) {
      const manifest = MOCK_AGENTS.harnesses.find((h) => h.id === agent.harness);
      if (!manifest || (agent.model && !manifest.models.some((m) => m.id === agent.model))) {
        throw new ApiError("invalid_body", 400, `agent: ${JSON.stringify(agent)} is not available`);
      }
    }
    chatAgents[key] = agent;
    const rkey = repoKeyOfPr(key);
    const resolved = resolveRepoAgent(rkey, "chat", agent);
    return {
      agent: resolved,
      configuredAgent: resolveRepoAgent(rkey, "chat"),
      sessionAgent: structuredClone(agent),
      // One harness in the mock, and the CLI resumes a session under a
      // different model, so the transcript always survives.
      restartedSession: false,
    };
  },

  /**
   * A transcript holding a message with the word "keep" refuses to be
   * cleared or rewound (a stand-in for the server losing the file lock), so
   * the panel's failure row is reachable for those actions too.
   */
  async clearChat(key: string): Promise<void> {
    await delay(90);
    refuseIfKept(chats[key] ?? []);
    chats[key] = [];
    chatAgents[key] = null;
  },

  /**
   * The reply arrives as a real `text/event-stream` byte stream, so mock mode
   * exercises the same parser (lib/sse.ts) as the server does. Sending a
   * message containing "fail" streams an `error` event instead, which is how
   * the composer's retry row is reachable without a broken backend. One
   * containing "broken diagram" gets a reply with a mermaid fence that does
   * not parse.
   */
  streamChat(
    key: string,
    input: { text: string; refs?: ChatRef[] },
    signal?: AbortSignal,
  ): ReadableStream<Uint8Array> {
    const store = (chats[key] ??= []);
    // Like the server: the turn runs on the agent set when it starts.
    const ran = resolveRepoAgent(repoKeyOfPr(key), "chat", chatAgents[key] ?? null);
    const author = { harness: ran.harness, model: ran.model };
    store.push({
      role: "user",
      text: input.text,
      ts: new Date().toISOString(),
      refs: input.refs?.length ? structuredClone(input.refs) : undefined,
    });

    const shouldFail = /\bfail\b/i.test(input.text);
    const chunks = chunkReply(/\bbroken diagram\b/i.test(input.text) ? BROKEN_DIAGRAM_REPLY : CANNED_REPLY);
    let cancelled = false;
    let finish!: (message: ChatMessage | null) => void;
    const live = {
      stopped: false,
      done: new Promise<ChatMessage | null>((resolve) => {
        finish = resolve;
      }),
    };
    liveTurns[key] = live;
    const end = (message: ChatMessage | null) => {
      if (liveTurns[key] === live) liveTurns[key] = undefined;
      finish(message);
    };

    return new ReadableStream<Uint8Array>({
      async start(controller) {
        const stop = () => cancelled || signal?.aborted;
        signal?.addEventListener("abort", () => {
          cancelled = true;
        });
        let text = "";
        /**
         * A stop lands like the server's: the text so far, marked, persisted,
         * and `done` — after the moment the child takes to exit, so "stopping…"
         * is a state the reader (and a test) can see.
         */
        const interrupt = async () => {
          await delay(400);
          const message: ChatMessage = { role: "assistant", text, ts: new Date().toISOString(), interrupted: true, agent: author };
          store.push(message);
          controller.enqueue(frame("done", { message }));
          controller.close();
          end(message);
        };

        await delay(320);
        if (live.stopped) return interrupt();
        if (stop()) return (controller.close(), end(null));

        if (shouldFail) {
          controller.enqueue(
            frame("error", { error: "claude-cli exited before answering (mock failure)" }),
          );
          controller.close();
          store.pop();
          return end(null);
        }

        for (let i = 0; i < chunks.length; i++) {
          for (const tool of TOOL_CALLS) {
            if (tool.at === i) {
              controller.enqueue(frame("tool", { name: tool.name, detail: tool.detail, kind: tool.kind }));
              await delay(420);
            }
          }
          if (live.stopped) return interrupt();
          if (stop()) return (controller.close(), end(null));
          text += chunks[i];
          controller.enqueue(frame("delta", { text: chunks[i] }));
          await delay(18 + Math.round(Math.random() * 26));
        }

        const message: ChatMessage = { role: "assistant", text, ts: new Date().toISOString(), agent: author };
        store.push(message);
        controller.enqueue(frame("done", { message }));
        controller.close();
        end(message);
      },
      cancel() {
        cancelled = true;
        end(null);
      },
    });
  },

  /**
   * Stop the turn streaming for this PR: the stream ends with an `interrupted`
   * `done` carrying the text so far, and this resolves once it has. 409
   * `chat_idle` when nothing is streaming, like the server.
   */
  async stopChat(key: string): Promise<StopChatResult> {
    const live = liveTurns[key];
    if (!live) {
      throw new ApiError("chat_idle", 409, { error: "chat_idle", detail: `No chat turn is running for ${key}` });
    }
    live.stopped = true;
    const message = await live.done;
    if (!message) {
      throw new ApiError("chat_idle", 409, { error: "chat_idle", detail: "The chat turn had already ended" });
    }
    return { ok: true, message };
  },

  /**
   * Mirrors the real route's refusals (with the server's `{ error, detail }`
   * body, so `errorText` shows the prose) and its exact command shape.
   */
  async chatHandoff(key: string): Promise<ChatHandoff> {
    await delay(120);
    const cwd = `/Users/you/.purview/coding/${key}`;
    const branch = `purview/fix/${key.split("/").at(-1)}`;
    const startSha = "a12b34c56d78e90f1234567890abcdef12345678";
    const contextPath = `/Users/you/.purview/${key}/terminal-context.md`;
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    return {
      cwd,
      branch,
      startSha,
      headSha: startSha,
      owned: true,
      contextPath,
      command: `cd ${q(cwd)} && claude "$(cat ${q(contextPath)})"`,
    };
  },

  /**
   * Discard a message and everything after it. `sessionId` in the response
   * is always `null`, mirroring the real server: the next send starts fresh.
   */
  async rewindChat(key: string, index: number): Promise<RewindChatResult> {
    await delay(90);
    const store = chats[key] ?? [];
    if (!Number.isInteger(index) || index < 0 || index >= store.length) {
      throw new ApiError("invalid_index", 400, `index must be an integer in [0, ${store.length})`);
    }
    refuseIfKept(store);
    const removed = store.length - index;
    chats[key] = store.slice(0, index);
    return { messages: structuredClone(chats[key]), sessionId: null, removed };
  },

  /**
   * Rewind to the edited message, then resend it with the new text/refs
   * (defaulting to the original message's refs). Streams exactly like
   * `streamChat`.
   */
  streamEditChat(
    key: string,
    input: { index: number; text: string; refs?: ChatRef[] },
    signal?: AbortSignal,
  ): ReadableStream<Uint8Array> {
    const store = chats[key] ?? [];
    const target = store[input.index];
    if (!target || target.role !== "user") {
      throw new ApiError("invalid_index", 400, `index ${input.index} is not a user message`);
    }
    chats[key] = store.slice(0, input.index);
    return mockApi.streamChat(key, { text: input.text, refs: input.refs ?? target.refs }, signal);
  },
};

const isLive = (job?: AnalysisJob | null) => job?.status === "queued" || job?.status === "running";

function listMeta(meta: PrListEntry["meta"]) {
  const { host, owner, repo, number, url, title, author, authorAvatarUrl,
    basePr, tag, headRef, baseRef, createdAt, prState } = meta;
  return { host, owner, repo, number, url, title, author, authorAvatarUrl,
    basePr, tag, headRef, baseRef, createdAt, prState };
}
function listJob(job: AnalysisJob) {
  const { metrics, ...summary } = job;
  return summary;
}
