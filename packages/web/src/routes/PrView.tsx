import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import type {
  Attention,
  ArchitectureDeviation,
  AnalysisImportReport,
  ChatRef,
  FileEntry,
  MigrationReport,
  PrDetail,
  ReviewEvent,
  ReviewUnit,
  ShareAnalysisResult,
  SubmitReviewResult,
  SubmitStep,
  SyncResult, CommentAudience, ReactionContent } from "../api/types";
import { isGeneratedUnit, isJobLive } from "../api/types";
import {
  qk,
  useAddComment,
  useCommentAudience,
  usePublishComment,
  useSetCommentAudience,
  useAnalysisEvents,
  useAnalysisJob,
  useCancelAnalysis,
  useDismissAnalysisPending,
  useStartAnalysis,
  useSetArchived,
  useSetRepoArchived,
  useUnarchiveAndAnalyze,
  useComments,
  useDeleteComment,
  useDeletedComments,
  useRestoreComment,
  useUndoCommentEdit,
  useDeleteComments,
  useArchivedComments,
  useArchiveComments,
  useRestoreArchivedComment,
  useDeleteArchivedComment,
  useEditComment,
  useMoveComment,
  useProposeReanchor,
  useRevisionsLineChanges,
  useDiscardPendingReview,
  useDiscardRevision,
  useExportAnalysis,
  useImportAnalysis,
  useImportAnalysisFromPr,
  useShareAnalysisToPr,
  useSharedAnalysisProbe,
  usePatchUnit,
  usePr,
  useRefresh,
  useReview,
  useSaveReviewBody,
  useSetHunkViewed,
  useSetGenerated,
  useSetHunksViewed,
  useSetUnitViewed,
  useStaleness,
  useSubmitReview,
  useSync,
  useThreads,
  useResolveThread,
  useReact,
  useAddPr,
  useDeletePr,
  useRepoConfig,
  useAmpStatus,
} from "../api/hooks";
import { ApiError, errorText, isNetworkError } from "../api/errors";
import { AnalysisBanner, ArchivedSkipBanner } from "../components/Analysis";
import { ChatPanel } from "../components/ChatPanel";
import { FloatingChat } from "../components/FloatingChat";
import { FileStatusBadge, Progress, ViewedBox } from "../components/Chips";
import {
  CopyPathButton,
  DiffPane,
  type HeartMark,
  type HunkEntry,
} from "../components/DiffPane";
import {
  CommentComposer,
  DraftsDrawer,
  targetRef,
  targetToInput,
  commentRef,
  type CommentTarget,
  targetKey,
} from "../components/Drafts";
import { CommentBubble, InlineCommentList } from "../components/InlineComments";
import { hunkForLine, isLineInDiff } from "../lib/comments";
import { buildThreadGroups, remoteReplyTarget, replyTarget, type DisplayThread } from "../lib/threads";
import { Modal } from "../components/Modal";
import { ViewOptions } from "../components/ViewOptions";
import { showsReviewers } from "../components/Reviewers";
import { NotesSendToAmpContext, type CommentActionError } from "../components/CommentCard";
import { FileRows, UnitBrief, UnitEnd, bareFiles } from "../components/UnitBrief";
import { FinishReviewPanel } from "../components/FinishReview";
import { RightDock, type DockTab } from "../components/RightDock";
import { isForAgent } from "../lib/comments";
import { FileTree, fileTreeOrder } from "../components/FileTree";
import { IconArrowLeft, IconChevron, IconComment, IconExternal, IconFiles, IconOverview, IconRefresh, IconSpinner, IconUnit } from "../components/icons";
import { GeneratedFileMenu, GeneratedTag, GeneratedUnitFileList } from "../components/Generated";
import { generatedUnitFiles, workUnits } from "../lib/generated";
import {
  AnalysisImportConfirmPanel,
  AnalysisImportResultPanel,
  AutoImportedAnalysisPanel,
  ImportFromPrConfirmPanel,
  MigrationReportPanel,
  RemovePrConfirmPanel,
  ShareAnalysisConfirmPanel,
  ShareAnalysisResultPanel,
  SharedAnalysisBanner,
  SyncResultPanel,
} from "../components/Panels";
import { reviewProgressByAttention, reviewProgressByKind } from "../lib/reviewProgress";
import { fileChangeKind, type ChangeKind } from "../lib/changeMix";
import { FileKindIcon } from "../components/ChangeMix";
import { ReviewProgressBar } from "../components/ReviewProgressBar";
import { useUnsavedDrafts } from "../lib/unsavedDrafts";
import { Notice, NoticeStack, OfflineNotice } from "../components/Notices";
import { Overview } from "../components/Overview";
import { ruleCommentBody } from "../components/experiments/Architecture";
import { visibleDescription } from "../lib/summaryText";
import { TopBar } from "../components/TopBar";
import { UNPLACED_TITLE, UnitSidebar } from "../components/UnitSidebar";
import { SidebarRail } from "../components/SidebarRail";
import { DiffSearchBar } from "../components/DiffSearchBar";
import { orderUnitHunks, sortUnitsForDisplay, unitProgress } from "../lib/diffModel";
import { filesOf, heartOf, hunkIdsOf, skipOf } from "../lib/units";
import { unitDisplayNumbers } from "../lib/unitOrder";
import { buildDefinitionIndex } from "../lib/definitions";
import { repoLabel } from "../lib/agentExport";
import { rollbackMessage } from "../lib/rollback";
import { unitForHunk } from "../lib/diffSearch";
import { codeLinker, commentPlace, findingStops, hunkAtLine, nearestHunk, type CommentPlace } from "../lib/codeLinks";
import { useExperiment } from "../lib/experiments";
import {
  buildHighlight,
  changedUnitIds,
  highlightChipText,
  highlightSummaryText,
  revisionsLabel,
} from "../lib/revisionHighlight";
import { UNPLACED_ID, unplacedFiles, unplacedHunkIds } from "../lib/unplaced";
import { fileFromSearch, prPageTitle, unitFromSearch, viewFromSearch, withUnitParam, withViewParams } from "../lib/prUrl";
import { useDiffSearch, type SearchScope } from "../lib/useDiffSearch";
import { MiddleTruncate } from "../components/Truncate";
import { useChatFor } from "../lib/chat";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  useDiffViewPrefs,
  useSettings,
  useThreadFilters,
} from "../lib/settings";
import { latestVerdicts } from "../lib/reviews";
import { useSidebarMode } from "../lib/sidebarMode";
import { isStandalone, useFullscreen } from "../lib/useFullscreen";
import { stalenessTooltip } from "../lib/staleness";
import { AttachmentContext, CodeLinkContext, GlossaryContext, InlineMarkdown } from "../components/Markdown";
import { buildGlossary } from "../lib/glossary";
import { noteFor } from "../lib/shape";
import { useAttachmentScope } from "../components/Attachments";
import { isLoopbackHostname } from "../lib/chatHandoff";
import { FindingActionsContext, type FindingActions } from "../components/Findings";
import { UiText } from "../components/UiText";

/** No changelog highlight; one shared array, so nothing downstream sees a new one each render. */
const NO_REVISIONS: number[] = [];

