import { useEffect, useRef } from "react";
import { errorText } from "./errors";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from "@tanstack/react-query";
import { api } from "./client";
import { skippedHunkIds } from "../lib/diffModel";
import { applyArchive, applyRepoArchive, stackOf } from "../lib/prList";
import { stalenessPollInterval } from "../lib/staleness";
import { normalizeTag } from "../lib/tags";
import type {
  ArchivedCleanupResult,
  AnalysisImportReport,
  AnalysisJob,
  Attachment,
  RevisionLineChanges,
  DiscardPendingResult,
  DiscardRevisionResult,
  AddCommentInput,
  DeletedComment,
  ArchivedComment,
  DraftComment,
  EditCommentResult,
  AgentsInfo,
  GlobalConfig,
  HarnessManifest,
  GlobalConfigPatch,
  ImportFromPrResult,
  ImportCandidatesResult,
  ImportReviewsRequest,
  ImportReviewsResult,
  ImportSource,
  LanAccess,
  MigrationReport,
  PrDetail,
  Reviewer,
  ReviewerCandidate,
  PrListEntry,
  ReanchorResult,
  ResolveThreadResult,
  ReactionContent,
  ReactResult,
  ThreadsResponse,
  RepoConfig,
  RepoConfigPatch,
  PrGithubState,
  RepoRemovalSummary,
  PrRemovalResult,
  RepoSummary,
  ReviewEvent,
  ReviewStatus,
  ReviewUnit,
  ShareAnalysisResult,
  SetGeneratedResult,
  SharedAnalysisProbe,
  Staleness,
  SubmitReviewResult,
  SubmitStep,
  SyncResult,
  VersionInfo,
  SkillManifest,
  SkillTarget,
  SkillTargets,
  CommentAudience,
  PublishCommentResult,
  AmpStatus,
} from "./types";

export const qk = {
  prs: ["prs"] as const,
  repos: ["repos"] as const,
  repoConfig: (rkey: string) => ["repo-config", rkey] as const,
  repoRemoval: (rkey: string) => ["repo-removal", rkey] as const,
  config: ["config"] as const,
  agents: ["agents"] as const,
  lan: ["lan"] as const,
  version: ["version"] as const,
  skillManifest: ["skill-manifest"] as const,
  skillTargets: ["skill-targets"] as const,
  pr: (key: string) => ["pr", key] as const,
  comments: (key: string) => ["comments", key] as const,
  amp: (key: string) => ["amp", key] as const,
  /** under qk.comments, so every comments invalidation refreshes the trash too */
  deletedComments: (key: string) => ["comments", key, "deleted"] as const,
  archivedComments: (key: string) => ["comments", key, "archived"] as const,
  /**
   * Under qk.comments too: whatever changes Purview's comments (push, submit,
   * discard, a reply, an edit mirrored to GitHub) changes the threads.
   */
  threads: (key: string) => ["comments", key, "threads"] as const,
  /** Under qk.comments: a push uploads attachments and rewrites the bodies that use them. */
  attachments: (key: string) => ["comments", key, "attachments"] as const,
  review: (key: string) => ["review", key] as const,
  analysisJob: (key: string) => ["analysis-job", key] as const,
  staleness: (key: string) => ["staleness", key] as const,
  lineChanges: (key: string, n: number, currentRevision: number) =>
    ["line-changes", key, n, currentRevision] as const,
};

/**
 * The lines each highlighted revision changed (for the changelog highlight):
 * one query per revision, so adding or dropping one refetches nothing else.
 * Keyed on the current revision too: the forward mapping moves only when the
 * PR does. `data` waits for every revision; `failed` names the first that
 * didn't load.
 */
export function useRevisionsLineChanges(key: string, revisions: readonly number[], currentRevision: number) {
  return useQueries({
    queries: revisions.map((revision) => ({
      queryKey: qk.lineChanges(key, revision, currentRevision),
      queryFn: () => api.revisionLineChanges(key, revision),
      enabled: Boolean(key),
      staleTime: Infinity,
      retry: false,
    })),
    // Structurally shared by the observer, so an unchanged set keeps its identity.
    combine: (results) => {
      const at = results.findIndex((r) => r.error);
      const failed = at === -1 ? null : { revision: revisions[at], error: results[at].error as Error };
      const loaded = results.every((r, i) => r.data?.revision === revisions[i]);
      return {
        data: loaded && results.length > 0 ? results.map((r) => r.data as RevisionLineChanges) : null,
        failed,
      };
    },
  });
}

export function usePrs() {
  return useQuery<PrListEntry[]>({
    queryKey: qk.prs,
    queryFn: api.listPrs,
    // The list has no event stream of its own: poll fast while an analysis
    // runs (its chips move by the second), and otherwise once a minute so the
    // server's background status sweep (review-watch) reaches an open page.
    // React Query pauses the interval while the tab is hidden; coming back to
    // it refetches at once.
    refetchInterval: (query) =>
      (query.state.data ?? []).some(
        (p) => p.analysisJob?.status === "queued" || p.analysisJob?.status === "running",
      )
        ? 3000
        : 60_000,
    refetchOnWindowFocus: true,
  });
}

export function useAddPr() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (url: string) => api.addPr(url),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.prs });
      // an add can bring an archived PR back, which moves the repo's counts
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

/**
 * Archiving is local-only and instantaneous in the UI: the row jumps into (or
 * out of) the repo group's disclosure before the request lands, and rolls back
 * if the server refuses.
 */
export function useSetArchived() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ key, archived }: { key: string; archived: boolean }) =>
      api.setArchived(key, archived),
    onMutate: async ({ key, archived }) => {
      await qc.cancelQueries({ queryKey: qk.prs });
      const previous = qc.getQueryData<PrListEntry[]>(qk.prs);
      if (previous) qc.setQueryData(qk.prs, applyArchive(previous, key, archived));
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.prs, ctx.previous);
    },
    onSettled: (_d, _e, { key }) => {
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
    },
  });
}

/**
 * Archive or unarchive many PRs at once (a repo's merged and closed ones, or
 * the home list's selection). Optimistic like the single archive: every row
 * moves at once, and all of them roll back if any request fails.
 */
