import type { LineFlag, LineFlagKind } from "../lib/codeLinks";
import { FLAG_LOOK, LineFlagsOpenContext, LineFlagsPanel } from "./Findings";
import { FloatingPanel } from "./FloatingPanel";
import { memo, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { DisplayThread } from "../lib/threads";
import type { Tok } from "../lib/highlight";
import type { CharRange, DiffRow } from "../lib/diffModel";
import { identifierAtPoint } from "../lib/identifierAt";
import { CommentBubble } from "./InlineComments";
import { IconEdit, IconPlus, IconWarning } from "./icons";

/**
 * Cmd/ctrl+click "go to definition": resolve the identifier under the click
 * point (see lib/identifierAt.ts) and hand it up. A plain click, a cmd+click
 * that misses an identifier, or a cmd+click on one with no definition in this
 * diff (see `IsDefinedInDiff`) is left alone — this must never interfere with
 * normal text selection or the comment affordances.
 */
export type OnDefinitionClick = (symbol: string) => void;

/** Whether `symbol` has a definition in this diff — see lib/definitions.ts's
 *  `buildDefinitionIndex`. Anything not in the index does nothing at all. */
export type IsDefinedInDiff = (symbol: string) => boolean;

function handleDefinitionClick(
  e: MouseEvent<HTMLSpanElement>,
  onDefinitionClick?: OnDefinitionClick,
  isDefinedInDiff?: IsDefinedInDiff,
) {
  if (!onDefinitionClick || !(e.metaKey || e.ctrlKey)) return;
  const symbol = identifierAtPoint(e.currentTarget, e.clientX, e.clientY);
  if (!symbol || !isDefinedInDiff?.(symbol)) return;
  e.preventDefault();
  onDefinitionClick(symbol);
}

function inRange(pos: number, ranges: CharRange[] | undefined): boolean {
  if (!ranges) return false;
  for (const r of ranges) if (pos >= r.start && pos < r.end) return true;
  return false;
}

/** Search hits on one rendered row, and which of them is the current one. */
export interface LineMarks {
  ranges: CharRange[];
  active?: CharRange;
}

const INTRA = 1;
const MATCH = 2;
const ACTIVE = 4;

interface Seg {
  text: string;
  color?: string;
  /** painted in the theme's comment color (see Tok.comment) */
  comment?: true;
  /** bitmask of the overlays covering this run */
  mask: number;
}

/**
 * Split shiki tokens further at word-diff and search-match boundaries, so all
 * three layers survive: color comes from the token, background from whichever
 * overlay wins (active match > other match > word diff).
 */
function segments(
  content: string,
  toks: Tok[] | undefined,
  intra?: CharRange[],
  marks?: LineMarks,
): Seg[] {
  const source: Tok[] = toks && toks.length ? toks : [{ content }];
  const hasIntra = Boolean(intra && intra.length);
  const hasMarks = Boolean(marks && marks.ranges.length);
  if (!hasIntra && !hasMarks) {
    return source.map((t) => ({ text: t.content, color: t.color, comment: t.comment, mask: 0 }));
  }

  const maskAt = (pos: number) =>
    (hasIntra && inRange(pos, intra) ? INTRA : 0) |
    (hasMarks && inRange(pos, marks!.ranges) ? MATCH : 0) |
    (marks?.active && pos >= marks.active.start && pos < marks.active.end ? ACTIVE : 0);

  const out: Seg[] = [];
  let pos = 0;
  for (const t of source) {
    let buf = "";
    let bufMask = maskAt(pos);
    for (const ch of t.content) {
      const mask = maskAt(pos);
      if (mask !== bufMask && buf) {
        out.push({ text: buf, color: t.color, comment: t.comment, mask: bufMask });
        buf = "";
      }
      bufMask = mask;
      buf += ch;
      pos += ch.length;
    }
    if (buf) out.push({ text: buf, color: t.color, comment: t.comment, mask: bufMask });
  }
  return out;
}

/** Backgrounds stack, so only the winning overlay paints. */
function overlayBg(mask: number): string | undefined {
  if (mask & ACTIVE) return "var(--search-active)";
  if (mask & MATCH) return "var(--search-match)";
  if (mask & INTRA) return "var(--intra-bg)";
  return undefined;
}

function overlayClass(mask: number): string | undefined {
  if (mask & ACTIVE) return "search-mark search-mark-active";
  if (mask & MATCH) return "search-mark";
  if (mask & INTRA) return "intra";
  return undefined;
}

/**
 * A comment token carries its color only as `--tok`; `.tok-comment` in
 * index.css reads it back, so a tinted row's rule can mix it toward the
 * foreground (the theme's comment grey loses its contrast on add/del tints)
 * while plain rows show exactly what shiki painted. An inline `color` would
 * outrank every selector, which is why it is not set here.
 */
function tokenStyle(s: Pick<Seg, "color" | "comment">): Record<string, string> {
  if (!s.color) return {};
  return s.comment ? { "--tok": s.color } : { color: s.color };
}

export function renderContent(
  content: string,
  toks: Tok[] | undefined,
  intra?: CharRange[],
  marks?: LineMarks,
): ReactNode {
  const segs = segments(content, toks, intra, marks);
  const out: ReactNode[] = [];
  let indentDone = false;
  segs.forEach((s, i) => {
    let text = s.text;
    const bg = overlayBg(s.mask);
    const cls = overlayClass(s.mask);
    if (!indentDone) {
      const m = /^[ \t]+/.exec(text);
      if (m) {
        out.push(
          <span
            key={`i${i}`}
            className={cls ? `diff-indent ${cls}` : "diff-indent"}
            style={bg ? { background: bg } : undefined}
          >
            {m[0]}
          </span>,
        );
        text = text.slice(m[0].length);
      }
      if (text) indentDone = true;
    }
    if (!text) return;
    out.push(
      <span
        key={i}
        className={[s.comment ? "tok-comment" : "", cls ?? ""].filter(Boolean).join(" ") || undefined}
        style={{
          ...tokenStyle(s),
          ...(bg ? { background: bg } : {}),
        }}
      >
        {text}
      </span>,
    );
  });
  return out;
}

/**
 * `moved` fades the add/del tint and swaps the +/- marker for an arrow (see
 * lib/moveDetection.ts + lib/themes.ts) — it never applies to context lines,
 * which are shared, unmoved code either way.
 */
function bgFor(type: DiffRow["type"], moved?: boolean) {
  // A moved row keeps its side's hue, faded: still a removal or an addition,
  // but one to skip. The arrow marker and the fold band say it is a move.
  if (type === "add") return moved ? "var(--moved-add-bg)" : "var(--add-bg)";
  if (type === "del") return moved ? "var(--moved-del-bg)" : "var(--del-bg)";
  return "transparent";
}
/** Row background, with the "changed in rN" tint layered over it when marked. */
function rowBackground(type: DiffRow["type"], moved?: boolean, changed?: boolean) {
  const base = bgFor(type, moved);
  return changed ? `linear-gradient(var(--changed-in-bg), var(--changed-in-bg)), ${base}` : base;
}
/** What a row's code reads on: see `wholeFileAdded`. */
function bodyTypeFor(type: DiffRow["type"], moved?: boolean, wholeFileAdded?: boolean) {
  return wholeFileAdded && type === "add" && !moved ? "context" : type;
}
function gutterBgFor(type: DiffRow["type"], moved?: boolean) {
  if (type === "add") return moved ? "var(--moved-add-gutter)" : "var(--add-gutter)";
  if (type === "del") return moved ? "var(--moved-del-gutter)" : "var(--del-gutter)";
  return "transparent";
}
/**
 * The gutter marker: +/- as usual, an arrow on a moved row. Removed code went
 * out to another place (→); added code came in from one (←). The arrows match
 * the fold band's "go to" and the hunk header's badge.
 */
function markerFor(type: DiffRow["type"], moved?: boolean) {
  if (type === "add") return moved ? "←" : "+";
  if (type === "del") return moved ? "→" : "-";
  return " ";
}
function markerColor(type: DiffRow["type"]) {
  return type === "add" ? "var(--ok)" : type === "del" ? "var(--risk)" : "var(--fg-faint)";
}

/**
 * The comment column: a bubble when the line already has comments (always
 * visible — that is the whole point), and the `+` add affordance, still
 * hover-only. Two slots, one fixed width, so every line in the pane keeps the
 * same code column no matter what hangs off it.
 */
export const COMMENT_COL_WIDTH = 44;

export interface LineCommentProps {
  /** comment threads anchored to this line; undefined/empty renders no bubble */
  comments?: DisplayThread[];
  expanded?: boolean;
  onToggleComments?: () => void;
  /** the pointer is over this line's marker (lights up a multi-line comment's lines) */
  onMarkerHover?: (hovering: boolean) => void;
  /**
   * What the `+` offers: "Comment on this line" unless the line closes a
   * gutter selection, when it is "Comment on lines A–B" and stays visible
   * (not hover-only) so the selection has an obvious next step.
   */
  commentLabel?: string;
  commentVisible?: boolean;
  /** text typed here and not saved yet: the button stays, as a pencil, and reopens it */
  commentUnsaved?: boolean;
  /**
   * Inside an open (or hovered) multi-line comment's range: a bar down the
   * row's left edge ties the covered lines to the marker on the last one.
   */
  covered?: boolean;
}

function CommentColumn({
  onComment,
  comments,
  expanded,
  onToggleComments,
  onMarkerHover,
  commentLabel,
  commentVisible,
  commentUnsaved,
}: { onComment?: () => void } & Omit<LineCommentProps, "covered">) {
  const has = Boolean(comments && comments.length);
  const label = commentLabel ?? (has ? "Add another comment on this line" : "Comment on this line");
  return (
    <span
      className="relative flex flex-none items-start justify-end pr-[3px] pt-px"
      style={{ width: COMMENT_COL_WIDTH }}
    >
      {has && onToggleComments ? (
        <CommentBubble
          compact
          threads={comments!}
          expanded={Boolean(expanded)}
          onToggle={onToggleComments}
          onHoverChange={onMarkerHover}
        />
      ) : null}
      {onComment ? (
        <button
          type="button"
          data-testid={commentUnsaved ? "comment-unsaved" : commentVisible ? "comment-selection" : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onComment();
          }}
          data-tip={label}
          aria-label={label}
          // Hover-only, the same 18px rounded square as the marker: in the
          // marker's slot on a line without comments, just left of it on one
          // with. Accent and outlined, so it never reads as the diff's green +.
          className={`diff-comment-affordance absolute ${has ? "right-[23px]" : "right-[3px]"} top-px z-10 inline-flex h-[18px] w-[18px] flex-none items-center justify-center rounded-[4px] ${commentVisible || commentUnsaved ? "opacity-100" : "opacity-0"} transition-opacity hover:!bg-[var(--accent)] hover:!text-[var(--bg)] group-hover:opacity-100 group-hover/half:opacity-100`}
          style={{
            background: "var(--bg-raised)",
            // Unsaved text: dashed, like something not written down yet.
            boxShadow: commentUnsaved ? undefined : "inset 0 0 0 1px var(--border-strong)",
            border: commentUnsaved ? "1px dashed var(--accent)" : undefined,
            color: "var(--accent)",
          }}
        >
          {commentUnsaved ? <IconEdit width={10} height={10} /> : <IconPlus width={11} height={11} />}
        </button>
      ) : null}
    </span>
  );
}

