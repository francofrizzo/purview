import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api } from "../api/client";
import type { BlameCommit, PrDetail } from "../api/types";
import {
  annotationText,
  blameLinks,
  blameTarget,
  commitForLine,
  relativeAge,
  unavailableText,
} from "../lib/blame";
import { FloatingPanel } from "./FloatingPanel";
import { IconCheck, IconCopy, IconExternal } from "./icons";
import { UiText } from "./UiText";

interface Hovered {
  row: HTMLElement;
  path: string;
  side: "new" | "old";
  line: number;
}

interface Placement {
  top: number;
  left: number;
  height: number;
  maxWidth: number;
  /** "after": past the end of the code; "end": over the row's right end, fading in over the code */
  mode: "after" | "end";
  /** the row's own ground, which the "end" fade paints over the code */
  ground: string;
}

/** Room past the end of the code below which the annotation moves to the right edge. */
const MIN_AFTER = 180;
const GAP = 32;

const num = (v: string | undefined) => (v ? Number(v) : undefined);

/** The diff row under `target`, as a blame question; null off a code row. */
function rowAt(target: Element | null): Hovered | null {
  const row = target?.closest<HTMLElement>(".diff-half, .diff-line");
  if (!row) return null;
  const path = row.closest<HTMLElement>("[data-path]")?.dataset.path;
  const t = blameTarget(row.dataset.type, num(row.dataset.oldLine), num(row.dataset.newLine));
  return path && t ? { row, path, ...t } : null;
}

function groundFor(row: HTMLElement): string {
  const tint =
    row.dataset.type === "add"
      ? row.dataset.moved ? "--moved-add-bg" : "--add-bg"
      : row.dataset.type === "del"
        ? row.dataset.moved ? "--moved-del-bg" : "--del-bg"
        : null;
  const fade = (c: string) => `linear-gradient(to right, transparent, ${c} ${GAP}px)`;
  return tint ? `${fade(`var(${tint})`)}, ${fade("var(--bg)")}` : fade("var(--bg)");
}

/** Where the annotation goes for `row`: on the code's last visual line, after its text or over the row's end. */
function place(row: HTMLElement, scroller: HTMLElement): Placement | null {
  if (!row.isConnected) return null;
  const code = row.querySelector<HTMLElement>(".diff-code");
  if (!code) return null;
  const sr = scroller.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const cr = code.getBoundingClientRect();
  const lineHeight = parseFloat(getComputedStyle(row).lineHeight) || 20;
  let last: Text | null = null;
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = walker.currentNode as Text;
    if (t.data.trim()) last = t;
  }
  let end = cr.left;
  let top = rr.top;
  if (last) {
    const range = document.createRange();
    range.selectNodeContents(last);
    const rects = range.getClientRects();
    const r = rects[rects.length - 1];
    if (r) {
      end = r.right;
      top = rr.top + Math.max(0, Math.floor((r.top + r.height / 2 - rr.top) / lineHeight)) * lineHeight;
    }
  }
  if (top + lineHeight <= sr.top || top >= sr.bottom) return null;
  const right = Math.min(rr.right, sr.left + scroller.clientLeft + scroller.clientWidth);
  // Expanded context floats its own "hide" at the right end on hover.
  const reserve = row.closest(".group\\/ctx") ? 84 : 12;
  const ground = groundFor(row);
  const left = end + GAP;
  if (right - reserve - left >= MIN_AFTER) {
    return { top, left, height: lineHeight, maxWidth: right - reserve - left, mode: "after", ground };
  }
  const width = Math.min(440, Math.max(160, (right - cr.left) * 0.6));
  return { top, left: right - reserve - width, height: lineHeight, maxWidth: width, mode: "end", ground };
}

/**
 * Line history on hover: who last changed the diff line under the pointer,
 * at its end, from the local clone. One listener on the scroller and one
 * annotation drawn over the hovered row, so the memoized rows never re-render
 * and never change height. Hovering or clicking the annotation opens the
 * commit's card.
 */