export function useArchiveMany() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ keys, archived = true }: { keys: string[]; archived?: boolean }) => {
      await Promise.all(keys.map((key) => api.setArchived(key, archived)));
    },
    onMutate: async ({ keys, archived = true }) => {
      await qc.cancelQueries({ queryKey: qk.prs });
      const previous = qc.getQueryData<PrListEntry[]>(qk.prs);
      if (previous) {
        qc.setQueryData(
          qk.prs,
          keys.reduce((list, key) => applyArchive(list, key, archived), previous),
        );
      }
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.prs, ctx.previous);
    },
    onSettled: (_d, _e, { keys }) => {
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
      for (const key of keys) void qc.invalidateQueries({ queryKey: qk.pr(key) });
    },
  });
}

/* ------------------------------------------------------------------ repos */

export function useRepos() {
  return useQuery<RepoSummary[]>({ queryKey: qk.repos, queryFn: api.listRepos });
}

/**
 * Archive or unarchive a whole repo — optimistic like a PR's archive: the
 * group moves into (or out of) "archived repos" before the request lands.
 */
export function useSetRepoArchived() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ rkey, archived }: { rkey: string; archived: boolean }) =>
      api.setRepoArchived(rkey, archived),
    onMutate: async ({ rkey, archived }) => {
      await qc.cancelQueries({ queryKey: qk.prs });
      await qc.cancelQueries({ queryKey: qk.repos });
      const previous = qc.getQueryData<PrListEntry[]>(qk.prs);
      const previousRepos = qc.getQueryData<RepoSummary[]>(qk.repos);
      if (previous) qc.setQueryData(qk.prs, applyRepoArchive(previous, rkey, archived));
      if (previousRepos) {
        qc.setQueryData(
          qk.repos,
          previousRepos.map((r) =>
            `${r.host}/${r.owner}/${r.repo}` === rkey ? { ...r, archived } : r,
          ),
        );
      }
      return { previous, previousRepos };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.prs, ctx.previous);
      if (ctx?.previousRepos) qc.setQueryData(qk.repos, ctx.previousRepos);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
      // Any open PR of the repo: its header chip reads the repo flag.
      void qc.invalidateQueries({ queryKey: ["pr"] });
    },
  });
}

/** What removing a repo would lose. Fetched only while the confirm is open. */
export function useRepoRemoval(rkey: string, enabled: boolean) {
  return useQuery<RepoRemovalSummary>({
    queryKey: qk.repoRemoval(rkey),
    queryFn: () => api.repoRemoval(rkey),
    enabled: Boolean(rkey) && enabled,
    staleTime: 0,
    retry: false,
  });
}