export function PrView() {
  const params = useParams();
  const prKey = decodeURIComponent(params["*"] ?? "");
  // Handed over by the add flow (PrList) when adding imported a teammate's
  // shared analysis instead of running one — captured once so the notice
  // survives re-renders but not a page reload.
  const location = useLocation();
  const [autoImported, setAutoImported] = useState<{ author?: string; postedAt: string } | null>(
    () => (location.state as { sharedAnalysis?: { author?: string; postedAt: string } } | null)
      ?.sharedAnalysis ?? null,
  );

  const { data: detail, isLoading, error } = usePr(prKey);
  const { data: drafts = [] } = useComments(prKey);
  const threadsQuery = useThreads(prKey);
  const resolveThread = useResolveThread(prKey);
  const react = useReact(prKey);
  const threadFilters = useThreadFilters();
  // Who posted each review and conversation comment: a bot that only ever
  // posts there still gets its own switch in the thread filters.
  const postAuthors = useMemo(
    () => [...(threadsQuery.data?.reviews ?? []), ...(threadsQuery.data?.conversation ?? [])].map((p) => p.author),
    [threadsQuery.data],
  );
  const qc = useQueryClient();

  const setHunkViewed = useSetHunkViewed(prKey);
  const setHunksViewed = useSetHunksViewed(prKey);
  const setUnitViewed = useSetUnitViewed(prKey);
  // Rows are memoized, so they get a callback that stays the same and reads
  // the current handler (set below, once markUnitViewed exists).
  const toggleUnitViewedRef = useRef<(unit: ReviewUnit, viewed: boolean) => void>(() => {});
  const toggleUnitViewed = useCallback(
    (unit: ReviewUnit, viewed: boolean) => toggleUnitViewedRef.current(unit, viewed),
    [],
  );
  const patchUnit = usePatchUnit(prKey);
  const setGenerated = useSetGenerated(prKey);
  const refresh = useRefresh(prKey);
  const sync = useSync(prKey);
  const addComment = useAddComment(prKey);
  const deleteComment = useDeleteComment(prKey);
  const deletedComments = useDeletedComments(prKey);
  const restoreComment = useRestoreComment(prKey);
  const undoCommentEdit = useUndoCommentEdit(prKey);
  const deleteComments = useDeleteComments(prKey);
  const archivedComments = useArchivedComments(prKey);
  const archiveComments = useArchiveComments(prKey);
  const restoreArchived = useRestoreArchivedComment(prKey);
  const deleteArchived = useDeleteArchivedComment(prKey);
  const editComment = useEditComment(prKey);
  const setAudience = useSetCommentAudience(prKey);
  const publishComment = usePublishComment(prKey);
  // The draft that just went public, for a few seconds: the drawer follows
  // it to its new group.
  const [justPublished, setJustPublished] = useState<string | null>(null);
  const publishNow = useCallback(
    (id: string) =>
      publishComment.mutate(id, {
        onSuccess: ({ comment }) => {
          setJustPublished(comment.id);
          window.setTimeout(() => setJustPublished((cur) => (cur === comment.id ? null : cur)), 3000);
        },
      }),
    [publishComment],
  );
  // The global switch: who new comments are for (web, CLI and chat alike).
  const audienceSwitch = useCommentAudience(prKey);
  const moveComment = useMoveComment(prKey);
  const proposeReanchor = useProposeReanchor(prKey);
  const saveReviewBody = useSaveReviewBody(prKey);
  const submitReview = useSubmitReview(prKey);
  const discardPending = useDiscardPendingReview(prKey);
  const discardRevision = useDiscardRevision(prKey);
  const startAnalysis = useStartAnalysis(prKey);
  const cancelAnalysis = useCancelAnalysis(prKey);
  const unarchiveAndAnalyze = useUnarchiveAndAnalyze(prKey);
  const setArchived = useSetArchived();
  const setRepoArchived = useSetRepoArchived();
  const deletePr = useDeletePr(prKey);
  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false);
  // Whether the repo's watcher may bring the PR back: asked only once the confirm is open.
  const removeRepoConfig = useRepoConfig(removeConfirmOpen ? prKey.split("/").slice(0, 3).join("/") : "");
  const dismissAnalysisPending = useDismissAnalysisPending(prKey);
  const exportAnalysis = useExportAnalysis(prKey);
  const importAnalysis = useImportAnalysis(prKey);
  const shareToPr = useShareAnalysisToPr(prKey);
  const importFromPr = useImportAnalysisFromPr(prKey);
  const sharedProbe = useSharedAnalysisProbe(prKey);

  // The event stream is what makes the banner live; the query is its seed and
  // its fallback.
  useAnalysisEvents(prKey);
  const analysisJob = useAnalysisJob(prKey);
  const chat = useChatFor(prKey);
  const quote = useCallback((ref: ChatRef) => chat.attachRef(ref), [chat.attachRef]);
  const reclassifyUnit = useCallback(
    (unitId: string, patch: Partial<ReviewUnit>) => patchUnit.mutate({ unitId, patch }),
    [patchUnit.mutate],
  );

  // The PR's own lifecycle state only reaches us through the check itself, and
  // that is enough: it decides whether the 5-minute interval is worth running
  // (a merged or closed PR grows no commits, so it is mount + focus only).
  const staleness = useStaleness(prKey);
  // Comment pictures: where editors upload to, and how bodies find their local copies.
  const attachmentScope = useAttachmentScope(prKey);
  // Notes for agents that go to an Amp thread by themselves: the Amp line says what waits.
  const amp = useAmpStatus(prKey).data;
  const notesSendToAmp = Boolean(amp?.mine && amp.on && amp.thread && amp.cli !== false);
  const stale = staleness.data?.stale === true;

  // Seeded from `?view=`, `?unit=` and `?file=` so a reload or a link opens
  // where it was; the unit and the file are validated against the real ones
  // once they load (see the effect below).
  const [tab, setTab] = useState<"units" | "files">(() =>
    viewFromSearch(location.search) === "files" ? "files" : "units",
  );
  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(() =>
    unitFromSearch(location.search),
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(() => fileFromSearch(location.search));

  // --- sidebar: collapsible column, or a floating drawer on a narrow/iPad
  // viewport ---------------------------------------------------------------
  const { settings, update: updateSettings } = useSettings();
  const sidebarMode = useSidebarMode();
  // Drawer state is transient by design: the persisted `sidebarCollapsed`
  // only governs column mode, so a drawer always starts (and, on switching
  // back to a drawer-sized viewport, resumes) closed.
  const [drawerOpen, setDrawerOpen] = useState(false);
  useEffect(() => {
    if (sidebarMode === "column") setDrawerOpen(false);
  }, [sidebarMode]);
  const sidebarCollapsed = settings.sidebarCollapsed;
  // The column's width: dragged at its right edge, remembered.
  const [sidebarDrag, setSidebarDrag] = useState<number | null>(null);
  const sidebarWidth = sidebarDrag ?? settings.sidebarColumnWidth;
  const startSidebarResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const left = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect().left;
    const onMove = (ev: MouseEvent) => setSidebarDrag(clampSidebarWidth(ev.clientX - left));
    const onUp = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      updateSettings({ sidebarColumnWidth: clampSidebarWidth(ev.clientX - left) });
      setSidebarDrag(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
  const toggleSidebar = useCallback(() => {
    if (sidebarMode === "drawer") setDrawerOpen((v) => !v);
    else updateSettings({ sidebarCollapsed: !sidebarCollapsed });
  }, [sidebarMode, sidebarCollapsed, updateSettings]);
  const openSidebar = useCallback(() => {
    if (sidebarMode === "drawer") setDrawerOpen(true);
    else updateSettings({ sidebarCollapsed: false });
  }, [sidebarMode, updateSettings]);
  // Selecting a unit or file from the drawer is "I found what I wanted" —
  // close it so the reader lands on the code. A column-mode select leaves the
  // sidebar exactly as it was.
  const selectUnitFromSidebar = useCallback(
    (unitId: string) => {
      setSelectedUnitId(unitId);
      if (sidebarMode === "drawer") setDrawerOpen(false);
    },
    [sidebarMode],
  );
  const selectFileFromSidebar = useCallback(
    (path: string) => {
      setSelectedPath(path);
      if (sidebarMode === "drawer") setDrawerOpen(false);
    },
    [sidebarMode],
  );
  // The rail is the collapsed/resting state, not a temporary overlay — picking
  // a unit from it doesn't open the drawer, it just selects (switching to the
  // units tab if the files tab was showing, since the rail is units-only).
  const selectUnitFromRail = useCallback((unitId: string) => {
    setSelectedUnitId(unitId);
    setTab("units");
  }, []);

  const fullscreen = useFullscreen();
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [standalone] = useState(isStandalone);
  const [focusedHunkId, setFocusedHunkId] = useState<string | null>(null);
  // The overview takes the sidebar's first tab, and the diff's room with it.
  // It opens by itself on a PR with nothing read yet, unless the link named a
  // view or a unit.
  const [overview, setOverview] = useState(() => viewFromSearch(location.search) === "overview");
  // A unit's deviation opens the Overview at its row; the nonce lets the same
  // one be opened again.
  const [deviationFocus, setDeviationFocus] = useState<{ index: number; nonce: number } | null>(null);
  const openDeviation = useCallback((index: number) => {
    setOverview(true);
    setDeviationFocus({ index, nonce: Date.now() });
  }, []);
  // The PR whose first view is picked; state, not a ref, so the URL follows that pick.
  const [viewDecidedFor, setViewDecidedFor] = useState<string | null>(null);
  // The right dock: comments, chat or review, one at a time. The chat's own
  // open flag (lib/chat.tsx, which attachRef and the composer flip) stays the
  // source of truth for its tab; the other two live here.
  const [dockTab, setDockTab] = useState<"comments" | "review" | null>(null);
  // The top bar's one toggle reopens whatever was on top last; the first time, the first tab.
  const [lastDockTab, setLastDockTab] = useState<DockTab>("chat");
  const [commentTarget, setCommentTarget] = useState<CommentTarget | null>(null);
  // The text lives here, not in the composer: drawn inline, the composer is a
  // virtualized row and unmounts when scrolled away.
  const [composerBody, setComposerBody] = useState("");
  const [composerPlaced, setComposerPlaced] = useState(false);
  // Opening another place puts the box's text away rather than losing it;
  // opening a place with text put away brings it back (lib/unsavedDrafts.ts).
  const unsaved = useUnsavedDrafts(prKey);
  const unsavedBodyFor = useRef(unsaved.bodyFor);
  unsavedBodyFor.current = unsaved.bodyFor;
  const unsavedTargets = useMemo(() => unsaved.list.map((u) => u.target), [unsaved.list]);
  const commentTargetKey = commentTarget ? targetKey(commentTarget) : null;
  useEffect(() => {
    setComposerBody(commentTarget ? unsavedBodyFor.current(commentTarget) : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentTargetKey]);
  /** Open the composer, assuming it goes inline; the diff says otherwise before paint. */
  const openComposer = useCallback(
    (target: CommentTarget | null) => {
      setComposerPlaced(true);
      setCommentTarget(target);
      // A refusal belongs to the box it came from, not to the next one opened.
      addComment.reset();
    },
    [addComment.reset],
  );
  // The files tab names the file in its own header rather than in the pane, so
  // that header is where its file-level comments live too.
  const [fileCommentsOpen, setFileCommentsOpen] = useState(false);
  const [report, setReport] = useState<MigrationReport | null>(null);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [submitResult, setSubmitResult] = useState<SubmitReviewResult | null>(null);
  const [submitStep, setSubmitStep] = useState<SubmitStep | null>(null);
  // "import analysis from file…" is two steps: a file is picked and parsed (armed, not
  // yet sent), then explicitly confirmed — it replaces the current analysis.
  const [pendingImport, setPendingImport] = useState<{ filename: string; envelope: unknown } | null>(
    null,
  );
  const [importParseError, setImportParseError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<AnalysisImportReport | null>(null);
  // "share analysis to PR" / "import analysis from PR" follow the same
  // confirm-then-act idiom as the file export/import above, just sourced from
  // the PR's own conversation tab.
  const [shareConfirmOpen, setShareConfirmOpen] = useState(false);
  const [shareResult, setShareResult] = useState<ShareAnalysisResult | null>(null);
  const [importFromPrConfirmOpen, setImportFromPrConfirmOpen] = useState(false);
  const [importFromPrResult, setImportFromPrResult] = useState<{
    report: AnalysisImportReport;
    author?: string;
    postedAt: string;
  } | null>(null);
  // Session-local: dismissing the shared-analysis banner is never persisted,
  // so it comes back on the next visit if it is still applicable.
  const [sharedBannerDismissed, setSharedBannerDismissed] = useState(false);
  const [dismissedFailure, setDismissedFailure] = useState<string | null>(null);
  // The probe fires once per PR, only once it is actually relevant (no local
  // analysis, no live job) — this guards against re-firing on every render.
  const probedForRef = useRef<string | null>(null);
  const { viewMode, setViewMode, toggleViewMode, wrap, setWrap, toggleWrap } = useDiffViewPrefs();
  const [narrow, setNarrow] = useState(false);

  // --- go to definition ---------------------------------------------------
  // A new object (even for a repeat target) is what re-triggers DiffPane's
  // scroll effect — see its own jumpToHunk handling.
  const [jumpToHunk, setJumpToHunk] = useState<{
    hunkId: string;
    nonce: number;
    line?: number;
    side?: "LEFT" | "RIGHT";
    addedIndex?: number;
    showComments?: boolean;
    openFlags?: boolean;
  } | null>(null);

  // --- header collapse ---------------------------------------------------
  // Once the reader is into the diff, the prose above it has done its job and
  // is only costing rows. `diffScrolled` is the pane's hysteretic report of
  // where it is; `peek` is a manual, temporary override for a reader who wants
  // the prose back without scrolling up. Neither is persisted: this is a
  // property of where you are, not a preference.
  const [diffScrolled, setDiffScrolled] = useState(false);
  const [peek, setPeek] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const onScrolledAway = useCallback((scrolled: boolean) => {
    setDiffScrolled(scrolled);
    setPeek(false);
  }, []);
  const headerCollapsed = diffScrolled && !peek;

  // What collapsing would hand the diff pane, for it to judge whether the
  // collapse would stick (see lib/headerCollapse.ts). The open height is read
  // live; the collapsed one can only be seen once it has happened, so it is
  // remembered — the smallest seen, since a mid-animation reading is always
  // taller. Until then the whole header counts, which errs toward keeping it.
  const headerRef = useRef<HTMLDivElement | null>(null);
  const headerRo = useRef<ResizeObserver | null>(null);
  const collapsedHeaderHeight = useRef(0);
  const setHeaderEl = useCallback((el: HTMLDivElement | null) => {
    headerRo.current?.disconnect();
    headerRo.current = null;
    headerRef.current = el;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.dataset.collapsed !== "true") return;
      const h = el.offsetHeight;
      const seen = collapsedHeaderHeight.current;
      if (h > 0 && (seen === 0 || h < seen)) collapsedHeaderHeight.current = h;
    });
    ro.observe(el);
    headerRo.current = ro;
  }, []);
  const collapsedDelta = useCallback(() => {
    const el = headerRef.current;
    if (!el || el.dataset.collapsed === "true") return 0;
    return Math.max(0, el.offsetHeight - collapsedHeaderHeight.current);
  }, []);

  // A peek is a glance, not a mode: the next real scroll ends it. The listener
  // only exists while peeking, and the 8px floor ignores the scroll the
  // re-expansion itself can provoke when the pane is near its bottom.
  useEffect(() => {
    if (!peek) return;
    const el = mainRef.current?.querySelector<HTMLElement>("[data-diff-scroller]");
    if (!el) return;
    const from = el.scrollTop;
    const onScroll = () => {
      if (Math.abs(el.scrollTop - from) > 8) setPeek(false);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [peek]);

  // Popped out, the chat floats over the page on its own and the dock is
  // left to comments and review; docked, it is one of the dock's tabs.
  const chatFloating = settings.chatMode === "float";
  // Only queried while the panel is open: it makes a live GitHub call.
  const dock: DockTab | null = chat.open && !chatFloating ? "chat" : dockTab;
  const reviewOpen = dock === "review";
  const openDock = (tab: DockTab) => {
    if (tab === "chat") {
      chat.openChat();
      if (!chatFloating) setLastDockTab(tab);
      return;
    }
    setLastDockTab(tab);
    if (!chatFloating) chat.closeChat();
    setDockTab(tab);
  };
  const closeDock = () => {
    if (!chatFloating) chat.closeChat();
    setDockTab(null);
  };
  const toggleDock = (tab: DockTab) => {
    // `c` on a floating chat: shown, it closes; closed or minimized, it shows.
    if (tab === "chat" && chatFloating) {
      if (chat.open && !chat.minimized) chat.closeChat();
      else chat.openChat();
      return;
    }
    if (dock === tab) closeDock();
    else openDock(tab);
  };
  const popOutChat = () => {
    updateSettings({ chatMode: "float" });
    // The chat was what the dock showed; out of it, the dock has nothing to show.
    setDockTab(null);
    if (lastDockTab === "chat") setLastDockTab("comments");
  };
  const dockChat = () => {
    updateSettings({ chatMode: "dock" });
    setLastDockTab("chat");
    chat.openChat();
  };
  const review = useReview(prKey, reviewOpen);

  // Both live in the same right-hand slot, and the chat is the one the reader
  // just asked for, so it wins.

  // The PR's concepts, explained wherever the guide, the diff or the chat names them.
  const concepts = detail?.state.concepts;
  const glossary = useMemo(() => buildGlossary(concepts), [concepts]);
  const units = useMemo(
    () => (detail ? [...detail.state.units].sort((a, b) => a.order - b.order) : []),
    [detail],
  );
  // The units that are review work: all but the generated-files unit, which
  // Purview builds before any analysis runs. "Has this PR been analyzed?",
  // "all units viewed" and the next-unit hop all ask about these.
  const analyzedUnits = useMemo(() => workUnits(units), [units]);

  // Hunks no live unit claims: the "Not in any unit" pseudo-unit, selected
  // through the reserved UNPLACED_ID in `selectedUnitId`. `unplacedAll` is the
  // raw count (the archived banner quotes it); `unplaced` is what the
  // sidebar/rail/diff pane offer, which is nothing until real units exist —
  // before the first analysis every hunk is "unplaced" and the analysis
  // banner already says so.
  const unplacedAll = useMemo(() => (detail ? unplacedHunkIds(detail) : []), [detail]);
  const unplaced = useMemo(
    () => (analyzedUnits.length ? unplacedAll : []),
    [analyzedUnits.length, unplacedAll],
  );
  const unplacedSet = useMemo(() => new Set(unplaced), [unplaced]);
  // Files with no hunks (pure renames, binaries) no unit holds: listed with
  // the pseudo-unit, nothing to read.
  const unplacedBare = useMemo(
    () => (detail && analyzedUnits.length ? unplacedFiles(detail) : []),
    [detail, analyzedUnits.length],
  );

  // "Since your last review": the PR-level filter down to the hunks that
  // changed after the revision the reader last submitted a review on.
  const [sinceReviewOn, setSinceReviewOn] = useState(false);
  const sinceChanged = useMemo(() => {
    const since = detail?.sinceReview;
    if (!sinceReviewOn || !since || since.changedHunkIds.length === 0) return null;
    return new Set(since.changedHunkIds);
  }, [sinceReviewOn, detail?.sinceReview]);
  const sinceUnitIds = useMemo(() => {
    if (!sinceChanged) return undefined;
    const ids = new Set(units.filter((u) => u.hunks.some((h) => sinceChanged.has(h.id))).map((u) => u.id));
    if (unplaced.some((h) => sinceChanged.has(h))) ids.add(UNPLACED_ID);
    return ids;
  }, [sinceChanged, units, unplaced]);
  const sincePaths = useMemo(() => {
    if (!sinceChanged || !detail) return undefined;
    return new Set(detail.files.files.filter((f) => f.hunks.some((h) => sinceChanged.has(h.id))).map((f) => f.path));
  }, [sinceChanged, detail]);
  const sinceUnitIdsRef = useRef(sinceUnitIds);
  sinceUnitIdsRef.current = sinceUnitIds;

  // A part of the sidebar's progress bar, clicked: the first unit of that
  // attention with something unread, in reading order; for skim, the hunks
  // no unit claims once every skim unit is read.
  const openNextUnreadOf = useCallback(
    (attention: Attention) => {
      if (!detail) return;
      const next = sortUnitsForDisplay(analyzedUnits).find((u) => {
        if (u.attention !== attention) return false;
        const p = unitProgress(detail, u);
        return p.viewed < p.total;
      });
      const unplacedUnread = attention === "skim" && unplaced.some((id) => !detail.state.hunks[id]?.viewed);
      if (!next && !unplacedUnread) return;
      setOverview(false);
      setTab("units");
      setSelectedUnitId(next ? next.id : UNPLACED_ID);
    },
    [detail, analyzedUnits, unplaced],
  );
  // After marking a unit viewed (units tab only), advance to the next unit
  // that still has unviewed hunks, in the sidebar's reading order
  // (must-read → skim → skip, each by `order`), wrapping around the top.
  // Reads the query cache directly rather than the render's `detail` closure
  // so it sees the optimistic update the mutation just applied.
  const advanceAfterUnitViewed = useCallback(
    (viewedUnitId: string) => {
      const latest = qc.getQueryData<PrDetail>(qk.pr(prKey));
      if (!latest) return;
      const ordered = sortUnitsForDisplay(latest.state.units);
      const idx = ordered.findIndex((u) => u.id === viewedUnitId);
      if (idx === -1 || ordered.length === 0) return;
      for (let i = 1; i <= ordered.length; i++) {
        const candidate = ordered[(idx + i) % ordered.length];
        if (sinceUnitIdsRef.current && !sinceUnitIdsRef.current.has(candidate.id)) continue;
        // Never hop into the generated files: they are there to be waved through.
        if (isGeneratedUnit(candidate)) continue;
        const p = unitProgress(latest, candidate);
        if (p.total > 0 && p.viewed < p.total) {
          setSelectedUnitId(candidate.id);
          return;
        }
      }
      // No unviewed unit remains anywhere — stay put; `allUnitsViewed` picks
      // this up reactively and shows the quiet indicator.
    },
    [qc, prKey],
  );

  // Viewing a unit's last unviewed hunk (v or its checkbox) finishes the
  // unit, and moves on the way "mark unit viewed" does.
  const advanceIfUnitDone = useCallback(
    (viewed: boolean) => {
      if (!viewed || tab !== "units" || !selectedUnitId) return;
      const latest = qc.getQueryData<PrDetail>(qk.pr(prKey));
      const unit = latest?.state.units.find((u) => u.id === selectedUnitId);
      if (!latest || !unit) return;
      const p = unitProgress(latest, unit);
      if (p.total > 0 && p.viewed === p.total) advanceAfterUnitViewed(unit.id);
    },
    [tab, selectedUnitId, qc, prKey, advanceAfterUnitViewed],
  );

  // Which revision each GitHub verdict covers is told against these.
  const revisionContext = useMemo(
    () =>
      detail
        ? {
            revisions: detail.state.revisions ?? [],
            current: detail.state.currentRevision ?? detail.state.revision,
          }
        : undefined,
    [detail],
  );

  // Whole-PR reading progress, shown quietly in the footer.
  // Generated files and lockfiles are left out: they are not review work.
  // The sidebar's bar: read by changed lines, per attention (lib/reviewProgress.ts).
  const readingProgress = useMemo(
    () => reviewProgressByAttention(detail?.files.files ?? [], detail?.state.hunks ?? {}, units),
    [detail, units],
  );
  const progressByKind = useMemo(
    () => reviewProgressByKind(detail?.files.files ?? [], detail?.state.hunks ?? {}, units),
    [detail, units],
  );


  useEffect(() => {
    if (!detail) return;
    // A linked unit that no longer exists (re-analyzed away, now a husk)
    // falls back to the first unit instead of an empty pane. The pseudo-unit
    // is left to its own effect below.
    setSelectedUnitId((cur) =>
      cur && (cur === UNPLACED_ID || units.some((u) => u.id === cur)) ? cur : (units[0]?.id ?? null),
    );
    setSelectedPath((cur) => cur ?? detail.files.files[0]?.path ?? null);
  }, [detail, units]);

  // A jump to a thread kept in the file's block opens it with the file.
  const openFileCommentsFor = useRef<string | null>(null);
  useEffect(() => {
    setFileCommentsOpen(openFileCommentsFor.current !== null && openFileCommentsFor.current === selectedPath);
    openFileCommentsFor.current = null;
  }, [selectedPath]);

  // An analysis just placed the last of them: the pseudo-unit is gone, so
  // land on the first real unit rather than an empty pane.
  const unplacedEmpty = unplaced.length === 0 && unplacedBare.length === 0;
  useEffect(() => {
    if (selectedUnitId === UNPLACED_ID && unplacedEmpty) setSelectedUnitId(units[0]?.id ?? null);
  }, [selectedUnitId, unplacedEmpty, units]);

  // "core#8505 · Process successive batch snapshots · Purview" in the tab.
  useEffect(() => {
    if (!detail) return;
    const previous = document.title;
    document.title = prPageTitle(detail.meta);
    return () => {
      document.title = previous;
    };
  }, [detail]);

  // The URL follows what is on screen: `?view=` (overview, guide, files),
  // the units' `?unit=` and the Files view's `?file=` (replace, not push, so
  // j/k through units doesn't bury the back button), and a reload or a copied
  // URL opens on it. Only while this page is the real location — never while
  // a settings modal sits over it, where navigating would close the modal.
  const navigate = useNavigate();
  const view = overview ? "overview" : tab;
  useEffect(() => {
    if (!detail) return;
    if (!window.location.pathname.startsWith("/pr/")) return;
    // Not before the first visit picks its view (see below): that choice is the one to keep.
    if (viewDecidedFor !== prKey) return;
    let next = withViewParams(location.search, view, selectedPath);
    if (view === "units") next = withUnitParam(next, selectedUnitId);
    if (next === location.search) return;
    navigate({ pathname: location.pathname, search: next, hash: location.hash }, { replace: true, state: location.state });
  }, [detail, prKey, viewDecidedFor, view, selectedUnitId, selectedPath, location.pathname, location.search, location.hash, location.state, navigate]);

  const selectedUnit = units.find((u) => u.id === selectedUnitId) ?? null;
  const unplacedSelected = selectedUnitId === UNPLACED_ID && !unplacedEmpty;

  // --- changelog highlight -------------------------------------------------
  // Clicking changelog rows highlights, in the diff, the lines those
  // revisions changed: each click toggles one revision in or out, and the
  // union shows in one color. It follows the reader from unit to unit (each
  // unit shows its own share of those changes, or says it has none) until
  // cleared; it shows on the units tab only, and a new revision drops it.
  // Held against the revision it was set at and derived from that, so a new
  // revision drops it in the same render; the effect then forgets it for good.
  const currentRevision = detail?.state.revision ?? 0;
  const [highlightFor, setHighlightFor] = useState<{
    /** ascending, never empty */
    revisions: number[];
    atRevision: number;
  } | null>(null);
  const highlightStale = highlightFor !== null && highlightFor.atRevision !== currentRevision;
  // The hunks it marks: the unit's, or the file's on the files tab.
  const highlightScope = useMemo(
    () =>
      tab === "units"
        ? selectedUnit
          ? hunkIdsOf(selectedUnit)
          : null
        : (detail?.files.files.find((f) => f.path === selectedPath)?.hunks.map((h) => h.id) ?? null),
    [tab, selectedUnit, selectedPath, detail],
  );
  const highlightRevisions =
    highlightFor && !highlightStale && highlightScope ? highlightFor.revisions : NO_REVISIONS;
  useEffect(() => {
    if (highlightStale) setHighlightFor(null);
  }, [highlightStale]);
  const clearHighlight = useCallback(() => setHighlightFor(null), []);
  const toggleHighlight = useCallback(
    (revision: number) =>
      setHighlightFor((prev) => {
        const held = prev && prev.atRevision === currentRevision ? prev.revisions : [];
        const next = held.includes(revision)
          ? held.filter((r) => r !== revision)
          : [...held, revision].sort((a, b) => a - b);
        return next.length ? { revisions: next, atRevision: currentRevision } : null;
      }),
    [currentRevision],
  );
  const highlightActive = highlightRevisions.length > 0;
  const lineChanges = useRevisionsLineChanges(prKey, highlightRevisions, currentRevision);
  const highlight = useMemo(() => {
    if (!highlightActive || !highlightScope || !lineChanges.data) return null;
    return buildHighlight(lineChanges.data, {
      hunkIds: highlightScope,
      unitId: tab === "units" ? selectedUnit?.id : undefined,
    });
  }, [highlightActive, highlightScope, lineChanges.data, tab, selectedUnit]);
  /**
   * A hunk's "changed since viewed (rN)": the same highlight, for every
   * revision after the one you read it in, so what changed is marked on the
   * code itself. Clicked again with that set showing, it clears.
   */
  const showChangesSince = useCallback(
    (viewedAt: number | undefined) => {
      const after = (detail?.state.revisions ?? [])
        .map((r) => r.revision)
        .filter((r) => r > (viewedAt ?? currentRevision - 1))
        .sort((a, b) => a - b);
      if (!after.length) return;
      setHighlightFor((prev) =>
        prev && prev.atRevision === currentRevision && prev.revisions.join() === after.join()
          ? null
          : { revisions: after, atRevision: currentRevision },
      );
    },
    [detail, currentRevision],
  );
  // The sidebar's "changed" badge: the units those revisions touched.
  const changedUnits = useMemo(
    () =>
      highlightActive && lineChanges.data
        ? { ids: changedUnitIds(lineChanges.data, units), tip: `Changed in ${revisionsLabel(highlightRevisions, " + ")}` }
        : undefined,
    [highlightActive, lineChanges.data, units, highlightRevisions],
  );

  // The composer's auto-attach chip follows whatever unit is in context; the
  // files tab has no such concept, so it sees null and shows nothing.
  const { setUnitContext } = chat;
  useEffect(() => {
    // The pseudo-unit is not a unit the chat can reference.
    setUnitContext(tab === "units" && selectedUnitId !== UNPLACED_ID ? selectedUnitId : null);
  }, [setUnitContext, tab, selectedUnitId]);

  const allEntries = useMemo<HunkEntry[]>(() => {
    if (!detail) return [];
    if (tab === "units") {
      const ids = unplacedSelected ? unplaced : selectedUnit ? hunkIdsOf(selectedUnit) : undefined;
      if (!ids) return [];
      // The analysis's file order, else the heart's files first, then diff order: see orderUnitHunks.
      return orderUnitHunks(
        detail.files.files,
        ids,
        unplacedSelected || !selectedUnit ? undefined : heartOf(selectedUnit),
        unplacedSelected ? undefined : selectedUnit?.fileOrder,
      );
    }
    const file = detail.files.files.find((f) => f.path === selectedPath);
    return file ? file.hunks.map((h) => ({ hunk: h, file })) : [];
  }, [detail, tab, selectedUnit, unplacedSelected, unplaced, selectedPath]);
  // Purview's comments and the PR's GitHub threads, merged once per change:
  // every surface that draws comments (gutter, file header, drawer) reads this.
  const remoteThreads = threadsQuery.data?.threads;
  const threadGroups = useMemo(
    () =>
      buildThreadGroups({
        comments: drafts,
        threads: remoteThreads,
        filters: threadFilters.filters,
        inDiff: detail ? (file, line, side) => isLineInDiff(detail.files, file, line, side) : undefined,
        currentRevision: detail ? detail.state.currentRevision ?? detail.state.revision : undefined,
      }),
    [drafts, remoteThreads, threadFilters.filters, detail],
  );

  const entries = useMemo(
    () => (sinceChanged ? allEntries.filter((e) => sinceChanged.has(e.hunk.id)) : allEntries),
    [allEntries, sinceChanged],
  );
  // Files with no hunks the pane shows after the hunks: the unit's own, the
  // unplaced ones, or the file selected in the Files view. Not while the
  // "since your review" filter is on: they have no changed hunks to show.
  const bareShown = useMemo<FileEntry[]>(() => {
    if (!detail || sinceChanged) return [];
    const bare = (paths: Iterable<string>) => {
      const want = new Set(paths);
      return detail.files.files.filter((f) => want.has(f.path) && f.hunks.length === 0);
    };
    if (tab === "units") {
      if (unplacedSelected) return unplacedBare;
      return selectedUnit ? bare(filesOf(selectedUnit)) : [];
    }
    return selectedPath ? bare([selectedPath]) : [];
  }, [detail, sinceChanged, tab, unplacedSelected, unplacedBare, selectedUnit, selectedPath]);
  /** The selected unit's heart, by hunk id: the segments the pane marks in each hunk. */
  const heart = useMemo<ReadonlyMap<string, readonly HeartMark[]> | undefined>(() => {
    if (tab !== "units" || !selectedUnit) return undefined;
    const entries = heartOf(selectedUnit);
    return entries.length ? new Map(entries.map((h) => [h.id, h.heart])) : undefined;
  }, [tab, selectedUnit]);
  /** The selected unit's skippable hunks, by hunk id: the pane mutes them. */
  const skip = useMemo<ReadonlyMap<string, string> | undefined>(() => {
    if (tab !== "units" || !selectedUnit) return undefined;
    const entries = skipOf(selectedUnit);
    return entries.length ? new Map(entries.map((h) => [h.id, h.label ?? ""])) : undefined;
  }, [tab, selectedUnit]);
  /** The analysis's labels, by hunk id: a chip on the header (a skip hunk's label is its skip chip). */
  const labels = useMemo<ReadonlyMap<string, string> | undefined>(() => {
    if (tab !== "units" || !selectedUnit) return undefined;
    const entries = selectedUnit.hunks.filter((h) => !h.skip && h.label);
    return entries.length ? new Map(entries.map((h) => [h.id, h.label!])) : undefined;
  }, [tab, selectedUnit]);
  // Turning the filter on (or switching tabs under it) never leaves the
  // reader on a unit or file it hides: land on the first one it keeps.
  useEffect(() => {
    if (!sinceUnitIds || !sincePaths || !detail) return;
    if (tab === "units" && selectedUnitId && !sinceUnitIds.has(selectedUnitId)) {
      const first = sortUnitsForDisplay(units).find((u) => sinceUnitIds.has(u.id));
      if (first) setSelectedUnitId(first.id);
      else if (sinceUnitIds.has(UNPLACED_ID)) setSelectedUnitId(UNPLACED_ID);
    } else if (tab === "files" && !sincePaths.has(selectedPath ?? "")) {
      const first = detail.files.files.find((f) => sincePaths.has(f.path));
      if (first) setSelectedPath(first.path);
    }
    // Only when the filter or the tab changes; the reader's own picks stand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sinceUnitIds, sincePaths, tab]);

  // What the pane is currently showing — the default (Cmd+F) search scope.
  const visibleHunkIds = useMemo(() => new Set(entries.map((e) => e.hunk.id)), [entries]);

  // Reading order, which the matches follow: the sidebar's units, each with
  // its hunks as the pane lists them, then the unplaced ones; or the file tree.
  const searchRank = useMemo(() => {
    const rank = new Map<string, number>();
    if (!detail) return rank;
    const add = (id: string) => {
      if (!rank.has(id)) rank.set(id, rank.size);
    };
    if (tab === "units") {
      for (const u of sortUnitsForDisplay(units)) {
        for (const e of orderUnitHunks(detail.files.files, hunkIdsOf(u), heartOf(u), u.fileOrder)) add(e.hunk.id);
      }
      for (const e of orderUnitHunks(detail.files.files, unplaced, undefined)) add(e.hunk.id);
    } else {
      const byPath = new Map(detail.files.files.map((f) => [f.path, f]));
      for (const path of fileTreeOrder(detail.files.files.map((f) => f.path))) {
        for (const h of byPath.get(path)?.hunks ?? []) add(h.id);
      }
    }
    return rank;
  }, [detail, tab, units, unplaced]);
  const search = useDiffSearch(detail, units, visibleHunkIds, searchRank);
  // Search hits per unit, plus the pseudo-unit's under its reserved id so the
  // sidebar group and the rail cell can badge it like any unit.
  const unitMatchCounts = useMemo(() => {
    if (!unplacedSet.size || !search.matches.length) return search.unitCounts;
    let n = 0;
    for (const m of search.matches) if (unplacedSet.has(m.hunkId)) n++;
    if (!n) return search.unitCounts;
    const out = new Map(search.unitCounts);
    out.set(UNPLACED_ID, n);
    return out;
  }, [search.unitCounts, search.matches, unplacedSet]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const openSearch = useCallback(
    (scope?: SearchScope) => {
      // The search runs over the diff: it brings the diff back.
      setOverview(false);
      search.openSearch(scope);
      // Opening while already open means "start over": select what is there.
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    },
    [search],
  );

  /**
   * Switch to whatever unit/file shows `hunkId` (mirroring how visiting a
   * search match does it) and ask DiffPane to scroll/focus it. Used both for
   * the "first candidate is already in this diff" auto-jump and for clicking
   * an "in this diff" marker in the popover's candidate list.
   */
  const jumpToDiffHunk = useCallback(
    (
      hunkId: string,
      path: string,
      target?: { line?: number; side?: "LEFT" | "RIGHT"; addedIndex?: number; showComments?: boolean; fileComments?: boolean; threadId?: string; openFlags?: boolean },
    ) => {
      if (tab === "units") {
        const unit = unitForHunk(units, hunkId);
        if (unit) {
          if (unit.id !== selectedUnitId) setSelectedUnitId(unit.id);
        } else if (unplacedSet.has(hunkId)) {
          setSelectedUnitId(UNPLACED_ID);
        } else {
          // No unit claims this hunk — only reachable through the files tab.
          setTab("files");
          setSelectedPath(path);
        }
      } else if (selectedPath !== path) {
        setSelectedPath(path);
      }
      setJumpToHunk({ hunkId, nonce: Date.now(), ...target });
    },
    [tab, units, unplacedSet, selectedUnitId, selectedPath],
  );

  // A line of the diff from anywhere: the Overview, or another unit. The
  // diff (or the unit) shows first and the jump follows: one set in the same
  // render as the switch does not land.
  const landOnLine = useCallback(
    (hunkId: string, path: string, target: { line: number; side: "LEFT" | "RIGHT"; openFlags?: boolean }) => {
      const unit = tab === "units" ? unitForHunk(units, hunkId) : null;
      if (!overview && !(unit && unit.id !== selectedUnitId)) {
        jumpToDiffHunk(hunkId, path, target);
        return;
      }
      setOverview(false);
      if (unit) setSelectedUnitId(unit.id);
      window.setTimeout(() => jumpToDiffHunk(hunkId, path, target), 0);
    },
    [tab, units, overview, selectedUnitId, jumpToDiffHunk],
  );

  // `.` and `,` (finding kinds on): the next or previous marked line, in
  // reading order across units, with its findings popover open. The last
  // stop is remembered so the next step goes on from it.
  const findingKindsOn = useExperiment("findingKinds");
  const architectureOn = useExperiment("architecture");
  const lastFindingStop = useRef<string | null>(null);
  const stepFinding = useCallback(
    (dir: 1 | -1): boolean => {
      if (!detail) return false;
      const deviations = architectureOn ? detail.state.architecture?.deviations : undefined;
      const stops = findingStops(sortUnitsForDisplay(detail.state.units), detail.files.files, deviations);
      if (!stops.length) return false;
      const at = lastFindingStop.current ? stops.indexOf(lastFindingStop.current) : -1;
      const key = stops[at === -1 ? (dir === 1 ? 0 : stops.length - 1) : (at + dir + stops.length) % stops.length];
      const colon = key.lastIndexOf(":");
      const path = key.slice(0, colon);
      const line = Number(key.slice(colon + 1));
      const hunkId = hunkForLine(detail.files, path, line, "RIGHT");
      if (!hunkId) return false;
      lastFindingStop.current = key;
      landOnLine(hunkId, path, { line, side: "RIGHT", openFlags: true });
      return true;
    },
    [detail, architectureOn, landOnLine],
  );

  // The same, for a part of the bar split by kind: the first unit, in
  // reading order, holding an unread hunk of that kind; a hunk no unit
  // holds (a generated file's) opens where the diff shows it.
  const openNextUnreadOfKind = useCallback(
    (kind: ChangeKind) => {
      const unread = progressByKind.find((g) => g.kind === kind)?.unread ?? [];
      if (!unread.length) return;
      const ids = new Set(unread.map((h) => h.id));
      const next = sortUnitsForDisplay(analyzedUnits).find((u) => u.hunks.some((e) => ids.has(e.id)));
      setOverview(false);
      if (next) {
        setTab("units");
        setSelectedUnitId(next.id);
      } else jumpToDiffHunk(unread[0].id, unread[0].path);
    },
    [progressByKind, analyzedUnits, jumpToDiffHunk],
  );

  /**
   * A comment or thread in the dock, clicked: land on its line in the diff,
   * in the unit that holds the hunk (units tab) or the file (files tab),
   * unfolding the hunk if it is viewed. A comment the diff cannot show (file
   * level, or on a line outside every hunk) opens the file instead.
   */
  const jumpToComment = useCallback(
    (c: { file: string; line?: number | null; side?: "LEFT" | "RIGHT" | null; threadId?: string; outdated?: unknown }) => {
      const side = c.side ?? "RIGHT";
      // An outdated comment's line is the one it was written on, at an older
      // revision: in this diff it is other code, and the comment sits in the
      // file's block.
      const hunkId = detail && c.line != null && !c.outdated ? hunkForLine(detail.files, c.file, c.line, side) : null;
      if (hunkId) {
        jumpToDiffHunk(hunkId, c.file, { line: c.line!, side, showComments: true, threadId: c.threadId });
        return;
      }
      // The diff has no line to land on (file-level, or outdated): in the
      // units tab the thread hangs off the file's header inside the unit that
      // holds the file, so land there rather than leave the tab the reader
      // works in.
      const fileHunk =
        tab === "units" && detail
          ? detail.files.files
              .find((f) => f.path === c.file)
              ?.hunks.find((h) => unitForHunk(units, h.id) || unplacedSet.has(h.id))
          : undefined;
      if (fileHunk) {
        jumpToDiffHunk(fileHunk.id, c.file, { fileComments: true, threadId: c.threadId });
        return;
      }
      // In the files tab the file's block hangs off the pane's header: open it.
      setOverview(false);
      setTab("files");
      if (selectedPath === c.file) setFileCommentsOpen(true);
      else openFileCommentsFor.current = c.file;
      setSelectedPath(c.file);
    },
    [detail, jumpToDiffHunk, tab, units, unplacedSet, selectedPath],
  );

  /**
   * Files tab only: each hunk header quietly names the unit it belongs to
   * (units tab already groups by unit, so this would be redundant there).
   * Looked up per hunk rather than precomputed into a map — `units` and its
   * hunk lists are small, and this mirrors `unitForHunk`'s other callers.
   */
  const unitForHunkId = useMemo(() => {
    if (tab !== "files") return undefined;
    return (hunkId: string) => {
      const unit = unitForHunk(units, hunkId);
      return unit ? { id: unit.id, title: unit.title, attention: unit.attention } : null;
    };
  }, [tab, units]);

  const unitOfHunk = useCallback(
    (hunkId: string) => {
      const unit = unitForHunk(units, hunkId);
      return unit ? { id: unit.id, title: unit.title, attention: unit.attention } : null;
    },
    [units],
  );

  /** Clicking that unit label: jump to the units tab, same unit, same hunk —
   *  the same "switch tab, keep the hunk in view" flow as jumpToDiffHunk. */
  const onHunkUnitClick = useCallback((unitId: string, hunkId: string) => {
    setSelectedUnitId(unitId);
    setTab("units");
    setJumpToHunk({ hunkId, nonce: Date.now() });
  }, []);

  // Built once per PR detail: every identifier the diff itself defines, keyed
  // for O(1) lookup — see lib/definitions.ts. Both the hover affordance and
  // the click handler below key off this same index, so cmd+click only ever
  // does something for an identifier the PR itself introduces.
  const definitionIndex = useMemo(
    () => (detail ? buildDefinitionIndex(detail.files) : new Map()),
    [detail],
  );
  const isDefinedInDiff = useCallback(
    (symbol: string) => definitionIndex.has(symbol),
    [definitionIndex],
  );

  /** Cmd+click "go to definition" — see DiffLine.tsx / lib/identifierAt.ts.
   *  Only ever called for a symbol `isDefinedInDiff` already approved, so the
   *  first definition is always there to jump to. */
  const handleDefinitionClick = useCallback(
    (symbol: string) => {
      const local = definitionIndex.get(symbol);
      if (!local || local.length === 0) return;
      jumpToDiffHunk(local[0].hunkId, local[0].path, { addedIndex: local[0].addedIndex });
    },
    [definitionIndex, jumpToDiffHunk],
  );

  // Where the reader last pointed or focused: Cmd+F finds in the diff only
  // when that is the diff, and leaves the browser's find to the panels.
  const lastTouched = useRef<Element | null>(null);
  useEffect(() => {
    const touch = (e: Event) => {
      lastTouched.current = e.target instanceof Element ? e.target : null;
    };
    document.addEventListener("pointerover", touch, { passive: true });
    document.addEventListener("focusin", touch);
    return () => {
      document.removeEventListener("pointerover", touch);
      document.removeEventListener("focusin", touch);
    };
  }, []);

  // `c` toggles the chat, `s` the summary overlay, `/` opens the find bar — all
  // single-letter, all suppressed while typing. Cmd/Ctrl+F is taken over from the browser
  // over the diff: rows are virtualized, so native find can only see what is mounted.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = Boolean(
        t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable),
      );
      // Cmd+F searches what the pane shows; Cmd+Shift+F widens to the whole diff.
      // Pressed again in the find bar, or anywhere outside the diff (comments,
      // chat, the overview), it is the browser's.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "f") {
        if (t === searchInputRef.current) return;
        // Nothing touched yet, or what was is gone: the diff is where you are.
        const at = lastTouched.current;
        if (at?.isConnected && at !== document.body && !mainRef.current?.contains(at)) return;
        e.preventDefault();
        openSearch(e.shiftKey ? "all" : "visible");
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "c") {
        e.preventDefault();
        toggleDock("chat");
      } else if (e.key === "m") {
        e.preventDefault();
        toggleDock("comments");
      } else if (e.key === "r") {
        e.preventDefault();
        toggleDock("review");
      } else if (e.key === "s") {
        e.preventDefault();
        setOverview((v) => !v);
      } else if (e.key === "g") {
        e.preventDefault();
        setOverview(false);
        setTab("units");
      } else if (e.key === "f") {
        e.preventDefault();
        setOverview(false);
        setTab("files");
      } else if (e.key === "e") {
        // Archive and go home, as the top bar's button; an archived PR stays.
        if (!detail || detail.meta.archived || detail.repoArchived || setArchived.isPending) return;
        e.preventDefault();
        setArchived.mutate({ key: prKey, archived: true }, { onSuccess: () => navigate("/") });
      } else if (e.key === "?") {
        e.preventDefault();
        setShowShortcuts((v) => !v);
      } else if (e.key === "/") {
        e.preventDefault();
        openSearch();
      } else if ((e.key === "J" || e.key === "K") && tab === "units" && !overview) {
        // Shift+j/k: the unit-sized step next to the hunk-sized j/k, in the
        // sidebar's order.
        const ordered = sortUnitsForDisplay(units).filter((u) => !sinceUnitIds || sinceUnitIds.has(u.id));
        const i = ordered.findIndex((u) => u.id === selectedUnitId);
        const next = i === -1 ? ordered[0] : ordered[e.key === "J" ? i + 1 : i - 1];
        if (next) {
          e.preventDefault();
          setSelectedUnitId(next.id);
        }
      } else if (e.key === "V" && tab === "units" && !overview) {
        // Shift+v: the unit-sized "mark unit viewed", next to v for one hunk.
        if (!selectedUnit || !detail || setUnitViewed.isPending) return;
        const p = unitProgress(detail, selectedUnit);
        if (p.total === 0 || p.viewed === p.total) return;
        e.preventDefault();
        const id = selectedUnit.id;
        setUnitViewed.mutate(id, { onSuccess: () => advanceAfterUnitViewed(id) });
      } else if (e.key === "Z" && tab === "units") {
        // Shift+z: fold every skippable hunk shut (or show them muted again),
        // next to z for one hunk's moved-code folds.
        e.preventDefault();
        updateSettings({ foldSkippableHunks: !settings.foldSkippableHunks });
      } else if (e.key === "B") {
        // Shift+b: line history on hover, on or off; plain b is the sidebar.
        e.preventDefault();
        updateSettings({ diffBlame: !settings.diffBlame });
      } else if ((e.key === "." || e.key === ",") && findingKindsOn) {
        if (stepFinding(e.key === "." ? 1 : -1)) e.preventDefault();
      } else if (e.key === "a") {
        // Flip who new comments are for: GitHub review or notes for an agent.
        e.preventDefault();
        audienceSwitch.toggle();
      } else if (e.key === "b") {
        // `b` (as in VS Code's ⌘B), not `[`: on Spanish and other ISO layouts
        // the bracket is an Option chord, and the modifier guard above would
        // swallow it — the shortcut has to be a plain letter to exist at all.
        e.preventDefault();
        toggleSidebar();
      } else if (e.key === "Escape" && search.open) {
        e.preventDefault();
        search.close();
      } else if (e.key === "Escape" && sidebarMode === "drawer" && drawerOpen) {
        e.preventDefault();
        setDrawerOpen(false);
      } else if (
        e.key === "Escape" &&
        highlightActive &&
        // Last in line: an open popover, overlay, composer or line selection
        // claims Escape first (they mark it handled, or stop it outright).
        !e.defaultPrevented &&
        !overview &&
        !commentTarget
      ) {
        e.preventDefault();
        clearHighlight();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    chat,
    openSearch,
    findingKindsOn,
    stepFinding,
    tab,
    units,
    selectedUnitId,
    sinceUnitIds,
    search.open,
    search.close,
    toggleSidebar,
    sidebarMode,
    drawerOpen,
    selectedUnit,
    detail,
    setUnitViewed,
    advanceAfterUnitViewed,
    highlightActive,
    clearHighlight,
    overview,
    commentTarget,
    settings.foldSkippableHunks,
    settings.diffBlame,
    updateSettings,
    setArchived,
    prKey,
    navigate,
  ]);

  // First visit to an analyzed PR with nothing read: start on the overview.
  useEffect(() => {
    if (!detail || viewDecidedFor === prKey) return;
    setViewDecidedFor(prKey);
    const anyViewed = Object.values(detail.state.hunks).some((h) => h.viewed);
    const hasOverview = Boolean(detail.state.summary?.trim());
    if (!anyViewed && hasOverview && !unitFromSearch(location.search) && !viewFromSearch(location.search)) setOverview(true);
  }, [detail, prKey, viewDecidedFor, location.search]);

  // Any jump into the diff (a link, a heart, a comment) leaves the overview.
  useEffect(() => {
    if (jumpToHunk) setOverview(false);
  }, [jumpToHunk]);

  // Keep the focused hunk inside the currently shown set. Entering a unit (or
  // a file) lands on its first hunk still to read that the analysis did not
  // mark skippable, so the reader picks up where they left off; failing that
  // the first hunk still to read, then the first hunk worth reading at all.
  const hunkStates = useRef(detail?.state.hunks);
  hunkStates.current = detail?.state.hunks;
  const skipRef = useRef(skip);
  skipRef.current = skip;
  useEffect(() => {
    setFocusedHunkId((cur) => {
      if (cur && entries.some((e) => e.hunk.id === cur)) return cur;
      const unread = (e: (typeof entries)[number]) => !hunkStates.current?.[e.hunk.id]?.viewed;
      const readable = (e: (typeof entries)[number]) => !skipRef.current?.has(e.hunk.id);
      const first =
        entries.find((e) => unread(e) && readable(e)) ??
        entries.find(unread) ??
        entries.find(readable) ??
        entries[0];
      return first?.hunk.id ?? null;
    });
  }, [entries]);

  // Visiting a search match may mean leaving the unit or file on screen. Only
  // a *change* of match moves the reader, so browsing the sidebar afterwards is
  // not undone by this effect re-running.
  const visited = useRef<string | null>(null);
  useEffect(() => {
    const m = search.current;
    if (!m) {
      visited.current = null;
      return;
    }
    // Identity of the match, not its position: the index shifts whenever an
    // earlier match drops out of a recomputed set, and that is not a visit.
    const key = `${m.hunkId}:${m.lineIdx}:${m.start}`;
    if (key === visited.current) return;
    visited.current = key;
    if (tab === "units") {
      const unit = unitForHunk(units, m.hunkId);
      if (unit) {
        if (unit.id !== selectedUnitId) setSelectedUnitId(unit.id);
        return;
      }
      if (unplacedSet.has(m.hunkId)) {
        if (selectedUnitId !== UNPLACED_ID) setSelectedUnitId(UNPLACED_ID);
        return;
      }
      // Otherwise (no units at all yet) the files tab is the only way to it.
      setTab("files");
      setSelectedPath(m.path);
      return;
    }
    if (m.path !== selectedPath) setSelectedPath(m.path);
  }, [search.current, tab, units, unplacedSet, selectedUnitId, selectedPath]);

  // Cost-avoidance probe: when there is nothing local to read yet and nothing
  // is actively being analyzed, check once (no polling) whether a teammate
  // already shared an analysis on the PR itself. Lives ABOVE the early
  // returns below — hooks must run on every render, including the loading
  // ones, so the nullable `detail` is guarded inside rather than by position.
  const probeJob = analysisJob.data ?? detail?.analysisJob ?? null;
  useEffect(() => {
    if (!detail) return;
    if (analyzedUnits.length === 0 && !isJobLive(probeJob) && probedForRef.current !== prKey) {
      probedForRef.current = prKey;
      sharedProbe.mutate();
    }
  }, [detail, analyzedUnits.length, probeJob, prKey, sharedProbe]);

  // A code span naming a unit id or a diff file opens it: in a chat reply,
  // and in the brief and sidebar where a ripple unit's summary names its
  // driving unit by id (see lib/codeLinks.ts).
  const openUnitFromText = useCallback(
    (unitId: string) => {
      setOverview(false);
      setTab("units");
      selectUnitFromSidebar(unitId);
    },
    [selectUnitFromSidebar],
  );
  // The architecture section's rows: the unit, landed on the line. A line
  // outside every hunk opens the unit at its top.
  const openCodeAt = useCallback(
    (unitId: string, file: string, line: number) => {
      const hunkId = detail ? hunkForLine(detail.files, file, line, "RIGHT") : null;
      setOverview(false);
      setTab("units");
      selectUnitFromSidebar(unitId);
      // Sent once the unit's diff is up: a jump set in the same render as
      // leaving the overview does not land.
      if (hunkId) window.setTimeout(() => setJumpToHunk({ hunkId, nonce: Date.now(), line, side: "RIGHT" }), 0);
    },
    [detail, selectUnitFromSidebar],
  );
  // "Comment with the rule": a draft on the deviation's line holding only the
  // rule's quote. Text the reader already put away there wins.
  const commentWithRule = useCallback(
    (d: ArchitectureDeviation) => {
      const target: CommentTarget = { subjectType: "line", file: d.code.file, line: d.code.line, side: "RIGHT" };
      if (!unsavedBodyFor.current(target).trim()) unsaved.keep(target, ruleCommentBody(d));
      openCodeAt(d.code.unit, d.code.file, d.code.line);
      openComposer(target);
    },
    [openCodeAt, openComposer, unsaved.keep],
  );
  // "Comment" on a finding (finding kinds on): a draft on its first place
  // that is a diff line, holding its text. Text the reader already put away
  // there wins, as with the rule.
  const commentFromFinding = useCallback(
    (place: CommentPlace, body: string) => {
      const target: CommentTarget = { subjectType: "line", file: place.file, line: place.line, side: place.side };
      if (!unsavedBodyFor.current(target).trim()) unsaved.keep(target, `${body}\n\n`);
      const hunkId = detail ? hunkForLine(detail.files, place.file, place.line, place.side) : null;
      if (hunkId) landOnLine(hunkId, place.file, { line: place.line, side: place.side });
      else setOverview(false);
      openComposer(target);
    },
    [detail, landOnLine, openComposer, unsaved.keep],
  );
  const placeForFinding = useCallback((places: string[]) => (detail ? commentPlace(places, detail.files) : null), [detail]);
  const openFileFromText = useCallback(
    (path: string, line?: number) => {
      // A link with a line lands in the diff: on its hunk, or the file's
      // nearest one when the line is outside every hunk, in the unit that
      // holds it (or in Files, if that is where you are reading). Without a
      // line it is unclear which unit to open, so the file opens in Files.
      const file = detail?.files.files.find((f) => f.path === path);
      const inside = file && line !== undefined ? hunkAtLine(file.hunks, line) : null;
      const hunkId = inside ?? (file && line !== undefined ? nearestHunk(file.hunks, line) : null);
      if (hunkId) {
        setOverview(false);
        jumpToDiffHunk(hunkId, path, inside ? { line } : undefined);
      } else {
        setOverview(false);
        setTab("files");
        setSelectedPath(path);
      }
    },
    [detail, jumpToDiffHunk],
  );
  const textLinks = useMemo(
    () => codeLinker(detail, { onOpenUnit: openUnitFromText, onOpenFile: openFileFromText }),
    [detail, openUnitFromText, openFileFromText],
  );

  // What a finding's row offers, in the sidebar and in a gutter mark's popover.
  const findingActions = useMemo<FindingActions>(
    () => ({ cite: quote, openUnit: openUnitFromText, openDeviation, linkFor: textLinks, comment: commentFromFinding, placeFor: placeForFinding }),
    [quote, openUnitFromText, openDeviation, textLinks, commentFromFinding, placeForFinding],
  );
  if (isLoading) {
    return (
      <Centered>
        <span className="inline-flex items-center gap-2">
          <IconSpinner width={12} height={12} />
          <UiText>{`Loading ${prKey}…`}</UiText>
        </span>
      </Centered>
    );
  }
  if (error || !detail) return <PrLoadError prKey={prKey} error={error} />;

  const summary = detail.state.summary?.trim() ?? "";
  const description = visibleDescription(detail.meta.body);
  const fileComments = selectedPath ? threadGroups.byFile.get(selectedPath) : undefined;
  // In the files tab a reply to a thread of the file's own block is written in
  // the header's block (the pane below has no file row to put it under).
  const replyAt = commentTarget?.inReplyTo ? threadGroups.located.get(commentTarget.inReplyTo) : undefined;
  const replyInHeader =
    tab === "files" && fileCommentsOpen && !!replyAt && "file" in replyAt && replyAt.file === selectedPath;
  const progress = selectedUnit ? unitProgress(detail, selectedUnit) : null;
  const markUnitViewed = (unitId: string) =>
    setUnitViewed.mutate(unitId, { onSuccess: () => advanceAfterUnitViewed(unitId) });
  toggleUnitViewedRef.current = (u, viewed) =>
    viewed
      ? u.id === selectedUnitId
        ? markUnitViewed(u.id)
        : setUnitViewed.mutate(u.id)
      : setHunksViewed.mutate({ hunkIds: hunkIdsOf(u), viewed: false });
  // A ranged heart segment lands on its first line, not the hunk's top.
  const jumpToUnitHunk = (hunkId: string, line?: number) => {
    setFocusedHunkId(hunkId);
    setJumpToHunk(line === undefined ? { hunkId, nonce: Date.now() } : { hunkId, nonce: Date.now(), line, side: "RIGHT" });
  };
  // The next unit to read, as the mark-viewed advance would pick it.
  const nextUnread = (() => {
    if (!selectedUnit) return null;
    const ordered = sortUnitsForDisplay(detail.state.units);
    const at = ordered.findIndex((u) => u.id === selectedUnit.id);
    for (let k = 1; k < ordered.length; k++) {
      const u = ordered[(at + k) % ordered.length];
      if (sinceUnitIds && !sinceUnitIds.has(u.id)) continue;
      if (isGeneratedUnit(u)) continue;
      const p = unitProgress(detail, u);
      if (p.total > 0 && p.viewed < p.total) return u;
    }
    return null;
  })();
  const unitNumbers = unitDisplayNumbers(detail.state.units);
  const renderBrief = (u: ReviewUnit) => (
    <UnitBrief
      detail={detail}
      unit={u}
      onJumpHunk={jumpToUnitHunk}
      onCite={() => quote({ kind: "unit", id: u.id })}
      onMove={(attention) => reclassifyUnit(u.id, { attention })}
      onEdit={(patch) => reclassifyUnit(u.id, patch)}
      changelog={{ activeRevisions: highlightRevisions, onSelectRevision: toggleHighlight }}
      extra={
        isGeneratedUnit(u) ? (
          <GeneratedUnitFileList
            files={generatedUnitFiles(detail.files.files, u)}
            onOpen={(path) => {
              const first = detail.files.files
                .find((f) => f.path === path)
                ?.hunks.find((h) => u.hunks.some((x) => x.id === h.id));
              if (first) setJumpToHunk({ hunkId: first.id, nonce: Date.now() });
            }}
          />
        ) : null
      }
      highlight={
        highlightActive
          ? {
              label: highlightChipText(highlightRevisions, highlight, lineChanges.failed),
              tip: highlightSummaryText(highlightRevisions, highlight, lineChanges.failed),
              error: !!lineChanges.failed,
              onClear: clearHighlight,
            }
          : undefined
      }
    />
  );
  // The brief sits in the sidebar column; with the column out of view a
  // one-line bar over the diff names the unit instead.
  const briefInSidebar = sidebarMode === "column" && !sidebarCollapsed;
  // No unit or file open (the first analysis still running, say): the diff
  // has no code for the panes to meet.
  const codeless = !overview && (tab === "units" ? !selectedUnit && !unplacedSelected : !selectedPath);
  const unsubmittedDrafts = drafts.filter((d) => d.status !== "submitted");

  const job = analysisJob.data ?? detail.analysisJob ?? null;
  const analysisPending = isJobLive(job);
  // The banner is for the "nothing to read yet" case: once units exist, the
  // job's state lives in the top bar chip and the overflow menu instead.
  // A failed run over units you already have keeps its line until dismissed;
  // the next run, failed or not, has a new key and shows again.
  const failureKey = job?.status === "failed" ? `${job.revision}:${job.startedAt ?? ""}` : null;
  const showAnalysisBanner =
    analyzedUnits.length === 0 || analysisPending || (failureKey !== null && failureKey !== dismissedFailure);
  // A refresh of this archived PR landed work and auto-analysis skipped it.
  // Hidden while a run is live: the explicit analyze clears the note server-
  // side, and the detail catches up when the run finishes.
  const skipNote = detail.analysisPending;
  // The PR's own archive wins (see the server's archiveSource): unarchiving it
  // is what brings it back, whereas a repo-only archive keeps the repo shelved.
  const archiveScope: "pr" | "repo" | null =
    detail.meta.archived === true ? "pr" : detail.repoArchived ? "repo" : null;
  const showArchivedSkipBanner =
    !!skipNote && skipNote.reason === "archived" && archiveScope !== null && !analysisPending;

  const noLocalAnalysis = analyzedUnits.length === 0;
  const showSharedAnalysisBanner =
    noLocalAnalysis && !analysisPending && !sharedBannerDismissed && sharedProbe.data?.found === true;

  // Everything the agent-facing markdown needs: the diff to slice snippets
  // out of, and the PR identity for the bundle heading.
  const exportCtx = { files: detail.files, diff: detail.diff };
  const bundle = {
    ctx: exportCtx,
    repoLabel: repoLabel(detail.meta),
    revision: detail.state.revision,
    commit: detail.state.revisions?.find((r) => r.revision === detail.state.revision)?.headSha,
  };

  // The optimistic actions: the diff or the header already moved when one of
  // these is refused and rolled back, so the page says what happened.
  const rollbackError = rollbackMessage([
    { label: "marking the hunk viewed", error: setHunkViewed.error },
    { label: "marking the hunks viewed", error: setHunksViewed.error },
    { label: "marking the unit viewed", error: setUnitViewed.error },
    { label: patchUnit.variables?.patch.attention ? "reclassifying the unit" : "editing the unit", error: patchUnit.error },
    { label: "archiving the PR", error: setArchived.error },
  ]);

  // The last refusal from the server on one comment, pinned to that card by
  // the id the mutation was called with; a new attempt on any card clears it.
  const commentError: CommentActionError | null =
    deleteComment.error && deleteComment.variables
      ? { id: deleteComment.variables, message: `Not deleted: ${errorText(deleteComment.error)}` }
      : publishComment.error && publishComment.variables
        ? { id: publishComment.variables, message: `Not published: ${errorText(publishComment.error)}` }
        : setAudience.error && setAudience.variables
          ? { id: setAudience.variables.id, message: `Not moved: ${errorText(setAudience.error)}` }
          : undoCommentEdit.error && undoCommentEdit.variables
            ? { id: undoCommentEdit.variables, message: `Edit not undone: ${errorText(undoCommentEdit.error)}` }
            : null;
  const resolveError =
    resolveThread.error && resolveThread.variables
      ? {
          id: resolveThread.variables.id,
          message: `${resolveThread.variables.resolved ? "Not resolved" : "Not unresolved"}: ${errorText(resolveThread.error)}`,
        }
      : null;

  // Everything an inline comment can do, assembled once: the same handlers the
  // drawer and the finish-review panel already use.
  const reactionActions = {
    onReact: (comment: { id: string }, content: ReactionContent, on: boolean) =>
      react.mutate({ id: comment.id, content, on }),
    reacting: react.isPending ? (react.variables?.id ?? null) : null,
    reactionError: react.error && react.variables
      ? { id: react.variables.id, message: `Reaction not changed: ${errorText(react.error)}` }
      : null,
  };
  const commentActions = {
    ...reactionActions,
    onEdit: (input: { id: string; body: string; confirm?: boolean }) =>
      editComment.mutateAsync(input),
    onDelete: (c: { id: string }) => deleteComment.mutate(c.id),
    deleting: deleteComment.isPending ? (deleteComment.variables ?? null) : null,
    onArchive: (c: { id: string }) => void archiveComments.mutateAsync([c.id]),
    onQuote: quote,
    exportCtx,
    onUndoEdit: (id: string) => undoCommentEdit.mutate(id),
    undoing: undoCommentEdit.isPending,
    onMove: (c: { id: string }, audience: CommentAudience) => setAudience.mutate({ id: c.id, audience }),
    moving: setAudience.isPending,
    onPublish: (c: { id: string }) => publishNow(c.id),
    publishing: publishComment.isPending ? (publishComment.variables ?? null) : null,
    error: commentError,
    onReply: (thread: DisplayThread) => {
      const target = replyTarget(thread);
      if (target) openComposer(target);
    },
    onResolve: (thread: { id: string }, resolved: boolean) => resolveThread.mutate({ id: thread.id, resolved }),
    resolving: resolveThread.isPending ? (resolveThread.variables?.id ?? null) : null,
    resolveError,
  };

  // The file header's "Not generated" / "Treat as generated". `done` closes
  // its panel once the server has re-classified; the PR refetch then moves
  // the file in or out of the generated unit.
  const generatedMenuFor = (file: Pick<FileEntry, "path" | "generated">) => (
    <GeneratedFileMenu
      file={file}
      repoName={`${detail.meta.owner}/${detail.meta.repo}`}
      pending={setGenerated.isPending}
      error={setGenerated.error ? errorText(setGenerated.error) : null}
      onSet={(path, generated, done) => setGenerated.mutate({ path, generated }, { onSuccess: done })}
    />
  );
  const selectedFile = selectedPath
    ? detail.files.files.find((f) => f.path === selectedPath) ?? null
    : null;
  const selectedNote = selectedPath ? noteFor(detail.state.fileNotes, selectedPath) : undefined;

  const jumpToFile = (file: string) => {
    setTab("files");
    setSelectedPath(file);
  };

  const handleExportAnalysis = () => {
    exportAnalysis.mutate(undefined, {
      onSuccess: ({ filename, blob }) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
      },
    });
  };

  const handleImportFilePicked = async (file: File) => {
    importAnalysis.reset();
    setImportParseError(null);
    try {
      const envelope = JSON.parse(await file.text());
      setPendingImport({ filename: file.name, envelope });
    } catch {
      setPendingImport(null);
      setImportParseError(`"${file.name}" is not valid JSON.`);
    }
  };

  const confirmImportAnalysis = () => {
    if (!pendingImport) return;
    importAnalysis.mutate(pendingImport.envelope, {
      onSuccess: (report) => {
        setPendingImport(null);
        setImportResult(report);
      },
    });
  };

  const handleOpenShareConfirm = () => {
    shareToPr.reset();
    setShareResult(null);
    setShareConfirmOpen(true);
  };

  const confirmShareToPr = () => {
    shareToPr.mutate(undefined, {
      onSuccess: (result) => {
        setShareConfirmOpen(false);
        setShareResult(result);
      },
    });
  };

  const handleOpenRemoveConfirm = () => {
    deletePr.reset();
    setArchived.reset();
    setRemoveConfirmOpen(true);
  };

  // Gone from the server: home, and nothing of it left in the cache.
  const confirmRemovePr = () => {
    deletePr.mutate(undefined, { onSuccess: () => navigate("/", { replace: true }) });
  };

  const handleOpenImportFromPrConfirm = () => {
    importFromPr.reset();
    setImportFromPrResult(null);
    setImportFromPrConfirmOpen(true);
  };

  const confirmImportFromPr = () => {
    importFromPr.mutate(undefined, {
      onSuccess: ({ report, author, postedAt }) => {
        setImportFromPrConfirmOpen(false);
        setImportFromPrResult({ report, author, postedAt });
        setSharedBannerDismissed(true);
      },
    });
  };

  // The banner only shows when there is no local analysis to lose, so its own
  // "import" button acts directly — no separate confirm step, unlike the
  // overflow menu's "import analysis from PR" (which can replace real work).
  const handleBannerImport = () => {
    importFromPr.mutate(undefined, {
      onSuccess: ({ report, author, postedAt }) => {
        setImportFromPrResult({ report, author, postedAt });
        setSharedBannerDismissed(true);
      },
    });
  };

  const handleBannerAnalyzeFresh = () => {
    setSharedBannerDismissed(true);
    startAnalysis.mutate();
  };

  // Shared between the column and the drawer — same header row (tabs +
  // collapse/close chevron), same list, same footer legend, just mounted in
  // a different container depending on `sidebarMode`.
  // The analysis's own state sits at the top of the sidebar, on every tab:
  // where the units would be, not in a strip over the code.
  const sidebarShowing =
    overview || (sidebarMode === "column" && !sidebarCollapsed) || (sidebarMode === "drawer" && drawerOpen);
  const analysisBlocks = (
    <>
      {showSharedAnalysisBanner && sharedProbe.data ? (
        <SharedAnalysisBanner
          author={sharedProbe.data.author}
          sameCommit={sharedProbe.data.sameCommit === true}
          importing={importFromPr.isPending}
          onImport={handleBannerImport}
          onAnalyzeFresh={handleBannerAnalyzeFresh}
          onDismiss={() => setSharedBannerDismissed(true)}
        />
      ) : null}
      {showArchivedSkipBanner && skipNote ? (
        <ArchivedSkipBanner
          revision={skipNote.revision}
          unplaced={unplacedAll.length}
          scope={archiveScope ?? "pr"}
          working={
            archiveScope === "repo" ? startAnalysis.isPending : unarchiveAndAnalyze.isPending
          }
          error={
            ((archiveScope === "repo" ? startAnalysis.error : unarchiveAndAnalyze.error) as Error | null)
              ?.message ?? null
          }
          onUnarchiveAndAnalyze={() =>
            archiveScope === "repo" ? startAnalysis.mutate() : unarchiveAndAnalyze.mutate()
          }
          onDismiss={() => dismissAnalysisPending.mutate()}
        />
      ) : null}
      {showAnalysisBanner ? (
        <AnalysisBanner
          job={job}
          configuredHarness={detail.analysisHarness ?? undefined}
          compact={!noLocalAnalysis}
          starting={startAnalysis.isPending}
          cancelling={cancelAnalysis.isPending}
          error={
            (startAnalysis.error as Error | null)?.message ??
            (cancelAnalysis.error as Error | null)?.message ??
            null
          }
          onAnalyze={() => startAnalysis.mutate()}
          onCancel={() => cancelAnalysis.mutate()}
          onDismiss={() => setDismissedFailure(failureKey)}
        />
      ) : null}
    </>
  );

  // What an action came back with, as toasts over the bottom of the workspace.
  // Results fade on their own; errors stay until closed.
  const errorNotice = (key: string, message: string, onDismiss: () => void, testId?: string) => (
    <Notice key={key} tone="error" title={message} onDismiss={onDismiss} testId={testId ?? "error-notice"} />
  );
  const notices = (
    <NoticeStack>
      <OfflineNotice />
      {refresh.error ? (
        <ActionFailed
          key="refresh"
          action="Refresh"
          error={refresh.error}
          onDismiss={() => refresh.reset()}
          onRetry={() => refresh.mutate(undefined, { onSuccess: setReport })}
        />
      ) : null}
      {sync.error ? (
        <ActionFailed
          key="sync"
          action="Sync"
          error={sync.error}
          onDismiss={() => sync.reset()}
          onRetry={() => sync.mutate(undefined, { onSuccess: setSyncResult })}
        />
      ) : null}
      {exportAnalysis.error
        ? errorNotice("export", `Export failed: ${errorText(exportAnalysis.error)}`, () => exportAnalysis.reset())
        : null}
      {rollbackError
        ? errorNotice(
            "rollback",
            rollbackError,
            () => {
              setHunkViewed.reset();
              setHunksViewed.reset();
              setUnitViewed.reset();
              patchUnit.reset();
              setArchived.reset();
            },
            "rollback-error",
          )
        : null}
      {importParseError ? errorNotice("parse", importParseError, () => setImportParseError(null)) : null}
      {importAnalysis.error && !pendingImport
        ? errorNotice("import", `Import failed: ${errorText(importAnalysis.error)}`, () => importAnalysis.reset())
        : null}
      {shareToPr.error && !shareConfirmOpen
        ? errorNotice("share", `Share failed: ${errorText(shareToPr.error)}`, () => shareToPr.reset())
        : null}
      {importFromPr.error && !importFromPrConfirmOpen
        ? errorNotice("import-pr", `Import from PR failed: ${errorText(importFromPr.error)}`, () => importFromPr.reset())
        : null}
      {report ? (
        <MigrationReportPanel
          report={report}
          summary={detail.state.revisions?.find((r) => r.revision === report.revision)?.summary}
          onDismiss={() => setReport(null)}
        />
      ) : null}
      {syncResult ? <SyncResultPanel result={syncResult} onDismiss={() => setSyncResult(null)} /> : null}
      {importResult ? <AnalysisImportResultPanel report={importResult} onDismiss={() => setImportResult(null)} /> : null}
      {shareResult ? <ShareAnalysisResultPanel result={shareResult} onDismiss={() => setShareResult(null)} /> : null}
      {importFromPrResult ? (
        <AnalysisImportResultPanel
          report={importFromPrResult.report}
          source={{ author: importFromPrResult.author, postedAt: importFromPrResult.postedAt }}
          onDismiss={() => setImportFromPrResult(null)}
        />
      ) : null}
      {autoImported ? (
        <AutoImportedAnalysisPanel
          author={autoImported.author}
          postedAt={autoImported.postedAt}
          onDismiss={() => setAutoImported(null)}
        />
      ) : null}
    </NoticeStack>
  );

  const sidebarBody = (
    <>
      {/* Same jump-bar vocabulary as the overview: sentence case, a
          2px accent underline on the current one. */}
      <div className="flex flex-none items-end gap-1 border-b px-2 pt-1.5" style={{ borderColor: "var(--border)" }}>
        {(["overview", "units", "files"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={view === t}
            data-testid={`sidebar-tab-${t}`}
            data-tip={SIDEBAR_TAB_TIP[t].tip}
            data-tip-key={SIDEBAR_TAB_TIP[t].key}
            onClick={() => {
              setOverview(t === "overview");
              if (t !== "overview") setTab(t);
            }}
            className="sidebar-tab-btn -mb-px inline-flex items-center gap-1.5 border-b-2 px-2 pb-1.5 pt-1 text-xs font-medium transition-colors"
            style={{
              borderColor: view === t ? "var(--accent)" : "transparent",
              color: view === t ? "var(--fg)" : "var(--fg-muted)",
            }}
          >
            {t === "overview" ? <IconOverview width={12} height={12} /> : t === "units" ? <IconUnit width={12} height={12} /> : <IconFiles width={12} height={12} />}
            <UiText>{t === "overview" ? "Overview" : t === "units" ? "Guide" : "Files"}</UiText>
          </button>
        ))}
        <span className="flex-1" />
        {overview ? null : (
          <button
            type="button"
            className="-mb-px box-content flex h-4 flex-none items-center border-b-2 border-transparent px-2 pb-1.5 pt-1"
            style={{ color: "var(--fg-faint)" }}
            data-tip={sidebarMode === "drawer" ? "Close sidebar" : "Collapse sidebar"}
            aria-label={sidebarMode === "drawer" ? "Close sidebar" : "Collapse sidebar"}
            onClick={toggleSidebar}
          >
            <IconChevron width={11} height={11} style={{ transform: "rotate(180deg)" }} />
          </button>
        )}
      </div>
      {sidebarShowing ? analysisBlocks : null}
      <div className={overview ? "min-h-0 flex-1" : "quiet-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden"}>
        {overview ? (
          <CodeLinkContext.Provider value={textLinks}>
            <Overview
              detail={detail}
              summary={summary}
              description={description}
              reviews={threadsQuery.data?.reviews}
              conversation={threadsQuery.data?.conversation}
              threads={threadsQuery.data?.threads}
              filters={threadFilters.filters}
              revisions={revisionContext}
              onOpenUnit={openUnitFromText}
              onOpenFile={openFileFromText}
              onJumpToThread={(t) => jumpToComment({ file: t.path, line: t.line, side: t.side, threadId: t.id })}
              onOpenCode={openCodeAt}
              onCommentWithRule={commentWithRule}
              deviationFocus={deviationFocus}
            />
          </CodeLinkContext.Provider>
        ) : tab === "units" ? (
          <CodeLinkContext.Provider value={textLinks}>
            <UnitSidebar
              detail={detail}
              selectedUnitId={selectedUnitId}
              onSelect={selectUnitFromSidebar}
              matchCounts={unitMatchCounts}
              onlyUnitIds={sinceUnitIds}
              changedUnits={changedUnits}
              renderBrief={renderBrief}
              onToggleUnitViewed={toggleUnitViewed}
              markingUnitId={setUnitViewed.isPending ? setUnitViewed.variables : null}
            />
          </CodeLinkContext.Provider>
        ) : (
          <FileTree
            detail={detail}
            selectedPath={selectedPath}
            onSelect={selectFileFromSidebar}
            onQuote={quote}
            matchCounts={search.fileCounts}
            onlyPaths={sincePaths}
          />
        )}
      </div>
      {/* Where the reading stands, in the sidebar's status spot under the list. */}
      {overview ? null : (
        <ReviewProgressBar
          progress={readingProgress}
          byKind={progressByKind}
          split={settings.progressSplit}
          onSplit={(progressSplit) => updateSettings({ progressSplit })}
          onOpenGroup={openNextUnreadOf}
          onOpenKind={openNextUnreadOfKind}
        />
      )}
    </>
  );


  const unitEnd =
    tab === "units" && selectedUnit && progress ? (
      <UnitEnd
        number={unitNumbers.get(selectedUnit.id)}
        progress={progress}
        next={nextUnread ? { number: unitNumbers.get(nextUnread.id), title: nextUnread.title } : null}
        unitCount={analyzedUnits.length}
        draftCount={unsubmittedDrafts.filter((d) => d.audience !== "agent").length}
        onMarkViewed={() => markUnitViewed(selectedUnit.id)}
        onOpenNext={() => nextUnread && setSelectedUnitId(nextUnread.id)}
        onFinish={() => {
          setSubmitResult(null);
          submitReview.reset();
          openDock("review");
        }}
      />
    ) : undefined;

  const renderComposer = (variant: "inline" | "floating") =>
    commentTarget ? (
      <CommentComposer
        target={commentTarget}
        variant={variant}
        value={composerBody}
        onChange={(body) => {
          setComposerBody(body);
          unsaved.keep(commentTarget, body);
        }}
        pending={addComment.isPending}
        error={addComment.error ? errorText(addComment.error) : null}
        exportCtx={exportCtx}
        onCancel={() => {
          unsaved.drop(commentTarget);
          setCommentTarget(null);
        }}
        onClose={() => setCommentTarget(null)}
        audience={audienceSwitch.audience}
        onAudienceChange={audienceSwitch.set}
        onSubmit={(body) =>
          addComment.mutate(
            {
              ...targetToInput(commentTarget, body),
              // A reply joins its GitHub thread whatever the switch says.
              audience: commentTarget.inReplyTo ? "github" : audienceSwitch.audience,
            },
            {
              onSuccess: () => {
                unsaved.drop(commentTarget);
                setCommentTarget(null);
              },
            },
          )
        }
        chatBusy={chat.busy}
        onSendToChat={(body) => {
          chat.send(body, [targetRef(commentTarget)]);
          chat.openChat();
          unsaved.drop(commentTarget);
          setCommentTarget(null);
        }}
      />
    ) : null;
  return (
    <AttachmentContext.Provider value={attachmentScope}>
    <NotesSendToAmpContext.Provider value={notesSendToAmp}>
    <FindingActionsContext.Provider value={findingActions}>
    <GlossaryContext.Provider value={glossary}>
    <div className="flex h-full flex-col">
      <TopBar
        detail={detail}
        archiving={setArchived.isPending}
        // Archiving puts the PR away, so the page goes with it: home, once the server took it.
        onSetArchived={(archived) =>
          setArchived.mutate({ key: prKey, archived }, { onSuccess: () => (archived ? navigate("/") : undefined) })
        }
        repoArchiving={setRepoArchived.isPending}
        onSetRepoArchived={(archived) =>
          setRepoArchived.mutate({
            rkey: `${detail.meta.host}/${detail.meta.owner}/${detail.meta.repo}`,
            archived,
          })
        }
        draftCount={unsubmittedDrafts.length}
        pendingReview={review.data?.pending.exists}
        submittingReview={submitReview.isPending}
        refreshing={refresh.isPending}
        stale={stale}
        staleTooltip={stalenessTooltip(staleness.data)}
        syncing={sync.isPending}
        dockOpen={dock !== null}
        dockBusy={chat.busy && !(chatFloating && chat.open)}
        onToggleDock={() => (dock ? closeDock() : openDock(lastDockTab))}
        analysisJob={job}
        analysisStarting={startAnalysis.isPending}
        analysisCancelling={cancelAnalysis.isPending}
        hasAnalysis={analyzedUnits.length > 0}
        exporting={exportAnalysis.isPending}
        sharing={shareToPr.isPending}
        importingFromPr={importFromPr.isPending}
        fullscreenVisible={fullscreen.supported && !standalone}
        fullscreenActive={fullscreen.active}
        onToggleFullscreen={fullscreen.toggle}
        audience={audienceSwitch.audience}
        onAudienceChange={audienceSwitch.set}
        onAnalyze={() => startAnalysis.mutate()}
        onAnalyzeFresh={() => startAnalysis.mutate({ fresh: true })}
        onCancelAnalysis={() => cancelAnalysis.mutate()}
        onExportAnalysis={handleExportAnalysis}
        onImportFilePicked={handleImportFilePicked}
        onShareToPr={handleOpenShareConfirm}
        onImportFromPr={handleOpenImportFromPrConfirm}
        discardingRevision={discardRevision.isPending}
        discardRevisionError={discardRevision.error ? errorText(discardRevision.error) : null}
        onDiscardRevision={(n) =>
          // A migration report still on screen described the revision just dropped.
          discardRevision.mutate(n, { onSuccess: () => setReport(null) })
        }
        onResetDiscardRevision={() => discardRevision.reset()}
        highlightRevisions={highlightRevisions}
        onToggleHighlight={toggleHighlight}
        highlightAvailable={tab === "units"}
        sinceReviewActive={sinceChanged !== null}
        onToggleSinceReview={() => {
          const turningOn = !sinceReviewOn;
          setSinceReviewOn(turningOn);
          // Within the hunks it keeps, mark the lines that changed since the
          // review: the changelog highlight, for every revision after it.
          const since = detail?.sinceReview;
          const after = (detail?.state.revisions ?? [])
            .map((r) => r.revision)
            .filter((r) => since && r > since.revision)
            .sort((a, b) => a - b);
          if (turningOn && after.length) setHighlightFor({ revisions: after, atRevision: currentRevision });
          else if (!turningOn) clearHighlight();
        }}
        onFinishReview={() => {
          setSubmitResult(null);
          submitReview.reset();
          toggleDock("review");
        }}
        onRefresh={() => refresh.mutate(undefined, { onSuccess: setReport })}
        onSync={() => sync.mutate(undefined, { onSuccess: setSyncResult })}
        onShowShortcuts={() => setShowShortcuts(true)}
        onRemove={handleOpenRemoveConfirm}
        removeBlockedWhy={
          !isLoopbackHostname(window.location.hostname)
            ? "Remove it from the Mac running Purview"
            : isJobLive(job)
              ? "An analysis is running; cancel it or let it finish first"
              : chat.busy
                ? "The chat is answering; wait for it to finish"
                : null
        }
        viewOptions={
          <ViewOptions
            viewMode={viewMode}
            onViewMode={setViewMode}
            wrap={wrap}
            onWrap={setWrap}
            narrow={narrow}
            foldSkippable={settings.foldSkippableHunks}
            onFoldSkippable={(v) => updateSettings({ foldSkippableHunks: v })}
            blame={settings.diffBlame}
            onBlame={(v) => updateSettings({ diffBlame: v })}
            hideReviewed={settings.hideReviewedUnits}
            onHideReviewed={(v) => updateSettings({ hideReviewedUnits: v })}
            threads={remoteThreads ?? []}
            posts={postAuthors}
            filters={threadFilters.filters}
            hiddenThreads={threadGroups.hidden}
            onShowResolved={threadFilters.setShowResolved}
            onShowAiReviewers={threadFilters.setShowAiReviewers}
            onBotHidden={threadFilters.setBotHidden}
          />
        }
      />

      {/* Questions a menu item asks before it acts. */}
      {pendingImport ? (
        <AnalysisImportConfirmPanel
          filename={pendingImport.filename}
          importing={importAnalysis.isPending}
          error={importAnalysis.error ? errorText(importAnalysis.error) : null}
          onConfirm={confirmImportAnalysis}
          onCancel={() => {
            setPendingImport(null);
            importAnalysis.reset();
          }}
        />
      ) : null}
      {shareConfirmOpen ? (
        <ShareAnalysisConfirmPanel
          sharing={shareToPr.isPending}
          error={shareToPr.error ? errorText(shareToPr.error) : null}
          onConfirm={confirmShareToPr}
          onCancel={() => {
            setShareConfirmOpen(false);
            shareToPr.reset();
          }}
        />
      ) : null}
      {removeConfirmOpen ? (
        <RemovePrConfirmPanel
          draftComments={drafts.filter((d) => !isForAgent(d) && (d.status ?? "draft") === "draft").length}
          agentNotes={drafts.filter((d) => isForAgent(d)).length}
          pushedComments={drafts.filter((d) => d.status === "pushed").length}
          watched={Boolean(removeRepoConfig.data?.local.watchReviews || removeRepoConfig.data?.local.watchOwn)}
          archived={Boolean(detail.meta.archived)}
          removing={deletePr.isPending}
          archiving={setArchived.isPending}
          error={deletePr.error ? errorText(deletePr.error) : setArchived.error ? errorText(setArchived.error) : null}
          onConfirm={confirmRemovePr}
          onArchiveInstead={() =>
            setArchived.mutate({ key: prKey, archived: true }, { onSuccess: () => navigate("/") })
          }
          onCancel={() => {
            setRemoveConfirmOpen(false);
            deletePr.reset();
          }}
        />
      ) : null}
      {importFromPrConfirmOpen ? (
        <ImportFromPrConfirmPanel
          importing={importFromPr.isPending}
          error={importFromPr.error ? errorText(importFromPr.error) : null}
          onConfirm={confirmImportFromPr}
          onCancel={() => {
            setImportFromPrConfirmOpen(false);
            importFromPr.reset();
          }}
        />
      ) : null}
      {/* The workspace: the diff is the desk — it runs to the edges, unframed —
          and the sidebar and side panels are instruments resting on it:
          bordered, rounded, a hair of gutter around each. Only things that
          truly float (pills, menus) cast a shadow. */}
      <div
        className="workspace relative flex min-h-0 flex-1"
        data-flat={settings.flatWorkspace ? "true" : undefined}
        data-headerless={tab === "units" && !overview && !unplacedSelected && briefInSidebar && !codeless ? "true" : undefined}
        data-codeless={codeless ? "true" : undefined}
        style={{ background: "var(--bg)" }}
      >
        {notices}
        {/* The overview is the sidebar's own tab, grown over the diff's room. */}
        {overview ? (
          <nav
            className="pane m-[7px] flex min-w-0 flex-1 flex-col overflow-hidden"
            data-testid="overview-pane"
            style={{ borderColor: "var(--border)", background: "var(--bg-raised)" }}
          >
            {sidebarBody}
          </nav>
        ) : null}
        {!overview && sidebarMode === "column" ? (
          <nav
            className={`pane relative m-[7px] mr-0 rounded-br-none flex flex-none flex-col overflow-hidden ${
              sidebarDrag === null ? "transition-[width] duration-150 motion-reduce:transition-none motion-reduce:duration-0" : ""
            }`}
            style={{
              width: sidebarCollapsed ? "var(--sidebar-rail-width)" : sidebarWidth,
              borderColor: "var(--border)",
              background: "var(--bg-raised)",
            }}
          >
            {sidebarCollapsed ? null : (
              <div
                onMouseDown={startSidebarResize}
                onDoubleClick={() => updateSettings({ sidebarColumnWidth: DEFAULT_SIDEBAR_WIDTH })}
                data-tip="Drag to resize; double-click for the default width"
                data-testid="sidebar-resize"
                className="absolute right-0 top-0 z-20 h-full w-1.5 cursor-col-resize transition-colors hover:bg-[var(--border-strong)]"
                style={sidebarDrag === null ? undefined : { background: "var(--accent)" }}
              />
            )}
            {sidebarCollapsed ? (
              <SidebarRail
                detail={detail}
                units={units}
                selectedUnitId={selectedUnitId}
                matchCounts={unitMatchCounts}
                onSelect={selectUnitFromRail}
                onExpand={openSidebar}
                expandLabel="Expand sidebar"
              />
            ) : (
              <div className="flex h-full flex-none flex-col" style={{ width: sidebarWidth }}>
                {sidebarBody}
              </div>
            )}
          </nav>
        ) : null}

        {!overview && sidebarMode === "drawer" ? (
          // The rail is the drawer mode's resting state — always present,
          // never unmounted — with the full sidebar floating over it (and
          // over the diff) exactly like it floats when opened below.
          <nav
            className="pane m-[7px] mr-0 rounded-br-none flex flex-none flex-col overflow-hidden"
            style={{
              width: "var(--sidebar-rail-width)",
              borderColor: "var(--border)",
              background: "var(--bg-raised)",
            }}
          >
            <SidebarRail
              detail={detail}
              units={units}
              selectedUnitId={selectedUnitId}
              matchCounts={unitMatchCounts}
              onSelect={selectUnitFromRail}
              onExpand={openSidebar}
              expandLabel="Open sidebar"
            />
          </nav>
        ) : null}

        {!overview && sidebarMode === "drawer" && drawerOpen ? (
          <>
            {/* Transparent scrim: tapping anywhere outside the drawer closes it. */}
            <div
              className="absolute inset-0 z-30"
              style={{ background: "rgba(0, 0, 0, 0.4)" }}
              onClick={() => setDrawerOpen(false)}
            />
            <nav
              className="pane elev-3 absolute inset-y-[7px] left-[7px] z-40 flex w-[22rem] max-w-[calc(100%-14px)] flex-none flex-col overflow-hidden"
              style={{ borderColor: "var(--border)", background: "var(--bg-raised)" }}
            >
              {sidebarBody}
            </nav>
          </>
        ) : null}

        {/* Unmounted under the overview, not hidden: the diff's keys (j, k, v)
            must not act on hunks the reader cannot see. */}
        {overview ? null : (
        <main ref={mainRef} className="relative flex min-w-0 flex-1 flex-col">
          {/* Folded sidebar: its analysis blocks stand over the code instead, so
              analyze and cancel stay in reach. */}
          {sidebarShowing ? null : analysisBlocks}
          {tab === "units" && selectedUnit && !briefInSidebar ? (
            // With the sidebar out of view the unit's brief rests on the desk
            // like a file's: its title, and under it the brief until the
            // reader is into the diff.
            <div className="pane m-[7px] flex flex-none flex-col overflow-hidden">
            <div
              ref={setHeaderEl}
              data-testid="unit-header"
              data-collapsed={headerCollapsed ? "true" : "false"}
              className={`flex flex-none items-center gap-2 pl-2 pr-3 transition-[padding] duration-[140ms] motion-reduce:transition-none ${
                headerCollapsed ? "py-1" : "py-1.5"
              }`}
            >
              {/* As wide as the sidebar's number box, so the brief lines up under the title. */}
              <span className="w-[18px] flex-none text-center text-xs tabular-nums" style={{ color: "var(--fg-faint)" }}>
                {unitNumbers.get(selectedUnit.id) ?? ""}
              </span>
              <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold" data-tip={selectedUnit.title}>
                <InlineMarkdown text={selectedUnit.title} />
              </h2>
              {progress ? (
                <>
                  <span className="text-2xs tabular-nums" style={{ color: "var(--fg-faint)" }} data-testid="hunk-progress">
                    {progress.viewed}/{progress.total}
                  </span>
                  <ViewedBox
                    state={
                      progress.total > 0 && progress.viewed === progress.total
                        ? "all"
                        : progress.viewed > 0
                          ? "some"
                          : "none"
                    }
                    tip={
                      progress.viewed === progress.total ? "Mark the unit as not viewed" : "Mark the whole unit viewed"
                    }
                    kbd="V"
                    onToggle={() =>
                      progress.viewed === progress.total
                        ? setHunksViewed.mutate({ hunkIds: hunkIdsOf(selectedUnit), viewed: false })
                        : markUnitViewed(selectedUnit.id)
                    }
                    busy={setUnitViewed.isPending && setUnitViewed.variables === selectedUnit.id}
                  />
                </>
              ) : null}
            </div>
            {headerCollapsed ? null : (
              <div className="max-h-[38vh] overflow-y-auto" data-testid="unit-header-brief">
                {renderBrief(selectedUnit)}
              </div>
            )}
            </div>
          ) : null}

          {tab === "units" && unplacedSelected ? (
            <UnplacedHeader
              detail={detail}
              files={unplacedBare}
              total={unplaced.length}
              viewed={unplaced.filter((id) => detail.state.hunks[id]?.viewed).length}
              canAnalyze={!analysisPending}
              analyzing={startAnalysis.isPending}
              analyzeError={(startAnalysis.error as Error | null)?.message ?? null}
              onAnalyze={() => startAnalysis.mutate()}
              markingViewed={setHunksViewed.isPending}
              onMarkViewed={() => setHunksViewed.mutate({ hunkIds: unplaced, viewed: true })}
            />
          ) : null}

          {tab === "files" && selectedPath ? (
            // The file's brief rests on the desk like a unit's: the header,
            // and under it the comments on the file as a whole.
            <div className="pane m-[7px] flex flex-none flex-col overflow-hidden">
            <div
              ref={setHeaderEl}
              data-testid="file-header"
              data-collapsed={headerCollapsed ? "true" : "false"}
              className={`flex flex-none items-center gap-2 overflow-hidden px-2 font-mono text-xs transition-[padding] duration-[140ms] motion-reduce:transition-none ${
                headerCollapsed ? "py-1" : "py-2"
              }`}
            >
              <FileStatusBadge status={selectedFile?.status} />
              {selectedFile ? <FileKindIcon kind={fileChangeKind(selectedFile)} /> : null}
              <MiddleTruncate text={selectedPath} tail={20} />
              <CopyPathButton path={selectedPath} />
              {selectedFile?.generated ? <GeneratedTag generated={selectedFile.generated} /> : null}
              {detail.state.files?.[selectedPath] ? (
                <span
                  className="flex-none text-2xs"
                  style={{ color: "var(--fg-faint)", fontFamily: "var(--font-ui)" }}
                >
                  <UiText>{`${detail.state.files[selectedPath].viewedHunks}/${detail.state.files[selectedPath].totalHunks} hunks viewed`}</UiText>
                </span>
              ) : null}
              <div className="ml-auto flex flex-none items-center gap-2">
                {fileComments?.length ? (
                  <CommentBubble
                    threads={fileComments}
                    expanded={fileCommentsOpen}
                    onToggle={() => setFileCommentsOpen((v) => !v)}
                  />
                ) : null}
                <button
                  type="button"
                  data-testid="add-file-comment-header"
                  className="btn"
                  data-tip={`Comment on ${selectedPath} as a whole`}
                  onClick={() =>
                    openComposer({ subjectType: "file", file: selectedPath })
                  }
                >
                  <IconComment width={13} height={13} />
                  <UiText>comment</UiText>
                </button>
                {selectedFile ? generatedMenuFor(selectedFile) : null}
              </div>
            </div>
          {/* What the analysis says this file, or its folder, does in the change. */}
          {selectedNote && !headerCollapsed ? (
            <p className="-mt-1 px-2 pb-2 text-xs leading-[18px]" style={{ color: "var(--fg-muted)" }} data-testid="file-note">
              <InlineMarkdown text={selectedNote} />
            </p>
          ) : null}
          {/* The pane below is virtualized and shows no file row in this tab,
              so the file's own comments hang off the header instead. */}
          {fileCommentsOpen && fileComments?.length ? (
            <div className="max-h-[38vh] flex-none overflow-y-auto border-t" style={{ borderColor: "var(--border)" }}>
              <InlineCommentList
                threads={fileComments}
                showPlacement
                indent={16}
                label={`${selectedPath} (whole file)`}
                onCollapse={() => setFileCommentsOpen(false)}
                onAdd={() => openComposer({ subjectType: "file", file: selectedPath })}
                actions={{
                  ...commentActions,
                  replyingTo: replyInHeader ? (commentTarget?.inReplyTo ?? null) : null,
                  renderReplyComposer: () => renderComposer("inline"),
                }}
              />
            </div>
          ) : null}
            </div>
          ) : null}

          {search.open ? (
            <DiffSearchBar
              search={search}
              inputRef={searchInputRef}
              scopeLabel={tab === "units" ? "this unit" : "this file"}
            />
          ) : null}

          <div className="min-h-0 flex-1">
            <DiffPane
              detail={detail}
              entries={entries}
              drafts={drafts}
              threadGroups={threadGroups}
              focusedHunkId={focusedHunkId}
              onFocusHunk={setFocusedHunkId}
              onToggleViewed={(hunkId, viewed) =>
                setHunkViewed.mutate({ hunkId, viewed }, { onSuccess: () => advanceIfUnitDone(viewed) })
              }
              onSetHunksViewed={(hunkIds, viewed) =>
                setHunksViewed.mutate(
                  { hunkIds, viewed },
                  { onSuccess: () => advanceIfUnitDone(viewed) },
                )
              }
              onComment={openComposer}
              composeTarget={commentTarget}
              renderComposer={() => renderComposer("inline")}
              onComposerPlaced={setComposerPlaced}
              onCloseComposer={() => setCommentTarget(null)}
              composerDirty={composerBody.trim() !== ""}
              unsavedTargets={unsavedTargets}
              commentActions={commentActions}
              viewMode={viewMode}
              onToggleViewMode={toggleViewMode}
              wrap={wrap}
              onToggleWrap={toggleWrap}
              onNarrowChange={setNarrow}
              onQuote={quote}
              endOfList={unitEnd}
              topGutter={tab === "units" && briefInSidebar && !settings.flatWorkspace ? 7 : 0}
              searchMarks={search.marksByLine}
              activeMatch={search.current}
              onScrolledAway={onScrolledAway}
              collapsedDelta={collapsedDelta}
              onDefinitionClick={handleDefinitionClick}
              isDefinedInDiff={isDefinedInDiff}
              jumpToHunk={jumpToHunk}
              onJumpToLine={jumpToDiffHunk}
              heart={heart}
              skip={skip}
              labels={labels}
              highlight={highlight}
              onShowChangesSince={showChangesSince}
              unitForHunkId={unitForHunkId}
              unitOfHunk={unitOfHunk}
              onUnitClick={onHunkUnitClick}
              renderFileMenu={generatedMenuFor}
              showFileRows={tab === "units"}
              bareFiles={bareShown}
              emptyMessage={
                tab === "units"
                  ? "Select a review unit to read its hunks."
                  : "Select a file to read its diff."
              }
            />
          </div>

          {commentTarget && !composerPlaced && !replyInHeader ? (
            renderComposer("floating")
          ) : null}
        </main>
        )}


        {dock ? (
          <RightDock
            onPopOutChat={popOutChat}
            chatFloating={chatFloating}
            tab={dock}
            onSelect={openDock}
            onClose={closeDock}
            badges={{
              comments: unsubmittedDrafts.length,
              chatBusy: chat.busy,
              review: unsubmittedDrafts.filter((d) => !isForAgent(d)).length,
            }}
          >
        {dock === "comments" ? (
          <DraftsDrawer
            prKey={prKey}
            drafts={drafts}
            deleting={deleteComment.isPending ? (deleteComment.variables ?? null) : null}
            bundle={bundle}
            onJump={(d) => jumpToComment(d)}
            unsaved={unsaved.list}
            onResumeUnsaved={(u) => {
              const t = u.target;
              jumpToComment(
                t.subjectType === "file"
                  ? { file: t.file, threadId: t.inReplyTo }
                  : { file: t.file, line: t.line, side: t.side, threadId: t.inReplyTo },
              );
              openComposer(t);
            }}
            onDiscardUnsaved={(u) => {
              unsaved.drop(u.target);
              if (commentTargetKey === targetKey(u.target)) setCommentTarget(null);
            }}
            onDelete={(d) => deleteComment.mutate(d.id)}
            onArchiveMany={(ids) => archiveComments.mutateAsync(ids)}
            archived={archivedComments.data}
            onRestoreArchived={(id) => restoreArchived.mutate(id)}
            onDeleteArchived={(id) => deleteArchived.mutate(id)}
            onEdit={(input) => editComment.mutateAsync(input)}
            onQuote={quote}
            deleted={deletedComments.data}
            onRestore={(id) => restoreComment.mutate(id)}
            onUndoEdit={(id) => undoCommentEdit.mutate(id)}
            undoing={restoreComment.isPending || undoCommentEdit.isPending}
            audience={audienceSwitch.audience}
            onAudienceChange={audienceSwitch.set}
            onMove={(d, audience) => setAudience.mutate({ id: d.id, audience })}
            moving={setAudience.isPending}
            onPublish={(d) => publishNow(d.id)}
            publishing={publishComment.isPending ? (publishComment.variables ?? null) : null}
            justPublished={justPublished}
            error={commentError}
            chatBusy={chat.busy}
            onSendToChat={(notes) => {
              chat.send(
                `Please act on ${notes.length === 1 ? "this note" : `these ${notes.length} notes`}.`,
                notes.map(commentRef),
              );
              chat.openChat();
            }}
            onFinishReview={() => {
              setSubmitResult(null);
              submitReview.reset();
              openDock("review");
            }}
            github={
              remoteThreads?.length
                ? {
                    threads: remoteThreads,
                    posts: postAuthors,
                    filters: threadFilters.filters,
                    onShowResolved: threadFilters.setShowResolved,
                    onShowAiReviewers: threadFilters.setShowAiReviewers,
                    onBotHidden: threadFilters.setBotHidden,
                    onJump: (t) => jumpToComment({ file: t.path, line: t.line, side: t.side, threadId: t.id }),
                    exportCtx,
                    // The composer opens at the thread in the diff, where the
                    // reply reads in context; the jump brings it into view.
                    onReply: (t) => {
                      jumpToComment({ file: t.path, line: t.line, side: t.side, threadId: t.id });
                      openComposer(remoteReplyTarget(t));
                    },
                    ...reactionActions,
                    onResolve: (t, resolved) => resolveThread.mutate({ id: t.id, resolved }),
                    resolving: resolveThread.isPending ? (resolveThread.variables?.id ?? null) : null,
                    resolveError,
                  }
                : undefined
            }
          />
        ) : null}

        {dock === "chat" ? (
          <ChatPanel
            prKey={prKey}
            detail={detail}
            comments={drafts}
            onOpenUnit={openUnitFromText}
            onOpenFile={openFileFromText}
          />
        ) : null}

        {dock === "review" ? (
          <FinishReviewPanel
            review={review.data}
            verdicts={latestVerdicts(threadsQuery.data?.reviews, {
              prAuthor: detail?.meta.author,
              revisions: revisionContext,
            })}
            threads={threadsQuery.data?.threads}
            onJumpToThread={(t) => jumpToComment({ file: t.path, line: t.line, side: t.side, threadId: t.id })}
            unresolvedThreads={threadsQuery.data?.threads.filter((t) => !t.isResolved).length ?? 0}
            reviewers={
              detail && showsReviewers(detail.authoredByYou, detail.meta.prState)
                ? { prKey: detail.key, list: detail.meta.reviewers }
                : undefined
            }
            loading={review.isLoading}
            error={review.error as Error | null}
            submitting={submitReview.isPending}
            progress={submitStep}
            discarding={discardPending.isPending}
            result={submitResult}
            submitError={submitReview.error as Error | null}
            onDeleteComments={(ids) => deleteComments.mutateAsync(ids)}
            onArchiveComments={(ids) => archiveComments.mutateAsync(ids)}
            onSaveBody={(body) => saveReviewBody.mutateAsync(body)}
            saveBodyError={saveReviewBody.error}
            onSubmit={(event: ReviewEvent, body: string) =>
              {
                setSubmitStep(null);
                submitReview.mutate({ event, body, onStep: setSubmitStep }, { onSuccess: setSubmitResult });
              }
            }
            onDiscardPending={() => discardPending.mutate()}
            onJumpToComment={(file) => jumpToFile(file)}
            onEditComment={(input) => editComment.mutateAsync(input)}
            bundle={bundle}
            files={detail?.files}
            onProposeReanchor={async (id) => {
              const result = await proposeReanchor.mutateAsync(id);
              if (!result.ok) throw new Error(result.reason);
              return result.proposal;
            }}
            onApplyReanchor={async (id, target) => {
              await moveComment.mutateAsync({ id, ...target });
            }}
          />
        ) : null}
          </RightDock>
        ) : null}
        {chatFloating && chat.open ? (
          <FloatingChat
            rect={settings.chatFloat}
            onRectChange={(chatFloat) => updateSettings({ chatFloat })}
            busy={chat.busy}
            minimized={chat.minimized}
            onMinimize={chat.minimizeChat}
            onRestore={chat.openChat}
            onDock={dockChat}
            onClose={chat.closeChat}
          >
            <ChatPanel
              prKey={prKey}
              detail={detail}
              comments={drafts}
              onOpenUnit={openUnitFromText}
              onOpenFile={openFileFromText}
            />
          </FloatingChat>
        ) : null}
      </div>
      {showShortcuts ? (
        <Modal title="Keyboard shortcuts" maxWidth={760} onClose={() => setShowShortcuts(false)} testId="shortcuts-popover">
          {/* The groups wrap onto a new row rather than run past the card:
              nothing here should need a sideways scroll. */}
          <div className="flex flex-wrap items-start gap-x-10 gap-y-5 p-4">
            <ShortcutGroup
            title="Reading"
            rows={[
              [["j", "k"], "next / previous hunk"],
              [["h", "H"], "next / previous heart hunk"],
              [["J", "K"], "next / previous unit"],
              [["v"], "mark hunk viewed"],
              [["V"], "mark unit viewed"],
              [["space", "⇧ space"], "next / previous unviewed hunk"],
              [["z"], "fold / unfold"],
              [["Z"], "fold / show skippable hunks"],
              [["n"], "comment (then a line number)"],
              [["a"], "comments for GitHub / for agent"],
              ...(findingKindsOn ? [[[".", ","], "next / previous finding"] as [string[], string]] : []),
            ]}
          />
          <ShortcutGroup
            title="View"
            rows={[
              [["d"], viewMode === "split" ? "unified diff" : "split diff"],
              [["w"], wrap ? "stop wrapping" : "wrap long lines"],
              [["B"], settings.diffBlame ? "hide line history" : "line history on hover"],
              [["s"], "overview"],
              [["g"], "guide"],
              [["f"], "files"],
              [["m", "c", "r"], "comments, chat, review"],
              [["b"], "sidebar"],
              [["e"], "archive and go home"],
              [["/"], "search"],
              [["⌘F"], "find in the diff; again, or over a panel: the browser's find"],
                [["?"], "this list"],
              [["⌘", "click"], "go to definition"],
            ]}
          />
          <ShortcutGroup
            title="In a comment"
            rows={[
              [["⌘↵"], "save"],
              [["⌘⇧↵"], "ask chat"],
              [["⌘⇧P"], "preview"],
              [["⌘B", "⌘I", "⌘E", "⌘K"], "bold, italic, code, link"],
              [["⌘⇧7", "⌘⇧8"], "numbered / bullet list"],
              [["⌘⇧."], "quote"],
              [["⌘⇧S"], "suggest a change"],
            ]}
          />
          <ShortcutGroup
            title="Finishing the review"
            rows={[
              [["⌃1", "⌃2", "⌃3"], "comment, approve, request changes"],
              [["⌘↵"], "submit, from the summary"],
            ]}
          />
          </div>
        </Modal>
      ) : null}
    </div>
    </GlossaryContext.Provider>
    </FindingActionsContext.Provider>
    </NotesSendToAmpContext.Provider>
    </AttachmentContext.Provider>
  );
}