export type LineSide = "old" | "new";

/**
 * Line-number gutters double as the handle for selecting a range to quote:
 * mouse down starts (or, with shift, extends) a selection, and dragging over
 * further numbers grows it. The cursor only changes when a handler is wired,
 * so nothing looks clickable where a range would be meaningless.
 */
export interface GutterSelectProps {
  onSelectDown?: (side: LineSide, line: number, shiftKey: boolean) => void;
  onSelectEnter?: (side: LineSide, line: number) => void;
  selectedOld?: boolean;
  selectedNew?: boolean;
}

function Gutter({
  number,
  side,
  background,
  selected,
  warning,
  warningKind,
  onSelectDown,
  onSelectEnter,
}: {
  number?: number;
  side: LineSide;
  background: string;
  selected?: boolean;
  /** the warnings the analysis found on this line (see `warningLines`), marked left of the number */
  warning?: LineFlag[];
  /** their one kind (finding kinds on), drawn as its icon instead of the generic mark */
  warningKind?: LineFlagKind;
} & Pick<GutterSelectProps, "onSelectDown" | "onSelectEnter">) {
  const interactive = Boolean(onSelectDown && number !== undefined);
  return (
    <span
      className={`diff-gutter relative${interactive ? " cursor-pointer select-none" : ""}`}
      style={{
        background: selected ? "var(--accent-soft)" : background,
        color: selected ? "var(--accent)" : undefined,
        boxShadow: selected ? "inset -2px 0 0 var(--accent)" : undefined,
      }}
      onMouseDown={
        interactive
          ? (e) => {
              e.preventDefault();
              onSelectDown!(side, number!, e.shiftKey);
            }
          : undefined
      }
      onMouseEnter={
        interactive && onSelectEnter ? () => onSelectEnter(side, number!) : undefined
      }
    >
      {warning?.length ? <LineFlagMark flags={warning} kind={warningKind} /> : null}
      {number ?? ""}
    </span>
  );
}