/** Delete all local state for a repo. Not optimistic: it is destructive. */
export function useRemoveRepo(rkey: string) {
  const qc = useQueryClient();
  return useMutation<void, Error, void>({
    mutationFn: () => api.removeRepo(rkey),
    onSuccess: () => {
      qc.removeQueries({ queryKey: qk.repoConfig(rkey) });
      qc.removeQueries({ queryKey: qk.repoRemoval(rkey) });
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
    // A refusal (busy) may be stale by now: re-read what blocks it.
    onError: () => void qc.invalidateQueries({ queryKey: qk.repoRemoval(rkey) }),
  });
}

/**
 * Stop tracking one PR and delete its local state. Not optimistic: it is
 * destructive. No event announces it, so the list and the PR's own queries
 * are dropped here.
 */
export function useDeletePr(key: string) {
  const qc = useQueryClient();
  return useMutation<PrRemovalResult, Error, void>({
    mutationFn: () => api.deletePr(key),
    onSuccess: () => {
      for (const k of [qk.pr(key), qk.comments(key), qk.review(key), qk.analysisJob(key), qk.staleness(key), qk.amp(key)]) {
        qc.removeQueries({ queryKey: k });
      }
      qc.removeQueries({ queryKey: ["line-changes", key] });
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

/** What removing several PRs did: the ones gone, and each refusal with the server's reason. */
export interface PrsRemoval {
  removed: string[];
  failed: { key: string; message: string }[];
}

/**
 * Remove several PRs from Purview, one request each so a refusal (an analysis
 * running on one) leaves the others removed.
 */
export function useDeletePrs() {
  const qc = useQueryClient();
  return useMutation<PrsRemoval, Error, string[]>({
    mutationFn: async (keys) => {
      const result: PrsRemoval = { removed: [], failed: [] };
      for (const key of keys) {
        try {
          await api.deletePr(key);
          result.removed.push(key);
        } catch (err) {
          result.failed.push({ key, message: errorText(err) || (err as Error).message });
        }
      }
      return result;
    },
    onSuccess: ({ removed }) => forgetPrs(qc, removed),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

/** Drop a removed PR's own queries; the list and repos are invalidated apart. */
function forgetPrs(qc: ReturnType<typeof useQueryClient>, keys: string[]): void {
  for (const key of keys) {
    for (const k of [qk.pr(key), qk.comments(key), qk.review(key), qk.analysisJob(key), qk.staleness(key), qk.amp(key)]) {
      qc.removeQueries({ queryKey: k });
    }
    qc.removeQueries({ queryKey: ["line-changes", key] });
  }
}

/**
 * The archived-PR cleanup: `dryRun` only asks what would go (nothing to
 * invalidate); the real run drops each removed PR's queries like
 * `useDeletePrs`.
 */
export function useCleanupArchivedPrs() {
  const qc = useQueryClient();
  return useMutation<ArchivedCleanupResult, Error, { archivedBefore: string; dryRun: boolean }>({
    mutationFn: (body) => api.cleanupArchivedPrs(body),
    onSuccess: (result) => {
      if (result.dryRun) return;
      forgetPrs(qc, result.removed.map((r) => r.key));
    },
    onSettled: (_r, _e, body) => {
      if (body.dryRun) return;
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

export function useRepoConfig(rkey: string) {
  return useQuery<RepoConfig>({
    queryKey: qk.repoConfig(rkey),
    queryFn: () => api.getRepoConfig(rkey),
    enabled: Boolean(rkey),
    retry: false,
  });
}

/**
 * A partial PUT. The server answers with the whole (re-layered) config, so the
 * response seeds the cache directly instead of triggering a refetch.
 */
export function useSaveRepoConfig(rkey: string) {
  const qc = useQueryClient();
  return useMutation<RepoConfig, Error, RepoConfigPatch>({
    mutationFn: (patch) => api.saveRepoConfig(rkey, patch),
    onSuccess: (config) => {
      qc.setQueryData(qk.repoConfig(rkey), config);
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

/** Look up what an import would find; on demand, so it is a mutation. */
export function useImportCandidates(
  rkey: string,
): UseMutationResult<ImportCandidatesResult, Error, { days: number; sources: ImportSource[] }> {
  return useMutation({
    mutationFn: ({ days, sources }) => api.getImportCandidates(rkey, days, sources),
  });
}

/**
 * Bulk-import PRs for a repo. Invalidates the PR list (new rows appear) and
 * the repo list (prCount/archivedCount move).
 */
export function useImportReviews(
  rkey: string,
): UseMutationResult<ImportReviewsResult, Error, ImportReviewsRequest> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ImportReviewsRequest) => api.importReviews(rkey, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

/* ----------------------------------------------------------- global config */

/** The harnesses the server can run. Fixed for the server's lifetime. */
export function useAgents() {
  return useQuery<AgentsInfo>({ queryKey: qk.agents, queryFn: api.getAgents, staleTime: Infinity, retry: false });
}

/** A harness's manifest (the default harness's when `harness` is absent), once loaded. */
export function useHarness(harness?: string | null): HarnessManifest | undefined {
  const { data } = useAgents();
  const id = harness ?? data?.default;
  return data?.harnesses.find((h) => h.id === id);
}

/**
 * Agent ids that name no harness here but a known agent: comments by the
 * removed Claude Code (Legacy) harness, and by Claude Code sessions outside
 * Purview, which the Purview skill has name themselves `claude-code`.
 */
const KNOWN_AGENTS: Record<string, string> = { "claude-code": "Claude" };

/**
 * What copy calls an agent: its harness's `agentName` ("Claude"). Neutral
 * until the manifests load, or for an agent this server does not know.
 */
export function useAgentName(harness?: string | null): string {
  return useHarness(harness)?.agentName ?? (harness ? KNOWN_AGENTS[harness] : undefined) ?? "the agent";
}

export function useGlobalConfig() {
  return useQuery<GlobalConfig>({ queryKey: qk.config, queryFn: api.getConfig, retry: false });
}

/**
 * Writing the machine-wide defaults moves what every repo inherits, so the
 * per-repo configs are invalidated along with this one.
 */
export function useSaveGlobalConfig() {
  const qc = useQueryClient();
  return useMutation<GlobalConfig, Error, GlobalConfigPatch>({
    mutationFn: (patch) => api.saveConfig(patch),
    onSuccess: (config) => {
      qc.setQueryData(qk.config, config);
      void qc.invalidateQueries({ queryKey: ["repo-config"] });
      // `updateCheck` changes what /api/version reports.
      void qc.invalidateQueries({ queryKey: qk.version });
    },
  });
}

/* ------------------------------------------------------------- LAN access */

/**
 * The QR code and the URL behind it. The endpoint is loopback-only, so this
 * 403s when the app is itself being read over the LAN — which is the point:
 * the token cannot be fetched by anything holding it.
 */
export function useSkillManifest() {
  return useQuery<SkillManifest>({ queryKey: qk.skillManifest, queryFn: api.getSkillManifest, retry: false, staleTime: 60_000 });
}

/** Where the skill can be installed in the server's home, and what each place holds. */
export function useSkillTargets() {
  return useQuery<SkillTargets>({ queryKey: qk.skillTargets, queryFn: api.getSkillTargets, retry: false });
}

/** Install or update the skill in the named places; answers with the list as it now stands. */
export function useInstallSkill() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (targets: SkillTarget["id"][]) => api.installSkill(targets),
    onSuccess: (data) => qc.setQueryData(qk.skillTargets, data),
  });
}

export function useVersion() {
  return useQuery<VersionInfo>({ queryKey: qk.version, queryFn: api.getVersion, retry: false, staleTime: 60_000 });
}

/** Closing "What's new": the server remembers, and the cached payload is updated in place. */
/** "Check now" in About: a forced check, folded into the cached version info. */
export function useCheckForUpdate(): UseMutationResult<{ latest: string | null; checkedAt: string | null }, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.checkForUpdate(),
    onSuccess: (r) => qc.setQueryData<VersionInfo>(qk.version, (v) => (v ? { ...v, ...r } : v)),
  });
}

export function useMarkVersionSeen(): UseMutationResult<{ lastSeen: string }, Error, string> {
  const qc = useQueryClient();
  return useMutation<{ lastSeen: string }, Error, string>({
    mutationFn: (version) => api.markVersionSeen(version),
    onSuccess: ({ lastSeen }) =>
      qc.setQueryData<VersionInfo>(qk.version, (v) => (v ? { ...v, lastSeen, unseen: [] } : v)),
  });
}

export function useLanAccess() {
  return useQuery<LanAccess>({ queryKey: qk.lan, queryFn: api.getLan, retry: false });
}

/** Answers with the whole payload, so it needs no refetch. */
export function useRegenerateLanToken(): UseMutationResult<LanAccess, Error, void> {
  const qc = useQueryClient();
  return useMutation<LanAccess, Error, void>({
    mutationFn: () => api.regenerateLanToken(),
    onSuccess: (lan) => qc.setQueryData(qk.lan, lan),
  });
}

export function usePr(key: string) {
  return useQuery<PrDetail>({
    queryKey: qk.pr(key),
    queryFn: () => api.getPr(key),
    enabled: Boolean(key),
  });
}

function recomputeRollups(detail: PrDetail): PrDetail {
  const files: NonNullable<PrDetail["state"]["files"]> = {};
  // As the server: hunks the analysis marked skippable are not reading work.
  const skip = skippedHunkIds(detail.state.units);
  for (const f of detail.files.files) {
    const counted = f.hunks.filter((h) => !skip.has(h.id));
    const viewedHunks = counted.filter((h) => detail.state.hunks[h.id]?.viewed).length;
    files[f.path] = {
      viewed: counted.length > 0 && viewedHunks === counted.length,
      viewedHunks,
      totalHunks: counted.length,
      syncedToGitHub: detail.state.files?.[f.path]?.syncedToGitHub,
    };
  }
  return { ...detail, state: { ...detail.state, files } };
}

/** Optimistic viewed toggle: flip locally, roll back on failure, reconcile on settle. */
export function useSetHunkViewed(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ hunkId, viewed }: { hunkId: string; viewed: boolean }) =>
      api.setHunkViewed(key, hunkId, viewed),
    onMutate: async ({ hunkId, viewed }) => {
      await qc.cancelQueries({ queryKey: qk.pr(key) });
      const previous = qc.getQueryData<PrDetail>(qk.pr(key));
      if (previous) {
        const prevState = previous.state.hunks[hunkId] ?? {
          viewed: false,
          changedSinceViewed: false,
        };
        const next: PrDetail = {
          ...previous,
          state: {
            ...previous.state,
            hunks: {
              ...previous.state.hunks,
              [hunkId]: {
                ...prevState,
                viewed,
                viewedAtRevision: viewed ? previous.state.revision : undefined,
                changedSinceViewed: viewed ? prevState.changedSinceViewed : false,
              },
            },
          },
        };
        qc.setQueryData(qk.pr(key), recomputeRollups(next));
      }
      return { previous };
    },
    onError: (_err, _vars, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.pr(key), ctx.previous);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.pr(key) }),
  });
}

/** Optimistic batch toggle for the per-file checkbox; same contract as useSetHunkViewed. */
export function useSetHunksViewed(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ hunkIds, viewed }: { hunkIds: string[]; viewed: boolean }) =>
      api.setHunksViewed(key, hunkIds, viewed),
    onMutate: async ({ hunkIds, viewed }) => {
      await qc.cancelQueries({ queryKey: qk.pr(key) });
      const previous = qc.getQueryData<PrDetail>(qk.pr(key));
      if (previous) {
        const hunks = { ...previous.state.hunks };
        for (const id of hunkIds) {
          const prev = hunks[id] ?? { viewed: false, changedSinceViewed: false };
          hunks[id] = {
            ...prev,
            viewed,
            viewedAtRevision: viewed ? previous.state.revision : undefined,
            changedSinceViewed: viewed ? prev.changedSinceViewed : false,
          };
        }
        qc.setQueryData(qk.pr(key), recomputeRollups({ ...previous, state: { ...previous.state, hunks } }));
      }
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.pr(key), ctx.previous);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.pr(key) }),
  });
}

