import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Attention, ChatRef, DraftComment, FileEntry, Hunk, PrDetail } from "../api/types";
import { baseName, lineRangeRef } from "../lib/chatRefs";
import { hunkHint } from "../lib/hunkHints";
import { InlineMarkdown } from "./Markdown";
import { isRangeInDiff, lineAnchor } from "../lib/comments";
import { lineFlagKind, warningLines } from "../lib/codeLinks";
import { useExperiment } from "../lib/experiments";
import { buildThreadGroups, itemCount, threadRange, type DisplayThread, type ThreadGroups } from "../lib/threads";
import {
  buildMoveIndex,
  buildRows,
  buildSplitRows,
  contentLineNumbers,
  heartRowIndices,
  hunkLabel,
  languageFor,
  type CharRange,
  type DiffRow,
} from "../lib/diffModel";
import { EXPAND_STEP, fileGaps, revealGap, type Gap, type GapReveal } from "../lib/contextGaps";
import { tokenizeLines, type Tok } from "../lib/highlight";
import { api } from "../api/client";
import { lineKey, type SearchMatch } from "../lib/diffSearch";
import {
  foldBandsAt,
  foldPlaceholder,
  isFoldRegionFolded,
  moveFoldRegions,
  moveTargets,
  pruneOpenedFoldRegions,
  setFoldRegionFolded,
  splitMoveCandidates,
  targetLabel,
  foldLabelParts,
  toggleFoldRegionKey,
  unifiedMoveCandidates,
  type FoldPlaceholder,
  type LocateMoved,
  type MoveFoldRegion,
  type MoveTarget,
} from "../lib/foldRegions";
import { COLLAPSE_PAST, EXPAND_UNDER, nextHeaderCollapsed } from "../lib/headerCollapse";
import { identifierRangeAtPoint } from "../lib/identifierAt";
import {
  hunkChangedLabel,
  markedByHunk as computeMarkedByHunk,
  removalLabel,
  removalMarksByHunk,
  splitRemovalMarks,
  type RevisionHighlight,
} from "../lib/revisionHighlight";
import { detectMoves, type HunkMoves } from "../lib/moveDetection";
import {
  mergeStickyIntoRange,
  stickyHeadersFor,
  type StickyHeaders,
} from "../lib/stickyHeaders";
import {
  EMPTY_COLLAPSED,
  applySkippableFold,
  isCollapsed,
  pruneCollapsed,
  seedCollapsed,
  reconcileViewed,
  setCollapsed,
  toggleCollapsed,
  viewedSnapshot,
  type CollapsedMap,
} from "../lib/hunkCollapse";
import { useTokensForHunks } from "../lib/useHunkTokens";
import { useSettings, type DiffViewMode } from "../lib/settings";
import { shikiThemeFor } from "../lib/themes";
import { attentionColor, ChangedBadge, FileStatusBadge } from "./Chips";
import { CHANGE_LOOK, FileKindIcon } from "./ChangeMix";
import { fileChangeKind, type ChangeKind } from "../lib/changeMix";
import { QuoteButton } from "./ChatPanel";
import {
  COMMENT_COL_WIDTH,
  DiffLine,
  SplitDiffLine,
  type IsDefinedInDiff,
  type LineMarks,
  type LineSide,
  type OnDefinitionClick,
} from "./DiffLine";
import { LineFlagsOpenContext } from "./Findings";
import { GeneratedTag } from "./Generated";
import { targetKey, type CommentTarget } from "./Drafts";
import { CommentBubble, InlineCommentList, type InlineCommentActions } from "./InlineComments";
import {
  IconCheck,
  IconChevron,
  IconClose,
  IconComment,
  IconHeart,
  IconCopy,
  IconQuote,
  IconHistory,
  IconCaret,
  IconUnfold,
} from "./icons";
import { UiText } from "./UiText";
import { LineBlame } from "./LineBlame";
import { MatchBadge } from "./UnitSidebar";

export interface HunkEntry {
  hunk: Hunk;
  file: FileEntry;
}

/** Below this pane width side-by-side is unreadable, so we render unified. */
export const SPLIT_MIN_WIDTH = 700;

/** px of chrome left of the code column in unified: 2 gutters + comment column + marker + right pad. */
const UNIFIED_CHROME = 52 + 52 + COMMENT_COL_WIDTH + 12 + 16;

/** Visual column count of a line, expanding tabs the way the browser renders them. */
function columns(s: string, tabSize: number): number {
  let c = 0;
  for (const ch of s) c = ch === "\t" ? c + (tabSize - (c % tabSize)) : c + 1;
  return c;
}

type FlatRow =
  | { type: "file"; key: string; path: string; file: FileEntry }
  /** under the header of a file with no hunks (a pure rename, a binary): what changed instead */
  | { type: "bare"; key: string; path: string; file: FileEntry }
  /** `seam`: not its file's first hunk here, so it draws the divider above it */
  | { type: "hunk"; key: string; hunkId: string; entry: HunkEntry; seam: boolean }
  /** the analysis's why, under a heart hunk's header (shown folded too) */
  | { type: "risk"; key: string; hunkId: string; flag: string; why: string }
  | { type: "heart"; key: string; hunkId: string; seg: number; why: string }
  | { type: "line"; key: string; hunkId: string; entry: HunkEntry; lineIdx: number }
  | { type: "split"; key: string; hunkId: string; entry: HunkEntry; rowIdx: number }
  /** expanded comments hanging off one line anchor; height is whatever it is */
  | {
      type: "comments";
      key: string;
      hunkId: string;
      anchor: string;
      path: string;
      line: number;
      side: "LEFT" | "RIGHT";
      /** a reply to one of these threads is being written: the composer is in here */
      replying: boolean;
    }
  /** expanded comments hanging off a whole file */
  | { type: "filecomments"; key: string; path: string; replying: boolean }
  /**
   * A folded run of rows, collapsed behind one placeholder — the moved-block
   * fold, so far the only fold kind (see lib/foldRegions.ts). `from`/`to` are
   * the row-space bounds (this mode's line/pair index) it stands in for;
   * `hidden` is how many rows that is, for the placeholder's own count.
   */
  | ({ type: "fold"; hunkId: string } & FoldPlaceholder)
  /**
   * "Expand context": the buttons standing in for unchanged lines the diff
   * leaves out (`hidden` null: past the last hunk, length not known yet),
   * and one revealed unchanged line. `hunkId` is the adjacent hunk, so code
   * that keys rows by hunk keeps working.
   */
  | { type: "gap"; key: string; hunkId: string; gap: Gap; hidden: number | null }
  /**
   * Between two hunks shown one after the other that are not neighbors in
   * the file: the changed lines in between belong to hunks shown somewhere
   * else (earlier in this unit, or in another one), so they are not "hidden"
   * and no gap may pretend otherwise.
   */
  | {
      type: "elsewhere";
      key: string;
      hunkId: string;
      /** the hunks those lines belong to, for naming their units */
      hunkIds: string[];
      from: number;
      to: number;
      where: "above" | "below" | "hidden";
    }
  /** the comment being written, under the line (or file header) it is about */
  | { type: "compose"; key: string; hunkId: string; indent: string | number }
  | {
      type: "ctx";
      key: string;
      hunkId: string;
      path: string;
      newNo: number;
      oldNo: number;
      /** the gap this line was revealed from, and from which end */
      gapKey: string;
      side: "top" | "bottom";
      /** lines in this revealed run, for the hide button's label */
      runLength: number;
      /** the run hangs under a hunk (true) or sits over one (false) */
      belowHunk: boolean;
    };

/** A file fetched for expanding context, by path. */
type ContextFile =
  | { status: "loading" }
  | { status: "ok"; lines: string[] }
  | { status: "missing" }
  | { status: "error"; message: string };

/** One heart segment as the pane draws it: the why, and the rows it is, if not the whole hunk. */
export interface HeartMark {
  why: string;
  lines?: [number, number];
}

export interface DiffPaneProps {
  detail: PrDetail;
  entries: HunkEntry[];
  drafts: DraftComment[];
  /**
   * Purview's comments merged with the PR's GitHub threads (lib/threads.ts).
   * Omitted, the pane groups `drafts` alone.
   */
  threadGroups?: ThreadGroups;
  focusedHunkId: string | null;
  onFocusHunk: (id: string | null) => void;
  /** Land on one line of a hunk that may sit in another unit or file (the
   *  other end of a code move): the host switches there, then jumps.
   *  Omitted, the pane only focuses the hunk. */
  onJumpToLine?: (hunkId: string, path: string, target: { line: number; side: "LEFT" | "RIGHT" }) => void;
  onToggleViewed: (hunkId: string, viewed: boolean) => void;
  /** Mark several hunks at once (the per-file checkbox); falls back to one
   *  onToggleViewed per hunk when omitted. */
  onSetHunksViewed?: (hunkIds: string[], viewed: boolean) => void;
  onComment: (target: CommentTarget) => void;
  /** the comment being written: drawn inline under its line when that line is shown */
  composeTarget?: CommentTarget | null;
  renderComposer?: () => ReactNode;
  /** whether the composer found its line in this pane (else the host floats it) */
  onComposerPlaced?: (placed: boolean) => void;
  /** close the composer (hiding its thread closes it too, unless it holds text) */
  onCloseComposer?: () => void;
  composerDirty?: boolean;
  /** comment boxes put away with text in them: their line keeps a pencil that reopens one */
  unsavedTargets?: readonly CommentTarget[];
  /**
   * Edit / delete / quote / copy for comments read inline. Omitted, the
   * bubbles still expand — they just become read-only.
   */
  commentActions?: InlineCommentActions;
  viewMode?: DiffViewMode;
  onToggleViewMode?: () => void;
  wrap?: boolean;
  onToggleWrap?: () => void;
  /** Reports whether the pane is too narrow for side-by-side, so the host can note it. */
  onNarrowChange?: (narrow: boolean) => void;
  /** Files tab shows a single file and already names it in the pane header. */
  showFileRows?: boolean;
  emptyMessage?: string;
  /**
   * Files with no hunks (a pure rename, a binary, a mode change) this view
   * holds: drawn after the hunks, each its header and a line saying what
   * changed, since there are no lines to show.
   */
  bareFiles?: FileEntry[];
  /** drawn in the room left past the last hunk: what comes after this list */
  endOfList?: ReactNode;
  /** room above the first row, scrolled away with it: the list starts level with the panes beside it */
  topGutter?: number;
  /** Quote affordances — omitted, the diff has no chat integration at all. */
  onQuote?: (ref: ChatRef) => void;
  /** Search hits for every row of the whole diff, keyed `hunkId:lineIdx`. */
  searchMarks?: Map<string, CharRange[]>;
  /** The match being visited: highlighted strongly, scrolled to, flashed. */
  activeMatch?: SearchMatch | null;
  /**
   * Fires when the reader leaves (or returns to) the top of the diff, so the
   * host can shrink its header out of the way. Hysteretic: true past
   * {@link COLLAPSE_PAST}px, false again only at {@link EXPAND_UNDER}px or
   * less — see lib/headerCollapse.ts.
   */
  onScrolledAway?: (scrolled: boolean) => void;
  /**
   * How many px this scroller would gain if the host header collapsed, read
   * at the moment of deciding. Without it the pane can't tell whether the
   * collapse would clamp the reader straight back to the top. Omitted, 0.
   */
  collapsedDelta?: () => number;
  /** Cmd/ctrl+click "go to definition" on an identifier — see DiffLine.tsx. */
  onDefinitionClick?: OnDefinitionClick;
  /** Whether an identifier has a definition in this diff — gates both the
   *  hover affordance below and DiffLine's click handler. */
  isDefinedInDiff?: IsDefinedInDiff;
  /**
   * Scroll/focus request from outside (a "go to definition" candidate that
   * turned out to already be in this diff). A new object — even for the same
   * hunk — triggers another jump; `hunkId` must already be part of `entries`
   * (the host is responsible for switching unit/file first, same as a search
   * visit does). With `line` (a new-side line number) or `addedIndex` (an
   * index into the hunk's added lines) the jump lands on that row rather than
   * the hunk header.
   */
  /** `line` is read on `side` (new side unless "LEFT", for a removed line) */
  jumpToHunk?: {
    hunkId: string;
    nonce: number;
    line?: number;
    side?: "LEFT" | "RIGHT";
    addedIndex?: number;
    /** open the comments on that line, when it has any */
    showComments?: boolean;
    /** land on the file's header with its whole-file comments open, not on the hunk */
    fileComments?: boolean;
    /** the thread the reader came for: shown open where it lands */
    threadId?: string;
    /** open the line's findings popover once landed (a step with `.` or `,`) */
    openFlags?: boolean;
  } | null;
  /**
   * The selected unit's heart (hunk id -> its segments): those hunks are
   * drawn with a bar and each segment's why as a caption, the others get a
   * muted hint of what kind of support they are. A segment with `lines`
   * bars only those rows (new side) and sits its caption right above them;
   * one without is the whole hunk. Omitted (or empty), nothing is marked.
   */
  heart?: ReadonlyMap<string, readonly HeartMark[]>;
  /**
   * The selected unit's skippable hunks (hunk id -> two-to-five-word why):
   * their rows are muted, the why sits on their header, and Space passes
   * over them.
   */
  skip?: ReadonlyMap<string, string>;
  /**
   * The analysis's labels on the unit's ordinary hunks (hunk id -> a few
   * words): shown as the header chip in place of the derived hint.
   */
  labels?: ReadonlyMap<string, string>;
  /**
   * Files tab only: which unit (if any) a hunk belongs to, for a quiet label
   * on its header — the units tab already groups by unit, so the host omits
   * this prop there and the label renders nothing.
   */
  unitForHunkId?: (hunkId: string) => { id: string; title: string; attention: Attention } | null;
  /** Clicking that label: host switches to the units tab, same unit, same hunk. */
  onUnitClick?: (unitId: string, hunkId: string) => void;
  /** Any tab: a hunk's unit, to link the lines this view leaves out to where they are read. */
  unitOfHunk?: (hunkId: string) => { id: string; title: string; attention: Attention } | null;
  /**
   * The unit changelog's "highlight changes from rN (+ rM…)": per current
   * hunk id, the lines those revisions introduced. Marked rows get the
   * changed-in treatment, their hunks a "changed in rN, rM" label; hunks and moved-code
   * folds holding one open, and the pane scrolls to the first.
   */
  highlight?: RevisionHighlight | null;
  /**
   * A hunk's "changed since viewed (rN)": mark what changed after rN, by
   * turning the highlight on for those revisions (the host's to own).
   */
  onShowChangesSince?: (viewedAt: number | undefined) => void;
  /**
   * A file row's ⋯ (the host owns what is in it — today the generated-file
   * override). Rendered at the end of the row's actions; absent, no ⋯.
   */
  renderFileMenu?: (file: FileEntry) => ReactNode;
}

/** A range being selected in one file, on one side of the diff. */
interface LineSelection {
  path: string;
  side: LineSide;
  anchor: number;
  focus: number;
}

const inSelection = (
  selection: LineSelection | null,
  path: string,
  side: LineSide,
  line?: number,
): boolean =>
  Boolean(
    selection &&
      line !== undefined &&
      selection.path === path &&
      selection.side === side &&
      line >= Math.min(selection.anchor, selection.focus) &&
      line <= Math.max(selection.anchor, selection.focus),
  );

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** One search match, as the visit effect tells them apart. */
function searchMatchKey(m: SearchMatch): string {
  return `${m.hunkId}:${m.lineIdx}:${m.start}`;
}

/** The file header row above a hunk's header row, or -1 when the pane shows none. */
function findFileRow(rows: FlatRow[], hunkIdx: number): number {
  for (let i = hunkIdx; i >= 0; i--) if (rows[i].type === "file") return i;
  return -1;
}

/** Height of the end-of-list block drawn past the last hunk. */
const END_ROOM = 120;