/**
 * A gutter's warning mark: its kind's icon, opening the line's warnings in a
 * popover (each with its unit, a cite in the chat and a copy for an agent).
 * Hovering opens it, and leaving the mark and the popover closes it; a click
 * keeps it open until a press elsewhere or Escape. Its press stays its own,
 * so it never starts a line selection.
 */
/** The last step (its nonce) whose popover opened: one opening per step. */
let openedStep = 0;

function LineFlagMark({ flags, kind }: { flags: LineFlag[]; kind?: LineFlagKind }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<"hover" | "pinned" | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const later = (fn: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, ms);
  };
  // A short wait each way: passing over the gutter opens nothing, and the
  // pointer can cross the gap from the mark to the popover.
  const enter = () => later(() => setOpen((o) => o ?? "hover"), 150);
  const leave = () => later(() => setOpen((o) => (o === "hover" ? null : o)), 250);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // A step through the findings landed here: open, as a click would. Once
  // per step, even when the row remounts as the diff scrolls.
  const stepped = useContext(LineFlagsOpenContext);
  useEffect(() => {
    if (stepped.flags !== flags || !stepped.nonce || openedStep === stepped.nonce) return;
    openedStep = stepped.nonce;
    window.clearTimeout(timer.current);
    setOpen("pinned");
  }, [stepped, flags]);
  const Icon = kind ? FLAG_LOOK[kind].Icon : IconWarning;
  const label = kind ? FLAG_LOOK[kind].label : flags.length === 1 ? "Warning" : `${flags.length} warnings`;
  return (
    <>
      <button
        ref={ref}
        type="button"
        className="absolute left-[3px] top-[2px] inline-flex cursor-pointer rounded-sm"
        style={{ color: "var(--warn)" }}
        aria-label={`${label}: ${flags.map((f) => f.text).join(" ")}`}
        aria-expanded={open !== null}
        data-testid="line-warning"
        data-kind={kind}
        onMouseEnter={enter}
        onMouseLeave={leave}
        // Its own press: no line selection, and no focus, whose scroll into view would close the panel.
        onMouseDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
        }}
        onClick={(e) => {
          e.stopPropagation();
          window.clearTimeout(timer.current);
          setOpen((o) => (o === "pinned" ? null : "pinned"));
        }}
      >
        <Icon width={13} height={13} />
      </button>
      {open ? (
        <FloatingPanel anchorRef={ref} onClose={() => setOpen(null)} label="Findings on this line">
          <div onMouseEnter={() => window.clearTimeout(timer.current)} onMouseLeave={leave}>
            <LineFlagsPanel flags={flags} />
          </div>
        </FloatingPanel>
      ) : null}
    </>
  );
}