export function useSetUnitViewed(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (unitId: string) => api.setUnitViewed(key, unitId),
    onMutate: async (unitId) => {
      await qc.cancelQueries({ queryKey: qk.pr(key) });
      const previous = qc.getQueryData<PrDetail>(qk.pr(key));
      if (previous) {
        const unit = previous.state.units.find((u) => u.id === unitId);
        if (unit) {
          const hunks = { ...previous.state.hunks };
          for (const { id } of unit.hunks) {
            hunks[id] = {
              ...(hunks[id] ?? { viewed: false, changedSinceViewed: false }),
              viewed: true,
              viewedAtRevision: previous.state.revision,
            };
          }
          qc.setQueryData(
            qk.pr(key),
            recomputeRollups({ ...previous, state: { ...previous.state, hunks } }),
          );
        }
      }
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.pr(key), ctx.previous);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.pr(key) }),
  });
}

export function usePatchUnit(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ unitId, patch }: { unitId: string; patch: Partial<ReviewUnit> }) =>
      api.patchUnit(key, unitId, patch),
    onMutate: async ({ unitId, patch }) => {
      await qc.cancelQueries({ queryKey: qk.pr(key) });
      const previous = qc.getQueryData<PrDetail>(qk.pr(key));
      if (previous) {
        qc.setQueryData<PrDetail>(qk.pr(key), {
          ...previous,
          state: {
            ...previous.state,
            units: previous.state.units.map((u) => (u.id === unitId ? { ...u, ...patch } : u)),
          },
        });
      }
      return { previous };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.pr(key), ctx.previous);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.pr(key) }),
  });
}

/**
 * "Not generated" / "Treat as generated" on one file. The server rewrites the
 * repo's patterns and rebuilds the generated unit, so everything derived from
 * the PR's units goes stale: the PR itself, its list row (progress), the
 * review readiness and the repo config the patterns live in.
 */
export function useSetGenerated(
  key: string,
): UseMutationResult<SetGeneratedResult, Error, { path: string; generated: boolean }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ path, generated }) => api.setGenerated(key, path, generated),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
      void qc.invalidateQueries({ queryKey: ["repo-config"] });
    },
  });
}

export function useRefresh(key: string): UseMutationResult<MigrationReport, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.refresh(key),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.prs });
      // A refresh that lands a new revision can auto-queue an analysis; pick
      // that job up right away so the banner goes live without a reload.
      void qc.invalidateQueries({ queryKey: qk.analysisJob(key) });
      // We just fetched upstream, so whatever the check last said is spent.
      void qc.invalidateQueries({ queryKey: qk.staleness(key) });
    },
  });
}

/**
 * Drop the latest revision. Everything derived from it goes stale at once: the
 * PR (state falls back a revision), the list row, the review readiness, the
 * last run's record (removed with the revision) and the staleness answer
 * (it compared GitHub against the discarded head).
 */
export function useDiscardRevision(
  key: string,
): UseMutationResult<DiscardRevisionResult, Error, number> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (revision: number) => api.discardRevision(key, revision),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
      void qc.invalidateQueries({ queryKey: qk.analysisJob(key) });
      void qc.invalidateQueries({ queryKey: qk.staleness(key) });
    },
  });
}

/**
 * "Did this PR move upstream?" — checked on mount, whenever the tab becomes
 * visible again, and on a slow interval for PRs that can still grow commits.
 *
 * The server caches the answer for a minute and never fails the request, so
 * the cost of the extra checks is bounded and a broken `gh` stays invisible.
 * React Query pauses `refetchInterval` while the document is hidden, which is
 * exactly the "while visible" the interval is meant to be.
 */