export function DiffPane({
  detail,
  entries,
  drafts,
  threadGroups,
  focusedHunkId,
  onFocusHunk,
  onJumpToLine,
  onToggleViewed,
  onSetHunksViewed,
  onComment,
  composeTarget,
  renderComposer,
  onComposerPlaced,
  onCloseComposer,
  composerDirty = false,
  unsavedTargets,
  commentActions,
  viewMode = "unified",
  onToggleViewMode,
  wrap = true,
  onToggleWrap,
  onNarrowChange,
  showFileRows = true,
  emptyMessage = "Nothing to show.",
  bareFiles,
  endOfList,
  topGutter = 0,
  onQuote,
  searchMarks,
  activeMatch,
  onScrolledAway,
  collapsedDelta,
  onDefinitionClick,
  isDefinedInDiff,
  jumpToHunk,
  heart,
  skip,
  labels,
  unitForHunkId,
  onUnitClick,
  unitOfHunk,
  highlight = null,
  onShowChangesSince,
  renderFileMenu,
}: DiffPaneProps) {
  const { appearance, settings } = useSettings();
  const theme = shikiThemeFor(appearance.theme);
  const { codeFontSize, codeLineHeight, tabSize, codeFont } = appearance;
  const scrollRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const pastTopRef = useRef<HTMLDivElement>(null);
  const nearTopRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(true);
  const [charWidth, setCharWidth] = useState(7.2);

  // Narrow viewports fall back to unified rather than squeezing two panes.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => setWide(el.clientWidth >= SPLIT_MIN_WIDTH);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [entries.length === 0]);

  useEffect(() => {
    onNarrowChange?.(!wide);
  }, [wide, onNarrowChange]);

  // Cmd/ctrl+click "go to definition" affordance: while the modifier is held
  // AND the pointer sits over an identifier this diff itself defines, it gets
  // a link-style highlight — a single fixed-position overlay div moved
  // imperatively (rAF-throttled), so the virtualized rows are never touched
  // and nothing re-renders on mousemove. Anything not in the index (see
  // isDefinedInDiff) is inert: no overlay, no pointer cursor, no click.
  const defHoverRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!onDefinitionClick) return;
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const hideOverlay = () => {
      const overlay = defHoverRef.current;
      if (overlay) overlay.style.display = "none";
      // The cursor only reads as a pointer over an identifier actually in the
      // index — `cmd-held` alone (see below) just tracks the modifier.
      el.classList.remove("def-armed");
    };
    const clear = () => {
      el.classList.remove("cmd-held");
      cancelAnimationFrame(raf);
      hideOverlay();
    };
    const isModifier = (e: KeyboardEvent) => e.key === "Meta" || e.key === "Control";
    const onKeyDown = (e: KeyboardEvent) => {
      if (isModifier(e)) el.classList.add("cmd-held");
    };
    // Keyed on the modifier itself: releasing some *other* key mid-hover
    // (cmd+C, then C up) must not kill the affordance while cmd is still down.
    const onKeyUp = (e: KeyboardEvent) => {
      if (isModifier(e)) clear();
    };
    const onMove = (e: MouseEvent) => {
      if (!(e.metaKey || e.ctrlKey)) {
        // Covers cmd pressed/released outside the window, where no key event
        // ever reaches us — the pointer state is the ground truth.
        if (el.classList.contains("cmd-held")) clear();
        return;
      }
      el.classList.add("cmd-held");
      const target = e.target instanceof Element ? e.target.closest(".diff-code") : null;
      const { clientX, clientY } = e;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const overlay = defHoverRef.current;
        if (!overlay) return;
        const hit =
          target instanceof HTMLElement ? identifierRangeAtPoint(target, clientX, clientY) : null;
        if (!hit || !isDefinedInDiff?.(hit.symbol)) {
          overlay.style.display = "none";
          el.classList.remove("def-armed");
          return;
        }
        overlay.style.display = "block";
        overlay.style.left = `${hit.rect.left}px`;
        overlay.style.top = `${hit.rect.top}px`;
        overlay.style.width = `${hit.rect.width}px`;
        overlay.style.height = `${hit.rect.height}px`;
        el.classList.add("def-armed");
      });
    };
    // The overlay is viewport-anchored; scrolling moves the text out from
    // under it, and the next mousemove redraws it in the right place.
    const onScroll = () => hideOverlay();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clear);
    el.addEventListener("mousemove", onMove);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clear);
      el.removeEventListener("mousemove", onMove);
      el.removeEventListener("scroll", onScroll);
      clear();
    };
  }, [onDefinitionClick, isDefinedInDiff]);

  // Two zero-cost sentinels pinned to the top of the scrolled content, watched
  // against the scroller itself: the tall one stops intersecting once we are
  // past COLLAPSE_PAST, the short one starts intersecting again under
  // EXPAND_UNDER, and the band between them is dead air where neither fires —
  // which *is* the hysteresis. No scroll handler, no scrollTop read per frame:
  // the geometry is read only on a crossing, for nextHeaderCollapsed to judge.
  const empty = entries.length === 0;
  const collapsedDeltaRef = useRef(collapsedDelta);
  collapsedDeltaRef.current = collapsedDelta;
  useEffect(() => {
    if (!onScrolledAway) return;
    const root = scrollRef.current;
    const past = pastTopRef.current;
    const near = nearTopRef.current;
    if (!root || !past || !near || typeof IntersectionObserver === "undefined") {
      // Nothing to scroll (or no observer): the header stays whole.
      onScrolledAway(false);
      return;
    }
    const judge = (collapsed: boolean) =>
      nextHeaderCollapsed({
        scrollTop: root.scrollTop,
        scrollHeight: root.scrollHeight,
        clientHeight: root.clientHeight,
        collapsedDelta: collapsedDeltaRef.current?.() ?? 0,
        collapsed,
      });
    const io = new IntersectionObserver(
      (records) => {
        for (const r of records) {
          if (r.target === past && !r.isIntersecting) {
            if (judge(false)) onScrolledAway(true);
          } else if (r.target === near && r.isIntersecting) {
            if (!judge(true)) onScrolledAway(false);
          }
        }
      },
      { root },
    );
    io.observe(past);
    io.observe(near);
    return () => {
      io.disconnect();
      onScrolledAway(false);
    };
  }, [onScrolledAway, empty]);

  const mode: DiffViewMode = viewMode === "split" && wide ? "split" : "unified";

  // Monospace, so one measurement gives every line's width. Re-measured when
  // the code font or its size changes.
  useLayoutEffect(() => {
    const w = measureRef.current?.getBoundingClientRect().width;
    if (w && w > 0) setCharWidth(w / 100);
  }, [codeFont, codeFontSize]);

  /** Widest line in the shown set, in columns — only needed when wrap is off. */
  const maxColumns = useMemo(() => {
    if (wrap) return 0;
    let max = 0;
    for (const e of entries) {
      for (const r of buildRows(e.hunk, detail.diff)) {
        const c = columns(r.content, tabSize);
        if (c > max) max = c;
      }
    }
    return max;
  }, [wrap, entries, detail.diff, tabSize]);

  // Unified scrolls as a single pane: give the row container the full content
  // width so row backgrounds (and the hunk headers) span the whole scroll
  // range instead of stopping at the viewport edge.
  const contentWidth =
    !wrap && mode === "unified" && maxColumns
      ? Math.ceil(UNIFIED_CHROME + maxColumns * charWidth)
      : 0;

  const hunks = useMemo(() => entries.map((e) => e.hunk), [entries]);
  const tokens = useTokensForHunks(hunks, detail.diff, theme);

  // Moves are detected over every file of the revision (a move can cross
  // file boundaries), not just the entries currently shown in this pane.
  const moves = useMemo(() => detectMoves(detail.files.files), [detail.files]);
  /** Line numbers at the other end of a move: that hunk may be in any file
   *  of the revision, shown in this pane or not. */
  const locateMoved = useMemo<LocateMoved>(() => {
    const hunks = new Map<string, Hunk>();
    for (const f of detail.files.files) for (const h of f.hunks) hunks.set(h.id, h);
    return (hunkId, side, idx) => {
      const hunk = hunks.get(hunkId);
      if (!hunk || !idx.length) return undefined;
      const numbers = contentLineNumbers(hunk, detail.diff, side);
      const lines = idx.flatMap((i) => (numbers[i] === undefined ? [] : [numbers[i]]));
      return lines.length ? [Math.min(...lines), Math.max(...lines)] : undefined;
    };
  }, [detail.files, detail.diff]);
  /** The band's "go to" and the header's "moved" badge: the other end's
   *  first line, wherever it is. */
  const jumpToMove = useCallback(
    (t: MoveTarget) => {
      if (onJumpToLine && t.lines) onJumpToLine(t.hunkId, t.path, { line: t.lines[0], side: t.side });
      else onFocusHunk(t.hunkId);
    },
    [onJumpToLine, onFocusHunk],
  );

  /** Whether one unified row (identified by its index into `buildRows`) is
   *  part of a moved run, per lib/moveDetection.ts's per-line granularity. */
  const movedAt = useCallback(
    (hunkId: string, hunk: Hunk, unifiedIdx: number, type: DiffRow["type"]): boolean => {
      const hunkMoves: HunkMoves | undefined = moves.get(hunkId);
      if (!hunkMoves) return false;
      const moveIndex = buildMoveIndex(hunk, detail.diff);
      if (type === "del") {
        const idx = moveIndex.removedIdx[unifiedIdx];
        return idx !== undefined && hunkMoves.movedOut.has(idx);
      }
      if (type === "add") {
        const idx = moveIndex.addedIdx[unifiedIdx];
        return idx !== undefined && hunkMoves.movedIn.has(idx);
      }
      return false;
    },
    [moves, detail.diff],
  );

  const grouped = useMemo(
    () => threadGroups ?? buildThreadGroups({ comments: drafts }),
    [threadGroups, drafts],
  );

  // Changelog highlight: which unified rows of each shown hunk the revision
  // introduced. Matched once per (entries, highlight), never per row render.
  const markedByHunk = useMemo(
    () => computeMarkedByHunk(hunks, highlight, detail.diff),
    [hunks, highlight, detail.diff],
  );
  // The lines the analysis's warnings cite, marked in the new-side gutter.
  // With finding kinds on, each mark shows its kind, and the architecture
  // deviations' lines are marked too.
  const kinds = useExperiment("findingKinds");
  const architectureOn = useExperiment("architecture");
  const deviations = kinds && architectureOn ? detail.state.architecture?.deviations : undefined;
  const warnings = useMemo(
    () => warningLines(detail.state.units, detail.files.files, deviations, kinds),
    [detail.state.units, detail.files.files, deviations, kinds],
  );
  const warningAt = (path: string, line: number | undefined) =>
    line === undefined ? undefined : warnings.get(`${path}:${line}`);
  // A step through the findings opens the popover of the line it landed on
  // (see the jumpToHunk effect): that line's flags, by identity.
  const [flagStep, setFlagStep] = useState<{ key: string; nonce: number } | null>(null);
  const flagStepTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(flagStepTimer.current), []);
  const flagsOpen = useMemo(
    () => ({ flags: flagStep ? (warnings.get(flagStep.key) ?? null) : null, nonce: flagStep?.nonce ?? 0 }),
    [flagStep, warnings],
  );
  const warningKindAt = (path: string, line: number | undefined) => {
    const flags = kinds && line !== undefined ? warnings.get(`${path}:${line}`) : undefined;
    return flags ? lineFlagKind(flags) : undefined;
  };
  // Its pure deletions: "K lines removed" markers, per hunk, by unified row,
  // and the same by split row (split draws them on the left half).
  const removalsByHunk = useMemo(
    () => removalMarksByHunk(hunks, highlight, detail.diff),
    [hunks, highlight, detail.diff],
  );
  const splitRemovalsByHunk = useMemo(() => {
    const out = new Map<string, ReturnType<typeof splitRemovalMarks>>();
    for (const hunk of hunks) {
      const marks = removalsByHunk.get(hunk.id);
      if (marks) out.set(hunk.id, splitRemovalMarks(marks, buildSplitRows(hunk, detail.diff)));
    }
    return out;
  }, [hunks, removalsByHunk, detail.diff]);
  const removalTitle = (count: number | undefined, revisions: readonly number[] | undefined) =>
    count && highlight ? removalLabel(revisions ?? highlight.revisions, count) : undefined;

  /**
   * Which comment blocks are open, keyed by anchor rather than by row index:
   * the anchor survives a unified/split switch, a wrap toggle and a font
   * change, so a block the reader opened stays open through all of them.
   */
  const [expandedAnchors, setExpandedAnchors] = useState<Set<string>>(() => new Set());
  const [expandedFiles, setExpandedFiles] = useState<Set<string>>(() => new Set());

  // A thread the PR's author started opens on its own: it explains the
  // change rather than reviews it. Each block is opened once, the first time
  // it shows up, so folding it by hand sticks. Before paint, so the rows it
  // adds never push the diff down a frame later.
  const prAuthor = detail.meta.author?.toLowerCase() ?? null;
  const seededAuthorBlocks = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!prAuthor) return;
    const seen = seededAuthorBlocks.current;
    const byAuthor = (list: readonly DisplayThread[]) =>
      list.some((t) => t.remote && !t.resolved && t.author.login?.toLowerCase() === prAuthor);
    const pick = <K extends string>(map: ReadonlyMap<K, readonly DisplayThread[]>, prefix: string): K[] => {
      const out: K[] = [];
      for (const [key, list] of map) {
        if (seen.has(prefix + key) || !byAuthor(list)) continue;
        seen.add(prefix + key);
        out.push(key);
      }
      return out;
    };
    const anchors = pick(grouped.byLine, "line:");
    const files = pick(grouped.byFile, "file:");
    if (anchors.length) setExpandedAnchors((cur) => new Set([...cur, ...anchors]));
    if (files.length) setExpandedFiles((cur) => new Set([...cur, ...files]));
  }, [grouped, prAuthor]);

  /* ---------------------------------------------- multi-line comment spans */

  // Anchors whose threads include a multi-line comment: only their markers
  // report hover (anything else would re-render the pane for nothing).
  const rangeAnchors = useMemo(() => {
    const out = new Set<string>();
    for (const [anchor, list] of grouped.byLine) if (list.some((t) => threadRange(t))) out.add(anchor);
    return out;
  }, [grouped]);
  const [hoveredAnchor, setHoveredAnchor] = useState<string | null>(null);
  // The lines to light up: every line of each multi-line comment whose thread
  // is open or whose marker is hovered, plus the range being written.
  const coveredLines = useMemo(() => {
    const out = new Set<string>();
    const cover = (path: string, side: "LEFT" | "RIGHT", start: number, end: number) => {
      for (let n = start; n <= end; n++) out.add(lineAnchor(path, n, side));
    };
    const anchors = hoveredAnchor ? [...expandedAnchors, hoveredAnchor] : [...expandedAnchors];
    for (const anchor of anchors) {
      if (!rangeAnchors.has(anchor)) continue;
      for (const t of grouped.byLine.get(anchor) ?? []) {
        const r = threadRange(t);
        if (r) cover(r.path, r.side, r.start, r.end);
      }
    }
    if (composeTarget?.subjectType === "line" && composeTarget.startLine !== undefined && !composeTarget.inReplyTo) {
      cover(composeTarget.file, composeTarget.side, composeTarget.startLine, composeTarget.line);
    }
    return out;
  }, [grouped, rangeAnchors, expandedAnchors, hoveredAnchor, composeTarget]);
  const markerHover = (anchor: string) =>
    rangeAnchors.has(anchor) ? (h: boolean) => setHoveredAnchor((cur) => (h ? anchor : cur === anchor ? null : cur)) : undefined;

  const toggleAnchor = useCallback((anchor: string) => {
    captureAnchorPosition();
    setExpandedAnchors((prev) => {
      const next = new Set(prev);
      if (next.has(anchor)) next.delete(anchor);
      else next.add(anchor);
      return next;
    });
  }, []);

  const toggleFileComments = useCallback((path: string) => {
    captureAnchorPosition();
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  /* --------------------------------------------------- moved-block folding */

  // Every fold-eligible run of moved rows, per hunk, for whichever mode is
  // showing — see lib/foldRegions.ts. Recomputed whenever what would make a
  // region exempt (comments, search) changes, so a region that just lost its
  // last reason to stay open folds back up on its own (see `isRegionFolded`).
  const foldRegionsByHunk = useMemo(() => {
    const map = new Map<string, MoveFoldRegion[]>();
    for (const entry of entries) {
      const { hunk, file } = entry;
      const hunkMoves = moves.get(hunk.id);
      if (!hunkMoves || (hunkMoves.movedOut.size === 0 && hunkMoves.movedIn.size === 0)) continue;
      const moveIndex = buildMoveIndex(hunk, detail.diff);
      const unifiedRows = buildRows(hunk, detail.diff);
      // Same exemption rule regardless of mode: a row that carries a draft
      // comment, an expanded comment thread, a search hit, or the active
      // match must stay visible — checked against its *unified* row index,
      // which both split-pair cells and unified rows address it by.
      const exemptAt = (unifiedIdx: number): boolean => {
        if (searchMarks?.has(lineKey(hunk.id, unifiedIdx))) return true;
        if (markedByHunk.get(hunk.id)?.has(unifiedIdx)) return true;
        if (activeMatch && activeMatch.hunkId === hunk.id && activeMatch.lineIdx === unifiedIdx) {
          return true;
        }
        const dr = unifiedRows[unifiedIdx];
        if (!dr) return false;
        const side: "LEFT" | "RIGHT" = dr.type === "del" ? "LEFT" : "RIGHT";
        const no = dr.type === "del" ? dr.oldNumber : dr.newNumber;
        if (no === undefined) return false;
        const anchor = lineAnchor(file.path, no, side);
        return grouped.byLine.has(anchor) || expandedAnchors.has(anchor);
      };

      const regions: MoveFoldRegion[] = [];
      if (mode === "split") {
        const pairs = buildSplitRows(hunk, detail.diff);
        const shapes = pairs.map((p) => ({
          leftType: p.left?.row.type,
          leftUnifiedIndex: p.left?.index,
          leftContent: p.left?.row.content,
          rightType: p.right?.row.type,
          rightUnifiedIndex: p.right?.index,
          rightContent: p.right?.row.content,
        }));
        for (const kind of ["out", "in"] as const) {
          const candidates = splitMoveCandidates(shapes, moveIndex, hunkMoves, kind);
          const exempt = shapes.map((s) => {
            const idx = kind === "out" ? s.leftUnifiedIndex : s.rightUnifiedIndex;
            return idx !== undefined && exemptAt(idx);
          });
          regions.push(
            ...moveFoldRegions({
              hunkId: hunk.id,
              kind,
              candidates,
              exempt,
              runs: hunkMoves.runs,
              locate: locateMoved,
            }),
          );
        }
      } else {
        for (const kind of ["out", "in"] as const) {
          const candidates = unifiedMoveCandidates(unifiedRows, moveIndex, hunkMoves, kind);
          const exempt = unifiedRows.map((_, i) => exemptAt(i));
          regions.push(
            ...moveFoldRegions({
              hunkId: hunk.id,
              kind,
              candidates,
              exempt,
              runs: hunkMoves.runs,
              locate: locateMoved,
            }),
          );
        }
      }
      if (regions.length) {
        regions.sort((a, b) => a.from - b.from);
        map.set(hunk.id, regions);
      }
    }
    return map;
  }, [entries, detail.diff, moves, locateMoved, mode, grouped, expandedAnchors, searchMarks, activeMatch, markedByHunk]);

  // Regions the reader folded or opened against the "Moved blocks" setting,
  // by key (see lib/foldRegions.ts). Pruned below whenever a hunk leaves the
  // pane, and cleared when the setting changes: every block takes the new
  // default.
  const foldByDefault = settings.foldMovedBlocks;
  const [flippedFoldRegions, setFlippedFoldRegions] = useState<ReadonlySet<string>>(() => new Set());
  const [flippedAgainst, setFlippedAgainst] = useState(foldByDefault);
  if (flippedAgainst !== foldByDefault) {
    setFlippedAgainst(foldByDefault);
    setFlippedFoldRegions(new Set());
  }

  const isRegionFolded = useCallback(
    (region: MoveFoldRegion) => isFoldRegionFolded(region, flippedFoldRegions, foldByDefault),
    [flippedFoldRegions, foldByDefault],
  );

  /** Takes a *region* key (MoveFoldRegion.key / FoldPlaceholder.regionKey),
   *  never a row key — the `fold:`-prefixed row key never matches on read. */
  const toggleFoldRegion = useCallback((regionKey: string) => {
    captureAnchorPosition();
    setFlippedFoldRegions((prev) => toggleFoldRegionKey(prev, regionKey));
  }, []);

  /** `z` on the focused hunk: open every folded region at once, or — once
   *  they're all open — fold the foldable ones back up. */
  const toggleHunkFoldRegions = useCallback(
    (hunkId: string) => {
      const regions = (foldRegionsByHunk.get(hunkId) ?? []).filter((r) => !r.exempt);
      if (!regions.length) return;
      captureAnchorPosition();
      setFlippedFoldRegions((prev) => {
        const anyFolded = regions.some((r) => isFoldRegionFolded(r, prev, foldByDefault));
        return regions.reduce((next, r) => setFoldRegionFolded(next, r.key, !anyFolded, foldByDefault), prev);
      });
    },
    [foldRegionsByHunk, foldByDefault],
  );

  /* ------------------------------------------------------- hunk collapsing */

  const { autoCollapseViewedHunks, foldSkippableHunks } = settings;
  const skipIdsRef = useRef<ReadonlySet<string>>(new Set());
  skipIdsRef.current = useMemo(() => new Set(skip?.keys() ?? []), [skip]);
  const [collapsed, setCollapsedState] = useState<CollapsedMap>(EMPTY_COLLAPSED);
  // The jump request not yet landed on (see the jumpToHunk effect further
  // down), readable from the seed effect above it without a dependency.
  const jumpedNonce = useRef<number | null>(null);
  const [focusThreadId, setFocusThreadId] = useState<string | null>(null);
  const pendingJumpRef = useRef<typeof jumpToHunk>(null);
  pendingJumpRef.current = jumpToHunk && jumpedNonce.current !== jumpToHunk.nonce ? jumpToHunk : null;

  /** Folded hunks a search visit opened, to fold again once it moves on;
   *  one the reader folds or opens themselves is theirs from then on. */
  const searchOpenedRef = useRef(new Set<string>());
  const toggleHunkCollapsed = useCallback((hunkId: string) => {
    // Keep the toggled hunk's own header where it is on screen (pinned or
    // not); the generic focused-hunk anchor lost a pinned header off the top.
    pendingScrollRef.current = { anchor: foldAnchorRef.current(hunkId), at: performance.now() };
    searchOpenedRef.current.delete(hunkId);
    setCollapsedState((prev) => toggleCollapsed(prev, hunkId));
  }, []);

  // Auto-collapse follows *changes* to the viewed flags, wherever they come
  // from — the checkbox, `v`, or "mark unit viewed" ticking a dozen at once.
  // Comparing against the previous snapshot (rather than reacting to the flag
  // itself) is what lets a manual unfold survive until the state next moves.
  const viewedNow = useMemo(() => viewedSnapshot(detail.state.hunks), [detail.state.hunks]);
  /**
   * Per heart hunk, the unified row indices its segments cover (`null`: the
   * whole hunk), and where each segment's caption goes: the first row of its
   * range, in row order.
   */
  const { heartRows, heartCaptions, heartEnds } = useMemo(() => {
    const heartRows = new Map<string, ReadonlySet<number> | null>();
    const heartCaptions = new Map<string, { at: number; seg: number; why: string }[]>();
    /** Per ranged heart hunk, the last unified row of each segment: a rule closes the segment there. */
    const heartEnds = new Map<string, ReadonlySet<number>>();
    if (!heart) return { heartRows, heartCaptions, heartEnds };
    for (const e of entries) {
      const marks = heart.get(e.hunk.id);
      if (!marks?.length) continue;
      if (marks.some((m) => !m.lines)) {
        heartRows.set(e.hunk.id, null);
        continue;
      }
      const rows = buildRows(e.hunk, detail.diff);
      const all = new Set<number>();
      const captions: { at: number; seg: number; why: string }[] = [];
      const ends = new Set<number>();
      marks.forEach((m, seg) => {
        const set = heartRowIndices(rows, m.lines!);
        for (const i of set) all.add(i);
        if (set.size) {
          captions.push({ at: Math.min(...set), seg, why: m.why });
          ends.add(Math.max(...set));
        }
      });
      heartRows.set(e.hunk.id, all);
      heartEnds.set(e.hunk.id, ends);
      heartCaptions.set(
        e.hunk.id,
        captions.sort((a, b) => a.at - b.at),
      );
    }
    return { heartRows, heartCaptions, heartEnds };
  }, [heart, entries, detail.diff]);
  const riskMarks = useMemo(() => {
    const byId = new Map(detail.state.units.flatMap((u) => u.hunks.map((h) => [h.id, h.risks] as const)));
    return new Map(entries.map((e) => {
      const rows = buildRows(e.hunk, detail.diff);
      return [e.hunk.id, (byId.get(e.hunk.id) ?? []).map((mark, index) => {
        const indices = mark.lines ? heartRowIndices(rows, mark.lines) : new Set(rows.map((_, i) => i));
        return { ...mark, index, indices, at: indices.size ? Math.min(...indices) : 0 };
      })];
    }));
  }, [detail.state.units, entries, detail.diff]);
  const riskMarksRow = (row: FlatRow): boolean => {
    if (!("hunkId" in row)) return false;
    if (row.type === "risk") return true;
    const marks = riskMarks.get(row.hunkId) ?? [];
    if (row.type === "line") return marks.some((m) => m.indices.has(row.lineIdx));
    if (row.type === "split") {
      const pair = buildSplitRows(row.entry.hunk, detail.diff)[row.rowIdx];
      return marks.some((m) => (pair?.left && m.indices.has(pair.left.index)) || (pair?.right && m.indices.has(pair.right.index)));
    }
    return false;
  };
  /** Whether a row is the last of a heart segment, where the segment's closing rule sits. */
  const heartEndsAt = (row: FlatRow): boolean => {
    if (!("hunkId" in row)) return false;
    const ends = heartEnds.get(row.hunkId);
    if (!ends) return false;
    if (row.type === "line") return ends.has(row.lineIdx);
    if (row.type === "split") {
      const pair = buildSplitRows(row.entry.hunk, detail.diff)[row.rowIdx];
      return Boolean(
        pair && ((pair.right && ends.has(pair.right.index)) || (pair.left && ends.has(pair.left.index))),
      );
    }
    return false;
  };
  /** Whether a row carries the heart bar: every row of a whole-hunk heart, only the ranged rows otherwise. */
  const heartMarks = (row: FlatRow): boolean => {
    if (!("hunkId" in row) || !heartRows.has(row.hunkId)) return false;
    // The header itself carries no mark: the bar and tint belong to the
    // segments (and their captions), not to the hunk as a whole.
    if (row.type === "hunk") return false;
    const set = heartRows.get(row.hunkId);
    if (set === null) return true;
    if (!set) return false;
    if (row.type === "line") return set.has(row.lineIdx);
    if (row.type === "split") {
      const pair = buildSplitRows(row.entry.hunk, detail.diff)[row.rowIdx];
      return Boolean(
        pair && ((pair.right && set.has(pair.right.index)) || (pair.left && set.has(pair.left.index))),
      );
    }
    return row.type === "heart";
  };
  const prevViewed = useRef(viewedNow);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  // `v` moves on to the next hunk, but the hunk it just marked may be about
  // to fold — and folding rows above the viewport throws off any scroll done
  // before it. So `v` parks its target here and the scroll happens once the
  // fold (if any) is laid out. `scrollToHunkRef` because scrollToHunk is
  // declared further down.
  //
  // `anchor` keeps the folding hunk's header where the reader saw it (folding
  // drops rows that may sit above the viewport, which would otherwise yank
  // everything below); `target` then glides to the next hunk — keyboard only,
  // a click on the checkbox never scrolls the page away.
  const pendingScrollRef = useRef<{ anchor?: { id: string; top: number }; target?: string; at: number } | null>(
    null,
  );
  const scrollToHunkRef = useRef<(id: string) => void>(() => {});
  const foldAnchorRef = useRef<(id: string) => { id: string; top: number } | undefined>(() => undefined);
  const glideToHunkRef = useRef<(id: string) => void>(() => {});
  const restoreAnchorRef = useRef<(anchor: { id: string; top: number }) => void>(() => {});
  const flushPendingScroll = useCallback(() => {
    const p = pendingScrollRef.current;
    if (!p) return;
    pendingScrollRef.current = null;
    // A toggle whose fold never came (a failed request) must not move the
    // page much later, when something unrelated changes the rows.
    if (performance.now() - p.at > 2000) return;
    requestAnimationFrame(() => {
      if (p.anchor) restoreAnchorRef.current(p.anchor);
      if (p.target) glideToHunkRef.current(p.target);
    });
  }, []);
  useEffect(() => {
    const previous = prevViewed.current;
    prevViewed.current = viewedNow;
    if (previous === viewedNow) return;
    const next = reconcileViewed(collapsedRef.current, previous, viewedNow, autoCollapseViewedHunks);
    setCollapsedState(next);
    // Nothing folds: no layout change to wait for.
    if (next === collapsedRef.current) flushPendingScroll();
  }, [viewedNow, autoCollapseViewedHunks, flushPendingScroll]);

  /** Hunk ids this pane shows, per file, for the per-file viewed checkbox. */
  const hunkIdsByFile = useMemo(() => {
    const byFile = new Map<string, string[]>();
    for (const { hunk, file } of entries) {
      const list = byFile.get(file.path);
      if (list) list.push(hunk.id);
      else byFile.set(file.path, [hunk.id]);
    }
    return byFile;
  }, [entries]);
  const totalHunkCount = useMemo(
    () => detail.files.files.reduce((n, f) => n + f.hunks.length, 0),
    [detail.files.files],
  );

  /* ------------------------------------------------------ expand context */

  const [contextFiles, setContextFiles] = useState<Record<string, ContextFile>>({});
  const [contextTokens, setContextTokens] = useState<Record<string, Tok[][] | null>>({});
  const [contextReveal, setContextReveal] = useState<Record<string, GapReveal>>({});
  const contextFilesRef = useRef(contextFiles);
  contextFilesRef.current = contextFiles;
  // A new revision is a different head: every fetched file and opened gap is stale.
  const revision = detail.state.revision;
  useEffect(() => {
    setContextFiles({});
    setContextTokens({});
    setContextReveal({});
  }, [revision]);

  const loadContextFile = useCallback(
    (path: string) => {
      if (contextFilesRef.current[path]) return;
      setContextFiles((p) => ({ ...p, [path]: { status: "loading" } }));
      api.fileLines(detail.key, path).then(
        ({ lines }) => {
          setContextFiles((p) => ({ ...p, [path]: lines ? { status: "ok", lines } : { status: "missing" } }));
          const lang = languageFor(path);
          if (lines && lang) {
            void tokenizeLines(`ctx:${detail.key}:${revision}:${path}`, lines.join("\n"), lang, theme).then((t) =>
              setContextTokens((p) => ({ ...p, [path]: t })),
            );
          }
        },
        (err: Error) => setContextFiles((p) => ({ ...p, [path]: { status: "error", message: err.message } })),
      );
    },
    [detail.key, revision, theme],
  );

  const expandGap = useCallback(
    (gap: Gap, from: "top" | "bottom" | "all") => {
      setContextReveal((prev) => {
        const cur = prev[gap.key] ?? { top: 0, bottom: 0 };
        const next =
          from === "all"
            ? { top: Number.MAX_SAFE_INTEGER, bottom: 0 }
            : from === "top"
              ? { ...cur, top: cur.top + EXPAND_STEP }
              : { ...cur, bottom: cur.bottom + EXPAND_STEP };
        return { ...prev, [gap.key]: next };
      });
      loadContextFile(gap.path);
    },
    [loadContextFile],
  );

  /** Fold one revealed run back into its gap ("show all" reveals from the top). */
  const hideContext = useCallback((gapKey: string, side: "top" | "bottom") => {
    setContextReveal((prev) => {
      const cur = prev[gapKey];
      if (!cur) return prev;
      return { ...prev, [gapKey]: { ...cur, [side]: 0 } };
    });
  }, []);

  const rows = useMemo<FlatRow[]>(() => {
    const out: FlatRow[] = [];
    let lastFile: string | null = null;
    // Row heights depend on the wrap mode as much as on unified/split, so the
    // wrap flag is part of the key: it drops the virtualizer's stale
    // measurement cache the same way the s:/l: prefixes do.
    // Font size changes row heights too, so it joins the key for the same reason.
    const w = `${wrap ? "w" : "n"}${codeFontSize}`;

    // Expand-context gaps: each drawn once, before the hunk it leads into, or
    // after a hunk whose file-neighbor is not the next one shown (the units
    // view skips hunks of other units). Added/removed/binary files have none.
    const gapsByFile = new Map<string, Gap[]>();
    const gapsOf = (file: FileEntry) => {
      let g = gapsByFile.get(file.path);
      if (!g) {
        g = file.binary || file.status === "added" || file.status === "removed" ? [] : fileGaps(file.path, file.hunks);
        gapsByFile.set(file.path, g);
      }
      return g;
    };
    // A unit keeps the analysis's reading order, so one file can come up in
    // several runs ("sections") with other files in between. Each section
    // draws its own gaps; only within one is a gap drawn at most once.
    // The composer goes under its line (after the line's open thread), once.
    let composePlaced = false;
    const compose = composeTarget ?? null;
    const pushCompose = (hunkId: string, indent: string | number) => {
      if (composePlaced) return;
      composePlaced = true;
      out.push({ type: "compose", key: "compose", hunkId, indent });
    };
    const lineIndent = (side: "LEFT" | "RIGHT") =>
      mode === "split"
        ? `calc(${side === "LEFT" ? "0px" : "50%"} + 2.75rem + ${COMMENT_COL_WIDTH}px + 0.75rem)`
        : `calc(7.25rem + ${COMMENT_COL_WIDTH}px)`;
    // A reply is written at the end of its thread, inside that thread's
    // block; it only gets a row of its own if that block isn't showing.
    const replyAt = compose?.inReplyTo ? grouped.located.get(compose.inReplyTo) : undefined;
    const replyingIn = (where: { anchor: string } | { file: string }) => {
      if (!replyAt) return false;
      const hit = "anchor" in where ? "anchor" in replyAt && replyAt.anchor === where.anchor : "file" in replyAt && replyAt.file === where.file;
      if (hit) composePlaced = true;
      return hit;
    };
    const composeAt = (path: string, line: number, side: "LEFT" | "RIGHT", hunkId: string) => {
      // A reply to a thread kept in a file's block (outdated, off the diff)
      // belongs there, not under the line the thread once pointed at.
      if (replyAt && "file" in replyAt) return;
      if (
        compose?.subjectType === "line" &&
        compose.file === path &&
        compose.line === line &&
        compose.side === side
      ) {
        pushCompose(hunkId, lineIndent(side));
      }
    };
    let section = 0;
    const emittedGaps = new Set<string>();
    const shownAt = new Map(entries.map((e, i) => [e.hunk.id, i]));
    const pushGap = (gap: Gap | undefined, hunkId: string) => {
      if (!gap || emittedGaps.has(`${section}|${gap.key}`)) return;
      emittedGaps.add(`${section}|${gap.key}`);
      const loaded = contextFiles[gap.path];
      const lines = loaded?.status === "ok" ? loaded.lines : null;
      // Nothing is revealed until the file is here to draw it from.
      const reveal = lines ? (contextReveal[gap.key] ?? { top: 0, bottom: 0 }) : { top: 0, bottom: 0 };
      // Context only means something next to code that is showing: between
      // folded hunks (or a folded hunk and the file's edge) the row would be
      // a line of noise per gap, so there is none, unless the reader has
      // already opened some of it.
      const open = (id: string | null) => id !== null && shownAt.has(id) && !isCollapsed(collapsed, id);
      if (!open(gap.prevHunkId) && !open(gap.nextHunkId) && reveal.top === 0 && reveal.bottom === 0) return;
      const shown = revealGap(gap, reveal, lines ? lines.length : null);
      const pushCtx = (range: [number, number] | null, side: "top" | "bottom") => {
        if (!range) return;
        const runLength = range[1] - range[0] + 1;
        for (let n = range[0]; n <= range[1]; n++) {
          out.push({
            type: "ctx",
            key: `${w}c:${section}:${gap.path}:${n}`,
            hunkId,
            path: gap.path,
            newNo: n,
            oldNo: n - gap.shift,
            gapKey: gap.key,
            side,
            runLength,
            // "show all" reveals from the top, even before a file's first hunk
            belowHunk: side === "top" && gap.prevHunkId !== null,
          });
        }
      };
      pushCtx(shown.top, "top");
      // A missing file (deleted at head) has nothing to offer.
      if (shown.hidden !== 0 && loaded?.status !== "missing") {
        out.push({ type: "gap", key: `g:${section}:${gap.key}`, hunkId, gap, hidden: shown.hidden });
      }
      pushCtx(shown.bottom, "bottom");
    };

    for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
      const entry = entries[entryIdx];
      const { hunk, file } = entry;
      const seam = file.path === lastFile;
      const fileGapList = gapsOf(file);
      // After this hunk (folded or not): the gap below it, unless the next
      // hunk shown is its neighbor and will draw that gap itself.
      const pushGapAfter = () => {
        const below = fileGapList.find((g) => g.prevHunkId === hunk.id);
        const next = entries[entryIdx + 1];
        const sameSection = next !== undefined && next.file.path === file.path;
        if (below && sameSection && next.hunk.id === below.nextHunkId) return;
        pushGap(below, hunk.id);
        // The next hunk shown is further down this file, past hunks shown
        // elsewhere: mark their lines between this gap and the next one's.
        if (!below || !sameSection || below.to === null) return;
        const above = fileGapList.find((g) => g.nextHunkId === next.hunk.id);
        const from = below.to + 1;
        const to = above ? above.from - 1 : next.hunk.newStart - 1;
        if (to < from) return;
        const between = file.hunks.filter((h) => h.newStart >= from && h.newStart <= to);
        const at = between.map((h) => shownAt.get(h.id));
        const where =
          at.length === 0 || at.some((i) => i === undefined)
            ? "hidden"
            : at.every((i) => i! < entryIdx)
              ? "above"
              : "below";
        out.push({
          type: "elsewhere",
          key: `e:${section}:${file.path}:${hunk.id}`,
          hunkId: hunk.id,
          hunkIds: between.map((h) => h.id),
          from,
          to,
          where,
        });
      };
      if (file.path !== lastFile) {
        section++;
        if (showFileRows) {
          out.push({ type: "file", key: `f:${file.path}:${hunk.id}`, path: file.path, file });
          if (expandedFiles.has(file.path) && grouped.byFile.has(file.path)) {
            out.push({
              type: "filecomments",
              key: `xf:${file.path}`,
              path: file.path,
              replying: replyingIn({ file: file.path }),
            });
          }
          if (compose?.subjectType === "file" && compose.file === file.path) pushCompose(hunk.id, 12);
        }
        lastFile = file.path;
      }
      pushGap(
        fileGapList.find((g) => g.nextHunkId === hunk.id),
        hunk.id,
      );
      out.push({ type: "hunk", key: `h:${hunk.id}`, hunkId: hunk.id, entry, seam });
      // A heart's why sits under the header, except for a ranged segment in
      // an open hunk: there it sits right above the segment's first marked
      // row, where the lines it describes are, not hundreds of lines up. A
      // caption the rows never reach (its row fell inside a folded moved-code
      // region) goes under the header after all.
      const marks = heart?.get(hunk.id);
      const open = !isCollapsed(collapsed, hunk.id);
      const captions = marks?.length && heartRows.get(hunk.id) !== null && open ? (heartCaptions.get(hunk.id) ?? []) : null;
      const headerIdx = out.length;
      let nextCaption = 0;
      const risks = riskMarks.get(hunk.id) ?? [];
      const shownRisks = new Set<number>();
      const riskRow = (m: typeof risks[number]): FlatRow => ({ type: "risk", key: `risk:${hunk.id}:${m.index}`, hunkId: hunk.id, flag: m.flag, why: m.why });
      const heartRow = (seg: number, why: string): FlatRow => ({
        type: "heart",
        key: `heart:${hunk.id}:${seg}`,
        hunkId: hunk.id,
        seg,
        why,
      });
      /** Captions whose row is `unifiedIdx`, in order. */
      const pushCaptionsAt = (unifiedIdx: number) => {
        for (const m of risks) {
          if (m.at === unifiedIdx && !shownRisks.has(m.index)) {
            out.push(riskRow(m));
            shownRisks.add(m.index);
          }
        }
        if (!captions) return;
        while (nextCaption < captions.length && captions[nextCaption].at === unifiedIdx) {
          out.push(heartRow(captions[nextCaption].seg, captions[nextCaption].why));
          nextCaption++;
        }
      };
      // Folded, the captions fold with the code they explain; the header
      // keeps a mark of each, its words on hover (see the hunk header).
      if (open && marks?.length && captions === null) marks.forEach((m, seg) => out.push(heartRow(seg, m.why)));
      // A folded hunk contributes its header and nothing else. Dropping the
      // rows (rather than hiding them) is what makes folding actually cheap:
      // the virtualizer never mounts or measures them at all.
      if (isCollapsed(collapsed, hunk.id)) {
        pushGapAfter();
        continue;
      }

      /** Push the comment block for one anchor, when it is open. */
      const pushComments = (path: string, line: number, side: "LEFT" | "RIGHT") => {
        const anchor = lineAnchor(path, line, side);
        if (!expandedAnchors.has(anchor)) return;
        if (!grouped.byLine.has(anchor)) return;
        out.push({
          type: "comments",
          key: `x:${anchor}`,
          hunkId: hunk.id,
          anchor,
          path,
          line,
          side,
          replying: replyingIn({ anchor }),
        });
      };

      // Which row-space index starts a moved-block region — built once per
      // hunk so the row loop below is a plain lookup. Every region gets its
      // band there; a folded one also stands in for its rows, and the loop
      // returns the index to carry on from.
      const bandsAt = foldBandsAt(foldRegionsByHunk.get(hunk.id) ?? []);
      const pushBands = (i: number): number => {
        let next = i;
        for (const region of bandsAt.get(i) ?? []) {
          const folded = isRegionFolded(region);
          out.push({ type: "fold", hunkId: hunk.id, ...foldPlaceholder(region, folded) });
          if (folded) next = Math.max(next, region.to);
        }
        return next;
      };

      if (mode === "split") {
        const pairs = buildSplitRows(hunk, detail.diff);
        for (let i = 0; i < pairs.length; i++) {
          const resume = pushBands(i);
          if (resume !== i) {
            i = resume - 1;
            continue;
          }
          if (pairs[i].left) pushCaptionsAt(pairs[i].left!.index);
          if (pairs[i].right) pushCaptionsAt(pairs[i].right!.index);
          out.push({
            type: "split",
            key: `${w}s:${hunk.id}:${i}`,
            hunkId: hunk.id,
            entry,
            rowIdx: i,
          });
          const pair = pairs[i];
          const leftNo =
            pair.left && pair.left.row.type === "del" ? pair.left.row.oldNumber : undefined;
          const rightNo = pair.right ? pair.right.row.newNumber : undefined;
          if (leftNo !== undefined) pushComments(file.path, leftNo, "LEFT");
          if (rightNo !== undefined) pushComments(file.path, rightNo, "RIGHT");
          if (leftNo !== undefined) composeAt(file.path, leftNo, "LEFT", hunk.id);
          if (rightNo !== undefined) composeAt(file.path, rightNo, "RIGHT", hunk.id);
        }
      } else {
        const lines = buildRows(hunk, detail.diff);
        for (let i = 0; i < lines.length; i++) {
          const resume = pushBands(i);
          if (resume !== i) {
            i = resume - 1;
            continue;
          }
          pushCaptionsAt(i);
          out.push({
            type: "line",
            key: `${w}l:${hunk.id}:${i}`,
            hunkId: hunk.id,
            entry,
            lineIdx: i,
          });
          const line = lines[i];
          const side = line.type === "del" ? "LEFT" : "RIGHT";
          const no = line.type === "del" ? line.oldNumber : line.newNumber;
          if (no !== undefined) {
            pushComments(file.path, no, side);
            composeAt(file.path, no, side, hunk.id);
          }
        }
      }
      out.splice(headerIdx, 0, ...risks.filter((m) => !shownRisks.has(m.index)).map(riskRow));
      if (captions && nextCaption < captions.length) {
        const left = captions.slice(nextCaption).map((c) => heartRow(c.seg, c.why));
        out.splice(headerIdx, 0, ...left);
      }
      pushGapAfter();
    }
    for (const file of bareFiles ?? []) {
      section++;
      if (showFileRows) {
        out.push({ type: "file", key: `f:${file.path}:bare`, path: file.path, file });
        if (expandedFiles.has(file.path) && grouped.byFile.has(file.path)) {
          out.push({ type: "filecomments", key: `xf:${file.path}`, path: file.path, replying: replyingIn({ file: file.path }) });
        }
      }
      out.push({ type: "bare", key: `b:${file.path}`, path: file.path, file });
    }
    return out;
  }, [
    bareFiles,
    composeTarget,
    contextFiles,
    contextReveal,
    entries,
    detail.diff,
    expandedAnchors,
    expandedFiles,
    grouped,
    collapsed,
    mode,
    wrap,
    showFileRows,
    codeFontSize,
    foldRegionsByHunk,
    isRegionFolded,
    heart,
    heartRows,
    riskMarks,
    heartCaptions,
  ]);

  const hunkRowIndex = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => {
      if (r.type === "hunk" && !m.has(r.hunkId)) m.set(r.hunkId, i);
    });
    return m;
  }, [rows]);

  // Sticky headers: the current file/hunk header rows stay mounted (range
  // extractor) and pinned (render swaps them to position: sticky). See
  // lib/stickyHeaders.ts for the row-picking logic.
  const headerIdxs = useMemo(() => {
    const file: number[] = [];
    const hunk: number[] = [];
    rows.forEach((r, i) => {
      if (r.type === "file") file.push(i);
      else if (r.type === "hunk") hunk.push(i);
    });
    return { file, hunk };
  }, [rows]);
  const stickyRef = useRef<StickyHeaders>({});
  // Filled in right after the virtualizer exists; the extractor's first call
  // can come before that, and then falls back to the plain start index.
  const virtualizerRef = useRef<ReturnType<typeof useVirtualizer<HTMLDivElement, Element>> | null>(
    null,
  );
  /**
   * The headers to pin at the current scroll offset. The hunk that governs
   * the view is the one under the pinned file header, not the one at the very
   * top edge (which the file header covers): probing at the top pinned the
   * previous hunk's header right over a hunk that j/k had just scrolled to.
   */
  const stickyAt = (startIndex: number) => {
    let at = startIndex;
    const v = virtualizerRef.current;
    const file = stickyHeadersFor(headerIdxs.file, headerIdxs.hunk, at).file;
    if (v && file !== undefined) {
      const scrollTop = v.scrollOffset ?? 0;
      const fileItem = v.measurementsCache[file];
      if (fileItem && fileItem.start < scrollTop) {
        at = v.getVirtualItemForOffset(scrollTop + fileItem.size + 1)?.index ?? at;
      }
    }
    return stickyHeadersFor(headerIdxs.file, headerIdxs.hunk, at);
  };
  // The virtualizer only re-runs the range extractor when the rendered range
  // moves, and the last few pixels of a scroll (the end of a j/k glide) often
  // don't move it: the previous hunk's header stayed pinned over the new one.
  // Recomputed every render (scrolling re-renders), a change of pinned
  // headers gives the extractor a new identity, which makes it re-run.
  const topIdx = virtualizerRef.current?.getVirtualItemForOffset(virtualizerRef.current.scrollOffset ?? 0)?.index ?? 0;
  const pinnedNow = stickyAt(topIdx);
  const pinnedKey = `${pinnedNow.file ?? ""}:${pinnedNow.hunk ?? ""}`;
  const rangeExtractor = useCallback(
    (range: Range) => {
      const sticky = stickyAt(range.startIndex);
      stickyRef.current = sticky;
      return mergeStickyIntoRange(sticky, defaultRangeExtractor(range));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [headerIdxs, pinnedKey],
  );

  // The pinned file header's height, from any measured file row (they are all
  // one line tall); nothing is pinned above hunks when file rows are hidden.
  const firstFileIdx = headerIdxs.file[0];
  const fileHeaderHeight =
    firstFileIdx === undefined
      ? 0
      : (virtualizerRef.current?.measurementsCache[firstFileIdx]?.size ?? 34);

  // The pane's height sizes the room left past the last hunk (paddingEnd).
  // Keyed on the scroller existing: with nothing to show the pane renders
  // its empty state instead, and a measure taken then would stick at 0.
  const [viewportHeight, setViewportHeight] = useState(0);
  const hasEntries = entries.length > 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewportHeight(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasEntries]);

  // Room past the last hunk: exactly what it takes for the last hunk's header
  // to reach the top (under the pinned file header), and no more — so the
  // pane stops scrolling where the last hunk sits at the top instead of
  // scrolling its code away into blank space. A tall last hunk needs none.
  // Measured from the last render, as the file header's height is above.
  const lastHunkIdx = rows.findLastIndex((r) => r.type === "hunk");
  const measured = virtualizerRef.current?.measurementsCache;
  const lastStart = lastHunkIdx >= 0 ? measured?.[lastHunkIdx]?.start : undefined;
  const contentEnd = measured?.[rows.length - 1]?.end;
  const lastSpan = lastStart !== undefined && contentEnd !== undefined ? contentEnd - lastStart : 0;
  const tailRoom = Math.max(endOfList ? END_ROOM : 24, viewportHeight - fileHeaderHeight - lastSpan);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const r = rows[i];
      if (r.type === "line" || r.type === "ctx") return codeLineHeight;
      // split cells wrap, so rows are often taller than one line; measurement
      // corrects this, the estimate only needs to be in the right ballpark.
      if (r.type === "split") return codeLineHeight;
      // A fold placeholder is one row, always — no wrapping content inside it.
      if (r.type === "fold") return codeLineHeight;
      if (r.type === "heart" || r.type === "risk") return 26;
      if (r.type === "compose") return 150;
      // Comment blocks are the one genuinely variable row. The estimate only
      // has to be in the right order of magnitude — measureElement's
      // ResizeObserver corrects it on mount and again on every edit, expand or
      // markdown reflow inside it.
      if (r.type === "comments") {
        return 56 + 78 * itemCount(grouped.byLine.get(r.anchor) ?? []) + (r.replying ? 150 : 0);
      }
      if (r.type === "filecomments") {
        return 56 + 78 * itemCount(grouped.byFile.get(r.path) ?? []) + (r.replying ? 150 : 0);
      }
      return 34;
    },
    overscan: 30,
    getItemKey: (i) => rows[i].key,
    rangeExtractor,
    // A hunk scrolled to with align "start" lands right under the pinned file
    // header, which is where it pins itself (see rangeExtractor).
    scrollPaddingStart: fileHeaderHeight,
    // Room past the last hunk, as editors leave past the last line: without
    // it the last hunks of a unit can never reach the top, so `v`/`j` would
    // leave them wherever the page ran out. `endOfList` is drawn in it.
    paddingStart: topGutter,
    paddingEnd: tailRoom,
  });
  virtualizerRef.current = virtualizer;
  const fileHeaderHeightRef = useRef(fileHeaderHeight);
  fileHeaderHeightRef.current = fileHeaderHeight;
  const topGutterRef = useRef(topGutter);
  topGutterRef.current = topGutter;

  /** Scroll offset that puts a hunk's header right under the pinned file header. */
  const hunkTargetOffset = useCallback((id: string): number | null => {
    const el = scrollRef.current;
    const idx = hunkRowIndexRef.current.get(id);
    const m = idx === undefined ? undefined : virtualizerRef.current?.measurementsCache[idx];
    if (!el || !m) return null;
    const max = el.scrollHeight - el.clientHeight;
    const target = m.start - fileHeaderHeightRef.current;
    // The first hunk is the top of the list: the gutter above it stays.
    return target <= topGutterRef.current ? 0 : Math.min(max, target);
  }, []);

  // Keyboard moves glide instead of jumping, so the reader sees where they
  // went. The target is re-read every frame: rows measured on the way in can
  // still move it. Reduced motion jumps; a wheel or touch cancels the glide.
  const glideFrame = useRef<number | null>(null);
  const glideToHunk = useCallback(
    (id: string) => {
      const el = scrollRef.current;
      if (!el) return;
      if (glideFrame.current !== null) cancelAnimationFrame(glideFrame.current);
      glideFrame.current = null;
      const first = hunkTargetOffset(id);
      if (first === null) {
        scrollToHunkRef.current(id);
        return;
      }
      if (prefersReducedMotion()) {
        el.scrollTop = first;
        return;
      }
      const from = el.scrollTop;
      const t0 = performance.now();
      const duration = Math.min(320, 170 + Math.abs(first - from) / 12);
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        const to = hunkTargetOffset(id) ?? first;
        el.scrollTop = from + (to - from) * eased;
        if (t < 1) {
          glideFrame.current = requestAnimationFrame(step);
        } else {
          // One settling frame: the last rows measured on arrival.
          glideFrame.current = requestAnimationFrame(() => {
            glideFrame.current = null;
            const settled = hunkTargetOffset(id);
            if (settled !== null && Math.abs(settled - el.scrollTop) > 1) el.scrollTop = settled;
          });
        }
      };
      glideFrame.current = requestAnimationFrame(step);
    },
    [hunkTargetOffset],
  );
  glideToHunkRef.current = glideToHunk;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const cancel = () => {
      if (glideFrame.current !== null) cancelAnimationFrame(glideFrame.current);
      glideFrame.current = null;
    };
    el.addEventListener("wheel", cancel, { passive: true });
    el.addEventListener("touchstart", cancel, { passive: true });
    return () => {
      el.removeEventListener("wheel", cancel);
      el.removeEventListener("touchstart", cancel);
    };
  }, []);

  /**
   * Where a hunk's header sits on screen now, for keeping it there across a
   * fold. A header scrolled past is drawn pinned under the file header, so
   * that is where the reader sees it. Undefined when it is off screen below.
   */
  const foldAnchor = useCallback((id: string): { id: string; top: number } | undefined => {
    const el = scrollRef.current;
    const idx = hunkRowIndexRef.current.get(id);
    const m = idx === undefined ? undefined : virtualizerRef.current?.measurementsCache[idx];
    if (!el || !m) return undefined;
    const natural = m.start - el.scrollTop;
    if (natural > el.clientHeight) return undefined;
    return { id, top: Math.max(natural, fileHeaderHeightRef.current) };
  }, []);
  foldAnchorRef.current = foldAnchor;
  restoreAnchorRef.current = (anchor) => {
    const el = scrollRef.current;
    const idx = hunkRowIndexRef.current.get(anchor.id);
    const m = idx === undefined ? undefined : virtualizerRef.current?.measurementsCache[idx];
    if (!el || !m) return;
    const want = m.start - anchor.top;
    if (Math.abs(el.scrollTop - want) > 1) el.scrollTop = want;
  };

  /* ------------------------------------------- keeping the reader in place */
  // Folding a hunk, or closing a comment block, deletes rows that may be
  // *above* the viewport — after which the pixel scroll offset points
  // somewhere else entirely. So: note where the focused hunk's header sits
  // relative to the scroller before the change, and put it back afterwards.
  // Nothing is scrolled when the header was off-screen, or when it did not
  // move: this only ever undoes displacement, it never navigates.
  const anchorPos = useRef<{ id: string; top: number } | null>(null);

  function captureAnchorPosition() {
    const scroller = scrollRef.current;
    const id = focusedRef.current;
    if (!scroller || !id) return;
    const idx = hunkRowIndexRef.current.get(id);
    if (idx === undefined) return;
    const el = scroller.querySelector<HTMLElement>(`[data-index="${idx}"]`);
    if (!el) return;
    anchorPos.current = {
      id,
      top: el.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
    };
  }

  const hunkRowIndexRef = useRef(hunkRowIndex);
  hunkRowIndexRef.current = hunkRowIndex;

  const layoutSignature = `${Object.keys(collapsed)
    .filter((k) => collapsed[k])
    .join(",")}|${[...expandedAnchors].join(",")}|${[...expandedFiles].join(",")}|${[...flippedFoldRegions].join(",")}|${foldByDefault}`;

  useEffect(() => {
    const target = anchorPos.current;
    anchorPos.current = null;
    if (!target) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    // A frame late: the virtualizer has to mount and measure the new rows
    // before their offsets mean anything.
    const raf = requestAnimationFrame(() => {
      const idx = hunkRowIndexRef.current.get(target.id);
      if (idx === undefined) return;
      const el = scroller.querySelector<HTMLElement>(`[data-index="${idx}"]`);
      if (!el) return;
      const now = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const drift = now - target.top;
      if (Math.abs(drift) > 1) scroller.scrollTop += drift;
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSignature]);

  const scrollToHunk = useCallback(
    (id: string) => {
      const idx = hunkRowIndex.get(id);
      if (idx === undefined) return;
      if (hunkTargetOffset(id) === 0) virtualizer.scrollToOffset(0);
      else virtualizer.scrollToIndex(idx, { align: "start" });
    },
    [hunkRowIndex, hunkTargetOffset, virtualizer],
  );
  scrollToHunkRef.current = scrollToHunk;
  // The fold `v` waited for has re-laid out the rows: now scroll.
  useEffect(() => {
    flushPendingScroll();
  }, [rows, flushPendingScroll]);

  const composerRowIdx = rows.findIndex(
    (r) => r.type === "compose" || ((r.type === "comments" || r.type === "filecomments") && r.replying),
  );
  // A composer opened from the thread's "Add a comment…" can land below the
  // fold; bring it into view once (not on every keystroke's re-render).
  const composeKey = composeTarget ? targetKey(composeTarget) : null;
  // A comment just saved shows up open under its line, not as a bare pill:
  // remember how many the anchor had when the composer opened, and open the
  // thread once that count grows.
  const composeOrigin = useRef<{ file?: string; anchor?: string; count: number } | null>(null);
  useEffect(() => {
    if (!composeTarget) return;
    if (composeTarget.subjectType === "file") {
      composeOrigin.current = { file: composeTarget.file, count: itemCount(grouped.byFile.get(composeTarget.file) ?? []) };
    } else {
      const anchor = lineAnchor(composeTarget.file, composeTarget.line, composeTarget.side);
      composeOrigin.current = { anchor, count: itemCount(grouped.byLine.get(anchor) ?? []) };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composeKey]);
  useEffect(() => {
    const origin = composeOrigin.current;
    if (!origin) return;
    if (origin.anchor) {
      const anchor = origin.anchor;
      if (itemCount(grouped.byLine.get(anchor) ?? []) > origin.count) {
        composeOrigin.current = null;
        setExpandedAnchors((cur) => (cur.has(anchor) ? cur : new Set(cur).add(anchor)));
      }
    } else if (origin.file) {
      const path = origin.file;
      if (itemCount(grouped.byFile.get(path) ?? []) > origin.count) {
        composeOrigin.current = null;
        setExpandedFiles((cur) => (cur.has(path) ? cur : new Set(cur).add(path)));
      }
    }
  }, [grouped]);

  /* ------------------------- keeping the reader in place around the composer */
  // Closing the composer drops its row; the saved comment then adds its card
  // under the line, first at an estimate, then measured and opened. When the
  // composer sat above the pane's top edge (the reader scrolled on while
  // writing), each of those moves everything under their eye by the row's
  // height: the virtualizer corrects a measured item's growth, never a row
  // that comes or goes. So: note the row under the top edge after every
  // commit and, for the rows changes that follow a close, put it back where
  // it was. Absolute, so the virtualizer's own correction is not counted
  // twice; skipped while a j/k glide owns the scroll. The window is short,
  // so a later fold or jump is not second-guessed.
  const topRow = useRef<{ key: string; offset: number } | null>(null);
  const holdTopRowUntil = useRef(0);
  // While holding, the anchor is frozen (so the card's arrival is measured
  // against where the reader was, not against our own correction) and a
  // scroll that is not ours — wheel, j/k — ends the hold: the reader moved on.
  const ownScroll = useRef(false);
  const lastComposeKey = useRef<string | null>(null);
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (composeKey === null && lastComposeKey.current !== null) {
      holdTopRowUntil.current = performance.now() + 2000;
      // The composer's textarea had the keyboard; without this it falls to
      // <body>. Unless something else (the chat's box) already took it.
      const active = document.activeElement;
      if (!active || active === document.body) scrollRef.current?.focus({ preventScroll: true });
    } else if (composeKey !== null) {
      holdTopRowUntil.current = 0;
    }
    lastComposeKey.current = composeKey;
  }, [composeKey]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = topRow.current;
    if (!el || !anchor || performance.now() > holdTopRowUntil.current || glideFrame.current !== null) return;
    const idx = rows.findIndex((r) => r.key === anchor.key);
    if (idx === -1) return;
    // getVirtualItems() brings the measurements up to date with what the
    // rows mounted in this commit measured (the card's real height).
    virtualizer.getVirtualItems();
    const m = virtualizer.measurementsCache[idx];
    if (!m) return;
    const want = m.start - anchor.offset;
    if (Math.abs(el.scrollTop - want) > 1) {
      ownScroll.current = true;
      el.scrollTop = want;
    }
    // Total size, too: the card's markdown can measure taller a beat after
    // it mounted (a ResizeObserver tick), which moves the rows under it the
    // same way a new row would.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, totalSize]);
  const recordTopRow = useCallback((event?: Event) => {
    const el = scrollRef.current;
    if (!el) return;
    if (performance.now() < holdTopRowUntil.current) {
      if (event && !ownScroll.current) holdTopRowUntil.current = 0;
      else {
        if (event) ownScroll.current = false;
        return;
      }
    }
    let item = virtualizer.getVirtualItemForOffset(el.scrollTop);
    // The composer's own row is the one that goes: anchor on the row after it.
    if (item && rowsRef.current[item.index]?.type === "compose") item = virtualizer.measurementsCache[item.index + 1];
    topRow.current = item ? { key: String(item.key), offset: item.start - el.scrollTop } : null;
  }, [virtualizer]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  // After every commit (a scroll re-renders too), and on the scroll itself.
  useLayoutEffect(() => {
    recordTopRow();
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("scroll", recordTopRow, { passive: true });
    return () => el.removeEventListener("scroll", recordTopRow);
  }, [recordTopRow]);

  // Before paint, so a composer that can't go inline floats without a frame
  // of both (two composers fighting over focus).
  useLayoutEffect(() => {
    if (composeKey) onComposerPlaced?.(composerRowIdx !== -1);
  }, [composerRowIdx, composeKey, onComposerPlaced]);
  useEffect(() => {
    if (!composeKey || composerRowIdx === -1) return;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-index="${composerRowIdx}"]`);
      el?.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composeKey]);

  // Reset scroll when the shown set changes wholesale — unless the set changed
  // *because* a search match in it is being visited, in which case jumping to
  // the top would only be undone (noisily) a frame later.
  const setSignature = entries.map((e) => e.hunk.id).join(",");
  const activeMatchRef = useRef(activeMatch);
  activeMatchRef.current = activeMatch;
  /** The match the search-visit effect below already scrolled to: a match
   *  is visited once, not again every time the rows change under it. */
  const landedMatchRef = useRef<string | null>(null);
  // Before paint, not after: a read hunk of a newly shown file or unit must
  // first appear folded, not open for a frame and then snap shut.
  useLayoutEffect(() => {
    const target = activeMatchRef.current;
    const visiting = target && landedMatchRef.current !== searchMatchKey(target);
    if (!(visiting && entries.some((e) => e.hunk.id === target.hunkId))) {
      scrollRef.current?.scrollTo({ top: 0 });
    }
    // Collapse is per hunk and per sitting; hunks that left the pane have no
    // state worth keeping. Comment expansion is keyed by file anchor, not by
    // hunk, so it deliberately survives — the reader comes back to it open.
    // Hunks new to the pane start folded if already viewed (and auto-collapse
    // is on): opening a half-read unit shows what is left to read.
    // A jump that brought the reader here (a comment in the dock, a heart
    // in the brief) targets a hunk that may be viewed: seed it open, since
    // the jump effect below reads the pre-seed state and would not know.
    const shownIds = entries.map((e) => e.hunk.id);
    const jump = pendingJumpRef.current;
    setCollapsedState((prev) => {
      const seeded = seedCollapsed(
        pruneCollapsed(prev, shownIds),
        shownIds,
        viewedNow,
        autoCollapseViewedHunks,
        foldSkippableHunks ? skipIdsRef.current : undefined,
      );
      return jump && shownIds.includes(jump.hunkId) ? setCollapsed(seeded, jump.hunkId, false) : seeded;
    });
    setFlippedFoldRegions((prev) => pruneOpenedFoldRegions(prev, entries.map((e) => e.hunk.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setSignature]);

  // The preference flipped while reading: fold or unfold every skippable hunk
  // on screen now. The first render is the seed's job, not this effect's.
  const foldSkippableSeen = useRef(foldSkippableHunks);
  useEffect(() => {
    if (foldSkippableSeen.current === foldSkippableHunks) return;
    foldSkippableSeen.current = foldSkippableHunks;
    pendingScrollRef.current = { anchor: foldAnchorRef.current(focusedHunkId ?? ""), at: performance.now() };
    setCollapsedState((prev) => applySkippableFold(prev, skipIdsRef.current, foldSkippableHunks));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [foldSkippableHunks]);

  // Row heights change wholesale on a mode switch, so pixel scroll position is
  // meaningless afterwards: put back the line that was at the top of the
  // view, at the same height. A line is named the same way in both modes:
  // its hunk and its index among the hunk's unified rows (a split row by
  // the first of its cells). Noted as the reader scrolls, since by the time
  // the switch renders the old rows are gone.
  const focusedRef = useRef(focusedHunkId);
  focusedRef.current = focusedHunkId;
  const topLine = useRef<{ hunkId: string; line: number | null; offset: number } | null>(null);
  const noteTopLine = useCallback(() => {
    const el = scrollRef.current;
    const v = virtualizerRef.current;
    if (!el || !v) return;
    const top = el.scrollTop + fileHeaderHeightRef.current;
    const item = v.getVirtualItems().find((i) => i.end > top);
    const row = item && rowsRef.current[item.index];
    if (!item || !row || !("hunkId" in row)) {
      topLine.current = null;
      return;
    }
    let line: number | null = null;
    if (row.type === "line") line = row.lineIdx;
    else if (row.type === "split") {
      const pair = buildSplitRows(row.entry.hunk, detail.diff)[row.rowIdx];
      line = pair?.left?.index ?? pair?.right?.index ?? null;
    }
    topLine.current = { hunkId: row.hunkId, line, offset: item.start - el.scrollTop };
  }, [detail.diff]);
  const noteTopLineRef = useRef(noteTopLine);
  noteTopLineRef.current = noteTopLine;
  const lastMode = useRef<string | null>(null);
  useEffect(() => {
    const signature = `${mode}:${wrap}`;
    const prev = lastMode.current;
    lastMode.current = signature;
    if (prev === null || prev === signature) return; // first render / unrelated rerender
    // Horizontal offset is meaningless once wrapping is back on.
    if (wrap && scrollRef.current) scrollRef.current.scrollLeft = 0;
    splitScrollLeft.current = 0;
    const at = topLine.current;
    const el = scrollRef.current;
    if (!at || !el || el.scrollTop === 0) {
      const id = focusedRef.current;
      if (!id || !el || el.scrollTop > 0) return;
      const raf = requestAnimationFrame(() => scrollToHunk(id));
      return () => cancelAnimationFrame(raf);
    }
    const indexOf = () => {
      const list = rowsRef.current;
      let hunkRow = -1;
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (!("hunkId" in r) || r.hunkId !== at.hunkId) continue;
        if (r.type === "hunk") hunkRow = i;
        if (at.line === null) continue;
        if (r.type === "line" && r.lineIdx >= at.line) return i;
        if (r.type === "split") {
          const pair = buildSplitRows(r.entry.hunk, detail.diff)[r.rowIdx];
          if ((pair?.left?.index ?? -1) >= at.line || (pair?.right?.index ?? -1) >= at.line) return i;
        }
      }
      return hunkRow;
    };
    // Twice: the first pass lands on estimated heights, the second on measured ones.
    let raf = 0;
    const place = (again: boolean) => {
      const i = indexOf();
      const m = i < 0 ? undefined : virtualizerRef.current?.measurementsCache[i];
      if (m) el.scrollTop = m.start - at.offset;
      if (again) raf = requestAnimationFrame(() => place(false));
      else noteTopLine();
    };
    raf = requestAnimationFrame(() => place(true));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, wrap, scrollToHunk]);

  // --- split + wrap off: the two halves scroll in lockstep ---
  // Independent scrolling would put line N's left side at column 0 and its
  // right side at column 80, which defeats the point of side-by-side; keeping
  // them synced means a horizontal move always compares like with like.
  const splitScrollLeft = useRef(0);
  const syncingHalves = useRef(false);

  /** Push `left` onto every half. Halves holding a short line clamp to their own
   *  maximum and echo that back as a scroll event; the flag keeps that echo from
   *  becoming the new shared offset and dragging every other half back left. */
  const syncHalves = useCallback((root: HTMLElement, left: number, except?: EventTarget | null) => {
    syncingHalves.current = true;
    for (const half of root.querySelectorAll<HTMLElement>(".diff-half")) {
      if (half !== except && half.scrollLeft !== left) half.scrollLeft = left;
    }
    // Scroll events fire earlier in the frame than rAF callbacks, so by here
    // every echo has been swallowed.
    requestAnimationFrame(() => {
      syncingHalves.current = false;
    });
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || wrap || mode !== "split") return;
    const onScroll = (e: Event) => {
      if (syncingHalves.current) return;
      const target = e.target as HTMLElement | null;
      if (!target?.classList?.contains("diff-half")) return;
      const left = target.scrollLeft;
      if (left === splitScrollLeft.current) return;
      splitScrollLeft.current = left;
      syncHalves(el, left, target);
    };
    // A sideways wheel moves every half from anywhere in the pane: left to the
    // browser it only scrolls the half under the pointer, and over one that
    // does not overflow (a new file's empty side, a short line) nothing moves.
    const onWheel = (e: WheelEvent) => {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      const dx = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * unit;
      if (!dx || Math.abs(dx) < Math.abs(e.shiftKey ? 0 : e.deltaY * unit)) return;
      const max = Math.max(0, ...[...el.querySelectorAll<HTMLElement>(".diff-half")].map((h) => h.scrollWidth - h.clientWidth));
      if (!max) return;
      e.preventDefault();
      const left = Math.min(max, Math.max(0, splitScrollLeft.current + dx));
      if (left === splitScrollLeft.current) return;
      splitScrollLeft.current = left;
      syncHalves(el, left);
    };
    el.addEventListener("scroll", onScroll, true);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("scroll", onScroll, true);
      el.removeEventListener("wheel", onWheel);
    };
  }, [wrap, mode, syncHalves]);

  // Every half's code as wide as the widest line seen so far (the
  // --split-code-w width under .diff-half): a half holding a short line can
  // then scroll as far as the long ones, so the whole diff moves sideways,
  // not only the lines that overflow. Grows as rows mount; starts over on a
  // new mode or set of hunks.
  const splitCodeWidth = useRef(0);
  const resetSplitCodeWidth = () => {
    splitCodeWidth.current = 0;
    scrollRef.current?.style.removeProperty("--split-code-w");
  };
  const splitWidthKey = `${mode}:${wrap}:${entries.map((e) => e.hunk.id).join(",")}`;
  useLayoutEffect(resetSplitCodeWidth, [splitWidthKey]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || wrap || mode !== "split") return;
    let widest = splitCodeWidth.current;
    for (const code of el.querySelectorAll<HTMLElement>(".diff-half .diff-code")) widest = Math.max(widest, code.scrollWidth);
    if (widest > splitCodeWidth.current) {
      splitCodeWidth.current = widest;
      el.style.setProperty("--split-code-w", `${widest}px`);
    }
  });

  // Halves scrolled into view by the virtualizer mount at scrollLeft 0.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const left = splitScrollLeft.current;
    if (!el || wrap || mode !== "split" || !left) return;
    const stale = [...el.querySelectorAll<HTMLElement>(".diff-half")].some(
      (h) => h.scrollLeft !== left && h.scrollWidth - h.clientWidth >= left,
    );
    if (stale) syncHalves(el, left);
  });

  /* ------------------------------------------------- line-range selection */

  const [selection, setSelection] = useState<LineSelection | null>(null);
  /** The `n` prompt: which file to comment in, the typed line(s), and why the last attempt failed. */
  const [linePrompt, setLinePrompt] = useState<{ file: string; value: string; error?: string } | null>(null);
  const dragging = useRef(false);

  const startSelect = useCallback(
    (path: string, side: LineSide, line: number, shiftKey: boolean) => {
      dragging.current = true;
      setSelection((cur) =>
        // Shift extends the existing range, but only within the same file and
        // side — anything else starts fresh where the click landed.
        shiftKey && cur && cur.path === path && cur.side === side
          ? { ...cur, focus: line }
          : { path, side, anchor: line, focus: line },
      );
    },
    [],
  );

  const extendSelect = useCallback((path: string, side: LineSide, line: number) => {
    if (!dragging.current) return;
    setSelection((cur) =>
      cur && cur.path === path && cur.side === side ? { ...cur, focus: line } : cur,
    );
  }, []);

  useEffect(() => {
    const stop = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);

  // A selection describes lines that are on screen; anything that replaces the
  // shown set (or Escape) drops it.
  useEffect(() => {
    setSelection(null);
  }, [setSignature]);

  // Captured, and marked handled: a selection claims Escape ahead of the
  // host's own Escape (which would otherwise also clear a line highlight).
  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setSelection(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selection]);

  const quoteSelection = () => {
    if (!selection || !onQuote) return;
    onQuote(lineRangeRef(selection.path, selection.side, selection.anchor, selection.focus));
    setSelection(null);
  };

  /**
   * The comment a gutter selection would open: anchored on its last line,
   * covering the rest (`startLine`), the way GitHub's own drag-to-comment
   * works. Null when there is no selection, or when it straddles two hunks —
   * GitHub refuses that range, so it is not offered. A one-line selection is
   * a plain line comment.
   */
  const selectionTarget = useMemo((): (CommentTarget & { subjectType: "line" }) | null => {
    if (!selection) return null;
    const side: "LEFT" | "RIGHT" = selection.side === "old" ? "LEFT" : "RIGHT";
    const start = Math.min(selection.anchor, selection.focus);
    const end = Math.max(selection.anchor, selection.focus);
    if (!isRangeInDiff(detail.files, selection.path, side, start, end)) return null;
    return { subjectType: "line", file: selection.path, line: end, side, ...(start < end ? { startLine: start } : {}) };
  }, [selection, detail.files]);
  const commentOnSelection = () => {
    if (!selectionTarget) return;
    onComment(selectionTarget);
    setSelection(null);
  };
  // Keyed on the line a box sits under: the last line of a range. Replies
  // and file comments have no line of their own; the drawer lists them.
  const unsavedByLine = useMemo(() => {
    const open = composeTarget ? targetKey(composeTarget) : null;
    const map = new Map<string, CommentTarget>();
    for (const t of unsavedTargets ?? []) {
      if (t.subjectType !== "line" || t.inReplyTo || targetKey(t) === open) continue;
      map.set(lineAnchor(t.file, t.line, t.side), t);
    }
    return map;
  }, [unsavedTargets, composeTarget]);
  /** The `+` on a selected line comments on the whole selection, not just that line. */
  const lineCommentProps = (path: string, side: "LEFT" | "RIGHT", line: number) => {
    const kept = unsavedByLine.get(lineAnchor(path, line, side));
    if (kept) {
      return {
        onComment: () => onComment(kept),
        commentLabel: "Unsaved comment: keep writing",
        commentVisible: false,
        commentUnsaved: true,
      };
    }
    const sel =
      selectionTarget && selectionTarget.file === path && selectionTarget.side === side && selectionTarget.startLine !== undefined
        ? selectionTarget
        : null;
    const inSel = sel !== null && line >= sel.startLine! && line <= sel.line;
    return {
      onComment: () => {
        if (inSel) commentOnSelection();
        else onComment({ subjectType: "line", file: path, line, side });
      },
      commentLabel: inSel ? `Comment on lines ${sel!.startLine}–${sel!.line}` : undefined,
      commentVisible: inSel && line === sel!.line,
    };
  };
  const isCovered = (path: string, side: "LEFT" | "RIGHT", line: number | undefined) =>
    line !== undefined && coveredLines.has(lineAnchor(path, line, side));

  /** Keyboard navigation moves focus AND the viewport; clicks only focus. */
  /** The heart stop (index into the h/H stop list) the reader last landed on. */
  const heartStopRef = useRef<number | null>(null);
  const focusAndScroll = useCallback(
    (id: string) => {
      onFocusHunk(id);
      glideToHunk(id);
    },
    [onFocusHunk, glideToHunk],
  );

  /* ------------------------------------------------------ search navigation */

  const [flashKey, setFlashKey] = useState<string | null>(null);

  /** Virtual-row index of a hunk's unified line, in whichever mode is showing. */
  const findRowIndex = useCallback(
    (hunkId: string, lineIdx: number) => {
      if (mode === "split") {
        const entry = entries.find((e) => e.hunk.id === hunkId);
        if (!entry) return -1;
        const pairs = buildSplitRows(entry.hunk, detail.diff);
        const pairIdx = pairs.findIndex(
          (p) => p.left?.index === lineIdx || p.right?.index === lineIdx,
        );
        if (pairIdx === -1) return -1;
        return rows.findIndex(
          (r) => r.type === "split" && r.hunkId === hunkId && r.rowIdx === pairIdx,
        );
      }
      return rows.findIndex(
        (r) => r.type === "line" && r.hunkId === hunkId && r.lineIdx === lineIdx,
      );
    },
    [entries, detail.diff, mode, rows],
  );

  // Visiting a match: the host has already switched to the unit or file that
  // contains it, so by the time `rows` holds that hunk this runs again and
  // scrolls. A match outside the shown set simply finds nothing and waits.
  // Once landed it stays put: the rows change under a match left in the box
  // (a comment saved, a hunk folded) and the reader has long moved on.
  const matchKey = activeMatch ? searchMatchKey(activeMatch) : null;
  useEffect(() => {
    if (!activeMatch) {
      landedMatchRef.current = null;
      setFlashKey(null);
      return;
    }
    if (landedMatchRef.current === matchKey) return;
    // A match inside a folded hunk is unreachable; unfold before looking.
    if (isCollapsed(collapsed, activeMatch.hunkId)) {
      searchOpenedRef.current.add(activeMatch.hunkId);
      setCollapsedState((prev) => setCollapsed(prev, activeMatch.hunkId, false));
      return;
    }
    // A match inside a folded moved-block region needs no equivalent check
    // here: `activeMatch` is itself one of `foldRegionsByHunk`'s exemption
    // inputs, so the region carrying it already opened — synchronously, in
    // the same render — before this effect (which closes over the resulting
    // `rows`) ever runs.
    const idx = findRowIndex(activeMatch.hunkId, activeMatch.lineIdx);
    if (idx === -1) return;
    onFocusHunk(activeMatch.hunkId);
    setFlashKey(rows[idx].key);
    // A frame late: the shown set may have just been replaced, and the
    // virtualizer has yet to measure the rows it mounted for it.
    const frame = requestAnimationFrame(() => {
      virtualizer.scrollToIndex(idx, { align: "center" });
      landedMatchRef.current = matchKey;
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchKey, findRowIndex, rows, virtualizer, onFocusHunk, collapsed]);

  // A hunk opened only to show a match folds again once the cursor leaves
  // it (or the search closes), so walking the matches leaves the pane as the
  // reader had it.
  const activeHunkId = activeMatch?.hunkId ?? null;
  useEffect(() => {
    const opened = searchOpenedRef.current;
    const done = [...opened].filter((id) => id !== activeHunkId);
    if (!done.length) return;
    for (const id of done) opened.delete(id);
    setCollapsedState((prev) => done.reduce((acc, id) => setCollapsed(acc, id, true), prev));
  }, [activeHunkId]);

  /** Search hits per hunk, for the count a folded hunk's header shows. */
  const hitsByHunk = useMemo(() => {
    const out = new Map<string, number>();
    for (const [key, ranges] of searchMarks ?? []) {
      const id = key.slice(0, key.lastIndexOf(":"));
      out.set(id, (out.get(id) ?? 0) + ranges.length);
    }
    return out;
  }, [searchMarks]);

  useEffect(() => {
    if (!flashKey) return;
    const t = setTimeout(() => setFlashKey(null), 1100);
    return () => clearTimeout(t);
  }, [flashKey]);

  // "Go to definition" landed on a hunk already in this diff: scroll/focus it
  // instead of opening a popover. Mirrors the search-visit effect above, but
  // is its own mechanism — it must not entangle with an active search. Keyed
  // by `nonce` so re-requesting the same hunk (e.g. clicking the "in this
  // diff" marker for a candidate the reader already jumped to) still jumps.
  useEffect(() => {
    if (!jumpToHunk || jumpedNonce.current === jumpToHunk.nonce) return;

    // A collapsed hunk (folded by hand, or auto-collapsed once viewed) shows
    // only its header, so the definition line isn't there to land on. Unfold
    // it and bail without consuming the nonce; the effect reruns once `rows`
    // carries the hunk's lines. Same idiom as the search-visit effect above.
    if (isCollapsed(collapsed, jumpToHunk.hunkId)) {
      setCollapsedState((prev) => setCollapsed(prev, jumpToHunk.hunkId, false));
      return;
    }

    // The target may sit inside a folded moved-code region: a moved-in one
    // for an added line, a moved-out one for a removed line (the other end
    // of a move jumps there). Unfold it first, same idiom as the search-visit
    // effect's folded-hunk check: bail without consuming the nonce, so this
    // effect reruns once `rows` reflects the open region.
    const { line, addedIndex } = jumpToHunk;
    const onOld = jumpToHunk.side === "LEFT";
    if (line !== undefined || addedIndex !== undefined) {
      const entry = entries.find((e) => e.hunk.id === jumpToHunk.hunkId);
      if (entry) {
        const moveIndex = buildMoveIndex(entry.hunk, detail.diff);
        let contentIdx: number | undefined = addedIndex;
        if (contentIdx === undefined) {
          const unified = buildRows(entry.hunk, detail.diff);
          const rowIdx = unified.findIndex((r) =>
            onOld ? r.type === "del" && r.oldNumber === line : r.type !== "del" && r.newNumber === line,
          );
          if (rowIdx !== -1) contentIdx = (onOld ? moveIndex.removedIdx : moveIndex.addedIdx)[rowIdx];
        }
        const kind = onOld && addedIndex === undefined ? "out" : "in";
        if (contentIdx !== undefined) {
          const region = (foldRegionsByHunk.get(jumpToHunk.hunkId) ?? []).find(
            (r) => r.kind === kind && contentIdx! >= r.contentFrom && contentIdx! <= r.contentTo,
          );
          if (region && isRegionFolded(region)) {
            setFlippedFoldRegions((prev) => setFoldRegionFolded(prev, region.key, false, foldByDefault));
            return;
          }
        }
      }
    }

    const idx = hunkRowIndex.get(jumpToHunk.hunkId);
    if (idx === undefined) return; // entries haven't caught up yet; effect reruns when they do
    // The comments on that line open before the scroll, not with it: the
    // rows they add sit right under the target, and a scroll measured
    // without them lands off by their height. Bail without consuming the
    // nonce; `rows` carries them on the rerun.
    if (jumpToHunk.showComments && line !== undefined) {
      const file = entries.find((e) => e.hunk.id === jumpToHunk.hunkId)?.hunk.file;
      const anchor = file ? lineAnchor(file, line, onOld ? "LEFT" : "RIGHT") : null;
      if (anchor && grouped.byLine.has(anchor) && !expandedAnchors.has(anchor)) {
        setExpandedAnchors((cur) => new Set(cur).add(anchor));
        return;
      }
    }
    // A whole-file thread lives in the file's comment block, which only
    // renders once the file is expanded: open it and bail, the same way the
    // line comments above do; the rerun lands on the file header.
    const fileRow = jumpToHunk.fileComments ? findFileRow(rows, idx) : -1;
    if (fileRow !== -1) {
      const path = (rows[fileRow] as { path: string }).path;
      if (grouped.byFile.has(path) && !expandedFiles.has(path)) {
        setExpandedFiles((cur) => new Set(cur).add(path));
        return;
      }
    }
    jumpedNonce.current = jumpToHunk.nonce;
    // The thread the reader came for opens where it lands, even resolved.
    if (jumpToHunk.threadId) setFocusThreadId(`${jumpToHunk.threadId}#${jumpToHunk.nonce}`);
    onFocusHunk(jumpToHunk.hunkId);
    // The hunk's rows follow its header contiguously; walk them for the
    // requested line (unified rows carry it directly, split rows on their
    // right cell) and fall back to the header when nothing matches.
    let target = fileRow !== -1 ? fileRow : idx;
    if (fileRow === -1 && (line !== undefined || addedIndex !== undefined)) {
      let added = 0;
      for (let i = idx + 1; i < rows.length; i++) {
        const r = rows[i];
        if (!("hunkId" in r) || r.hunkId !== jumpToHunk.hunkId) break;
        let dr: DiffRow | undefined;
        if (r.type === "line") dr = buildRows(r.entry.hunk, detail.diff)[r.lineIdx];
        else if (r.type === "split") {
          const pair = buildSplitRows(r.entry.hunk, detail.diff)[r.rowIdx];
          dr = onOld ? pair?.left?.row : pair?.right?.row;
        }
        if (!dr) continue;
        const hit =
          line !== undefined
            ? onOld
              ? dr.type !== "add" && dr.oldNumber === line
              : dr.type !== "del" && dr.newNumber === line
            : dr.type === "add" && added++ === addedIndex;
        if (hit) {
          target = i;
          break;
        }
      }
    }
    setFlashKey(rows[target].key);
    // Twice: the first scroll mounts the rows around the target (an unfolded
    // hunk's lines, the opened comments) at their estimated heights; the
    // second, once they are measured, settles the target where it belongs.
    let again: number | null = null;
    const frame = requestAnimationFrame(() => {
      virtualizer.scrollToIndex(target, { align: "center" });
      again = requestAnimationFrame(() => virtualizer.scrollToIndex(target, { align: "center" }));
    });
    // A step through the findings opens the line's popover once the scroll
    // has settled (a scroll that moves its mark closes it). Its own timer:
    // the rerenders the landing causes must not cancel it.
    const file = entries.find((e) => e.hunk.id === jumpToHunk.hunkId)?.hunk.file;
    if (jumpToHunk.openFlags && file && line !== undefined) {
      const step = { key: `${file}:${line}`, nonce: jumpToHunk.nonce };
      // Settled: the pane's scroll unchanged over two looks, 60ms apart
      // (a unit just opened measures its rows for a while), or 1.5s gone.
      let last = -1;
      let still = 0;
      let tries = 0;
      const look = () => {
        const top = scrollRef.current?.scrollTop ?? 0;
        still = top === last ? still + 1 : 0;
        last = top;
        if (still >= 2 || ++tries > 25) setFlagStep(step);
        else flagStepTimer.current = window.setTimeout(look, 60);
      };
      window.clearTimeout(flagStepTimer.current);
      flagStepTimer.current = window.setTimeout(look, 60);
    }
    return () => {
      cancelAnimationFrame(frame);
      if (again !== null) cancelAnimationFrame(again);
    };
  }, [
    jumpToHunk,
    hunkRowIndex,
    rows,
    virtualizer,
    onFocusHunk,
    detail.diff,
    entries,
    foldRegionsByHunk,
    isRegionFolded,
    foldByDefault,
    collapsed,
    grouped,
    expandedAnchors,
    expandedFiles,
  ]);

  /** The row's comment actions, plus the reply composer when it is written in there. */
  const threadActions = (replying: boolean): InlineCommentActions => ({
    ...commentActions,
    replyingTo: replying ? (composeTarget?.inReplyTo ?? null) : null,
    renderReplyComposer: renderComposer,
    focusId: focusThreadId,
  });

  const composingLine = (path: string, line: number, side: "LEFT" | "RIGHT") =>
    !composeTarget?.inReplyTo &&
    composeTarget?.subjectType === "line" &&
    composeTarget.file === path &&
    composeTarget.line === line &&
    composeTarget.side === side;

  /** Split view marks by side: a '-' row on the left, '+' and context rows on
   *  the right — so a context row (on both halves) marks once. */
  const splitChanged = useCallback(
    (hunkId: string, rowIdx: number, hunk: Hunk): { left: boolean; right: boolean } => {
      const marked = markedByHunk.get(hunkId);
      if (!marked || marked.size === 0) return { left: false, right: false };
      const pair = buildSplitRows(hunk, detail.diff)[rowIdx];
      return {
        left: Boolean(pair?.left && pair.left.row.type === "del" && marked.has(pair.left.index)),
        right: Boolean(pair?.right && pair.right.row.type !== "del" && marked.has(pair.right.index)),
      };
    },
    [markedByHunk, detail.diff],
  );

  // A new highlight opens what hides its lines and brings the first into
  // view — once per (revision, shown set), so the reader can fold things
  // back afterwards. Collapsed hunks are unfolded here; folded moved-code
  // regions already opened (a marked row is a fold exemption, like a search
  // hit). The flag is set inside the frame, so a rerun before it lands just
  // reschedules instead of losing the scroll.
  const highlightKey = highlight ? `${highlight.revisions.join(",")}|${setSignature}` : null;
  const highlightScrolled = useRef<string | null>(null);
  useEffect(() => {
    if (!highlight || !highlightKey) {
      highlightScrolled.current = null;
      return;
    }
    if (highlightScrolled.current === highlightKey) return;
    const toOpen = [...markedByHunk]
      .filter(([id, marked]) => marked.size > 0 && isCollapsed(collapsed, id))
      .map(([id]) => id);
    if (toOpen.length) {
      setCollapsedState((prev) => toOpen.reduce((acc, id) => setCollapsed(acc, id, false), prev));
      return;
    }
    let target = -1;
    for (let i = 0; i < rows.length && target === -1; i++) {
      const r = rows[i];
      if (r.type === "line" && markedByHunk.get(r.hunkId)?.has(r.lineIdx)) target = i;
      else if (r.type === "split") {
        const side = splitChanged(r.hunkId, r.rowIdx, r.entry.hunk);
        if (side.left || side.right) target = i;
      }
    }
    // Only removals (nothing to mark): land on the first highlighted hunk.
    if (target === -1) {
      const first = entries.find((e) => highlight.byHunk.has(e.hunk.id));
      target = first ? (hunkRowIndex.get(first.hunk.id) ?? -1) : -1;
    }
    if (target === -1) {
      highlightScrolled.current = highlightKey;
      return;
    }
    const row = rows[target];
    const frame = requestAnimationFrame(() => {
      highlightScrolled.current = highlightKey;
      if ("hunkId" in row) onFocusHunk(row.hunkId);
      virtualizer.scrollToIndex(target, { align: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    highlight,
    highlightKey,
    markedByHunk,
    collapsed,
    rows,
    entries,
    hunkRowIndex,
    splitChanged,
    virtualizer,
    onFocusHunk,
  ]);

  /** Search hits on one rendered row, plus the active one if it lives here. */
  const marksFor = useCallback(
    (hunkId: string, lineIdx: number): LineMarks | undefined => {
      const ranges = searchMarks?.get(lineKey(hunkId, lineIdx));
      if (!ranges) return undefined;
      const active =
        activeMatch && activeMatch.hunkId === hunkId && activeMatch.lineIdx === lineIdx
          ? { start: activeMatch.start, end: activeMatch.end }
          : undefined;
      return { ranges, active };
    },
    [searchMarks, activeMatch],
  );

  // --- keyboard: j/k next/prev hunk, v toggle viewed (and advance), space / shift+space next / previous unviewed ---
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const ids = entries.map((en) => en.hunk.id);
      if (!ids.length) return;
      const cur = focusedHunkId ? ids.indexOf(focusedHunkId) : -1;

      if (e.key === "j") {
        e.preventDefault();
        focusAndScroll(ids[Math.min(cur + 1, ids.length - 1)] ?? ids[0]);
      } else if (e.key === "k") {
        e.preventDefault();
        focusAndScroll(ids[Math.max(cur - 1, 0)] ?? ids[0]);
      } else if ((e.key === "h" || e.key === "H") && heart?.size) {
        // Among the heart segments only, in pane order, wrapping around at
        // either end. Two segments of one hunk are two stops; which one the
        // reader is on is remembered, since focus is per hunk.
        const stops = ids.flatMap((id) => (heart.get(id) ?? []).map((_, seg) => ({ id, seg })));
        if (!stops.length) return;
        e.preventDefault();
        const remembered = heartStopRef.current;
        const at =
          remembered !== null && stops[remembered]?.id === focusedHunkId
            ? remembered
            : focusedHunkId
              ? stops.findIndex((s) => s.id === focusedHunkId)
              : -1;
        const nextIdx =
          e.key === "h"
            ? at === -1
              ? Math.max(
                  0,
                  stops.findIndex((s) => ids.indexOf(s.id) > cur),
                )
              : (at + 1) % stops.length
            : at === -1
              ? (() => {
                  const back = [...stops.keys()].reverse().find((i) => ids.indexOf(stops[i].id) < cur);
                  return back ?? stops.length - 1;
                })()
              : (at - 1 + stops.length) % stops.length;
        const stop = stops[nextIdx];
        heartStopRef.current = nextIdx;
        // `h` is "take me to what matters": a heart folded shut (read, most
        // likely) opens, or there would be nothing to land on but its header.
        if (isCollapsed(collapsed, stop.id)) setCollapsedState((prev) => setCollapsed(prev, stop.id, false));
        onFocusHunk(stop.id);
        // A ranged segment's caption row is the target; a whole-hunk heart
        // (or a folded hunk) glides to the header like any hunk.
        const captionIdx = rows.findIndex((r) => r.type === "heart" && r.hunkId === stop.id && r.seg === stop.seg);
        const underHeader = captionIdx !== -1 && rows[captionIdx - 1]?.type === "hunk";
        if (captionIdx === -1 || underHeader) glideToHunk(stop.id);
        else virtualizer.scrollToIndex(captionIdx, { align: "start" });
      } else if (e.key === "v") {
        if (!focusedHunkId) return;
        e.preventDefault();
        const marking = !detail.state.hunks[focusedHunkId]?.viewed;
        // Marking one read moves on to the next hunk still to read (like
        // space: onward first, then from the top); unmarking stays put.
        // Focus now, scroll after the marked hunk's fold (see pendingScrollRef).
        const anchor = foldAnchor(focusedHunkId);
        const onward = [...ids.slice(cur + 1), ...ids.slice(0, cur)];
        // Skippable hunks are passed over, as space does: the next thing to read.
        const target = marking
          ? onward.find((id) => !detail.state.hunks[id]?.viewed && !skip?.has(id))
          : undefined;
        if (target) onFocusHunk(target);
        pendingScrollRef.current = { anchor, target, at: performance.now() };
        onToggleViewed(focusedHunkId, marking);
      } else if (e.key === "z") {
        if (!focusedHunkId) return;
        e.preventDefault();
        toggleHunkFoldRegions(focusedHunkId);
      } else if (e.key === "d") {
        if (!onToggleViewMode) return;
        e.preventDefault();
        onToggleViewMode();
      } else if (e.key === "w") {
        if (!onToggleWrap) return;
        e.preventDefault();
        onToggleWrap();
      } else if (e.key === "n") {
        // New comment: on the gutter selection when there is one (the same
        // target its "comment" button opens), else on the focused hunk's
        // first changed line — the line a reader stepping with j/k is
        // most likely looking at.
        if (selectionTarget) {
          e.preventDefault();
          onComment(selectionTarget);
          setSelection(null);
          return;
        }
        if (!focusedHunkId) return;
        const entry = entries.find((en) => en.hunk.id === focusedHunkId);
        if (!entry) return;
        const rows = buildRows(entry.hunk, detail.diff);
        const first = rows.find((r) => r.type === "add") ?? rows.find((r) => r.type === "del");
        if (!first) return;
        e.preventDefault();
        // The prompt opens prefilled with that line: Enter takes it, digits
        // (or `12-18`) pick another line of the same file.
        const line = first.type === "add" ? first.newNumber! : first.oldNumber!;
        setLinePrompt({ file: entry.hunk.file, value: String(line) });
      } else if (e.key === " ") {
        // Next hunk still to read: onward, then from the top. With shift,
        // the previous one: backward, then from the bottom, so an overshoot
        // is one key back instead of k over every viewed hunk between.
        e.preventDefault();
        const start = cur + 1;
        const order = e.shiftKey
          ? [...ids.slice(0, Math.max(cur, 0)).reverse(), ...ids.slice(start).reverse()]
          : [...ids.slice(start), ...ids.slice(0, Math.max(start, 0))];
        const next = order.find((id) => !detail.state.hunks[id]?.viewed && !skip?.has(id));
        if (next) focusAndScroll(next);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    entries,
    focusedHunkId,
    focusAndScroll,
    onFocusHunk,
    onToggleViewed,
    onToggleViewMode,
    onToggleWrap,
    selectionTarget,
    onComment,
    detail.diff,
    detail.state.hunks,
    toggleHunkFoldRegions,
    skip,
    heart,
    rows,
    collapsed,
    glideToHunk,
    virtualizer,
  ]);

  if (!entries.length && !bareFiles?.length) {
    return (
      <div
        className="flex h-full items-center justify-center px-8 text-center text-sm"
        style={{ color: "var(--fg-faint)" }}
      >
        <UiText>{emptyMessage}</UiText>
      </div>
    );
  }

  const items = virtualizer.getVirtualItems();

  const selectionCount = selection ? Math.abs(selection.focus - selection.anchor) + 1 : 0;

  /** Enter in the `n` prompt: `12` or `12-18`, on the new side when the diff has it there, else the old side. */
  const submitLinePrompt = () => {
    if (!linePrompt) return;
    const m = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(linePrompt.value);
    if (!m) {
      setLinePrompt({ ...linePrompt, error: "a line number, or a range like 12-18" });
      return;
    }
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    const side = (["RIGHT", "LEFT"] as const).find((sd) => isRangeInDiff(detail.files, linePrompt.file, sd, start, end));
    if (!side) {
      setLinePrompt({ ...linePrompt, error: "not in this file's diff (a range must stay inside one hunk)" });
      return;
    }
    setLinePrompt(null);
    onComment({ subjectType: "line", file: linePrompt.file, line: end, side, ...(start < end ? { startLine: start } : {}) });
  };

  return (
    <LineFlagsOpenContext.Provider value={flagsOpen}>
    <div className="relative flex h-full flex-col">
      {linePrompt ? (
        <form
          className="surface absolute bottom-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full px-2.5 py-1 elev-2"
          data-testid="line-prompt"
          onSubmit={(e) => {
            e.preventDefault();
            submitLinePrompt();
          }}
        >
          <span className="text-2xs" style={{ color: "var(--fg-muted)" }}>
            <UiText>comment on</UiText> <span className="font-mono">{linePrompt.file.split("/").pop()}:</span>
          </span>
          <input
            autoFocus
            data-testid="line-prompt-input"
            className="w-16 rounded border bg-transparent px-1.5 py-0.5 font-mono text-2xs outline-none"
            style={{ borderColor: linePrompt.error ? "var(--risk)" : "var(--border)", color: "var(--fg)" }}
            value={linePrompt.value}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setLinePrompt({ file: linePrompt.file, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setLinePrompt(null);
              }
            }}
            data-tip="A line number, or a range like 12-18; enter comments, esc cancels"
          />
          {linePrompt.error ? (
            <span className="text-2xs" style={{ color: "var(--risk)" }}>
              {linePrompt.error}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-2xs" style={{ color: "var(--fg-faint)" }}>
              <kbd><UiText>↵</UiText></kbd> <UiText>comment</UiText> · <kbd><UiText>esc</UiText></kbd>
            </span>
          )}
        </form>
      ) : null}
      {selection && onQuote ? (
        <div
          // Sized to its content (left-1/2 alone would cap it at half the pane),
          // at most the pane less its margins; a long file name gives way first.
          className="surface absolute bottom-4 left-1/2 z-30 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full px-2.5 py-1 elev-2"
          data-testid="quote-selection"
        >
          <span className="flex min-w-0 font-mono text-2xs" style={{ color: "var(--fg-muted)" }} data-tip={selection.path}>
            <span className="min-w-0 truncate">{selection.path.split("/").pop()}</span>
            <span className="shrink-0">
              :{Math.min(selection.anchor, selection.focus)}
              {selectionCount > 1 ? `–${Math.max(selection.anchor, selection.focus)}` : ""}
              {selection.side === "old" ? " (old)" : ""}
            </span>
          </span>
          {/* A range that straddles two hunks can't be commented on (GitHub
              refuses it), so the button says why instead of disappearing. */}
          <button
            type="button"
            className="btn shrink-0"
            data-testid="comment-selection-button"
            disabled={!selectionTarget}
            data-tip={
              selectionTarget
                ? selectionCount > 1
                  ? `Comment on lines ${Math.min(selection.anchor, selection.focus)}–${Math.max(selection.anchor, selection.focus)}`
                  : "Comment on this line"
                : "A comment can only cover lines inside one hunk; shorten the selection"
            }
            onClick={commentOnSelection}
          >
            <IconComment width={10} height={10} />
            <UiText>comment</UiText>
          </button>
          <button
            type="button"
            className="btn btn-primary shrink-0"
            data-testid="quote-selection-button"
            onClick={quoteSelection}
          >
            <IconQuote width={10} height={10} />
            <UiText>cite in chat</UiText>
          </button>
          <button
            type="button"
            className="shrink-0 text-2xs"
            style={{ color: "var(--fg-faint)" }}
            onClick={() => setSelection(null)}
            data-tip="Clear the selection"
            data-tip-key="esc"
            aria-label="Clear the selection"
          >
            <IconClose width={10} height={10} />
          </button>
        </div>
      ) : null}
      <span
        ref={measureRef}
        aria-hidden
        className="pointer-events-none absolute font-mono opacity-0"
        style={{
          fontSize: "var(--code-font-size)",
          tabSize: "var(--tab-size)" as unknown as number,
          whiteSpace: "pre",
          top: -9999,
          left: -9999,
        }}
      >
        {"0".repeat(100)}
      </span>
      {onDefinitionClick ? (
        <div ref={defHoverRef} aria-hidden className="def-hover-overlay" style={{ display: "none" }} />
      ) : null}
      {settings.diffBlame ? <LineBlame scrollRef={scrollRef} detail={detail} /> : null}
      <div
        ref={scrollRef}
        data-diff-scroller=""
        // Only on a scroll, never on a commit: the commit can be the mode
        // switch itself, new rows under the old offset.
        onScroll={() => noteTopLineRef.current()}
        data-scrolled={(virtualizer.scrollOffset ?? 0) > 0 ? "true" : undefined}
        // Focusable (not tabbable) so the keyboard has somewhere to land
        // when the composer closes; see the composeKey effect above.
        tabIndex={-1}
        // A size container, so a row can size itself to the visible width
        // (100cqw) when long unwrapped lines make the content wider.
        className={`min-h-0 flex-1 overflow-auto outline-none [container-type:inline-size]${wrap ? "" : " diff-nowrap"}`}
        style={{ background: "var(--bg)" }}
      >
        <div
          style={{
            height: virtualizer.getTotalSize(),
            position: "relative",
            minWidth: contentWidth || undefined,
          }}
        >
          {/* Full width so a horizontally scrolled (nowrap) pane never reads as
              "scrolled away" just because the sentinel slid off to the left. */}
          <div
            ref={pastTopRef}
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 w-full"
            style={{ height: COLLAPSE_PAST + 1 }}
          />
          <div
            ref={nearTopRef}
            aria-hidden
            className="pointer-events-none absolute left-0 top-0 w-full"
            style={{ height: EXPAND_UNDER }}
          />
          {endOfList && rows.length ? (
            <div
              className="absolute left-0"
              style={{ top: virtualizer.getTotalSize() - tailRoom, width: scrollRef.current?.clientWidth ?? "100%" }}
              data-testid="end-of-list"
            >
              {endOfList}
            </div>
          ) : null}
        {(() => {
          // The current headers render in-flow + sticky instead of absolute.
          // They are the lowest indexes in the range, so they are the first
          // children and their in-flow position is the container top — the
          // sticky offsets (0 for the file row, its height for the hunk row
          // below it) then pin them to the scrollport from there.
          //
          // "Engaged" gating: a header only switches to sticky once its own
          // slot has scrolled under the pin line. Without it, a header still
          // sitting visibly in place (say, below an expanded file-comments
          // block) would be yanked up to the pin position. The cascade is
          // consistent by construction: the hunk's pin line is the file
          // header's height only when the file header itself is engaged, and
          // an engaged hunk implies an engaged file above it.
          const sticky = stickyRef.current;
          const scrollTop = virtualizer.scrollOffset ?? 0;
          const fileVi =
            sticky.file !== undefined ? items.find((i) => i.index === sticky.file) : undefined;
          const fileEngaged = fileVi !== undefined && fileVi.start < scrollTop;
          const hunkPin = fileEngaged ? (fileVi?.size ?? 0) : 0;
          return items.map((vi) => {
          const row = rows[vi.index];
          const stickyTop =
            vi.index === sticky.file && fileEngaged
              ? 0
              : vi.index === sticky.hunk && vi.start - scrollTop < hunkPin
                ? hunkPin
                : null;
          return (
            <div
              key={vi.key}
              data-index={vi.index}
              data-path={
                row.type === "line" || row.type === "split" ? row.entry.file.path : row.type === "ctx" ? row.path : undefined
              }
              data-flash={vi.key === flashKey ? "true" : undefined}
              data-sticky={stickyTop !== null ? "true" : undefined}
              data-heart={heartMarks(row) ? "true" : undefined}
              data-risk={riskMarksRow(row) ? "true" : undefined}
              data-heart-end={heartEndsAt(row) ? "true" : undefined}
              data-skippable={
                skip && (row.type === "line" || row.type === "split") && skip.has(row.hunkId) && row.hunkId !== focusedHunkId
                  ? "true"
                  : undefined
              }
              ref={virtualizer.measureElement}
              style={
                stickyTop !== null
                  ? {
                      position: "sticky",
                      top: stickyTop,
                      zIndex: 3,
                      width: "100%",
                    }
                  : {
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${vi.start}px)`,
                    }
              }
            >
              {riskMarksRow(row) && <span className="risk-bar" aria-hidden="true" />}
              {renderRow(row)}
            </div>
          );
          });
        })()}
        </div>
      </div>
    </div>
    </LineFlagsOpenContext.Provider>
  );

  /** Every comment anchored to a line this hunk contains, in row order. */
  function commentsInHunk(entry: HunkEntry): DisplayThread[] {
    const out: DisplayThread[] = [];
    for (const r of buildRows(entry.hunk, detail.diff)) {
      const side = r.type === "del" ? "LEFT" : "RIGHT";
      const no = r.type === "del" ? r.oldNumber : r.newNumber;
      if (no === undefined) continue;
      const list = grouped.byLine.get(lineAnchor(entry.file.path, no, side));
      if (list) out.push(...list);
    }
    return out;
  }

  /** The line anchors in this hunk that have comments hanging off them. */
  function anchorsInHunk(entry: HunkEntry): string[] {
    const out: string[] = [];
    for (const r of buildRows(entry.hunk, detail.diff)) {
      const side = r.type === "del" ? "LEFT" : "RIGHT";
      const no = r.type === "del" ? r.oldNumber : r.newNumber;
      if (no === undefined) continue;
      const anchor = lineAnchor(entry.file.path, no, side);
      if (grouped.byLine.has(anchor)) out.push(anchor);
    }
    return out;
  }

  function renderRow(row: FlatRow) {
    if (row.type === "compose") {
      return (
        <div className="py-2 pr-4" style={{ paddingLeft: row.indent, background: "var(--bg)" }}>
          {renderComposer?.()}
        </div>
      );
    }
    if (row.type === "gap") return renderGap(row);
    if (row.type === "bare") {
      const f = row.file;
      return (
        <div
          data-testid={`bare-file-${row.path}`}
          className="border-b px-3 py-2 font-sans text-xs"
          style={{ borderColor: "var(--border)", background: "var(--bg-inset)", color: "var(--fg-muted)" }}
        >
          <UiText>
            {f.binary
              ? "Binary file: no lines to show."
              : f.status === "renamed" && f.oldPath
                ? `File renamed without changes, from ${f.oldPath}.`
                : "No line changes."}
          </UiText>
        </div>
      );
    }
    if (row.type === "elsewhere") {
      return (
        <div
          data-testid="gap-elsewhere"
          className="flex items-center gap-2 border-y px-3 py-0.5 font-sans text-2xs tabular-nums"
          style={{ borderColor: "var(--border)", background: "var(--bg-inset)", color: "var(--fg-faint)" }}
          data-tip={
            row.where === "hidden"
              ? "These lines changed too, in a hunk this view does not show"
              : `These lines changed too; their hunk is shown ${row.where} in this view`
          }
        >
          <span>
            <UiText>Lines</UiText> {row.from}–{row.to} <UiText>changed ·</UiText>{" "}
            {row.where !== "hidden" ? <UiText>{`shown ${row.where}`}</UiText> : null}
          </span>
          {row.where === "hidden" ? elsewhereUnits(row.hunkIds) : null}
        </div>
      );
    }
    if (row.type === "ctx") {
      const f = contextFiles[row.path];
      const ctxRow: DiffRow = {
        type: "context",
        content: f?.status === "ok" ? (f.lines[row.newNo - 1] ?? "") : "",
        oldNumber: row.oldNo,
        newNumber: row.newNo,
      };
      const toks = contextTokens[row.path]?.[row.newNo - 1];
      // Unchanged lines the diff left out: readable, not commentable or
      // "viewed" (GitHub does the same with expanded context). Hovering any of
      // them floats a small "hide" that folds its whole run back up.
      const line = mode === "split" ? (
        <SplitDiffLine
          left={ctxRow}
          right={ctxRow}
          leftTokens={toks}
          rightTokens={toks}
          onDefinitionClick={onDefinitionClick}
          isDefinedInDiff={isDefinedInDiff}
        />
      ) : (
        <DiffLine row={ctxRow} tokens={toks} onDefinitionClick={onDefinitionClick} isDefinedInDiff={isDefinedInDiff} />
      );
      const label = `Hide these ${row.runLength} line${row.runLength === 1 ? "" : "s"}`;
      return (
        <div className="group/ctx relative">
          {line}
          <button
            type="button"
            className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1 rounded-full border px-1.5 font-sans text-2xs leading-4 opacity-0 shadow-sm transition-opacity hover:text-[var(--accent)] focus-visible:opacity-100 group-hover/ctx:opacity-100"
            style={{ background: "var(--bg-raised)", borderColor: "var(--border-strong)", color: "var(--fg-muted)" }}
            data-tip={label}
            aria-label={label}
            data-testid="ctx-hide"
            onClick={() => hideContext(row.gapKey, row.side)}
          >
            {/* toward the hunk the run grew out of */}
            <IconCaret up={row.belowHunk} width={11} height={11} aria-hidden />
            <UiText>{`hide ${row.runLength}`}</UiText>
          </button>
        </div>
      );
    }
    return renderDiffRow(row);
  }

  /** The units holding lines this view leaves out, each a link to read them there. */
  function elsewhereUnits(hunkIds: string[]) {
    const units = new Map<string, { id: string; title: string; attention: Attention; hunkId: string }>();
    for (const id of hunkIds) {
      const unit = unitOfHunk?.(id);
      if (unit && !units.has(unit.id)) units.set(unit.id, { ...unit, hunkId: id });
    }
    if (!units.size) return <UiText>not in any unit</UiText>;
    return (
      <span className="flex min-w-0 items-center gap-2">
        <UiText className="flex-none">in</UiText>
        {[...units.values()].map((unit) => (
          <button
            key={unit.id}
            type="button"
            data-testid={`gap-elsewhere-unit-${unit.id}`}
            className="flex min-w-0 items-center gap-1.5 hover:underline"
            style={{ color: "var(--accent)" }}
            data-tip={`Open ${unit.title}`}
            onClick={() => onUnitClick?.(unit.id, unit.hunkId)}
          >
            <span className="h-1.5 w-1.5 flex-none rounded-full" style={{ background: attentionColor(unit.attention) }} />
            <span className="truncate">{unit.title}</span>
          </button>
        ))}
      </span>
    );
  }

  /** The expand-context control standing in for a run of unchanged lines. */
  function renderGap(row: Extract<FlatRow, { type: "gap" }>) {
    const { gap, hidden } = row;
    const f = contextFiles[gap.path];
    const loading = f?.status === "loading";
    const failed = f?.status === "error" ? f.message : null;
    // Short gaps open in one go; long ones step by EXPAND_STEP from either end.
    const whole = hidden !== null && hidden <= EXPAND_STEP;
    const button = (label: ReactNode, title: string, from: "top" | "bottom" | "all", testId: string) => (
      <button
        type="button"
        className="inline-flex items-center rounded px-1.5 py-0.5 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]"
        style={{ color: "var(--fg-muted)" }}
        data-tip={title}
        aria-label={title}
        data-testid={testId}
        disabled={loading}
        onClick={() => expandGap(gap, from)}
      >
        {label}
      </button>
    );
    return (
      <div
        data-testid={`gap-${gap.key}`}
        className="flex items-center gap-1 border-y px-2 py-0.5 text-2xs tabular-nums"
        style={{ borderColor: "var(--border)", background: "var(--bg-inset)", color: "var(--fg-faint)" }}
      >
        {whole ? (
          button(<IconUnfold width={11} height={11} />, `Show the ${hidden} hidden line${hidden === 1 ? "" : "s"}`, "all", "gap-all")
        ) : (
          <>
            {gap.prevHunkId !== null
              ? button(<IconCaret width={11} height={11} />, `Show ${EXPAND_STEP} more lines below the hunk above`, "top", "gap-down")
              : null}
            {gap.nextHunkId !== null
              ? button(<IconCaret up width={11} height={11} />, `Show ${EXPAND_STEP} more lines above the hunk below`, "bottom", "gap-up")
              : null}
          </>
        )}
        <UiText className="ml-1">
          {loading
            ? "loading…"
            : failed
              ? `couldn't load the file: ${failed}`
              : hidden === null
                ? "more of the file below"
                : `${hidden} hidden line${hidden === 1 ? "" : "s"}`}
        </UiText>
        {!whole && hidden !== null ? (
          <span className="ml-auto">{button(<UiText>show all</UiText>, `Show all ${hidden} hidden lines`, "all", "gap-show-all")}</span>
        ) : null}
      </div>
    );
  }

  function renderDiffRow(
    row: Exclude<FlatRow, { type: "gap" } | { type: "ctx" } | { type: "elsewhere" } | { type: "compose" } | { type: "bare" }>,
  ) {
    if (row.type === "file") {
      const rollup = detail.state.files?.[row.path];
      const kind = fileChangeKind(row.file);
      const fileComments = grouped.byFile.get(row.path);
      // The checkbox covers the hunks of this file that this pane shows: in a
      // unit, the unit's hunks of it; in the files view, all of them.
      const shownIds = hunkIdsByFile.get(row.path) ?? [];
      const shownViewed = shownIds.filter((id) => detail.state.hunks[id]?.viewed).length;
      const allViewed = shownIds.length > 0 && shownViewed === shownIds.length;
      const someViewed = shownViewed > 0 && !allViewed;
      const scope = showFileRows && entries.length !== totalHunkCount ? "shown here" : "in this file";
      const setFileViewed = (viewed: boolean) => {
        const ids = shownIds.filter((id) => (detail.state.hunks[id]?.viewed ?? false) !== viewed);
        if (ids.length === 0) return;
        if (onSetHunksViewed) onSetHunksViewed(ids, viewed);
        else for (const id of ids) onToggleViewed(id, viewed);
      };
      return (
        <div
          // One fixed height for every file row: `v`/j/k scroll a hunk to just
          // under the pinned file header using a single measured height, and a
          // file with a chip in its header used to be 2px taller than one
          // without — enough to leave the previous (folded) hunk as current.
          data-testid={`file-header-${row.path}`}
          data-kind={kind}
          className="group/file box-border flex h-8 items-center gap-2 border-y px-3 font-mono text-xs"
          style={{
            // What the file is (implementation, tests, docs, generated), in the
            // change mix's colors: an edge, so the height stays the same, and
            // a soft light from it over the start of the header.
            // Eased, not linear: bright at the edge, faint by the time the
            // name starts (contrast.ts holds the tint under it to 8%).
            background: `linear-gradient(90deg, ${[
              [26, 0],
              [15, 10],
              [8, 32],
              [4, 70],
              [1.5, 130],
              [0, 220],
            ]
              .map(([pct, px]) => `color-mix(in srgb, ${CHANGE_LOOK[kind].color} ${pct}%, transparent) ${px}px`)
              .join(", ")}), var(--bg-raised)`,
            borderColor: "var(--border)",
            color: "var(--fg)",
            boxShadow: `inset 3px 0 0 ${CHANGE_LOOK[kind].color}`,
          }}
        >
          <span className="row-head-fixed flex min-w-0 items-center gap-2">
            {/* One hunk: its own checkbox right below says the same thing. */}
            {shownIds.length > 1 ? (
              <button
                type="button"
                role="checkbox"
                aria-checked={allViewed ? "true" : someViewed ? "mixed" : "false"}
                data-testid={`file-viewed-${row.path}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setFileViewed(!allViewed);
                }}
                data-tip={
                  allViewed
                    ? `Mark the ${shownIds.length} hunk${shownIds.length === 1 ? "" : "s"} ${scope} as not viewed`
                    : `Mark the ${shownIds.length} hunk${shownIds.length === 1 ? "" : "s"} ${scope} as viewed`
                }
                className="flex h-4 w-4 flex-none items-center justify-center rounded-sm border transition-colors"
                style={{
                  borderColor: allViewed || someViewed ? "var(--ok)" : "var(--fg-muted)",
                  background: allViewed ? "var(--ok)" : "transparent",
                  color: allViewed ? "var(--bg)" : "var(--ok)",
                }}
              >
                {allViewed ? (
                  <IconCheck width={11} height={11} />
                ) : someViewed ? (
                  <span className="block h-0.5 w-2 rounded-full" style={{ background: "var(--ok)" }} />
                ) : null}
              </button>
            ) : null}
            {/* The name is what the eye looks for; the folder only places it.
                New files read green, deleted ones red, as on the guide's list. */}
            <FileName path={row.path} oldPath={row.file.oldPath} status={row.file.status} kind={kind} done={rollup?.viewed === true} />
            <span className="hidden flex-none group-hover/file:inline-flex">
              <CopyPathButton path={row.path} />
            </span>
            {row.file.generated ? <GeneratedTag generated={row.file.generated} /> : null}
          </span>
          <span className="ml-auto flex flex-none items-center gap-2">
            {/* First in a right-aligned row and absent at rest: on hover they
                grow to the left, and nothing after them moves. */}
            <span className="hidden items-center gap-2 group-hover/file:flex">
                            <button
                type="button"
                data-testid={`add-file-comment-${row.path}`}
                aria-label={`Comment on ${row.path} as a whole`}
                data-tip={`Comment on ${row.path} as a whole`}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded px-1 font-sans text-2xs hover:!text-[var(--fg)]"
                style={{ color: "var(--fg-muted)" }}
                onClick={(e) => {
                  e.stopPropagation();
                  onComment({ subjectType: "file", file: row.path });
                }}
              >
                <IconComment width={12} height={12} />
                <UiText>comment</UiText>
              </button>
              {onQuote ? (
                <QuoteButton
                  labeled
                  about={row.path}
                  onClick={() => onQuote({ kind: "file", path: row.path })}
                />
              ) : null}
            </span>
            {fileComments ? (
              <CommentBubble
                threads={fileComments}
                expanded={expandedFiles.has(row.path)}
                onToggle={() => toggleFileComments(row.path)}
              />
            ) : null}
            <span className="text-2xs tabular-nums">
              {row.file.additions ? <span style={{ color: "var(--ok)" }}>+{row.file.additions}</span> : null}
              {row.file.additions && row.file.deletions ? " " : null}
              {row.file.deletions ? <span style={{ color: "var(--risk)" }}>−{row.file.deletions}</span> : null}
            </span>
            {renderFileMenu?.(row.file)}
          </span>
        </div>
      );
    }

    if (row.type === "comments") {
      const list = grouped.byLine.get(row.anchor);
      if (!list?.length) return null;
      return (
        <InlineCommentList
          threads={list}
          label={`${row.path}:${row.line}${row.side === "LEFT" ? " (old)" : ""}`}
          composing={composingLine(row.path, row.line, row.side)}
          onCollapse={() => {
            toggleAnchor(row.anchor);
            if (composingLine(row.path, row.line, row.side) && !composerDirty) onCloseComposer?.();
          }}
          // Start where the code starts: two line-number columns, the comment
          // column and the +/- marker (see .diff-gutter / .diff-marker).
          indent={
            mode === "split"
              ? `calc(${row.side === "LEFT" ? "0px" : "50%"} + 2.75rem + ${COMMENT_COL_WIDTH}px + 0.75rem)`
              : `calc(7.25rem + ${COMMENT_COL_WIDTH}px)`
          }
          onAdd={() =>
            onComment({
              subjectType: "line",
              file: row.path,
              line: row.line,
              side: row.side,
            })
          }
          actions={threadActions(row.replying)}
        />
      );
    }

    if (row.type === "filecomments") {
      const list = grouped.byFile.get(row.path);
      if (!list?.length) return null;
      return (
        <InlineCommentList
          threads={list}
          showPlacement
          label={`${row.path} (whole file)`}
          composing={composeTarget?.subjectType === "file" && composeTarget.file === row.path}
          onCollapse={() => {
            toggleFileComments(row.path);
            if (composeTarget?.subjectType === "file" && composeTarget.file === row.path && !composerDirty) {
              onCloseComposer?.();
            }
          }}
          indent={12}
          onAdd={() => onComment({ subjectType: "file", file: row.path })}
          actions={threadActions(row.replying)}
        />
      );
    }

    if (row.type === "fold") {
      // The band names the move and where its lines are at the other end,
      // and stays above the block once it is open. Two controls, not one:
      // the band folds or opens the block (unless it can't fold — a comment
      // or a search hit inside, or a row facing a real line in split view),
      // and a small trailing "go to" lands on the other end's lines.
      // Separate buttons, so Enter on the focused band still toggles and the
      // jump never steals the band's click.
      const target = row.targets[0];
      const parts = foldLabelParts(row.kind, row.hidden, row.targets);
      const label = (
        <span className="row-head-fixed diff-fold-row-label">
          {row.exempt ? (
            <span className="diff-fold-row-chevron" style={{ width: 12 }} />
          ) : (
            <IconChevron open={!row.folded} width={12} height={12} className="diff-fold-row-chevron" />
          )}
          <span className="min-w-0 truncate">
            <UiText>{parts.lead}</UiText>
            {parts.place ? <> <span className="font-mono">{parts.place.text}</span></> : null}
          </span>
          {row.exempt ? null : <UiText className="diff-fold-row-hint">{row.folded ? "expand" : "fold"}</UiText>}
        </span>
      );
      return (
        <div className="diff-fold-row" data-kind={row.kind} data-folded={row.folded ? "true" : "false"}>
          {row.exempt ? (
            <div data-testid={`fold-${row.key}`} className="diff-fold-row-expand" data-static="true">
              {label}
            </div>
          ) : (
            <button
              type="button"
              data-testid={`fold-${row.key}`}
              aria-expanded={!row.folded}
              onClick={() => toggleFoldRegion(row.regionKey)}
              data-tip={`${row.label}; click to ${row.folded ? "expand" : "fold"}, z toggles every block in the focused hunk`}
              className="diff-fold-row-expand"
            >
              {label}
            </button>
          )}
          {target ? (
            <button
              type="button"
              data-testid={`fold-jump-${row.key}`}
              className="diff-fold-row-jump"
              data-tip={`Go to the other end of the move, ${targetLabel(target)}`}
              aria-label={`Go to the other end of the move, ${targetLabel(target)}`}
              onClick={(e) => {
                e.stopPropagation();
                jumpToMove(target);
              }}
            >
              {/* One inline run, so its spaces are real ones: a flex item's whitespace collapses. */}
              <span>
                <UiText>go to</UiText> <span className="font-mono">{targetLabel(target, baseName(target.path))}</span>{" "}
                {row.kind === "in" ? "←" : "→"}
              </span>
            </button>
          ) : null}
        </div>
      );
    }

    if (row.type === "risk") {
      return <div data-testid={`hunk-risk-${row.hunkId}`} className="px-3 py-1 font-sans text-[11px] leading-[18px]" style={{ color: "var(--fg-muted)", background: "var(--bg)" }}>
        <span className="mr-1.5 rounded px-1 py-px" style={{ color: "var(--risk)", background: "var(--risk-soft)" }}>{row.flag}</span>
        <InlineMarkdown text={row.why} />
      </div>;
    }

    if (row.type === "heart") {
      return (
        <div
          data-testid={`hunk-heart-${row.hunkId}`}
          className="px-3 py-1 font-sans text-xs leading-[18px]"
          style={{
            background: "linear-gradient(var(--heart-soft), var(--heart-soft)), var(--bg-hover)",
            color: "var(--fg)",
          }}
        >
          <IconHeart
            width={12}
            height={12}
            className="mr-1.5 inline-block flex-none align-[-2px]"
            style={{ color: "var(--heart)" }}
            data-testid={`hunk-heart-icon-${row.hunkId}`}
            aria-label="At the heart of the unit"
          />
          <InlineMarkdown text={row.why} />
        </div>
      );
    }

    if (row.type === "hunk") {
      const st = detail.state.hunks[row.hunkId] ?? { viewed: false, changedSinceViewed: false };
      const focused = focusedHunkId === row.hunkId;
      const folded = isCollapsed(collapsed, row.hunkId);
      const lineCount = row.entry.hunk.lines?.length ?? buildRows(row.entry.hunk, detail.diff).length;
      // Folded, the hunk's own comments would vanish with its lines. Rolling
      // them up onto the header keeps them reachable — and clicking the bubble
      // unfolds, which is the only sensible place to read them.
      const inside = folded ? commentsInHunk(row.entry) : null;
      const atHeart = heart?.has(row.hunkId) === true;
      const skipWhy = skip?.get(row.hunkId);
      const label = labels?.get(row.hunkId);
      const title = label ?? skipWhy;
      // Support hunks are named only once the unit has a heart to contrast
      // with, and only when the analysis did not label them itself; a
      // skippable hunk carries its own label too.
      const hint =
        heart?.size && !atHeart && skipWhy === undefined && label === undefined
          ? hunkHint(row.entry.file, row.entry.hunk)
          : null;
      // The header stays untinted even on a heart hunk: the tint and bar mark
      // the segments below, which may be a few lines of a long hunk.
      const ground = "var(--bg-hover)";
      // Read before a revision changed it: owed again, hatched like the
      // progress bar's re-read lines, faintly, so the header stays a header.
      // The migration unsets viewed on such a hunk, so the checkbox's hatch
      // shows until it is read again.
      const reread = st.changedSinceViewed && !st.viewed;
      const stripes = st.changedSinceViewed
        ? "repeating-linear-gradient(135deg, color-mix(in srgb, var(--warn) 9%, transparent) 0 4px, transparent 4px 9px), "
        : "";
      return (
        <div
          data-testid={`hunk-header-${row.hunkId}`}
          data-collapsed={folded ? "true" : "false"}
          data-focused={focused ? "true" : undefined}
          className="group/hunk flex cursor-pointer items-center gap-2 px-3 py-1"
          style={{
            // A step lighter than the code, so a file's hunks read as
            // separate blocks. accent-soft is translucent; composite it over
            // that ground so a pinned focused header stays opaque.
            background: `${stripes}${focused ? "linear-gradient(var(--accent-soft), var(--accent-soft)), " : ""}${ground}`,
            borderLeft: `2px solid ${focused ? "var(--accent)" : "transparent"}`,
            // A drawn line, not a border: row heights stay what was measured.
            boxShadow: row.seam ? "inset 0 1px 0 var(--border-strong)" : undefined,
            color: "var(--fg-muted)",
          }}
          data-tip={focused ? (folded ? "Expand hunk" : "Collapse hunk") : "Focus this hunk"}
          data-tip-key={focused ? undefined : "j k"}
          // The first click focuses the hunk, the next folds or unfolds it:
          // a header is where the reader reaches for it. A click on one of
          // the header's own buttons is that button's.
          onClick={(e) => {
            if (focused && !(e.target as HTMLElement).closest("button, a")) toggleHunkCollapsed(row.hunkId);
            else onFocusHunk(row.hunkId);
          }}
        >
          <span className="row-head-fixed flex min-w-0 items-center gap-2">
          <button
            type="button"
            data-testid={`hunk-toggle-${row.hunkId}`}
            onClick={(e) => {
              e.stopPropagation();
              toggleHunkCollapsed(row.hunkId);
            }}
            data-tip={folded ? "Expand hunk" : "Collapse hunk"}
            aria-label={folded ? "expand hunk" : "collapse hunk"}
            className="flex h-5 w-5 flex-none items-center justify-center rounded-sm transition-colors hover:opacity-80"
          >
            <IconChevron
              open={!folded}
              width={11}
              height={11}
              style={{ color: "var(--fg-faint)", flex: "none" }}
            />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              // Fold (or unfold) in place: no scrolling away on a click.
              pendingScrollRef.current = { anchor: foldAnchor(row.hunkId), at: performance.now() };
              onToggleViewed(row.hunkId, !st.viewed);
            }}
            data-tip={st.viewed ? "Mark as not viewed" : reread ? "Changed since you viewed it: mark as viewed again" : "Mark as viewed"}
            data-tip-key="v"
            aria-label={st.viewed ? "Mark as not viewed" : reread ? "Changed since viewed: mark as viewed again" : "Mark as viewed"}
            data-reread={reread || undefined}
            className="flex h-4 w-4 flex-none items-center justify-center rounded-sm border transition-colors"
            style={{
              borderColor: st.viewed ? "var(--ok)" : reread ? "var(--warn)" : "var(--fg-muted)",
              background: st.viewed
                ? "var(--ok)"
                : reread
                  ? "repeating-linear-gradient(135deg, color-mix(in srgb, var(--warn) 35%, transparent) 0 1.5px, transparent 1.5px 3.5px)"
                  : "transparent",
              color: "var(--bg)",
            }}
          >
            {st.viewed ? <IconCheck width={11} height={11} /> : null}
          </button>
          {title !== undefined ? (
            // The analysis's words lead the line as the hunk's title; the
            // machine header follows, faint. A label after a long `@@`
            // header reads as more of the same string. A skippable hunk's
            // title is its reason, faint like its rows.
            <span
              className="min-w-0 truncate font-sans text-xs"
              data-testid={`hunk-label-${row.hunkId}`}
              style={{ color: skipWhy !== undefined ? "var(--fg-faint)" : "var(--fg)" }}
              data-tip={
                skipWhy !== undefined
                  ? "The analysis says a reader can skip this hunk; it counts toward nothing and Space passes over it"
                  : "What this hunk is, in the analysis's words"
              }
            >
              {/* Markdown like every field the analysis writes: a `name` is code, not backticks. */}
              <InlineMarkdown text={title} />
            </span>
          ) : null}
          <span
            className="truncate font-mono text-2xs"
            style={title !== undefined ? { color: "var(--fg-faint)", flex: "1 1 0" } : undefined}
          >
            {hunkLabel(row.entry.hunk)}
          </span>
          {folded && atHeart ? (
            <span
              className="flex flex-none items-center"
              data-testid={`hunk-heart-mark-${row.hunkId}`}
              data-tip={(heart?.get(row.hunkId) ?? []).map((m) => m.why.replace(/`/g, "")).join("\n")}
              aria-label="At the heart of the unit"
            >
              <IconHeart width={11} height={11} style={{ color: "var(--heart)" }} />
            </span>
          ) : null}
          {folded
            ? (riskMarks.get(row.hunkId) ?? []).map((m) => (
                <span
                  key={m.index}
                  className="flex-none rounded px-1 text-2xs"
                  style={{ color: "var(--risk)", background: "var(--risk-soft)" }}
                  data-testid={`hunk-risk-mark-${row.hunkId}`}
                  data-tip={m.why.replace(/`/g, "")}
                >
                  {m.flag}
                </span>
              ))
            : null}
          {skipWhy !== undefined ? (
            <span
              className="chip flex-none"
              data-testid={`hunk-skip-${row.hunkId}`}
              style={{ background: "var(--bg-inset)", color: "var(--fg-faint)" }}
              data-tip="Counts toward nothing; Space passes over it"
            >
              <UiText>skippable</UiText>
            </span>
          ) : null}
          {hint ? (
            <span
              className="chip flex-none"
              data-testid={`hunk-hint-${row.hunkId}`}
              style={{ background: "var(--bg-inset)", color: "var(--fg-faint)" }}
              data-tip="What this hunk is, from its path and lines; the heart is elsewhere in the unit"
            >
              <UiText>{hint}</UiText>
            </span>
          ) : null}
          {folded ? (
            <span
              className="flex-none whitespace-nowrap text-2xs"
              data-testid="collapsed-hint"
              style={{ color: "var(--fg-faint)" }}
            >
              <UiText>{`${lineCount} ${lineCount === 1 ? "line" : "lines"} folded`}</UiText>
            </span>
          ) : null}
          {folded && hitsByHunk.get(row.hunkId) ? <MatchBadge count={hitsByHunk.get(row.hunkId)!} /> : null}
          {inside?.length ? (
            <CommentBubble
              threads={inside}
              expanded={false}
              // Unfold *and* open what the marker counted: the reader clicked
              // it to read those comments, not just to see the lines.
              onToggle={() => {
                setExpandedAnchors((prev) => {
                  const next = new Set(prev);
                  for (const a of anchorsInHunk(row.entry)) next.add(a);
                  return next;
                });
                toggleHunkCollapsed(row.hunkId);
              }}
            />
          ) : null}
          {st.changedSinceViewed ? (
            <ChangedBadge
              viewedAt={st.viewedAtRevision}
              testId={`changed-since-viewed-${row.hunkId}`}
              active={Boolean(highlight?.byHunk.has(row.hunkId))}
              onClick={onShowChangesSince ? () => onShowChangesSince(st.viewedAtRevision) : undefined}
            />
          ) : null}
          {st.migration === "new" ? (
            <span className="chip" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
              <UiText>new</UiText>
            </span>
          ) : null}
          {(() => {
            const h = highlight?.byHunk.get(row.hunkId);
            if (!highlight || !h) return null;
            const label = hunkChangedLabel(h);
            return (
              <span
                className="changed-in-chip chip flex-none whitespace-nowrap"
                data-testid={`hunk-changed-in-${row.hunkId}`}
                data-exact={h.exactAtCurrent ? "true" : "false"}
                data-tip={label.title}
              >
                <IconHistory width={10} height={10} className="flex-none" />
                <UiText>{label.text}</UiText>
              </span>
            );
          })()}
          {(() => {
            const hunkMoves = moves.get(row.hunkId);
            if (!hunkMoves || hunkMoves.runs.length === 0) return null;
            const targets = [
              ...moveTargets(hunkMoves.runs, "out", locateMoved),
              ...moveTargets(hunkMoves.runs, "in", locateMoved),
            ];
            const hasOut = targets.some((t) => t.side === "RIGHT");
            const hasIn = targets.some((t) => t.side === "LEFT");
            const arrow = hasOut && hasIn ? "↔" : hasOut ? "→" : "←";
            // The first other end names the badge and is where a click
            // lands; the title lists all of them.
            const first = targets[0];
            const title = targets
              .map((t) => `${t.side === "RIGHT" ? "moved to" : "moved from"} ${targetLabel(t)}`)
              .join("; ");
            return (
              <button
                type="button"
                data-testid={`moved-badge-${row.hunkId}`}
                className="chip"
                style={{ background: "var(--bg-inset)", color: "var(--fg-muted)", cursor: "pointer" }}
                data-tip={title}
                onClick={(e) => {
                  e.stopPropagation();
                  jumpToMove(first);
                }}
              >
                <UiText>moved</UiText> {arrow} {targetLabel(first, baseName(first.path))}
              </button>
            );
          })()}
          </span>
          {/* shrink-[3]: when the header runs out of room, the unit label
              gives up space three times faster than the file/range half, so
              on a wide screen the full title shows and on a narrow one the
              code-identifying content wins. */}
          <span className="ml-auto flex min-w-0 shrink-[3] items-center gap-2">
            {onQuote ? (
              <span className="hidden group-hover/hunk:flex">
                <QuoteButton
                  labeled
                  about="this hunk"
                  onClick={() => onQuote({ kind: "hunk", id: row.hunkId, path: row.entry.file.path })}
                />
              </span>
            ) : null}
            {(() => {
              const unit = unitForHunkId?.(row.hunkId);
              if (!unit) return null;
              return (
                <button
                  type="button"
                  data-testid={`hunk-unit-${row.hunkId}`}
                  className="hunk-unit-label flex min-w-0 items-center gap-1.5 text-2xs"
                  data-tip={`${unit.title} (${unit.attention})`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onUnitClick?.(unit.id, row.hunkId);
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 flex-none rounded-full"
                    style={{ background: attentionColor(unit.attention) }}
                  />
                  <span className="truncate">{unit.title}</span>
                </button>
              );
            })()}
          </span>
        </div>
      );
    }

    if (row.type === "split") {
      const pair = buildSplitRows(row.entry.hunk, detail.diff)[row.rowIdx];
      if (!pair) return null;
      const path = row.entry.file.path;
      const hunkTokens = tokens[row.hunkId];
      const left = pair.left;
      const right = pair.right;
      // Left gutter is the old file, right is the new one. Context lines exist
      // on both sides but stay commentable on the new side only, matching
      // unified — GitHub anchors context comments to RIGHT too.
      const leftNo = left && left.row.type === "del" ? left.row.oldNumber : undefined;
      const rightNo = right ? right.row.newNumber : undefined;
      const changedSide = splitChanged(row.hunkId, row.rowIdx, row.entry.hunk);
      const removal = splitRemovalsByHunk.get(row.hunkId)?.get(row.rowIdx);
      return (
        <SplitDiffLine
          changedLeft={changedSide.left}
          changedRight={changedSide.right}
          removedAboveLeft={removalTitle(removal?.above, removal?.aboveIn)}
          removedBelowLeft={removalTitle(removal?.below, removal?.belowIn)}
          left={left?.row ?? null}
          right={right?.row ?? null}
          wholeFileAdded={row.entry.file.status === "added"}
          leftTokens={left ? hunkTokens?.[left.index] : undefined}
          rightTokens={right ? hunkTokens?.[right.index] : undefined}
          marksLeft={left ? marksFor(row.hunkId, left.index) : undefined}
          marksRight={right ? marksFor(row.hunkId, right.index) : undefined}
          commentsLeft={
            leftNo === undefined ? undefined : grouped.byLine.get(lineAnchor(path, leftNo, "LEFT"))
          }
          commentsRight={
            rightNo === undefined
              ? undefined
              : grouped.byLine.get(lineAnchor(path, rightNo, "RIGHT"))
          }
          expandedLeft={
            leftNo !== undefined && expandedAnchors.has(lineAnchor(path, leftNo, "LEFT"))
          }
          expandedRight={
            rightNo !== undefined && expandedAnchors.has(lineAnchor(path, rightNo, "RIGHT"))
          }
          onToggleCommentsLeft={
            leftNo === undefined ? undefined : () => toggleAnchor(lineAnchor(path, leftNo, "LEFT"))
          }
          onToggleCommentsRight={
            rightNo === undefined
              ? undefined
              : () => toggleAnchor(lineAnchor(path, rightNo, "RIGHT"))
          }
          onMarkerHoverLeft={leftNo === undefined ? undefined : markerHover(lineAnchor(path, leftNo, "LEFT"))}
          onMarkerHoverRight={rightNo === undefined ? undefined : markerHover(lineAnchor(path, rightNo, "RIGHT"))}
          onCommentLeft={leftNo === undefined ? undefined : lineCommentProps(path, "LEFT", leftNo).onComment}
          onCommentRight={rightNo === undefined ? undefined : lineCommentProps(path, "RIGHT", rightNo).onComment}
          commentLabelLeft={leftNo === undefined ? undefined : lineCommentProps(path, "LEFT", leftNo).commentLabel}
          commentLabelRight={rightNo === undefined ? undefined : lineCommentProps(path, "RIGHT", rightNo).commentLabel}
          commentVisibleLeft={leftNo === undefined ? undefined : lineCommentProps(path, "LEFT", leftNo).commentVisible}
          commentVisibleRight={rightNo === undefined ? undefined : lineCommentProps(path, "RIGHT", rightNo).commentVisible}
          commentUnsavedLeft={leftNo === undefined ? undefined : lineCommentProps(path, "LEFT", leftNo).commentUnsaved}
          commentUnsavedRight={rightNo === undefined ? undefined : lineCommentProps(path, "RIGHT", rightNo).commentUnsaved}
          coveredLeft={isCovered(path, "LEFT", leftNo)}
          coveredRight={isCovered(path, "RIGHT", rightNo)}
          selectedLeft={inSelection(selection, path, "old", left?.row.oldNumber)}
          selectedRight={inSelection(selection, path, "new", right?.row.newNumber)}
          onSelectDown={
            onQuote ? (side, line, shift) => startSelect(path, side, line, shift) : undefined
          }
          onSelectEnter={onQuote ? (side, line) => extendSelect(path, side, line) : undefined}
          warningRight={warningAt(path, right?.row.newNumber)}
          warningKindRight={warningKindAt(path, right?.row.newNumber)}
          movedLeft={left ? movedAt(row.hunkId, row.entry.hunk, left.index, left.row.type) : false}
          movedRight={
            right ? movedAt(row.hunkId, row.entry.hunk, right.index, right.row.type) : false
          }
          onDefinitionClick={onDefinitionClick}
          isDefinedInDiff={isDefinedInDiff}
        />
      );
    }

    const lineRows = buildRows(row.entry.hunk, detail.diff);
    const line = lineRows[row.lineIdx];
    if (!line) return null;
    const side: "LEFT" | "RIGHT" = line.type === "del" ? "LEFT" : "RIGHT";
    const lineNo = line.type === "del" ? line.oldNumber : line.newNumber;
    const anchor = lineNo === undefined ? null : lineAnchor(row.entry.file.path, lineNo, side);
    const removal = removalsByHunk.get(row.hunkId)?.get(row.lineIdx);
    return (
      <DiffLine
        row={line}
        tokens={tokens[row.hunkId]?.[row.lineIdx]}
        marks={marksFor(row.hunkId, row.lineIdx)}
        moved={movedAt(row.hunkId, row.entry.hunk, row.lineIdx, line.type)}
        pairMoved={
          line.pairedWith !== undefined &&
          movedAt(row.hunkId, row.entry.hunk, line.pairedWith, lineRows[line.pairedWith].type)
        }
        wholeFileAdded={row.entry.file.status === "added"}
        changed={markedByHunk.get(row.hunkId)?.has(row.lineIdx) ?? false}
        warning={warningAt(row.entry.file.path, line.newNumber)}
        warningKind={warningKindAt(row.entry.file.path, line.newNumber)}
        removedAbove={removalTitle(removal?.above, removal?.aboveIn)}
        removedBelow={removalTitle(removal?.below, removal?.belowIn)}
        comments={anchor ? grouped.byLine.get(anchor) : undefined}
        expanded={anchor ? expandedAnchors.has(anchor) : false}
        onToggleComments={anchor ? () => toggleAnchor(anchor) : undefined}
        onMarkerHover={anchor ? markerHover(anchor) : undefined}
        covered={isCovered(row.entry.file.path, side, lineNo)}
        {...(lineNo === undefined ? {} : lineCommentProps(row.entry.file.path, side, lineNo))}
        selectedOld={inSelection(selection, row.entry.file.path, "old", line.oldNumber)}
        selectedNew={inSelection(selection, row.entry.file.path, "new", line.newNumber)}
        onSelectDown={
          onQuote
            ? (s, l, shift) => startSelect(row.entry.file.path, s, l, shift)
            : undefined
        }
        onSelectEnter={onQuote ? (s, l) => extendSelect(row.entry.file.path, s, l) : undefined}
        onDefinitionClick={onDefinitionClick}
        isDefinedInDiff={isDefinedInDiff}
      />
    );
  }
}

/** A file's name, then its folder, faint: what the eye looks for first. */
function FileName({
  path,
  oldPath,
  status,
  kind,
  done,
}: {
  path: string;
  oldPath?: string;
  status?: FileEntry["status"];
  kind?: ChangeKind;
  done?: boolean;
}) {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dir = slash > 0 ? path.slice(0, slash) : "";
  const color =
    status === "added" ? "var(--ok)" : status === "removed" ? "var(--risk)" : done ? "var(--fg-muted)" : "var(--fg)";
  return (
    <span className="flex min-w-0 items-baseline gap-2" data-tip={path}>
      <FileStatusBadge status={status} tip={status === "renamed" && oldPath ? `Renamed from ${oldPath}` : undefined} />
      {kind ? <FileKindIcon kind={kind} /> : null}
      <span
        className="flex-none font-medium"
        style={{ color, textDecoration: status === "removed" ? "line-through" : undefined }}
      >
        {name}
      </span>
      {dir ? (
        <span className="min-w-0 truncate text-2xs" style={{ color: "var(--fg-faint)", direction: "rtl", textAlign: "left" }}>
          {/* rtl truncates from the left, so the folder nearest the file stays */}
          <bdi>{dir}</bdi>
        </span>
      ) : null}
    </span>
  );
}

export function CommentIndicatorLegend() {
  return (
    <span className="inline-flex items-center gap-1 text-2xs" style={{ color: "var(--fg-faint)" }}>
      <IconComment width={11} height={11} /> <UiText>hover a line to draft</UiText>
    </span>
  );
}

/**
 * Copies a file's path. Shows a check for a moment once the path is really on
 * the clipboard; a refused write (insecure origin, denied permission) just
 * leaves the icon as it was. `full`: what a ⌘/Ctrl-click copies instead.
 */
export function CopyPathButton({ path, what = "path", label, full }: { path: string; what?: string; label?: string; full?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  return (
    <button
      type="button"
      data-testid={`copy-path-${path}`}
      aria-label={label ?? `Copy ${path}`}
      data-tip={copied ? "Copied" : `Copy ${what}${full ? ` (⌘-click: ${full})` : ""}`}
      className="inline-flex flex-none items-center gap-1 hover:!text-[var(--fg)]"
      style={{ color: copied ? "var(--ok)" : "var(--fg-faint)" }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(full && (e.metaKey || e.ctrlKey) ? full : path).then(
          () => {
            setCopied(true);
            if (timer.current) window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1200);
          },
          () => {},
        );
      }}
    >
      {copied ? <IconCheck width={12} height={12} /> : <IconCopy width={12} height={12} />}
      {label ? <UiText>{copied ? "Copied" : label}</UiText> : null}
    </button>
  );
}