/**
 * Header for the "Not in any unit" pseudo-unit: what these hunks are, and the
 * one thing that fixes it (an analysis — incremental, since units exist).
 * No collapse behaviour: it is two short lines, there is no prose to hide.
 */
function UnplacedHeader({
  detail,
  files,
  total,
  viewed,
  canAnalyze,
  analyzing,
  analyzeError,
  onAnalyze,
  markingViewed,
  onMarkViewed,
}: {
  detail: PrDetail;
  /** files with no hunks in no unit */
  files: FileEntry[];
  total: number;
  viewed: number;
  canAnalyze: boolean;
  analyzing: boolean;
  analyzeError: string | null;
  onAnalyze: () => void;
  markingViewed: boolean;
  onMarkViewed: () => void;
}) {
  return (
    <div
      data-testid="unplaced-header"
      className="flex-none border-b px-4 py-2.5"
      style={{ borderColor: "var(--border)", background: "var(--bg-raised)" }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 basis-64 text-[13px] font-semibold leading-tight">
          <UiText>Not in any unit</UiText>
        </h2>
        <div className="ml-auto flex flex-none flex-wrap items-center gap-2">
          {total ? <Progress viewed={viewed} total={total} /> : null}
          {canAnalyze ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="unplaced-analyze"
              disabled={analyzing}
              onClick={onAnalyze}
            >
              <UiText>{analyzing ? "starting…" : "Analyze"}</UiText>
            </button>
          ) : null}
          {total ? (
            <button
              type="button"
              className="btn"
              disabled={markingViewed || viewed === total}
              onClick={onMarkViewed}
            >
              <UiText>mark all viewed</UiText>
            </button>
          ) : null}
        </div>
      </div>
      <p className="mt-1 max-w-4xl text-xs leading-5" style={{ color: "var(--fg-muted)" }}>
        <UiText>{`${UNPLACED_TITLE}.`}</UiText>
      </p>
      {files.length ? (
        <div className="mt-1.5 max-w-xl text-xs" data-testid="unplaced-files">
          <FileRows detail={detail} files={bareFiles(files, files.map((f) => f.path))} testId="unplaced-file-rows" />
        </div>
      ) : null}
      {analyzeError ? (
        <p className="mt-1 text-2xs" style={{ color: "var(--risk)" }}>
          {analyzeError}
        </p>
      ) : null}
    </div>
  );
}


