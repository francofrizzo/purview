import { hydrateFiles, type WireFile } from "../lib/hunkBodies";
import { GITHUB_OFFLINE_HEADER, noteGithubOffline } from "../lib/offline";
import type { mockApi as MockApi } from "../mocks/server";
import { unowedHunkIds } from "../lib/diffModel";
import { frameJson, readSseStream } from "../lib/sse";
import { ApiError } from "./errors";
import { isGeneratedUnit, isRemovedUnit, TOOL_KINDS } from "./types";
import type {
  Architecture,
  SubmitStep,
  AddCommentInput,
  Reviewer,
  ReviewerCandidate,
  AnalysisImportReport,
  Attachment,
  BehaviorChange,
  Concept,
  FileNotes,
  AnalysisJob,
  ChatMessage,
  ChatRef,
  ChatHandoff,
  StopChatResult,
  ChatAgentResult,
  ChatAgentSelection,
  AgentsInfo,
  ChatState,
  Editor,
  GlobalConfig,
  GlobalConfigPatch,
  ChatStreamEvent,
  CommentActor,
  CommentStatus,
  DeletedComment,
  ArchivedComment,
  ArchiveCommentsResult,
  DiscardPendingResult,
  DiscardRevisionResult,
  DraftComment,
  EditCommentResult,
  CommentAudience,
  PublishCommentResult,
  FileRollup,
  ImportFromPrResult,
  ImportCandidatesResult,
  ImportReviewsRequest,
  ImportReviewsResult,
  ImportSource,
  LanAccess,
  MigrationReport,
  MigrationReportItem,
  PrDetail,
  PrGithubState,
  PrListEntry,
  PrMeta,
  PrState,
  RepoConfig,
  RepoConfigPatch,
  SetGeneratedResult,
  ResolveThreadResult,
  ReactionContent,
  ReactResult,
  ThreadsResponse,
  RepoRemovalSummary,
  PrRemovalResult,
  ArchivedCleanupResult,
  RepoSummary,
  RewindChatResult,
  ReviewDecision,
  ReviewRequest,
  SinceReview,
  AnalysisPending,
  ReviewEffort,
  ReviewEvent,
  ReviewStatus,
  ReanchorResult,
  ReviewUnit,
  RevisionInfo,
  RevisionLineChanges,
  ShareAnalysisResult,
  SharedAnalysisNote,
  SharedAnalysisProbe,
  Staleness,
  SubmitReviewResult,
  SyncResult,
  ToolKind,
  VersionInfo,
  SkillManifest,
  SkillTarget,
  SkillTargets,
  AmpStatus,
  BlameResponse,
} from "./types";

export const MOCK = import.meta.env.VITE_MOCK === "1";

let mockApi: typeof MockApi;
/** Resolve before rendering, including synchronous image and SSE helpers. */
export async function initializeMockApi(): Promise<void> {
  if (import.meta.env.VITE_MOCK === "1") mockApi = (await import("../mocks/server")).mockApi;
}

export { ApiError, CONFIRM_REQUIRED_PUBLIC_EDIT, errorText, isConfirmRequired } from "./errors";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  noteGithubOffline(res.headers.get(GITHUB_OFFLINE_HEADER));
  const text = await res.text();
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!res.ok) {
    const message =
      (typeof body === "object" && body && "error" in body && String((body as any).error)) ||
      (typeof body === "string" && body) ||
      `${res.status} ${res.statusText}`;
    throw new ApiError(message, res.status, body);
  }
  return body as T;
}

const post = <T>(path: string, body?: unknown) =>
  request<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

const patch = <T>(path: string, body: unknown) =>
  request<T>(path, { method: "PATCH", body: JSON.stringify(body) });

const del = <T>(path: string) => request<T>(path, { method: "DELETE" });

const put = <T>(path: string, body: unknown) =>
  request<T>(path, { method: "PUT", body: JSON.stringify(body) });

export const encodeKey = (key: string) => encodeURIComponent(key);

/** Where the local copy of an attachment is served from (an object URL in mock mode). */
export function attachmentSrc(key: string, id: string): string {
  if (MOCK) return mockApi.attachmentSrc(key, id);
  return `/api/prs/${encodeKey(key)}/attachments/${encodeURIComponent(id)}`;
}

/**
 * Where a GitHub-hosted picture (someone else's screenshot in the description
 * or a comment) is served from: the local server fetches it once with the
 * reader's token — see the server's remote-images.ts. Same shape in mock mode;
 * the mock dev server answers it with a stand-in (vite.config.ts).
 */
export function remoteImageSrc(key: string, url: string): string {
  return `/api/prs/${encodeKey(key)}/image?url=${encodeURIComponent(url)}`;
}

/** `:rkey` on the repo routes is a URL-encoded `host/owner/repo`. */
export const repoKey = (r: { host: string; owner: string; repo: string }) =>
  `${r.host}/${r.owner}/${r.repo}`;

export const encodeRepoKey = (r: { host: string; owner: string; repo: string }) =>
  encodeURIComponent(repoKey(r));

/** The server may answer with a bare array or an envelope; tolerate both. */
function unwrap<T>(value: unknown, field: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object" && Array.isArray((value as any)[field])) {
    return (value as any)[field] as T[];
  }
  return [];
}

/* ------------------------------------------------------------------------ */
/* Wire shapes: exactly what packages/server returns. Everything below       */
/* translates these into the view model in ./types.                          */
/* ------------------------------------------------------------------------ */

interface WireProgress {
  hunks: { viewed: number; total: number };
  units: { complete: number; total: number };
  files: { viewed: number; total: number };
}

interface WireListEntry {
  ci?: PrListEntry["ci"];
  reviewers?: PrListEntry["reviewers"];
  needsUpdate?: boolean;
  key: string;
  diffSize?: PrListEntry["diffSize"];
  meta: PrListEntry["meta"];
  title?: string;
  currentRevision: number;
  summary: string;
  progress: WireProgress;
  analysisJob?: AnalysisJob | null;
  effort?: ReviewEffort | null;
  state?: PrGithubState;
  reviewDecision?: ReviewDecision | null;
  reviewRequest?: ReviewRequest | null;
  authoredByYou?: boolean;
  addedAt?: string;
  archived?: boolean;
  repoArchived?: boolean;
}

/** core's FileRollup — an array entry keyed by `path`, not a map. */
interface WireFileRollup {
  path: string;
  hunkIds: string[];
  viewedCount: number;
  total: number;
  viewed: boolean;
  changedSinceViewed: boolean;
  syncedToGithub?: boolean;
}

