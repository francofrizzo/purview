import { useCallback, useEffect, useRef, useState } from "react";
import type { ArchitectureDecision, ArchitectureDeviation } from "../../api/types";
import { UnitNumber } from "../Chips";
import { CopyPathButton } from "../DiffPane";
import { FloatingPanel } from "../FloatingPanel";
import { IconFile } from "../icons";
import { InlineMarkdown } from "../Markdown";
import { UiText } from "../UiText";

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** A doc as a file: its folder faint, its name plain. */
function DocName({ path }: { path: string }) {
  const name = baseName(path);
  const dir = path.slice(0, path.length - name.length);
  return (
    <span className="inline-flex items-center gap-1 font-mono">
      <IconFile width={11} height={11} />
      <span>
        {dir ? <span style={{ color: "var(--fg-faint)" }}>{dir}</span> : null}
        {name}
      </span>
    </span>
  );
}

/**
 * The docs read, as a count: the paths in a panel that stays while the
 * pointer is on it, a doc the PR changes opening in Files. A press opens it
 * too, for touch and the keyboard.
 */
export function SourcesButton({ sources, paths, onOpenFile }: { sources: string[]; paths: Set<string>; onOpenFile: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const leaving = useRef<number | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const stay = () => {
    if (leaving.current !== null) window.clearTimeout(leaving.current);
    leaving.current = null;
  };
  const leave = () => {
    stay();
    leaving.current = window.setTimeout(close, 160);
  };
  return (
    <span ref={anchorRef} className="inline-flex" onMouseLeave={leave}>
      <button
        type="button"
        className="inline-flex items-center gap-1 transition-colors hover:text-[var(--fg)]"
        style={{ color: open ? "var(--fg)" : "var(--fg-muted)" }}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="architecture-sources"
        onMouseEnter={() => {
          stay();
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
      >
        <IconFile width={11} height={11} />
        <UiText>{`${sources.length} ${sources.length === 1 ? "source" : "sources"}`}</UiText>
      </button>
      {open ? (
        <FloatingPanel anchorRef={anchorRef} onClose={close} label="Architecture sources" className="text-2xs">
          <ul className="flex max-w-[32rem] flex-col gap-1 p-2" data-testid="architecture-sources-panel" onMouseEnter={stay} onMouseLeave={leave}>
            {sources.map((src) => (
              <li key={src} className="min-w-0 truncate">
                {paths.has(src) ? (
                  <button
                    type="button"
                    className="transition-colors hover:text-[var(--fg)]"
                    style={{ color: "var(--fg-muted)" }}
                    data-testid="architecture-source"
                    data-tip="Open in Files: this PR changes it"
                    onClick={() => {
                      close();
                      onOpenFile(src);
                    }}
                  >
                    <DocName path={src} />
                  </button>
                ) : (
                  <span style={{ color: "var(--fg-muted)" }} data-testid="architecture-source" data-tip="Read at the PR's head; this PR does not change it">
                    <DocName path={src} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </FloatingPanel>
      ) : null}
    </span>
  );
}

/** Room for the situation on a line or two; the rule and the code share the rest. */
const COLS = "sm:grid-cols-[minmax(8rem,14rem)_minmax(0,1fr)_minmax(0,1fr)_1.25rem]";

/**
 * What the PR decides that the docs say nothing about, each with the line the
 * author could add to them; a decision a unit makes opens it.
 */
export function DecisionList({
  decisions,
  numbers,
  units,
  onOpenUnit,
}: {
  decisions: ArchitectureDecision[];
  numbers: Map<string, number>;
  units: Set<string>;
  onOpenUnit: (unitId: string) => void;
}) {
  return (
    <ul className="flex flex-col gap-1">
      {decisions.map((d, i) => {
        const unit = d.unit && units.has(d.unit) ? d.unit : undefined;
        const body = (
          <>
            <span className="text-[13px] font-medium leading-5" style={{ color: "var(--fg)" }}>
              <InlineMarkdown text={d.what} />
            </span>
            <span className="text-[13px] leading-5 sm:col-span-2 sm:px-2" style={{ color: "var(--fg-muted)" }}>
              <InlineMarkdown text={d.means} />
            </span>
            <span className="hidden justify-center sm:flex">{unit ? <UnitNumber number={numbers.get(unit) ?? 0} /> : null}</span>
          </>
        );
        const row = `grid grid-cols-1 gap-x-2 gap-y-0.5 rounded-md px-2 py-1 text-left ${COLS}`;
        return (
          <li key={i} data-testid="architecture-decision">
            {unit ? (
              <button
                type="button"
                className={`${row} -mx-2 w-[calc(100%+1rem)] transition-colors hover:bg-[var(--bg-hover)]`}
                onClick={() => onOpenUnit(unit)}
                data-tip="Open the unit that makes this decision"
              >
                {body}
              </button>
            ) : (
              <div className={`${row} -mx-2`}>{body}</div>
            )}
            {d.docLine ? (
              <div className={`grid grid-cols-1 gap-x-2 pb-1 ${COLS}`} data-testid="architecture-docline">
                <span className="hidden sm:block" />
                <div className="flex flex-col gap-0.5 border-l-2 pl-2 sm:col-span-2 sm:ml-2" style={{ borderColor: "var(--border)" }}>
                  <span className="text-xs leading-[18px]" style={{ color: "var(--fg-muted)" }}>
                    <InlineMarkdown text={`“${d.docLine.text}”`} />
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2 text-2xs" style={{ color: "var(--fg-faint)" }}>
                    <span className="font-mono">
                      {d.docLine.target}
                      {d.docLine.heading ? ` · ${d.docLine.heading}` : ""}
                    </span>
                    <span data-testid="architecture-docline-copy">
                      <CopyPathButton path={d.docLine.text} what="the line for the doc" label="Copy" />
                    </span>
                  </span>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A row a unit opened: scrolled to and marked for a moment. `focused` is set
 * to a fresh value each time it is opened.
 */
export function useFocusMark(focused: number | undefined) {
  const ref = useRef<HTMLLIElement>(null);
  const [marked, setMarked] = useState(false);
  useEffect(() => {
    if (focused === undefined) return;
    ref.current?.scrollIntoView({ block: "center" });
    setMarked(true);
    const t = window.setTimeout(() => setMarked(false), 1600);
    return () => window.clearTimeout(t);
  }, [focused]);
  return [ref, marked] as const;
}

/** A deviation's rule as the docs say it, with its source: a neutral cell, neither side of a diff. */
export function RuleCell({ deviation: d }: { deviation: ArchitectureDeviation }) {
  return (
    <span
      className="flex flex-col gap-0.5 rounded bg-[var(--bg-hover)] px-2 py-1.5 text-[13px] leading-5 group-hover/arch:bg-[color-mix(in_srgb,var(--bg-hover),var(--fg)_6%)]"
      style={{ color: "var(--fg)" }}
      data-testid="architecture-rule"
    >
      <UiText className="sr-only">Rule: </UiText>
      <span>
        <InlineMarkdown text={`“${d.rule.quote}”`} />
      </span>
      <span className="font-mono text-2xs" style={{ color: "var(--fg-faint)" }}>
        {d.rule.source}
        {d.rule.heading ? ` · ${d.rule.heading}` : ""}
      </span>
    </span>
  );
}

/** The PR's code that breaks the rule, on the well code sits in, with its place. */
export function CodeCell({ deviation: d }: { deviation: ArchitectureDeviation }) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5 rounded px-2 py-1.5" style={{ background: "var(--bg-inset)" }} data-testid="architecture-code">
      <UiText className="sr-only">This PR: </UiText>
      <code className="block whitespace-pre-wrap break-words font-mono text-xs leading-[18px]" style={{ color: "var(--fg)" }}>
        {d.code.excerpt}
      </code>
      <span className="truncate font-mono text-2xs" style={{ color: "var(--fg-faint)" }}>
        {`${d.code.file}:${d.code.line}`}
      </span>
    </span>
  );
}