export function useStaleness(key: string, prState?: PrGithubState | null) {
  const query = useQuery<Staleness>({
    queryKey: qk.staleness(key),
    queryFn: () => api.staleness(key),
    enabled: Boolean(key),
    // The window-focus refetch is done by hand below so it keys off
    // visibilitychange only, and never fires twice for one return to the tab.
    refetchOnWindowFocus: false,
    // The PR's lifecycle state usually arrives *in* the answer, so the
    // interval is decided per tick off whatever the last one reported.
    refetchInterval: (query) =>
      stalenessPollInterval(
        prState ?? query.state.data?.upstreamState ?? query.state.data?.localState ?? null,
      ),
    retry: false,
  });

  // A state/review-decision change is already written server-side by the
  // check itself; pull it into the PR view and the list rather than asking
  // for a refresh.
  const qc = useQueryClient();
  const metaUpdatedAt = query.data?.metaUpdated ? query.data.checkedAt : null;
  useEffect(() => {
    if (!key || !metaUpdatedAt) return;
    void qc.invalidateQueries({ queryKey: qk.pr(key) });
    void qc.invalidateQueries({ queryKey: qk.prs });
  }, [key, metaUpdatedAt, qc]);

  const refetch = query.refetch;
  useEffect(() => {
    if (!key) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refetch();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [key, refetch]);

  return query;
}

export function useSync(key: string): UseMutationResult<SyncResult, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.sync(key),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/**
 * The PR's Amp thread, its switch and its last send.
 * Re-read while a send runs, and whenever the notes change, since a save is
 * what sends them.
 */
export function useAmpStatus(key: string) {
  return useQuery<AmpStatus>({
    queryKey: qk.amp(key),
    queryFn: () => api.ampStatus(key),
    enabled: Boolean(key),
    retry: false,
    refetchInterval: (q) => (q.state.data?.sending ? 1_500 : 15_000),
  });
}

/** Flip the PR's Amp switch; null goes back to Settings' default. */
export function useSetAmp(key: string) {
  const qc = useQueryClient();
  return useMutation<AmpStatus, Error, boolean | null>({
    mutationFn: (on) => api.setAmp(key, on),
    onSuccess: (status) => qc.setQueryData(qk.amp(key), status),
  });
}

export function useSendToAmp(key: string) {
  const qc = useQueryClient();
  return useMutation<AmpStatus, Error, void>({
    mutationFn: () => api.sendToAmp(key),
    onSuccess: (status) => {
      qc.setQueryData(qk.amp(key), status);
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
    },
  });
}

export function useComments(key: string) {
  return useQuery<DraftComment[]>({
    queryKey: qk.comments(key),
    queryFn: () => api.listComments(key),
    enabled: Boolean(key),
  });
}

/**
 * The PR's GitHub review threads. Polled once a minute while the page is
 * visible (react-query pauses the interval while hidden) and re-read on focus:
 * other people reply on GitHub, not here.
 */
export function useThreads(key: string) {
  return useQuery<ThreadsResponse>({
    queryKey: qk.threads(key),
    queryFn: () => api.listThreads(key),
    enabled: Boolean(key),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
    retry: false,
  });
}

/** Apply GitHub's fresh counts to every view of the comment. */
export function useReact(key: string): UseMutationResult<ReactResult, Error, { id: string; content: ReactionContent; on: boolean }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, content, on }) => api.setReaction(key, id, content, on),
    onSuccess: ({ comment }) => {
      qc.setQueryData<ThreadsResponse>(qk.threads(key), (cur) => cur ? {
        ...cur,
        threads: cur.threads.map((t) => ({
          ...t,
          comments: t.comments.map((c) => c.id === comment.id ? { ...c, ...comment } : c),
        })),
      } : cur);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.threads(key) }),
  });
}

/**
 * Resolve / unresolve, applied to the cached threads as soon as GitHub says
 * so (no optimistic flip: the toggle is quick, and a refusal should not blink).
 */
export function useResolveThread(
  key: string,
): UseMutationResult<ResolveThreadResult, Error, { id: string; resolved: boolean }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, resolved }: { id: string; resolved: boolean }) => api.setThreadResolved(key, id, resolved),
    onSuccess: ({ thread }) => {
      qc.setQueryData<ThreadsResponse>(qk.threads(key), (cur) =>
        cur ? { ...cur, threads: cur.threads.map((t) => (t.id === thread.id ? { ...t, ...thread } : t)) } : cur,
      );
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.threads(key) }),
  });
}

/** The PR's attachments (pushed ones carry their GitHub URL), for previews. */
export function useAttachments(key: string) {
  return useQuery<Attachment[]>({
    queryKey: qk.attachments(key),
    queryFn: () => api.listAttachments(key),
    staleTime: 30_000,
    // An editor outside a PR page (no AttachmentContext) has no store to ask.
    enabled: key !== "",
  });
}

export function useUploadAttachment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (file: File) => api.uploadAttachment(key, file),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.attachments(key) }),
  });
}

export function useDeleteAttachment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteAttachment(key, id),
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.attachments(key) }),
  });
}

export function useAddComment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AddCommentInput) => api.addComment(key, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/**
 * Optimistic body edit. The new text lands in the drawer and the finish-review
 * list immediately and is rolled back if the server refuses (empty body, a
 * public comment awaiting confirmation, an unknown id…).
 */
export function useEditComment(
  key: string,
): UseMutationResult<EditCommentResult, Error, { id: string; body: string; confirm?: boolean }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; body: string; confirm?: boolean }) =>
      api.editComment(key, input),
    onMutate: async ({ id, body }) => {
      await qc.cancelQueries({ queryKey: qk.comments(key) });
      await qc.cancelQueries({ queryKey: qk.review(key) });
      const previousComments = qc.getQueryData<DraftComment[]>(qk.comments(key));
      const previousReview = qc.getQueryData<ReviewStatus>(qk.review(key));
      if (previousComments) {
        qc.setQueryData<DraftComment[]>(
          qk.comments(key),
          previousComments.map((c) => (c.id === id ? { ...c, body } : c)),
        );
      }
      if (previousReview) {
        qc.setQueryData<ReviewStatus>(qk.review(key), {
          ...previousReview,
          included: previousReview.included.map((c) => (c.id === id ? { ...c, body } : c)),
        });
      }
      return { previousComments, previousReview };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previousComments) qc.setQueryData(qk.comments(key), ctx.previousComments);
      if (ctx?.previousReview) qc.setQueryData(qk.review(key), ctx.previousReview);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/**
 * Move a draft between "for GitHub" and "for agent": optimistic, since the
 * drawer re-files the card at once and the server only refuses when the
 * comment is no longer a draft.
 */