export interface WireState {
  pr?: unknown;
  currentRevision: number;
  revisions: RevisionInfo[];
  summary: string;
  units: ReviewUnit[];
  hunks: PrState["hunks"];
  files: WireFileRollup[];
  unassignedHunkIds: string[];
  fileNotes?: FileNotes;
  concepts?: Concept[];
  behaviorChanges?: BehaviorChange[];
  architecture?: Architecture | null;
}

export interface WirePrDetail {
  state: WireState;
  /** a bare array — NOT wrapped in a `{ files }` envelope */
  files: WireFile[];
  diff: string;
  meta: PrMeta;
  analysisJob?: AnalysisJob | null;
  analysisHarness?: string | null;
  basePrTracked?: boolean;
  reviewRequest?: ReviewRequest | null;
  analysisPending?: AnalysisPending | null;
  repoArchived?: boolean;
  commentAudience?: { effective: CommentAudience; override: CommentAudience | null };
  authoredByYou?: boolean;
  sinceReview?: SinceReview | null;
}

interface WireMigrationEntry {
  status: "identical" | "fuzzy" | "renamed" | "archived" | "new";
  hunkId: string;
  previousHunkId?: string;
  file: string;
  previousFile?: string;
  score?: number;
  wasViewed?: boolean;
  changedSinceViewed?: boolean;
}

interface WireMigrationReport {
  revision: number;
  previousRevision?: number;
  baseOnly: boolean;
  counts: Record<"identical" | "fuzzy" | "renamed" | "archived" | "new", number>;
  entries: WireMigrationEntry[];
}

interface WireRefresh {
  key: string;
  revision: number;
  added: boolean;
  baseOnly: boolean;
  report: WireMigrationReport | null;
  state: WireState;
}

interface WireSync {
  files:
    | { ok: true; pushed: { file: string; viewed: boolean }[]; drift: { file: string; local: boolean; remote: string }[] }
    | { ok: false; error?: string };
  comments: { ok: boolean; pushed: number; reviewUrl?: string; error?: string };
  state: WireState;
}

interface WireComment {
  revision: number;
  outdated?: DraftComment["outdated"];
  id: string;
  file: string;
  line: number | null;
  side: "LEFT" | "RIGHT" | null;
  body: string;
  createdAt: string;
  status: CommentStatus;
  subjectType?: "line" | "file";
  githubCommentId?: number;
  author?: CommentActor;
  lastEditedBy?: CommentActor;
  history?: { body: string; replacedAt: string; replacedBy: CommentActor }[];
  githubThreadId?: string;
  inReplyTo?: string;
}

interface WireReviewStatus {
  draft: {
    body: string;
    pendingReviewId?: string;
    pendingReviewDatabaseId?: number;
    lastSyncedAt?: string;
    submittedAt?: string;
    submittedEvent?: ReviewEvent;
    submittedUrl?: string;
  };
  comments: {
    counts: { draft: number; pushed: number; submitted: number };
    included: ReviewStatus["included"];
  };
  pending: { known: boolean; exists: boolean; error?: string };
  readiness: ReviewStatus["readiness"];
  lastSubmission?: ReviewStatus["lastSubmission"];
}

/* ----------------------------------------------------------- adapters --- */

/** The server's state as the app reads it. Fields are picked, not spread: one the app should see must be named here. */
export function adaptState(s: WireState): PrState {
  const files: Record<string, FileRollup> = {};
  for (const f of s.files ?? []) {
    files[f.path] = {
      viewed: f.viewed,
      viewedHunks: f.viewedCount,
      totalHunks: f.total,
      changedSinceViewed: f.changedSinceViewed,
      syncedToGitHub: f.syncedToGithub,
    };
  }
  return {
    revision: s.currentRevision,
    summary: s.summary,
    // Husks are split off here, once, so nothing that counts, numbers or
    // navigates units ever sees one; only the sidebar's Removed group reads them.
    // Units pass through whole: optional fields (findings, changelog) ride along.
    units: (s.units ?? []).filter((u) => !isRemovedUnit(u)),
    removedUnits: (s.units ?? []).filter(isRemovedUnit),
    ...(s.fileNotes ? { fileNotes: s.fileNotes } : {}),
    ...(s.concepts ? { concepts: s.concepts } : {}),
    ...(s.behaviorChanges ? { behaviorChanges: s.behaviorChanges } : {}),
    ...(s.architecture ? { architecture: s.architecture } : {}),
    hunks: s.hunks ?? {},
    files,
    baseOnly: s.revisions?.find((r) => r.revision === s.currentRevision)?.baseOnly ?? false,
    revisions: (s.revisions ?? []).map(({ revision, headSha, addedAt, baseOnly, summary }) => ({
      revision,
      headSha,
      addedAt,
      baseOnly,
      summary,
    })),
  };
}

export function adaptDetail(raw: WirePrDetail, key: string): PrDetail {
  return {
    key,
    meta: raw.meta,
    state: adaptState(raw.state),
    files: { files: hydrateFiles(raw.files ?? [], raw.diff ?? "") },
    diff: raw.diff ?? "",
    analysisJob: raw.analysisJob ?? null,
    analysisHarness: raw.analysisHarness,
    basePrTracked: raw.basePrTracked === true,
    // Explicit, like basePrTracked: absent stays absent ("not looked up yet").
    reviewRequest: raw.reviewRequest !== undefined ? raw.reviewRequest : raw.meta?.reviewRequest,
    analysisPending: raw.analysisPending ?? null,
    repoArchived: raw.repoArchived === true,
    commentAudience: raw.commentAudience,
    authoredByYou: raw.authoredByYou,
    sinceReview: raw.sinceReview ?? null,
  };
}

function adaptMigrationReport(res: WireRefresh): MigrationReport {
  const report = res.report;
  if (!report) {
    return { revision: res.revision, baseOnly: res.baseOnly, noChange: !res.added };
  }
  const bucket = (status: WireMigrationEntry["status"]): MigrationReportItem[] =>
    report.entries
      .filter((e) => e.status === status)
      .map((e) => ({
        hunkId: e.hunkId,
        file: e.file,
        predecessorId: e.previousHunkId,
        note:
          e.previousFile && e.previousFile !== e.file
            ? `was ${e.previousFile}`
            : e.score !== undefined
              ? `score ${e.score.toFixed(2)}`
              : undefined,
      }));
  return {
    revision: report.revision,
    baseOnly: report.baseOnly,
    // core names the unchanged-carry bucket "identical"; the UI calls it "carried".
    counts: {
      carried: report.counts.identical,
      fuzzy: report.counts.fuzzy,
      renamed: report.counts.renamed,
      archived: report.counts.archived,
      new: report.counts.new,
    },
    carried: bucket("identical"),
    fuzzy: bucket("fuzzy"),
    renamed: bucket("renamed"),
    archived: bucket("archived"),
    new: bucket("new"),
    noChange: !res.added,
  };
}