/**
 * "K lines removed in rN" (the changelog highlight's pure deletions): a thin
 * dashed rule on the top edge of the row that now follows the deleted run, or
 * on the bottom edge of a hunk's last row. Absolutely positioned inside the
 * code column so it never changes the row's height (virtualization measures it).
 */
export interface RemovalMarkerProps {
  /** tooltip for lines removed just above this row */
  removedAbove?: string;
  /** tooltip for lines removed just below this row (a hunk's last row only) */
  removedBelow?: string;
}

function RemovalMarkers({ removedAbove, removedBelow }: RemovalMarkerProps) {
  return (
    <>
      {removedAbove ? (
        <span className="removed-marker" data-edge="above" data-tip={removedAbove} aria-label={removedAbove} />
      ) : null}
      {removedBelow ? (
        <span className="removed-marker" data-edge="below" data-tip={removedBelow} aria-label={removedBelow} />
      ) : null}
    </>
  );
}

export interface DiffLineProps extends GutterSelectProps, LineCommentProps, RemovalMarkerProps {
  row: DiffRow;
  /**
   * The row belongs to a file the PR adds whole: every line is new, so the
   * green says nothing. The gutter keeps it; the code reads on the plain
   * ground, where the marks that do say something (a heart, a risk) show.
   */
  wholeFileAdded?: boolean;
  tokens?: Tok[];
  onComment?: () => void;
  /** search hits on this row, if a search is running */
  marks?: LineMarks;
  /** true when this row is part of a detected move (see lib/moveDetection.ts) */
  moved?: boolean;
  /** true when the line this row's word-level ranges were computed against is
   *  a moved line: the pair was positional, not a real edit, so no highlight */
  pairMoved?: boolean;
  /** the highlighted changelog revision introduced this line (see lib/revisionHighlight.ts) */
  changed?: boolean;
  /** the analysis's warnings citing this line, shown in the new-side gutter */
  warning?: LineFlag[];
  warningKind?: LineFlagKind;
  onDefinitionClick?: OnDefinitionClick;
  isDefinedInDiff?: IsDefinedInDiff;
}