export function useSetCommentAudience(
  key: string,
): UseMutationResult<EditCommentResult, Error, { id: string; audience: CommentAudience }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, audience }: { id: string; audience: CommentAudience }) =>
      api.setCommentAudience(key, id, audience),
    onMutate: async ({ id, audience }) => {
      await qc.cancelQueries({ queryKey: qk.comments(key) });
      const previousComments = qc.getQueryData<DraftComment[]>(qk.comments(key));
      if (previousComments) {
        qc.setQueryData<DraftComment[]>(
          qk.comments(key),
          previousComments.map((c) => (c.id === id ? { ...c, audience } : c)),
        );
      }
      return { previousComments };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previousComments) qc.setQueryData(qk.comments(key), ctx.previousComments);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/** "Publish now": one GitHub draft posted publicly, outside any review. */
export function usePublishComment(key: string): UseMutationResult<PublishCommentResult, Error, string> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.publishComment(key, id),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
      void qc.invalidateQueries({ queryKey: qk.threads(key) });
    },
  });
}

/**
 * The PR's switch: who new comments are for. The server picks the default by
 * author (your own PRs: notes for an agent) and keeps the reader's flip on
 * the PR, so the CLI and the chat follow the same switch. Flipping applies
 * at once: it is used in the same breath (flip, type, save).
 */
export function useCommentAudience(key: string): {
  audience: CommentAudience;
  set: (audience: CommentAudience) => void;
  toggle: () => void;
  saving: boolean;
} {
  const qc = useQueryClient();
  const detail = useQuery<PrDetail>({ queryKey: qk.pr(key), queryFn: () => api.getPr(key), enabled: Boolean(key) });
  const audience: CommentAudience = detail.data?.commentAudience?.effective ?? "github";
  const lastFlip = useRef(0);
  const save = useMutation<
    { effective: CommentAudience; override: CommentAudience | null },
    Error,
    CommentAudience,
    { previous?: PrDetail; flip: number }
  >({
    mutationFn: (next) => api.setPrCommentAudience(key, next),
    onMutate: async (next) => {
      const flip = ++lastFlip.current;
      await qc.cancelQueries({ queryKey: qk.pr(key) });
      const previous = qc.getQueryData<PrDetail>(qk.pr(key));
      if (previous) qc.setQueryData<PrDetail>(qk.pr(key), { ...previous, commentAudience: { effective: next, override: next } });
      return { previous, flip };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous && ctx.flip === lastFlip.current) qc.setQueryData(qk.pr(key), ctx.previous);
    },
    onSuccess: (info, _next, ctx) => {
      // An answer to an older flip must not undo a newer one: the switch is
      // what the next save reads.
      if (ctx.flip !== lastFlip.current) return;
      qc.setQueryData<PrDetail>(qk.pr(key), (d) => (d ? { ...d, commentAudience: info } : d));
    },
  });
  const set = (next: CommentAudience) => {
    if (next !== audience) save.mutate(next);
  };
  return { audience, set, toggle: () => set(audience === "github" ? "agent" : "github"), saving: save.isPending };
}

/** Who could be asked to review this PR, for the picker; `q` narrows it. */
export function useReviewerCandidates(key: string, q: string, enabled: boolean) {
  return useQuery<ReviewerCandidate[]>({
    queryKey: ["reviewer-candidates", key, q],
    queryFn: () => api.reviewerCandidates(key, q),
    enabled: enabled && Boolean(key),
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
}

/**
 * Ask someone to review (asking one who already did is a re-request), or
 * stop asking. The answer is GitHub's reviewer list, written straight into
 * the PR and the list, so the cluster shows it at once.
 */
export function useReviewRequests(key: string) {
  const qc = useQueryClient();
  return useMutation<Reviewer[], Error, { users?: string[]; teams?: string[]; remove?: boolean }>({
    mutationFn: ({ users = [], teams = [], remove }) => api.setReviewRequests(key, { users, teams }, remove),
    onSuccess: (reviewers) => {
      qc.setQueryData<PrDetail>(qk.pr(key), (d) => (d ? { ...d, meta: { ...d.meta, reviewers } } : d));
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: ["reviewer-candidates", key] });
    },
  });
}

/** Deleted drafts the server still keeps restorable. */
export function useDeletedComments(key: string) {
  return useQuery<DeletedComment[]>({
    queryKey: qk.deletedComments(key),
    queryFn: () => api.listDeletedComments(key),
    enabled: Boolean(key),
  });
}

/** Comments set aside: out of the review until restored or deleted. */
export function useArchivedComments(key: string) {
  return useQuery<ArchivedComment[]>({
    queryKey: qk.archivedComments(key),
    queryFn: () => api.listArchivedComments(key),
    enabled: Boolean(key),
  });
}

export function useArchiveComments(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.archiveComments(key, ids),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

export function useRestoreArchivedComment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.restoreArchivedComment(key, id),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

export function useDeleteArchivedComment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteArchivedComment(key, id),
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.archivedComments(key) }),
  });
}

export function useRestoreComment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.restoreComment(key, id),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

export function useUndoCommentEdit(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.undoCommentEdit(key, id),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

export function useDeleteComment(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteComment(key, id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/**
 * Delete several comments. There is no bulk route, so it is
 * a few parallel single deletes; every one is attempted, and the first error
 * (if any) is thrown after the lists are refreshed, so a partial failure still
 * shows what is left.
 */
export function useDeleteComments(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const results = await Promise.allSettled(ids.map((id) => api.deleteComment(key, id)));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed.length > 0) {
        throw new Error(
          `${failed.length} of ${ids.length} not deleted (${(failed[0].reason as Error)?.message ?? "error"})`,
        );
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/** Apply the accepted "Suggest new anchor" proposal (or a manual reposition). */
export function useMoveComment(
  key: string,
): UseMutationResult<EditCommentResult, Error, { id: string; line?: number; file?: string }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; line?: number; file?: string }) =>
      api.moveComment(key, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
      void qc.invalidateQueries({ queryKey: qk.review(key) });
    },
  });
}