export function LineBlame({ scrollRef, detail }: { scrollRef: RefObject<HTMLDivElement | null>; detail: PrDetail }) {
  const [hovered, setHovered] = useState<Hovered | null>(null);
  /** bumped on scroll, to place the annotation again */
  const [tick, setTick] = useState(0);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [card, setCard] = useState<"hover" | "pinned" | null>(null);
  const cardRef = useRef(card);
  cardRef.current = card;
  const annRef = useRef<HTMLButtonElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const pick = useCallback((target: Element | null) => {
    // An open card keeps its line; the annotation itself is not a row.
    if (cardRef.current) return;
    if (target && annRef.current?.contains(target)) return;
    const next = rowAt(target);
    setHovered((prev) =>
      prev && next && prev.row === next.row && prev.line === next.line && prev.side === next.side && prev.path === next.path
        ? prev
        : next,
    );
  }, []);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const onMove = (e: MouseEvent) => {
      pointer.current = { x: e.clientX, y: e.clientY };
      pick(e.target as Element);
    };
    const onLeave = (e: MouseEvent) => {
      if (e.relatedTarget instanceof Node && annRef.current?.contains(e.relatedTarget)) return;
      pointer.current = null;
      pick(null);
    };
    // Rows slide under a still pointer: ask again what is under it.
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const p = pointer.current;
        if (!p) return;
        pick(document.elementFromPoint(p.x, p.y));
        setTick((n) => n + 1);
      });
    };
    scroller.addEventListener("mousemove", onMove);
    scroller.addEventListener("mouseleave", onLeave);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("mousemove", onMove);
      scroller.removeEventListener("mouseleave", onLeave);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [scrollRef, pick]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    setPlacement(hovered && scroller ? place(hovered.row, scroller) : null);
  }, [hovered, tick, scrollRef]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // The card held its line while open; once it closes, follow the pointer again.
  useEffect(() => {
    const p = pointer.current;
    if (card === null && p) pick(document.elementFromPoint(p.x, p.y));
  }, [card, pick]);

  const query = useQuery({
    queryKey: ["blame", detail.key, detail.state.revision, hovered?.path, hovered?.side],
    queryFn: () => api.blame(detail.key, hovered!.path, hovered!.side),
    enabled: hovered !== null,
    staleTime: Infinity,
    retry: false,
  });

  if (!hovered || !placement || !query.data) return null;
  const commit = commitForLine(query.data, hovered.line);
  const unavailable = unavailableText(query.data);
  if (!commit && !unavailable) return null;

  const later = (fn: () => void, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, ms);
  };
  const close = () => {
    window.clearTimeout(timer.current);
    setCard(null);
  };
  const style: CSSProperties = {
    top: placement.top,
    left: placement.left,
    height: placement.height,
    lineHeight: `${placement.height}px`,
    maxWidth: placement.maxWidth,
    ...(placement.mode === "end" ? { width: placement.maxWidth, paddingLeft: GAP + 4, background: placement.ground } : {}),
  };

  return (
    <>
      {createPortal(
        <button
          ref={annRef}
          type="button"
          className="line-blame fixed z-20 truncate text-left"
          data-testid="line-blame"
          data-mode={placement.mode}
          data-unavailable={commit ? undefined : "true"}
          style={style}
          aria-label={commit ? `Line history: ${annotationText(commit)}` : `Line history: ${unavailable}`}
          aria-expanded={commit ? card !== null : undefined}
          data-tip={
            commit
              ? undefined
              : query.data.available === false && query.data.reason === "commit_missing"
                ? "Your local clone does not have this commit yet; fetch it to see line history"
                : "Line history reads this repo's Local checkout; set one in the repo's settings"
          }
          onMouseEnter={() => {
            if (commit) later(() => setCard((c) => c ?? "hover"), 150);
          }}
          onMouseLeave={(e) => {
            later(() => setCard((c) => (c === "hover" ? null : c)), 250);
            if (!(e.relatedTarget instanceof Node && scrollRef.current?.contains(e.relatedTarget)) && !cardRef.current) {
              setHovered(null);
            }
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
          onClick={(e) => {
            e.stopPropagation();
            if (!commit) return;
            window.clearTimeout(timer.current);
            setCard((c) => (c === "pinned" ? null : "pinned"));
          }}
        >
          {commit ? annotationText(commit) : <UiText>{unavailable!}</UiText>}
        </button>,
        document.body,
      )}
      {card && commit ? (
        <FloatingPanel anchorRef={annRef} onClose={close} label="Line history" className="w-80 p-3 text-xs">
          <div
            data-testid="line-blame-card"
            onMouseEnter={() => window.clearTimeout(timer.current)}
            onMouseLeave={() => later(() => setCard((c) => (c === "hover" ? null : c)), 250)}
          >
            <BlameCard commit={commit} detail={detail} />
          </div>
        </FloatingPanel>
      ) : null}
    </>
  );
}

function BlameCard({ commit, detail }: { commit: BlameCommit; detail: PrDetail }) {
  const links = blameLinks(detail.meta, commit);
  const when = new Date(commit.time * 1000);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate font-medium" style={{ color: "var(--fg)" }}>
          {commit.author}
        </span>
        {commit.inPr ? (
          <span className="chip flex-none" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
            <UiText>this PR</UiText>
          </span>
        ) : null}
      </div>
      <div style={{ color: "var(--fg-muted)" }} data-tip={when.toISOString()}>
        {when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} · {relativeAge(commit.time)}
      </div>
      <p className="break-words" style={{ color: "var(--fg)" }}>
        {commit.summary}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1" style={{ color: "var(--fg-muted)" }}>
        <CopySha sha={commit.sha} />
        <a className="inline-flex items-center gap-1 hover:underline" href={links.commit} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
          <UiText>commit</UiText>
          <IconExternal width={11} height={11} />
        </a>
        {links.pr ? (
          <a
            className="inline-flex items-center gap-1 hover:underline"
            href={links.pr.url}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--accent)" }}
            data-tip={commit.inPr ? "This commit in the PR" : "The PR its subject names"}
          >
            {links.pr.label}
            <IconExternal width={11} height={11} />
          </a>
        ) : null}
      </div>
    </div>
  );
}

function CopySha({ sha }: { sha: string }) {
  const [copied, setCopied] = useState(false);
  const t = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(t.current), []);
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 font-mono hover:!text-[var(--fg)]"
      data-testid="line-blame-sha"
      data-tip={copied ? "Copied" : "Copy the full sha"}
      onClick={() =>
        void navigator.clipboard?.writeText(sha).then(
          () => {
            setCopied(true);
            window.clearTimeout(t.current);
            t.current = window.setTimeout(() => setCopied(false), 1200);
          },
          () => {},
        )
      }
    >
      {sha.slice(0, 8)}
      {copied ? <IconCheck width={11} height={11} /> : <IconCopy width={11} height={11} />}
    </button>
  );
}