export const DiffLine = memo(function DiffLine({
  row,
  tokens,
  onComment,
  comments,
  expanded,
  onToggleComments,
  onMarkerHover,
  commentLabel,
  commentVisible,
  commentUnsaved,
  covered,
  marks,
  onSelectDown,
  onSelectEnter,
  selectedOld,
  selectedNew,
  moved,
  pairMoved,
  changed,
  warning,
  warningKind,
  removedAbove,
  removedBelow,
  onDefinitionClick,
  isDefinedInDiff,
  wholeFileAdded = false,
}: DiffLineProps) {
  const bodyType = bodyTypeFor(row.type, moved, wholeFileAdded);
  const intraBg = row.type === "add" ? "var(--add-bg-strong)" : "var(--del-bg-strong)";
  const marker = markerFor(row.type, moved);
  const gutterBg = gutterBgFor(row.type, moved);
  const selected = Boolean(selectedOld || selectedNew);

  return (
    <div
      className="diff-line group relative"
      data-type={row.type}
      data-old-line={row.oldNumber}
      data-new-line={row.newNumber}
      data-moved={moved ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-changed={changed ? "true" : undefined}
      data-covered={covered ? "true" : undefined}
      style={{
        background: rowBackground(bodyType, moved, changed),
        ...(changed ? { ["--row-bg" as string]: bgFor(bodyType, moved) } : {}),
        ["--intra-bg" as string]: intraBg,
        boxShadow: selected ? "inset 0 0 0 9999px var(--accent-soft)" : undefined,
      }}
    >
      <span className="diff-fixed">
        <Gutter
          number={row.oldNumber}
          side="old"
          background={gutterBg}
          selected={selectedOld}
          onSelectDown={onSelectDown}
          onSelectEnter={onSelectEnter}
        />
        <Gutter
          number={row.newNumber}
          side="new"
          background={gutterBg}
          selected={selectedNew}
          warning={warning}
          warningKind={warningKind}
          onSelectDown={onSelectDown}
          onSelectEnter={onSelectEnter}
        />
        <CommentColumn
          onComment={onComment}
          comments={comments}
          expanded={expanded}
          onToggleComments={onToggleComments}
          onMarkerHover={onMarkerHover}
          commentLabel={commentLabel}
          commentVisible={commentVisible}
          commentUnsaved={commentUnsaved}
        />
        <span className="diff-marker" data-moved={moved ? "true" : undefined} style={{ color: markerColor(row.type) }}>
          {marker}
        </span>
      </span>
      <span
        className="diff-code relative min-w-0 flex-1 pr-4"
        onClick={(e) => handleDefinitionClick(e, onDefinitionClick, isDefinedInDiff)}
      >
        <RemovalMarkers removedAbove={removedAbove} removedBelow={removedBelow} />
        {renderContent(row.content, tokens, moved || pairMoved ? undefined : row.intra, marks)}
      </span>
    </div>
  );
});

export interface SplitHalfProps extends LineCommentProps, RemovalMarkerProps {
  row: DiffRow | null;
  /** which gutter number this side shows */
  side: LineSide;
  /** see `DiffLineProps.wholeFileAdded` */
  wholeFileAdded?: boolean;
  tokens?: Tok[];
  onComment?: () => void;
  marks?: LineMarks;
  selected?: boolean;
  onSelectDown?: GutterSelectProps["onSelectDown"];
  onSelectEnter?: GutterSelectProps["onSelectEnter"];
  /** true when this row is part of a detected move (see lib/moveDetection.ts) */
  moved?: boolean;
  /** true when the line this row's word-level ranges were computed against is
   *  a moved line: the pair was positional, not a real edit, so no highlight */
  pairMoved?: boolean;
  changed?: boolean;
  /** see `DiffLineProps.warning` */
  warning?: LineFlag[];
  warningKind?: LineFlagKind;
  onDefinitionClick?: OnDefinitionClick;
  isDefinedInDiff?: IsDefinedInDiff;
}

/** One side of a side-by-side row; `row === null` renders an empty filler. */
function SplitHalf({
  row,
  side,
  wholeFileAdded = false,
  tokens,
  onComment,
  comments,
  expanded,
  onToggleComments,
  onMarkerHover,
  commentLabel,
  commentVisible,
  commentUnsaved,
  covered,
  marks,
  selected,
  onSelectDown,
  onSelectEnter,
  moved,
  pairMoved,
  changed,
  warning,
  warningKind,
  removedAbove,
  removedBelow,
  onDefinitionClick,
  isDefinedInDiff,
}: SplitHalfProps) {
  if (!row) {
    return (
      <div className="diff-half" data-type="none" style={{ background: "var(--bg-inset)" }}>
        <span className="diff-fixed">
          <span className="diff-gutter" />
          <span className="flex-none" style={{ width: COMMENT_COL_WIDTH }} />
          <span className="diff-marker" />
        </span>
        <span className="diff-code relative min-w-0 flex-1">
          <RemovalMarkers removedAbove={removedAbove} removedBelow={removedBelow} />
        </span>
      </div>
    );
  }
  const intraBg = row.type === "add" ? "var(--add-bg-strong)" : "var(--del-bg-strong)";
  const marker = markerFor(row.type, moved);
  const bodyType = bodyTypeFor(row.type, moved, wholeFileAdded);
  return (
    <div
      className="diff-half group/half"
      data-type={row.type}
      data-old-line={row.oldNumber}
      data-new-line={row.newNumber}
      data-moved={moved ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-changed={changed ? "true" : undefined}
      data-covered={covered ? "true" : undefined}
      style={{
        background: rowBackground(bodyType, moved, changed),
        ...(changed ? { ["--row-bg" as string]: bgFor(bodyType, moved) } : {}),
        ["--intra-bg" as string]: intraBg,
        boxShadow: selected ? "inset 0 0 0 9999px var(--accent-soft)" : undefined,
      }}
    >
      <span className="diff-fixed">
        <Gutter
          number={side === "old" ? row.oldNumber : row.newNumber}
          side={side}
          background={gutterBgFor(row.type, moved)}
          selected={selected}
          warning={warning}
          warningKind={warningKind}
          onSelectDown={onSelectDown}
          onSelectEnter={onSelectEnter}
        />
        <CommentColumn
          onComment={onComment}
          comments={comments}
          expanded={expanded}
          onToggleComments={onToggleComments}
          onMarkerHover={onMarkerHover}
          commentLabel={commentLabel}
          commentVisible={commentVisible}
          commentUnsaved={commentUnsaved}
        />
        <span className="diff-marker" data-moved={moved ? "true" : undefined} style={{ color: markerColor(row.type) }}>
          {marker}
        </span>
      </span>
      <span
        className="diff-code relative min-w-0 flex-1 pr-3"
        onClick={(e) => handleDefinitionClick(e, onDefinitionClick, isDefinedInDiff)}
      >
        <RemovalMarkers removedAbove={removedAbove} removedBelow={removedBelow} />
        {renderContent(row.content, tokens, moved || pairMoved ? undefined : row.intra, marks)}
      </span>
    </div>
  );
}

export interface SplitDiffLineProps {
  left: DiffRow | null;
  right: DiffRow | null;
  /** see `DiffLineProps.wholeFileAdded`; its lines are all on the right */
  wholeFileAdded?: boolean;
  leftTokens?: Tok[];
  rightTokens?: Tok[];
  onCommentLeft?: () => void;
  onCommentRight?: () => void;
  commentsLeft?: DisplayThread[];
  commentsRight?: DisplayThread[];
  expandedLeft?: boolean;
  expandedRight?: boolean;
  onToggleCommentsLeft?: () => void;
  onToggleCommentsRight?: () => void;
  onMarkerHoverLeft?: (hovering: boolean) => void;
  onMarkerHoverRight?: (hovering: boolean) => void;
  commentLabelLeft?: string;
  commentLabelRight?: string;
  commentVisibleLeft?: boolean;
  commentVisibleRight?: boolean;
  commentUnsavedLeft?: boolean;
  commentUnsavedRight?: boolean;
  /** inside an open multi-line comment's range, per half */
  coveredLeft?: boolean;
  coveredRight?: boolean;
  marksLeft?: LineMarks;
  marksRight?: LineMarks;
  selectedLeft?: boolean;
  selectedRight?: boolean;
  onSelectDown?: GutterSelectProps["onSelectDown"];
  onSelectEnter?: GutterSelectProps["onSelectEnter"];
  /**
   * Move status is per-line (see lib/moveDetection.ts's `HunkMoves`), so the
   * two halves take it independently: `left` is a del row (checked against
   * `movedOut`), `right` is an add row (checked against `movedIn`) — a mixed
   * hunk can have one side moved and not the other.
   */
  movedLeft?: boolean;
  movedRight?: boolean;
  /**
   * "Changed in rN", per side: '-' lines mark on the left, '+' and context
   * lines on the right (a context row is on both sides; it marks only once).
   */
  changedLeft?: boolean;
  changedRight?: boolean;
  /** "K lines removed in rN" markers; split view draws them on the left (old) half */
  removedAboveLeft?: string;
  removedBelowLeft?: string;
  /** see `DiffLineProps.warning`; warnings cite new-side lines, so the right half */
  warningRight?: LineFlag[];
  warningKindRight?: LineFlagKind;
  onDefinitionClick?: OnDefinitionClick;
  isDefinedInDiff?: IsDefinedInDiff;
}

export const SplitDiffLine = memo(function SplitDiffLine({
  left,
  right,
  wholeFileAdded,
  leftTokens,
  rightTokens,
  onCommentLeft,
  onCommentRight,
  commentsLeft,
  commentsRight,
  expandedLeft,
  expandedRight,
  onToggleCommentsLeft,
  onToggleCommentsRight,
  onMarkerHoverLeft,
  onMarkerHoverRight,
  commentLabelLeft,
  commentLabelRight,
  commentVisibleLeft,
  commentVisibleRight,
  commentUnsavedLeft,
  commentUnsavedRight,
  coveredLeft,
  coveredRight,
  marksLeft,
  marksRight,
  selectedLeft,
  selectedRight,
  onSelectDown,
  onSelectEnter,
  movedLeft,
  movedRight,
  changedLeft,
  changedRight,
  removedAboveLeft,
  removedBelowLeft,
  warningRight,
  warningKindRight,
  onDefinitionClick,
  isDefinedInDiff,
}: SplitDiffLineProps) {
  return (
    <div className="diff-split group flex">
      <SplitHalf
        row={left}
        side="old"
        tokens={leftTokens}
        onComment={onCommentLeft}
        comments={commentsLeft}
        expanded={expandedLeft}
        onToggleComments={onToggleCommentsLeft}
        onMarkerHover={onMarkerHoverLeft}
        commentLabel={commentLabelLeft}
        commentVisible={commentVisibleLeft}
        commentUnsaved={commentUnsavedLeft}
        covered={coveredLeft}
        marks={marksLeft}
        selected={selectedLeft}
        onSelectDown={onSelectDown}
        onSelectEnter={onSelectEnter}
        moved={movedLeft}
        pairMoved={movedRight}
        changed={changedLeft}
        removedAbove={removedAboveLeft}
        removedBelow={removedBelowLeft}
        onDefinitionClick={onDefinitionClick}
        isDefinedInDiff={isDefinedInDiff}
      />
      <div className="diff-split-divider" />
      <SplitHalf
        row={right}
        side="new"
        wholeFileAdded={wholeFileAdded}
        tokens={rightTokens}
        onComment={onCommentRight}
        comments={commentsRight}
        expanded={expandedRight}
        onToggleComments={onToggleCommentsRight}
        onMarkerHover={onMarkerHoverRight}
        commentLabel={commentLabelRight}
        commentVisible={commentVisibleRight}
        commentUnsaved={commentUnsavedRight}
        covered={coveredRight}
        marks={marksRight}
        selected={selectedRight}
        onSelectDown={onSelectDown}
        onSelectEnter={onSelectEnter}
        moved={movedRight}
        pairMoved={movedLeft}
        changed={changedRight}
        warning={warningRight}
        warningKind={warningKindRight}
        onDefinitionClick={onDefinitionClick}
        isDefinedInDiff={isDefinedInDiff}
      />
    </div>
  );
});