/**
 * The PR could not be shown: either Purview does not track it (offer to add
 * it) or the server failed to read it (say why, offer to try again).
 */
function PrLoadError({ prKey, error }: { prKey: string; error: unknown }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const addPr = useAddPr();
  const [retrying, setRetrying] = useState(false);
  const [host, owner, repo, number] = prKey.split("/");
  const githubUrl = number ? `https://${host}/${owner}/${repo}/pull/${number}` : null;
  const untracked =
    error instanceof ApiError && error.status === 404 && /^No PR state/.test(errorText(error));
  const name = number ? `${owner}/${repo}#${number}` : prKey;
  const retry = async () => {
    setRetrying(true);
    try {
      await qc.refetchQueries({ queryKey: qk.pr(prKey) });
    } finally {
      setRetrying(false);
    }
  };
  const reason = error ? errorText(error) : "The server sent nothing for it.";
  return (
    <Centered>
      <div className="flex max-w-md flex-col items-start gap-3 px-4" data-testid="pr-load-error">
        <h1 className="text-base font-semibold" style={{ color: "var(--fg)" }}>
          <UiText>{untracked ? `${name} isn't in Purview` : `Couldn't open ${name}`}</UiText>
        </h1>
        <p className="text-sm" style={{ color: "var(--fg-muted)" }}>
          <UiText>{untracked ? "Add it to fetch its diff and start an analysis." : reason}</UiText>
        </p>
        {addPr.error ? (
          <p className="text-sm" style={{ color: "var(--risk)" }}>
            <UiText>{errorText(addPr.error)}</UiText>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {untracked && githubUrl ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={addPr.isPending}
              onClick={() => addPr.mutate(githubUrl, { onSuccess: () => void retry() })}
            >
              {addPr.isPending ? <IconSpinner width={12} height={12} /> : null}
              <UiText>{addPr.isPending ? "Adding…" : "Add it"}</UiText>
            </button>
          ) : (
            <button type="button" className="btn btn-primary" disabled={retrying} onClick={() => void retry()}>
              {retrying ? <IconSpinner width={12} height={12} /> : <IconRefresh width={12} height={12} />}
              <UiText>Try again</UiText>
            </button>
          )}
          <button type="button" className="btn" onClick={() => navigate("/")}>
            <IconArrowLeft width={12} height={12} />
            <UiText>All PRs</UiText>
          </button>
          {githubUrl ? (
            <a className="btn" href={githubUrl} target="_blank" rel="noreferrer">
              <IconExternal width={12} height={12} />
              <UiText>Open on GitHub</UiText>
            </a>
          ) : null}
        </div>
      </div>
    </Centered>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center text-sm" style={{ color: "var(--fg-muted)" }}>
      {children}
    </div>
  );
}

const SIDEBAR_TAB_TIP = {
  overview: { tip: "Summary, where it lands and what you must read", key: "s" },
  units: { tip: "The PR unit by unit", key: "g" },
  files: { tip: "The PR file by file", key: "f" },
} as const;

/** One group of the shortcuts legend: a two-column list of keys and what they do. */
function ShortcutGroup({ title, rows }: { title: string; rows: [string[], string][] }) {
  return (
    <div>
      <div className="mb-1 text-2xs font-medium" style={{ color: "var(--fg-muted)" }}>
        <UiText>{title}</UiText>
      </div>
      <dl className="grid grid-cols-[max-content_max-content] items-baseline gap-x-2.5 gap-y-1">
        {rows.map(([keys, what]) => (
          <Fragment key={what}>
            <dt className="flex items-center gap-0.5 whitespace-nowrap">
              {keys.map((k, i) => (
                <Fragment key={k}>
                  {i > 0 ? <span style={{ color: "var(--fg-faint)" }}><UiText>/</UiText></span> : null}
                  <kbd><UiText>{k}</UiText></kbd>
                </Fragment>
              ))}
            </dt>
            <dd className="text-2xs" style={{ color: "var(--fg-muted)" }}>
              <UiText>{what}</UiText>
            </dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}

/**
 * A refresh or sync that failed: the action in the title, the reason under
 * it, and "try again". When the server never answered, the reason says so
 * and that the action may still have gone through.
 */
function ActionFailed({
  action,
  error,
  onDismiss,
  onRetry,
}: {
  action: string;
  error: unknown;
  onDismiss: () => void;
  onRetry: () => void;
}) {
  const unanswered = isNetworkError(error);
  return (
    <Notice tone="error" title={`${action} failed`} onDismiss={onDismiss} testId="error-notice">
      <span data-testid="error-notice-reason">
        {errorText(error)}
        {unanswered ? ` The ${action.toLowerCase()} may have finished anyway.` : ""}
      </span>{" "}
      <button
        type="button"
        className="font-medium hover:underline"
        style={{ color: "var(--accent)" }}
        data-testid="error-notice-retry"
        onClick={() => {
          onDismiss();
          onRetry();
        }}
      >
        <UiText>Try again</UiText>
      </button>
    </Notice>
  );
}