/**
 * "Suggest new anchor" itself — a read-only proposal, never applied. Not
 * cached: each click is a fresh model run.
 */
export function useProposeReanchor(
  key: string,
): UseMutationResult<ReanchorResult, Error, string> {
  return useMutation({
    mutationFn: (id: string) => api.proposeReanchor(key, id),
  });
}

/* -------------------------------------------------------- review lifecycle */

/**
 * The review status includes a live GitHub lookup for the pending review, so
 * it is deliberately not cached for long: it is opened on demand from the
 * finish-review panel and re-read after anything that can change it.
 */
export function useReview(key: string, enabled = true) {
  return useQuery<ReviewStatus>({
    queryKey: qk.review(key),
    queryFn: () => api.getReview(key),
    enabled: Boolean(key) && enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function useSaveReviewBody(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: string) => api.saveReviewBody(key, body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.review(key) }),
  });
}

/**
 * PRs with a submit in flight. While one runs, the server's "comments
 * changed" events are not acted on: the push rewrites comments.json several
 * times, and the cards would flip draft → pushed → submitted under the
 * reader. The submit reloads everything once, at the end.
 */
const submitting = new Set<string>();

/**
 * Submit, then reload everything the review touched (the review, comments
 * and GitHub threads, the PR and the list, the staleness check) before
 * resolving: the mutation stays pending, and the panel's checklist on its
 * last step, until the page has settled, so nothing moves after "sent".
 */
export function useSubmitReview(
  key: string,
): UseMutationResult<SubmitReviewResult, Error, { event: ReviewEvent; body?: string; onStep?: (step: SubmitStep) => void }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ onStep, ...input }) => {
      submitting.add(key);
      try {
        const result = await api.submitReview(key, input, onStep);
        onStep?.({ step: "reload" });
        // The server re-read the decision and the review request: the list's
        // "waiting on your review" and approval chips move with it.
        await Promise.all([
          qc.invalidateQueries({ queryKey: qk.review(key) }),
          qc.invalidateQueries({ queryKey: qk.comments(key) }),
          qc.invalidateQueries({ queryKey: qk.pr(key) }),
          qc.invalidateQueries({ queryKey: qk.prs }),
          qc.invalidateQueries({ queryKey: qk.staleness(key) }),
        ]);
        return result;
      } finally {
        submitting.delete(key);
      }
    },
    // A failed submit may have pushed some drafts: show where things are.
    onError: () => {
      void qc.invalidateQueries({ queryKey: qk.review(key) });
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
    },
  });
}

/* ------------------------------------------------------------ analysis job */

/**
 * The job for one PR. `/events` is the live source; this query seeds it and
 * acts as the fallback when the event stream is unavailable (hence the modest
 * polling interval while a job is in flight, and none at all when it is not).
 */
export function useAnalysisJob(key: string) {
  return useQuery<AnalysisJob | null>({
    queryKey: qk.analysisJob(key),
    queryFn: () => api.getAnalysisJob(key),
    enabled: Boolean(key),
    retry: false,
    refetchInterval: (query) => {
      const job = query.state.data;
      return job?.status === "queued" || job?.status === "running" ? 4000 : false;
    },
  });
}

/**
 * Subscribe to job transitions. A job reaching `done` means new analysis
 * landed, so the PR itself (and the list's unit counts) are refetched — that
 * is what makes the units appear on their own.
 */
export function useAnalysisEvents(key: string) {
  const qc = useQueryClient();
  const previous = useRef<AnalysisJob["status"] | null>(null);

  useEffect(() => {
    if (!key) return;
    previous.current = qc.getQueryData<AnalysisJob | null>(qk.analysisJob(key))?.status ?? null;
    const unsubscribe = api.subscribeAnalysis(key, (job, replay) => {
      qc.setQueryData(qk.analysisJob(key), job);
      const was = previous.current;
      previous.current = job.status;
      if (!replay && job.status === "done" && was !== "done") {
        void qc.invalidateQueries({ queryKey: qk.pr(key) });
        void qc.invalidateQueries({ queryKey: qk.prs });
      }
    }, () => {
      if (!submitting.has(key)) void qc.invalidateQueries({ queryKey: qk.comments(key) });
    });
    return unsubscribe;
  }, [key, qc]);
}

export function useStartAnalysis(
  key: string,
): UseMutationResult<AnalysisJob, Error, { fresh?: boolean } | void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (opts) => api.startAnalysis(key, opts ?? {}),
    onSuccess: (job) => {
      qc.setQueryData(qk.analysisJob(key), job);
      void qc.invalidateQueries({ queryKey: qk.prs });
    },
  });
}

/**
 * The archived-and-skipped banner's one action: take the PR off the shelf,
 * then run the analysis the refresh skipped. Sequential on purpose — if the
 * unarchive fails nothing is spent. The server runs it incrementally on its
 * own, since the PR already has units.
 */
export function useUnarchiveAndAnalyze(key: string): UseMutationResult<AnalysisJob, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      await api.setArchived(key, false);
      return api.startAnalysis(key);
    },
    onSuccess: (job) => qc.setQueryData(qk.analysisJob(key), job),
    // Settled, not success: the unarchive may have landed even if the start
    // then failed, and the view must reflect it either way.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.prs });
      void qc.invalidateQueries({ queryKey: qk.repos });
    },
  });
}

/** Forget the "archived, so this revision wasn't analyzed" note. */
export function useDismissAnalysisPending(key: string): UseMutationResult<void, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.dismissAnalysisPending(key),
    onMutate: () => {
      const prev = qc.getQueryData<PrDetail>(qk.pr(key));
      if (prev) qc.setQueryData(qk.pr(key), { ...prev, analysisPending: null });
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.pr(key) }),
  });
}

export function useCancelAnalysis(key: string): UseMutationResult<AnalysisJob, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.cancelAnalysis(key),
    onSuccess: (job) => {
      qc.setQueryData(qk.analysisJob(key), job);
      void qc.invalidateQueries({ queryKey: qk.prs });
    },
  });
}

/** Downloads the current analysis; the caller turns the blob into a save-as. */
export function useExportAnalysis(
  key: string,
): UseMutationResult<{ filename: string; blob: Blob }, Error, void> {
  return useMutation({ mutationFn: () => api.exportAnalysis(key) });
}