function adaptSync(res: WireSync): SyncResult {
  const messages: string[] = [];
  if (!res.files.ok) messages.push(`files: ${res.files.error ?? "sync failed"}`);
  if (!res.comments.ok && res.comments.error) messages.push(`comments: ${res.comments.error}`);
  return {
    filesSynced: res.files.ok ? res.files.pushed.length : 0,
    commentsPosted: res.comments.pushed ?? 0,
    reviewUrl: res.comments.reviewUrl,
    drift: res.files.ok
      ? res.files.drift.map((d) => `${d.file} (local ${d.local ? "viewed" : "unviewed"}, remote ${d.remote})`)
      : [],
    message: messages.join(" · ") || undefined,
  };
}

/**
 * The server already speaks draft/pushed/submitted, so this is a pass-through
 * that only defends against an older server (or a hand-edited comments.json)
 * still sending the old binary vocabulary.
 */
const adaptComment = (c: WireComment): DraftComment => {
  // A server that predates file-level comments sends neither `subjectType` nor
  // a null line, so everything it sends parses as the line comment it is.
  const fileLevel = c.subjectType === "file" || c.line === null || c.line === undefined;
  return {
    ...c,
    subjectType: fileLevel ? "file" : "line",
    line: fileLevel ? null : c.line,
    side: fileLevel ? null : (c.side ?? "RIGHT"),
    status: c.status === "pushed" || c.status === "submitted" ? c.status : "draft",
  };
};

/** Flattens the server's nested review envelope into the panel's view model. */
function adaptReview(raw: WireReviewStatus): ReviewStatus {
  return {
    body: raw.draft?.body ?? "",
    counts: raw.comments?.counts ?? { draft: 0, pushed: 0, submitted: 0 },
    included: raw.comments?.included ?? [],
    pending: raw.pending ?? { known: false, exists: false },
    readiness: raw.readiness,
    lastSubmission: raw.lastSubmission,
    submittedAt: raw.draft?.submittedAt,
    submittedEvent: raw.draft?.submittedEvent,
    submittedUrl: raw.draft?.submittedUrl,
  };
}