/** Replaces the current analysis with an imported envelope's units. */
export function useImportAnalysis(
  key: string,
): UseMutationResult<AnalysisImportReport, Error, unknown> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (envelope: unknown) => api.importAnalysis(key, envelope),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.prs });
    },
  });
}

/**
 * Posts (or updates) the canonical analysis comment on the PR itself — a
 * public write, so the caller gates this behind an explicit confirm step.
 */
export function useShareAnalysisToPr(
  key: string,
): UseMutationResult<ShareAnalysisResult, Error, void> {
  return useMutation({ mutationFn: () => api.shareAnalysisToPr(key) });
}

/** Replaces the current analysis with the one shared on the PR itself. */
export function useImportAnalysisFromPr(
  key: string,
): UseMutationResult<ImportFromPrResult, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.importAnalysisFromPr(key),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.pr(key) });
      void qc.invalidateQueries({ queryKey: qk.prs });
    },
  });
}

/**
 * A one-shot probe for a shared analysis, modeled as a mutation (not a
 * query) on purpose: the PR-view banner fires it exactly once, when it first
 * notices there is no local analysis and no live job, and never polls.
 */
export function useSharedAnalysisProbe(
  key: string,
): UseMutationResult<SharedAnalysisProbe, Error, void> {
  return useMutation({ mutationFn: () => api.getSharedAnalysis(key) });
}

export function useDiscardPendingReview(
  key: string,
): UseMutationResult<DiscardPendingResult, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.discardPendingReview(key),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.review(key) });
      void qc.invalidateQueries({ queryKey: qk.comments(key) });
    },
  });
}

/** Update both places that display a tag immediately, rolling back on failure. */
/**
 * Sets or clears a PR's tag; with `stack` the whole stack's (the keys come
 * from `stackOf` over the cached list, the same walk the server does).
 * Optimistic on the list and the detail, rolled back per key on failure.
 */
export function useSetPrTag(key: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tag, stack }: { tag: string | null; stack?: boolean }) => api.setPrTag(key, tag, stack === true),
    onMutate: async ({ tag, stack }) => {
      await Promise.all([qc.cancelQueries({ queryKey: qk.prs }), qc.cancelQueries({ queryKey: qk.pr(key) })]);
      const list = qc.getQueryData<PrListEntry[]>(qk.prs);
      const detail = qc.getQueryData<PrDetail>(qk.pr(key));
      const keys = new Set(stack && list ? stackOf(list, key) : [key]);
      const meta = (m: PrDetail["meta"]) => {
        const { tag: _drop, ...rest } = m;
        return tag === null ? rest : { ...rest, tag };
      };
      if (list) qc.setQueryData(qk.prs, list.map((p) => (keys.has(p.key) ? { ...p, meta: meta(p.meta) } : p)));
      if (detail) qc.setQueryData(qk.pr(key), { ...detail, meta: meta(detail.meta) });
      return { list, detail, keys };
    },
    onError: (_error, _vars, ctx) => {
      // Restore just the touched tags, preserving other concurrent row changes.
      const before = new Map(ctx?.list?.map((p) => [p.key, p.meta.tag]) ?? []);
      qc.setQueryData<PrListEntry[]>(qk.prs, (list) =>
        list?.map((p) => (ctx?.keys.has(p.key) ? { ...p, meta: { ...p.meta, tag: before.get(p.key) } } : p)),
      );
      if (ctx?.detail) qc.setQueryData<PrDetail>(qk.pr(key), (d) => (d ? { ...d, meta: { ...d.meta, tag: ctx.detail!.meta.tag } } : d));
    },
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: qk.prs }), qc.invalidateQueries({ queryKey: qk.pr(key) })]),
  });
}

/**
 * Rename a tag on every PR that has it. Optimistic on the list; every PR's
 * detail is refetched after, since any of them may carry it.
 */
export function useRenameTag() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ from, to }: { from: string; to: string }) => api.renameTag(from, to),
    onMutate: async ({ from, to }) => {
      await qc.cancelQueries({ queryKey: qk.prs });
      const list = qc.getQueryData<PrListEntry[]>(qk.prs);
      const tag = normalizeTag(to);
      if (list) qc.setQueryData(qk.prs, list.map((p) => (p.meta.tag === from ? { ...p, meta: { ...p.meta, tag } } : p)));
      return { list };
    },
    onError: (_error, _vars, ctx) => {
      if (ctx?.list) qc.setQueryData(qk.prs, ctx.list);
    },
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: qk.prs }), qc.invalidateQueries({ queryKey: ["pr"] })]),
  });
}

/** One tag (or none) on many PRs at once: the home list's selection. Optimistic, all rolled back if any request fails. */
export function useSetPrTags() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ keys, tag }: { keys: string[]; tag: string | null }) => {
      await Promise.all(keys.map((key) => api.setPrTag(key, tag)));
    },
    onMutate: async ({ keys, tag }) => {
      await qc.cancelQueries({ queryKey: qk.prs });
      const list = qc.getQueryData<PrListEntry[]>(qk.prs);
      const touched = new Set(keys);
      if (list) {
        qc.setQueryData(
          qk.prs,
          list.map((p) => {
            if (!touched.has(p.key)) return p;
            const { tag: _drop, ...rest } = p.meta;
            return { ...p, meta: tag === null ? rest : { ...rest, tag } };
          }),
        );
      }
      return { list, touched };
    },
    onError: (_error, _vars, ctx) => {
      const before = new Map(ctx?.list?.map((p) => [p.key, p.meta.tag]) ?? []);
      qc.setQueryData<PrListEntry[]>(qk.prs, (list) =>
        list?.map((p) => (ctx?.touched.has(p.key) ? { ...p, meta: { ...p.meta, tag: before.get(p.key) } } : p)),
      );
    },
    onSettled: (_d, _e, { keys }) =>
      Promise.all([qc.invalidateQueries({ queryKey: qk.prs }), ...keys.map((key) => qc.invalidateQueries({ queryKey: qk.pr(key) }))]),
  });
}

export function useEditors() {
  return useQuery({ queryKey: ["editors"], queryFn: api.getEditors, staleTime: Infinity });
}