export const api = {
  async listPrs(): Promise<PrListEntry[]> {
    if (MOCK) return mockApi.listPrs();
    const entries = unwrap<WireListEntry>(await request<unknown>("/prs"), "prs");
    return entries.map((e) => ({
      key: e.key,
      meta: e.meta,
      title: e.title ?? e.meta?.title,
      currentRevision: e.currentRevision,
      summary: e.summary,
      unitCount: e.progress?.units.total,
      viewedHunks: e.progress?.hunks.viewed,
      totalHunks: e.progress?.hunks.total,
      analysisJob: e.analysisJob ?? null,
      effort: e.effort ?? null,
      diffSize: e.diffSize ?? null,
      // Defaults keep an older server (which does not send these yet) from
      // blanking the row: it simply reads as a never-archived open PR.
      state: e.state ?? "open",
      reviewDecision: e.reviewDecision ?? null,
      ci: e.ci,
      reviewers: e.reviewers,
      needsUpdate: Boolean(e.needsUpdate),
      reviewRequest: e.reviewRequest,
      authoredByYou: Boolean(e.authoredByYou),
      addedAt: e.addedAt ?? e.meta?.createdAt ?? new Date(0).toISOString(),
      archived: Boolean(e.archived),
      repoArchived: Boolean(e.repoArchived),
    }));
  },

  async addPr(url: string): Promise<PrListEntry & { sharedAnalysis?: SharedAnalysisNote | null }> {
    if (MOCK) return mockApi.addPr(url);
    const res = await post<{
      key: string;
      created: boolean;
      revision: number;
      state: WireState;
      /** present when the add imported a teammate's shared analysis instead of analyzing */
      sharedAnalysis?: SharedAnalysisNote | null;
    }>("/prs", { url });
    const state = adaptState(res.state);
    return {
      key: res.key,
      meta: (res.state.pr ?? {}) as PrListEntry["meta"],
      currentRevision: res.revision,
      summary: state.summary,
      // The fixed generated-files unit exists before any analysis; it is not one.
      unitCount: state.units.filter((u) => !isGeneratedUnit(u)).length,
      totalHunks: Object.keys(state.hunks).filter((id) => !unowedHunkIds(state.units).has(id)).length,
      viewedHunks: Object.entries(state.hunks).filter(([id, h]) => h.viewed && !unowedHunkIds(state.units).has(id)).length,
      // POST /prs answers with the freshly created state, not a list row; the
      // list refetch that follows replaces these placeholders.
      state: "open",
      reviewDecision: null,
      addedAt: new Date().toISOString(),
      archived: false,
      sharedAnalysis: res.sharedAnalysis ?? null,
    };
  },

  /** Local-only: nothing about the PR on GitHub changes. */
  /** Flip who new comments on this PR are for; null goes back to the default by author. */
  async setPrTag(key: string, tag: string | null, stack = false): Promise<unknown> {
    if (MOCK) return mockApi.setPrTag(key, tag, stack);
    return post(`/prs/${encodeKey(key)}/tag`, { tag, stack });
  },

  async renameTag(from: string, to: string): Promise<{ tag: string; renamed: number }> {
    if (MOCK) return mockApi.renameTag(from, to);
    return post(`/tags/rename`, { from, to });
  },

  async setPrCommentAudience(
    key: string,
    audience: CommentAudience | null,
  ): Promise<{ effective: CommentAudience; override: CommentAudience | null }> {
    if (MOCK) return mockApi.setPrCommentAudience(key, audience);
    return put(`/prs/${encodeKey(key)}/comments/audience`, { audience });
  },

  async setArchived(key: string, archived: boolean): Promise<void> {
    if (MOCK) return mockApi.setArchived(key, archived);
    await post(`/prs/${encodeKey(key)}/archive`, { archived });
  },

  /** Delete the PR's local state; the server refuses (409) while it is busy, and off loopback (403). */
  async deletePr(key: string): Promise<PrRemovalResult> {
    if (MOCK) return mockApi.deletePr(key);
    return del<PrRemovalResult>(`/prs/${encodeKey(key)}`);
  },

  /** Remove every PR archived before the cutoff (or, with `dryRun`, list them); loopback only. */
  async cleanupArchivedPrs(body: { archivedBefore: string; dryRun: boolean }): Promise<ArchivedCleanupResult> {
    if (MOCK) return mockApi.cleanupArchivedPrs(body);
    return post<ArchivedCleanupResult>(`/prs/cleanup`, body);
  },

  /* ----------------------------------------------------------- repos */

  async listRepos(): Promise<RepoSummary[]> {
    if (MOCK) return mockApi.listRepos();
    const res = await request<unknown>("/repos");
    return unwrap<RepoSummary>(res, "repos");
  },

  async getAgents(): Promise<AgentsInfo> {
    if (MOCK) return mockApi.getAgents();
    return request<AgentsInfo>("/agents");
  },

  async getEditors(): Promise<Editor[]> {
    if (MOCK) return mockApi.getEditors();
    return request<Editor[]>("/editors");
  },
  async openInEditor(key: string, editor?: NonNullable<GlobalConfig["editor"]>): Promise<{ path: string }> {
    if (MOCK) return mockApi.openInEditor(key, editor);
    return post<{ path: string }>(`/prs/${encodeURIComponent(key)}/open-in-editor`, { editor });
  },
  async getConfig(): Promise<GlobalConfig> {
    if (MOCK) return mockApi.getConfig();
    return request<GlobalConfig>("/config");
  },

  async saveConfig(patch: GlobalConfigPatch): Promise<GlobalConfig> {
    if (MOCK) return mockApi.saveConfig(patch);
    return put<GlobalConfig>("/config", patch);
  },

  /* --------------------------------------------------------- version */

  async getSkillManifest(): Promise<SkillManifest> {
    if (MOCK) return mockApi.getSkillManifest();
    return request<SkillManifest>("/skill/manifest.json");
  },

  async getSkillTargets(): Promise<SkillTargets> {
    if (MOCK) return mockApi.getSkillTargets();
    return request<SkillTargets>("/skill/targets");
  },

  async installSkill(targets: SkillTarget["id"][]): Promise<SkillTargets> {
    if (MOCK) return mockApi.installSkill(targets);
    return post<SkillTargets>("/skill/install", { targets });
  },

  async getVersion(): Promise<VersionInfo> {
    if (MOCK) return mockApi.getVersion();
    return request<VersionInfo>("/version");
  },

  async checkForUpdate(): Promise<{ latest: string | null; checkedAt: string | null }> {
    if (MOCK) return mockApi.checkForUpdate();
    return post<{ latest: string | null; checkedAt: string | null }>("/version/check", {});
  },

  async markVersionSeen(version: string): Promise<{ lastSeen: string }> {
    if (MOCK) return mockApi.markVersionSeen(version);
    return post<{ lastSeen: string }>("/version/seen", { version });
  },

  /* ------------------------------------------------------ LAN access */

  async getLan(): Promise<LanAccess> {
    if (MOCK) return mockApi.getLan();
    return request<LanAccess>("/lan");
  },

  /** Invalidates every device that scanned an earlier QR code. */
  async regenerateLanToken(): Promise<LanAccess> {
    if (MOCK) return mockApi.regenerateLanToken();
    return post<LanAccess>("/lan/token");
  },

  async getRepoConfig(rkey: string): Promise<RepoConfig> {
    if (MOCK) return mockApi.getRepoConfig(rkey);
    return request<RepoConfig>(`/repos/${encodeURIComponent(rkey)}/config`);
  },

  async saveRepoConfig(rkey: string, patch: RepoConfigPatch): Promise<RepoConfig> {
    if (MOCK) return mockApi.saveRepoConfig(rkey, patch);
    return put<RepoConfig>(`/repos/${encodeURIComponent(rkey)}/config`, patch);
  },

  /** Local-only, like a PR's archive: every PR keeps its own flag. */
  async setRepoArchived(rkey: string, archived: boolean): Promise<void> {
    if (MOCK) return mockApi.setRepoArchived(rkey, archived);
    await post(`/repos/${encodeURIComponent(rkey)}/archive`, { archived });
  },

  /** What removing the repo would lose, and whether something blocks it now. */
  async repoRemoval(rkey: string): Promise<RepoRemovalSummary> {
    if (MOCK) return mockApi.repoRemoval(rkey);
    return request<RepoRemovalSummary>(`/repos/${encodeURIComponent(rkey)}/removal`);
  },

  /** Delete all local state for the repo; the server refuses (409) while it is busy. */
  async removeRepo(rkey: string): Promise<void> {
    if (MOCK) return mockApi.removeRepo(rkey);
    await del(`/repos/${encodeURIComponent(rkey)}`);
  },

  /** What an import over the last `days` would find, nothing imported yet. */
  async getImportCandidates(rkey: string, days: number, sources: ImportSource[]): Promise<ImportCandidatesResult> {
    if (MOCK) return mockApi.getImportCandidates(rkey, days, sources);
    const q = new URLSearchParams({ days: String(days), sources: sources.join(",") });
    return request<ImportCandidatesResult>(`/repos/${encodeURIComponent(rkey)}/import-candidates?${q}`);
  },

  /** Bulk-import PRs: a search's worth (`days` + `sources`), or exactly `numbers`. */
  async importReviews(rkey: string, body: ImportReviewsRequest): Promise<ImportReviewsResult> {
    if (MOCK) return mockApi.importReviews(rkey, body);
    return post<ImportReviewsResult>(`/repos/${encodeURIComponent(rkey)}/import-reviews`, body);
  },

  async getPr(key: string): Promise<PrDetail> {
    if (MOCK) return mockApi.getPr(key);
    return adaptDetail(await request<WirePrDetail>(`/prs/${encodeKey(key)}`), key);
  },

  async refresh(key: string): Promise<MigrationReport> {
    if (MOCK) return mockApi.refresh(key);
    return adaptMigrationReport(await post<WireRefresh>(`/prs/${encodeKey(key)}/refresh`));
  },

  /** Drop the latest revision; the server refuses (409) when it is not safe to. */
  async discardRevision(key: string, revision: number): Promise<DiscardRevisionResult> {
    if (MOCK) return mockApi.discardRevision(key, revision);
    const res = await post<DiscardRevisionResult>(
      `/prs/${encodeKey(key)}/revisions/${revision}/discard`,
    );
    return { discarded: res.discarded, revision: res.revision };
  },

  /**
   * Cheap "did this PR move upstream?" check. The server caches it and never
   * fails the request, so this is safe to poll.
   */
  async staleness(key: string): Promise<Staleness> {
    if (MOCK) return mockApi.staleness(key);
    return request<Staleness>(`/prs/${encodeKey(key)}/staleness`);
  },

  async sync(key: string): Promise<SyncResult> {
    if (MOCK) return mockApi.sync(key);
    return adaptSync(await post<WireSync>(`/prs/${encodeKey(key)}/sync`));
  },

  /**
   * A whole file at the PR head, as lines — for expanding context around
   * hunks. `lines: null`: the file does not exist there.
   */
  async fileLines(key: string, path: string): Promise<{ sha: string; lines: string[] | null }> {
    if (MOCK) return mockApi.fileLines(key, path);
    return request(`/prs/${encodeKey(key)}/file?path=${encodeURIComponent(path)}`);
  },

  /** Who last changed each line of `path` on one side, from a local clone (never GitHub). */
  async blame(key: string, path: string, side: "new" | "old"): Promise<BlameResponse> {
    if (MOCK) return mockApi.blame(key, path, side);
    return request(`/prs/${encodeKey(key)}/blame?path=${encodeURIComponent(path)}&side=${side}`);
  },

  /** The lines revision `n` changed, keyed by the current revision's hunk ids. */
  async revisionLineChanges(key: string, n: number): Promise<RevisionLineChanges> {
    if (MOCK) return mockApi.revisionLineChanges(key, n);
    return request<RevisionLineChanges>(`/prs/${encodeKey(key)}/revisions/${n}/line-changes`);
  },

  /**
   * Override the generated-file detection for one path: remembered for the
   * whole repo (it lands in the repo config's `generated.include`/`exclude`),
   * then the current revision is re-classified and the generated unit rebuilt.
   */
  async setGenerated(key: string, path: string, generated: boolean): Promise<SetGeneratedResult> {
    if (MOCK) return mockApi.setGenerated(key, path, generated);
    return post<SetGeneratedResult>(`/prs/${encodeKey(key)}/generated`, { path, generated });
  },

  async setHunkViewed(key: string, hunkId: string, viewed: boolean): Promise<void> {
    if (MOCK) return mockApi.setHunkViewed(key, hunkId, viewed);
    await post(`/prs/${encodeKey(key)}/hunks/${encodeURIComponent(hunkId)}/viewed`, { viewed });
  },

  async setHunksViewed(key: string, hunkIds: string[], viewed: boolean): Promise<void> {
    if (MOCK) return mockApi.setHunksViewed(key, hunkIds, viewed);
    await post(`/prs/${encodeKey(key)}/hunks/viewed`, { hunkIds, viewed });
  },

  async setUnitViewed(key: string, unitId: string): Promise<void> {
    if (MOCK) return mockApi.setUnitViewed(key, unitId);
    await post(`/prs/${encodeKey(key)}/units/${encodeURIComponent(unitId)}/viewed`);
  },

  async patchUnit(key: string, unitId: string, patch: Partial<ReviewUnit>): Promise<void> {
    if (MOCK) return mockApi.patchUnit(key, unitId, patch);
    await post(`/prs/${encodeKey(key)}/units/${encodeURIComponent(unitId)}`, patch);
  },

  async ampStatus(key: string): Promise<AmpStatus> {
    if (MOCK) return mockApi.ampStatus(key);
    return request<AmpStatus>(`/prs/${encodeKey(key)}/amp`);
  },

  async setAmp(key: string, on: boolean | null): Promise<AmpStatus> {
    if (MOCK) return mockApi.setAmp(key, on);
    return post<AmpStatus>(`/prs/${encodeKey(key)}/amp`, { on });
  },

  async sendToAmp(key: string): Promise<AmpStatus> {
    if (MOCK) return mockApi.sendToAmp(key);
    return request<AmpStatus>(`/prs/${encodeKey(key)}/amp/send`, { method: "POST" });
  },

  async listComments(key: string): Promise<DraftComment[]> {
    if (MOCK) return mockApi.listComments(key);
    return unwrap<WireComment>(
      await request<unknown>(`/prs/${encodeKey(key)}/comments`),
      "comments",
    ).map(adaptComment);
  },

  /**
   * A file-level comment is a POST with no line at all — the server reads the
   * absence as the subject. `subjectType` rides along explicitly so a reader
   * of the request log does not have to infer it.
   */
  async addComment(key: string, input: AddCommentInput): Promise<DraftComment> {
    if (MOCK) return mockApi.addComment(key, input);
    // Everything the target carries goes over: the range (or the server sees a
    // one-line comment) and who it is for (or the server applies the PR's switch).
    const body =
      input.subjectType === "file"
        ? { file: input.file, body: input.body, subjectType: "file" as const }
        : {
            file: input.file,
            line: input.line,
            side: input.side,
            body: input.body,
            ...(input.startLine !== undefined ? { startLine: input.startLine, startSide: input.startSide ?? input.side } : {}),
          };
    const res = await post<{ comment: WireComment }>(`/prs/${encodeKey(key)}/comments`, {
      ...body,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      ...(input.audience ? { audience: input.audience } : {}),
    });
    return adaptComment(res.comment);
  },

  /** The PR's GitHub review threads (everyone's), live or from the server's cache. */
  async listThreads(key: string): Promise<ThreadsResponse> {
    if (MOCK) return mockApi.listThreads(key);
    const res = await request<ThreadsResponse>(`/prs/${encodeKey(key)}/threads`);
    return { ...res, threads: res.threads ?? [] };
  },

  async setReaction(key: string, commentId: string, content: ReactionContent, on: boolean): Promise<ReactResult> {
    if (MOCK) return mockApi.setReaction(key, commentId, content, on);
    return post<ReactResult>(`/prs/${encodeKey(key)}/comments/${encodeURIComponent(commentId)}/reactions`, { content, on });
  },

  /** People and teams to ask for a review: GitHub's suggestions, then whoever matches `q`. */
  async reviewerCandidates(key: string, q: string): Promise<ReviewerCandidate[]> {
    if (MOCK) return mockApi.reviewerCandidates(key, q);
    const res = await request<{ candidates: ReviewerCandidate[] }>(
      `/prs/${encodeKey(key)}/reviewers/candidates?q=${encodeURIComponent(q)}`,
    );
    return res.candidates;
  },

  /** Ask (or with `remove`, stop asking) users and teams to review; answers with the PR's reviewers now. */
  async setReviewRequests(key: string, who: { users: string[]; teams: string[] }, remove = false): Promise<Reviewer[]> {
    if (MOCK) return mockApi.setReviewRequests(key, who, remove);
    const res = await post<{ reviewers: Reviewer[] }>(`/prs/${encodeKey(key)}/reviewers`, { ...who, remove });
    return res.reviewers;
  },

  async setThreadResolved(key: string, id: string, resolved: boolean): Promise<ResolveThreadResult> {
    if (MOCK) return mockApi.setThreadResolved(key, id, resolved);
    return post<ResolveThreadResult>(
      `/prs/${encodeKey(key)}/threads/${encodeURIComponent(id)}/${resolved ? "resolve" : "unresolve"}`,
    );
  },

  /**
   * `confirm` is only ever sent for an already-submitted (public) comment, and
   * only after the reader confirmed in the UI — the server rejects it otherwise
   * with `confirm_required_public_edit`.
   */
  async editComment(
    key: string,
    input: { id: string; body: string; confirm?: boolean },
  ): Promise<EditCommentResult> {
    if (MOCK) return mockApi.editComment(key, input);
    const res = await patch<{ comment: WireComment; remote: EditCommentResult["remote"] }>(
      `/prs/${encodeKey(key)}/comments/${encodeURIComponent(input.id)}`,
      { body: input.body, ...(input.confirm ? { confirm: true } : {}) },
    );
    return { comment: adaptComment(res.comment), remote: res.remote ?? null };
  },

  /** Move a draft between "for GitHub" and "for agent". */
  async setCommentAudience(key: string, id: string, audience: CommentAudience): Promise<EditCommentResult> {
    if (MOCK) return mockApi.setCommentAudience(key, id, audience);
    const res = await patch<{ comment: WireComment; remote: EditCommentResult["remote"] }>(
      `/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}`,
      { audience },
    );
    return { comment: adaptComment(res.comment), remote: res.remote ?? null };
  },

  /** Post one GitHub draft as a public comment right now, outside any review. */
  async publishComment(key: string, id: string): Promise<PublishCommentResult> {
    if (MOCK) return mockApi.publishComment(key, id);
    const res = await post<{ comment: WireComment; url?: string }>(
      `/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}/publish`,
      { confirm: true },
    );
    return { comment: adaptComment(res.comment), url: res.url };
  },

  async deleteComment(key: string, id: string): Promise<void> {
    if (MOCK) return mockApi.deleteComment(key, id);
    await del(`/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}`);
  },

  /** The trash: deleted drafts the server still keeps restorable. */
  async listDeletedComments(key: string): Promise<DeletedComment[]> {
    if (MOCK) return mockApi.listDeletedComments(key);
    const res = await request<{ deleted?: (WireComment & { deletedAt: string; deletedBy: CommentActor })[] }>(
      `/prs/${encodeKey(key)}/comments`,
    );
    return (res.deleted ?? []).map((c) => ({
      ...adaptComment(c),
      deletedAt: c.deletedAt,
      deletedBy: c.deletedBy,
    }));
  },

  /** Comments set aside: out of the review until restored or deleted. */
  async listArchivedComments(key: string): Promise<ArchivedComment[]> {
    if (MOCK) return mockApi.listArchivedComments(key);
    const res = await request<{ archived?: (WireComment & { archivedAt: string })[] }>(`/prs/${encodeKey(key)}/comments`);
    return (res.archived ?? []).map((c) => ({ ...adaptComment(c), archivedAt: c.archivedAt }));
  },

  async archiveComments(key: string, ids: string[]): Promise<ArchiveCommentsResult> {
    if (MOCK) return mockApi.archiveComments(key, ids);
    return post<ArchiveCommentsResult>(`/prs/${encodeKey(key)}/comments/archive`, { ids });
  },

  async restoreArchivedComment(key: string, id: string): Promise<DraftComment> {
    if (MOCK) return mockApi.restoreArchivedComment(key, id);
    const res = await post<{ comment: WireComment }>(
      `/prs/${encodeKey(key)}/comments/archived/${encodeURIComponent(id)}/restore`,
    );
    return adaptComment(res.comment);
  },

  async deleteArchivedComment(key: string, id: string): Promise<void> {
    if (MOCK) return mockApi.deleteArchivedComment(key, id);
    await del(`/prs/${encodeKey(key)}/comments/archived/${encodeURIComponent(id)}`);
  },

  /** Put a deleted draft back (same id, still a draft). */
  async restoreComment(key: string, id: string): Promise<DraftComment> {
    if (MOCK) return mockApi.restoreComment(key, id);
    const res = await post<{ comment: WireComment }>(
      `/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}/restore`,
    );
    return adaptComment(res.comment);
  },

  /** Go back to the body a draft had before its latest edit. */
  async undoCommentEdit(key: string, id: string): Promise<DraftComment> {
    if (MOCK) return mockApi.undoCommentEdit(key, id);
    const res = await post<{ comment: WireComment }>(
      `/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}/undo-edit`,
    );
    return adaptComment(res.comment);
  },

  /** Move a draft's anchor — the accept step of "Suggest new anchor", or a manual re-anchor. */
  async moveComment(
    key: string,
    input: { id: string; line?: number; file?: string },
  ): Promise<EditCommentResult> {
    if (MOCK) return mockApi.moveComment(key, input);
    const { id, ...patchBody } = input;
    const res = await patch<{ comment: WireComment }>(
      `/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}`,
      patchBody,
    );
    return { comment: adaptComment(res.comment), remote: null };
  },

  /**
   * Ask a one-shot model run to propose a new anchor for a draft comment that
   * fell outside the current diff. Never applies anything — see
   * `moveComment` for the apply step.
   */
  async proposeReanchor(key: string, id: string): Promise<ReanchorResult> {
    if (MOCK) return mockApi.proposeReanchor(key, id);
    return post<ReanchorResult>(`/prs/${encodeKey(key)}/comments/${encodeURIComponent(id)}/reanchor`);
  },

  /* ---------------------------------------------------------- attachments */

  /** The PR's attachments, uploaded or not — what maps a GitHub asset URL back to its local copy. */
  async listAttachments(key: string): Promise<Attachment[]> {
    if (MOCK) return mockApi.listAttachments(key);
    const res = await request<{ attachments?: Attachment[] }>(`/prs/${encodeKey(key)}/attachments`);
    return res.attachments ?? [];
  },

  /**
   * Store a picture on the local server. Raw file as the body, the name in
   * the query: nothing goes to GitHub until the draft is pushed.
   */
  async uploadAttachment(key: string, file: File): Promise<Attachment> {
    if (MOCK) return mockApi.uploadAttachment(key, file);
    const res = await request<{ attachment: Attachment }>(
      `/prs/${encodeKey(key)}/attachments?name=${encodeURIComponent(file.name || "image")}`,
      { method: "POST", body: file, headers: { "content-type": file.type || "application/octet-stream" } },
    );
    return res.attachment;
  },

  /** Drop a local attachment nothing refers to (409 while a comment still does). */
  async deleteAttachment(key: string, id: string): Promise<void> {
    if (MOCK) return mockApi.deleteAttachment(key, id);
    await del(`/prs/${encodeKey(key)}/attachments/${encodeURIComponent(id)}`);
  },

  /* ------------------------------------------------------ review lifecycle */

  async getReview(key: string): Promise<ReviewStatus> {
    if (MOCK) return mockApi.getReview(key);
    return adaptReview(await request<WireReviewStatus>(`/prs/${encodeKey(key)}/review`));
  },

  async saveReviewBody(key: string, body: string): Promise<void> {
    if (MOCK) return mockApi.saveReviewBody(key, body);
    await post(`/prs/${encodeKey(key)}/review`, { body });
  },

  /**
   * `confirm: true` is required by the server; sending it is the API-level
   * counterpart of the UI's explicit confirmation step. Never send it from a
   * code path the reader did not deliberately trigger.
   */
  async submitReview(
    key: string,
    input: { event: ReviewEvent; body?: string },
    onStep?: (step: SubmitStep) => void,
  ): Promise<SubmitReviewResult> {
    if (MOCK) return mockApi.submitReview(key, input, onStep);
    // Streamed: each step arrives as it starts, the result or the error last.
    const res = await fetch(`/api/prs/${encodeKey(key)}/review/submit`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ ...input, confirm: true }),
    });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => "");
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* not JSON: the text is the message */
      }
      const code = typeof body === "object" && body && "error" in body ? String((body as { error: unknown }).error) : text;
      throw new ApiError(code || `${res.status} ${res.statusText}`, res.status, body);
    }
    for await (const frame of readSseStream(res.body)) {
      if (frame.event === "step") {
        const step = frameJson<SubmitStep>(frame);
        if (step) onStep?.(step);
      } else if (frame.event === "result") {
        const result = frameJson<SubmitReviewResult>(frame);
        if (result) return result;
      } else if (frame.event === "error") {
        const e = frameJson<{ error: string; detail?: unknown; status: number }>(frame);
        throw new ApiError(e?.error ?? "submit_failed", e?.status ?? 500, e);
      }
    }
    throw new ApiError("The submit ended without a result; check the PR on GitHub", 502, null);
  },

  async discardPendingReview(key: string): Promise<DiscardPendingResult> {
    if (MOCK) return mockApi.discardPendingReview(key);
    return del<DiscardPendingResult>(`/prs/${encodeKey(key)}/review/pending`);
  },

  /* -------------------------------------------------------- analysis jobs */

  async getAnalysisJob(key: string): Promise<AnalysisJob | null> {
    if (MOCK) return mockApi.getAnalysisJob(key);
    const res = await request<{ job: AnalysisJob | null }>(`/prs/${encodeKey(key)}/analysis`);
    return res.job ?? null;
  },

  /** 409 when one is already queued or running — the caller surfaces that as-is. */
  async startAnalysis(key: string, opts: { fresh?: boolean } = {}): Promise<AnalysisJob> {
    if (MOCK) return mockApi.startAnalysis(key, opts);
    const res = await post<{ job: AnalysisJob }>(`/prs/${encodeKey(key)}/analysis`, opts.fresh ? { fresh: true } : {});
    return res.job;
  },

  async cancelAnalysis(key: string): Promise<AnalysisJob> {
    if (MOCK) return mockApi.cancelAnalysis(key);
    const res = await del<{ job: AnalysisJob }>(`/prs/${encodeKey(key)}/analysis`);
    return res.job;
  },

  /** Forget the "archived, so this revision wasn't analyzed" note. */
  async dismissAnalysisPending(key: string): Promise<void> {
    if (MOCK) return mockApi.dismissAnalysisPending(key);
    await del(`/prs/${encodeKey(key)}/analysis/pending`);
  },

  /**
   * Subscribe to job transitions for one PR. Returns the unsubscribe function.
   * Reconnection is the browser's job for EventSource; the mock re-emits from
   * its own in-memory job runner.
   */
  subscribeAnalysis(key: string, onJob: (job: AnalysisJob, replay?: boolean) => void, onComments?: () => void): () => void {
    if (MOCK) return mockApi.subscribeAnalysis(key, onJob);
    if (typeof EventSource === "undefined") return () => {};
    const source = new EventSource(`/api/prs/${encodeKey(key)}/events`);
    const handler = (e: MessageEvent) => {
      try {
        const parsed = JSON.parse(e.data) as { job?: AnalysisJob; replay?: boolean } | AnalysisJob;
        const job = (parsed as { job?: AnalysisJob }).job ?? (parsed as AnalysisJob);
        if (job && typeof job.status === "string") onJob(job, (parsed as { replay?: boolean }).replay === true);
      } catch {
        /* a malformed frame is not worth breaking the subscription over */
      }
    };
    const commentsHandler = () => onComments?.();
    source.addEventListener("comments", commentsHandler);
    source.addEventListener("analysis-job", handler as EventListener);
    return () => {
      source.removeEventListener("comments", commentsHandler);
      source.removeEventListener("analysis-job", handler as EventListener);
      source.close();
    };
  },

  /* ------------------------------------------------- Purview-to-Purview share */

  /**
   * Download the current analysis. Fetched as a blob (rather than a plain
   * navigation) so a failure — no analysis yet, PR unknown — surfaces as a
   * catchable error instead of the browser silently rendering the JSON error
   * body. `filename` follows the server's `Content-Disposition` when present.
   */
  async exportAnalysis(key: string): Promise<{ filename: string; blob: Blob }> {
    if (MOCK) return mockApi.exportAnalysis(key);
    const res = await fetch(`/api/prs/${encodeKey(key)}/analysis/export`);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        /* not JSON; keep the raw text */
      }
      const message =
        (typeof body === "object" && body && "error" in body && String((body as any).error)) ||
        text ||
        `${res.status} ${res.statusText}`;
      throw new ApiError(message, res.status, body);
    }
    const disposition = res.headers.get("content-disposition") ?? "";
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match?.[1] ?? `${key.replace(/\//g, "-")}-analysis.json`;
    return { filename, blob: await res.blob() };
  },

  /** Parsed file contents go straight over the wire; the server validates the envelope. */
  async importAnalysis(key: string, envelope: unknown): Promise<AnalysisImportReport> {
    if (MOCK) return mockApi.importAnalysis(key, envelope);
    const res = await post<{ report: AnalysisImportReport }>(
      `/prs/${encodeKey(key)}/analysis/import`,
      envelope,
    );
    return res.report;
  },

  /**
   * Post (or update) the canonical `purview-analysis` comment on the PR's own
   * conversation tab — a public write, gated behind an explicit UI confirm.
   */
  async shareAnalysisToPr(key: string): Promise<ShareAnalysisResult> {
    if (MOCK) return mockApi.shareAnalysisToPr(key);
    return post<ShareAnalysisResult>(`/prs/${encodeKey(key)}/analysis/shared`);
  },

  /** Import the newest marked comment on the PR's own conversation tab. */
  async importAnalysisFromPr(key: string): Promise<ImportFromPrResult> {
    if (MOCK) return mockApi.importAnalysisFromPr(key);
    return post<ImportFromPrResult>(`/prs/${encodeKey(key)}/analysis/shared/import`);
  },

  /**
   * Cheap read-only probe: is there a shared analysis on this PR? Called on
   * demand only (the PR-view banner, once, when there is no local analysis
   * and no live job) — never polled.
   */
  async getSharedAnalysis(key: string): Promise<SharedAnalysisProbe> {
    if (MOCK) return mockApi.getSharedAnalysis(key);
    return request<SharedAnalysisProbe>(`/prs/${encodeKey(key)}/analysis/shared`);
  },

  /* ------------------------------------------------------------------ chat */

  async getChat(key: string): Promise<ChatState> {
    if (MOCK) return mockApi.getChat(key);
    return request<ChatState>(`/prs/${encodeKey(key)}/chat`);
  },

  /**
   * Pin the conversation's agent. It applies to the next message; the server
   * resumes the same session under a new model, so nothing is lost — a
   * different harness starts a new session (`restartedSession`).
   */
  async setChatAgent(key: string, agent: ChatAgentSelection | null): Promise<ChatAgentResult> {
    if (MOCK) return mockApi.setChatAgent(key, agent);
    return post<ChatAgentResult>(`/prs/${encodeKey(key)}/chat/agent`, { agent });
  },

  async clearChat(key: string): Promise<void> {
    if (MOCK) return mockApi.clearChat(key);
    await del(`/prs/${encodeKey(key)}/chat`);
  },

  /**
   * Send a message and consume the reply stream.
   *
   * This cannot use EventSource (it is a POST with a body), so the response is
   * read as a byte stream and decoded by the parser in lib/sse.ts. Both the
   * real server and the mock hand back a ReadableStream of the same wire text,
   * so exactly one decoding path is exercised in either mode.
   */
  async streamChat(
    key: string,
    input: { text: string; refs?: ChatRef[] },
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await consumeChatStream(
      MOCK ? mockApi.streamChat(key, input, signal) : fetchChatStream(`/prs/${encodeKey(key)}/chat`, input, signal),
      onEvent,
      signal,
    );
  },

  /**
   * Stop the turn in flight. Resolves once the server has finalized it — the
   * reply so far is persisted as an `interrupted` message and the running
   * stream ends with that same `done` — so a send right after is accepted.
   * 409 `chat_idle` when nothing is running.
   */
  async stopChat(key: string): Promise<StopChatResult> {
    if (MOCK) return mockApi.stopChat(key);
    return post<StopChatResult>(`/prs/${encodeKey(key)}/chat/stop`);
  },

  /**
   * The shell one-liner that opens Claude Code in this PR's coding worktree,
   * with the chat as context. Loopback-only on the server; 409s `chat_busy` /
   * `coding_checkout_unavailable`.
   */
  async chatHandoff(key: string): Promise<ChatHandoff> {
    if (MOCK) return mockApi.chatHandoff(key);
    return post<ChatHandoff>(`/prs/${encodeKey(key)}/chat/handoff`);
  },

  /**
   * Discard a message and everything after it. The session id always comes
   * back cleared — the next turn replays what's kept (see chat.ts on the
   * server) rather than resuming.
   */
  async rewindChat(key: string, index: number): Promise<RewindChatResult> {
    if (MOCK) return mockApi.rewindChat(key, index);
    return post<RewindChatResult>(`/prs/${encodeKey(key)}/chat/rewind`, { index });
  },

  /**
   * Edit a previously sent user message: the server rewinds to it, then
   * resends it with the new text/refs. Streams exactly like `streamChat`.
   */
  async streamEditChat(
    key: string,
    input: { index: number; text: string; refs?: ChatRef[] },
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await consumeChatStream(
      MOCK
        ? mockApi.streamEditChat(key, input, signal)
        : fetchChatStream(`/prs/${encodeKey(key)}/chat/edit`, input, signal),
      onEvent,
      signal,
    );
  },
};

/** POST to a chat-streaming route and hand back its raw SSE body. */
async function fetchChatStream(
  path: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const res = await fetch(`/api${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(input),
    signal,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ApiError(text || `${res.status} ${res.statusText}`, res.status, text);
  }
  if (!res.body) throw new ApiError("The chat response carried no body", 500, null);
  return res.body;
}

/** Decode an SSE body (real or mocked) into `ChatStreamEvent`s, shared by every chat-streaming call. */
async function consumeChatStream(
  body: ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>,
  onEvent: (event: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  for await (const frame of readSseStream(await body, signal)) {
    const event = decodeChatFrame(frame.event, frame.data);
    if (event) onEvent(event);
  }
}

/** Map one SSE frame onto the chat event union; unknown frames are ignored. */
export function decodeChatFrame(event: string, data: string): ChatStreamEvent | null {
  const payload = frameJson<Record<string, unknown>>({ event, data });
  switch (event) {
    case "delta": {
      const text = typeof payload?.text === "string" ? payload.text : null;
      return text === null ? null : { type: "delta", text };
    }
    case "tool": {
      const name = typeof payload?.name === "string" ? payload.name : null;
      if (!name) return null;
      const kind = payload?.kind;
      return {
        type: "tool",
        name,
        detail: typeof payload?.detail === "string" ? payload.detail : undefined,
        kind: TOOL_KINDS.includes(kind as ToolKind) ? (kind as ToolKind) : undefined,
      };
    }
    case "done": {
      const message = payload?.message as ChatMessage | undefined;
      if (!message || typeof message.text !== "string") return null;
      return { type: "done", message: { ...message, role: message.role ?? "assistant" } };
    }
    case "error":
      return {
        type: "error",
        error: typeof payload?.error === "string" ? payload.error : "The chat stream failed",
      };
    default:
      return null;
  }
}
