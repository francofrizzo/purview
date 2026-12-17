import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileEntry, HeartSegment, Hunk, PrDetail, ReviewUnit } from "../api/types";
import { isGeneratedUnit } from "../api/types";
import { orderUnitHunks, shownFindings, skippedIds } from "../lib/diffModel";
import { citingFindings } from "../lib/codeLinks";
import { changelogView } from "../lib/changelog";
import { changeMix, fileChangeKind, formatShare } from "../lib/changeMix";
import { useExperiment } from "../lib/experiments";
import { useSettings, type UnitDetail } from "../lib/settings";
import { noteFor } from "../lib/shape";
import { filesOf, heartOf, heartSegments, hunkIdsOf } from "../lib/units";
import { CHANGE_LOOK, ChangeBar, FileKindIcon } from "./ChangeMix";
import { AttentionIcon, FileStatusBadge } from "./Chips";
import { FindingList } from "./Findings";
import { InlineMarkdown } from "./Markdown";
import { OverflowMenu } from "./OverflowMenu";
import { UnitChangelog } from "./UnitChangelog";
import { UnitDiagram } from "./UnitDiagram";
import { IconCheck, IconClose, IconEdit, IconEyeOff, IconFile, IconHeart, IconHistory, IconQuote, IconWarning } from "./icons";
import { UiText } from "./UiText";

const ATTENTION_WORD: Record<ReviewUnit["attention"], string> = {
  "must-read": "must read",
  skim: "skim",
  skip: "skip",
};

const added = (h: Hunk) => h.addedLines?.length ?? (h.lines ?? []).filter((l) => l.startsWith("+")).length;
const removed = (h: Hunk) => h.removedLines?.length ?? (h.lines ?? []).filter((l) => l.startsWith("-")).length;

export interface UnitFile {
  path: string;
  status?: FileEntry["status"];
  /** absent on a file with no hunks (`bare`): there is nothing to jump to */
  firstHunkId?: string;
  /** a file with no hunks, held through the unit's `files` */
  bare?: { oldPath?: string; binary?: boolean };
  /** the hunks to read: skippable ones count toward nothing */
  hunks: number;
  viewed: number;
  added: number;
  removed: number;
  generated: boolean;
}

/**
 * The unit's files, in the order the pane reads them (see orderUnitHunks),
 * each with its share of the unit's hunks, then its files with no hunks.
 */
export function unitFiles(detail: PrDetail, unit: ReviewUnit): UnitFile[] {
  const skip = skippedIds(unit);
  const byFile = new Map<string, { file: FileEntry; hunks: Hunk[] }>();
  for (const { hunk, file } of orderUnitHunks(detail.files.files, hunkIdsOf(unit), heartOf(unit), unit.fileOrder)) {
    const entry = byFile.get(file.path) ?? { file, hunks: [] };
    entry.hunks.push(hunk);
    byFile.set(file.path, entry);
  }
  return [...byFile.values()].map(({ file, hunks: hs }): UnitFile => {
    const toRead = hs.filter((h) => !skip.has(h.id));
    return {
      path: file.path,
      status: file.status,
      firstHunkId: hs[0].id,
      hunks: toRead.length,
      viewed: toRead.filter((h) => detail.state.hunks[h.id]?.viewed).length,
      added: hs.reduce((n, h) => n + added(h), 0),
      removed: hs.reduce((n, h) => n + removed(h), 0),
      generated: Boolean(file.generated),
    };
  }).concat(bareFiles(detail.files.files, filesOf(unit)));
}

/** Files with no hunks as file-list rows: no hunks, no lines, nothing to jump to. */
export function bareFiles(files: FileEntry[], paths: Iterable<string>): UnitFile[] {
  const want = new Set(paths);
  return files
    .filter((f) => want.has(f.path) && f.hunks.length === 0)
    .map((f) => ({
      path: f.path,
      status: f.status,
      bare: { oldPath: f.oldPath, binary: f.binary },
      hunks: 0,
      viewed: 0,
      added: 0,
      removed: 0,
      generated: Boolean(f.generated),
    }));
}

/** What a file with no hunks changed, for its tooltip. */
export function bareChange(f: UnitFile): string {
  if (f.bare?.binary) return "Binary file: no lines to show";
  if (f.status === "renamed" && f.bare?.oldPath) return `Renamed from ${f.bare.oldPath}, no line changes`;
  return "No line changes";
}

/** "+34 −3", each side in its diff colour; nothing for a zero. */
export function LineDelta({ added: a, removed: r }: { added: number; removed: number }) {
  return (
    <span className="flex-none font-mono text-2xs tabular-nums">
      {a ? <span style={{ color: "var(--ok)" }}>+{a}</span> : null}
      {a && r ? " " : null}
      {r ? <span style={{ color: "var(--risk)" }}>−{r}</span> : null}
    </span>
  );
}

/** The unit's files, each a jump to its first hunk, with its note and size. */
export function UnitFileList({
  detail,
  unit,
  onJump,
}: {
  detail: PrDetail;
  unit: ReviewUnit;
  onJump: (hunkId: string) => void;
}) {
  return <FileRows detail={detail} files={unitFiles(detail, unit)} onJump={onJump} testId="unit-files" />;
}

/**
 * File rows: a file with hunks is a jump to its first one; a file with none
 * (a pure rename, a binary) is a plain row saying what changed.
 */
export function FileRows({
  detail,
  files,
  onJump,
  testId,
}: {
  detail: PrDetail;
  files: UnitFile[];
  onJump?: (hunkId: string) => void;
  testId: string;
}) {
  return (
    <ul className="-ml-1.5 -mr-1.5 flex flex-col" data-testid={testId}>
      {files.map((f) => {
        const slash = f.path.lastIndexOf("/");
        const name = f.path.slice(slash + 1);
        const dir = slash > 0 ? f.path.slice(0, slash) : "";
        const read = f.hunks > 0 && f.viewed === f.hunks;
        const note = noteFor(detail.state.fileNotes, f.path);
        const tip = [f.path, f.bare ? bareChange(f) : null, note].filter(Boolean).join(" — ");
        const firstHunkId = f.firstHunkId;
        return (
          <li key={f.path}>
            <button
              type="button"
              disabled={!firstHunkId || !onJump}
              onClick={() => firstHunkId && onJump?.(firstHunkId)}
              data-tip={tip}
              data-bare={f.bare ? "true" : undefined}
              className="flex w-full items-baseline gap-2 rounded px-1.5 py-0.5 text-left transition-colors enabled:hover:bg-[var(--bg-hover)]"
            >
              <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                <FileStatusBadge status={f.status} />
                <FileKindIcon kind={f.generated ? "generated" : fileChangeKind({ path: f.path })} size={11} />
                {/* The name gives way last: the folder truncates first, then the
                    name, so neither runs into the counts. */}
                <span
                  className="min-w-0 shrink truncate font-mono text-[11.5px]"
                  style={{ color: f.status === "added" ? "var(--ok)" : read ? "var(--fg-muted)" : "var(--fg)" }}
                >
                  {name}
                </span>
                <span className="min-w-0 shrink-[1000] truncate font-mono text-2xs" style={{ color: "var(--fg-faint)" }}>
                  {dir}
                </span>
              </span>
              {f.bare ? (
                <span className="flex-none text-2xs" style={{ color: "var(--fg-faint)" }}>
                  <UiText>{f.bare.binary ? "binary" : "no line changes"}</UiText>
                </span>
              ) : (
                <LineDelta added={f.added} removed={f.removed} />
              )}
              {read ? (
                <IconCheck width={11} height={11} style={{ color: "var(--ok)" }} className="flex-none self-center" />
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The guide's text for the open unit, under its row in the sidebar.
 *
 * One container only: the row's tint says this belongs to that unit, and
 * nothing in here draws a box or a rule of its own. Everything aligns to the
 * title's text column. The prose leads (what the unit does, why it matters);
 * under it, one line of counts (the heart, the files and their mix, the
 * findings, the skippable hunks) with the unit's two actions at its end. A
 * count opens its list under the line, one at a time. The unit's history is
 * a line of its own below.
 */
/** Units whose findings the reader folded (finding kinds on), by PR and unit; in memory only. */
const collapsedFindings = new Set<string>();

export function UnitBrief({
  detail,
  unit,
  onJumpHunk,
  onCite,
  onMove,
  onEdit,
  changelog,
  extra,
  highlight,
}: {
  detail: PrDetail;
  unit: ReviewUnit;
  /** `line`: a heart segment's first line, to land on it rather than the hunk's top */
  onJumpHunk: (hunkId: string, line?: number) => void;
  /** add this unit to the chat's next message */
  onCite?: () => void;
  /** a correction of the analysis: the unit belongs in another group */
  onMove?: (attention: ReviewUnit["attention"]) => void;
  /** the reader rewrites the unit's title and summary, as `set-unit` would */
  onEdit?: (patch: Pick<ReviewUnit, "title" | "summary">) => void;
  changelog?: { activeRevisions: readonly number[]; onSelectRevision: (r: number) => void };
  /** under the summary: the generated file list */
  extra?: ReactNode;
  /** the revision highlight in the diff, while one is on: the history count shows it and clears it */
  highlight?: { label: string; tip: string; error: boolean; onClear: () => void };
}) {
  const { settings, update } = useSettings();
  const generated = isGeneratedUnit(unit);
  const skipped = skippedIds(unit).size;
  const heart = heartOf(unit).length ? heartSegments(unit) : [];
  const files = generated ? [] : unitFiles(detail, unit);
  const mix = generated ? null : changeMix(detail.files.files, new Set(hunkIdsOf(unit)));
  // Other units' warnings that cite this unit's lines show here too.
  const cited = useMemo(() => (generated ? [] : citingFindings(detail, unit)), [generated, detail, unit]);
  const warnings = shownFindings(unit.findings).length + cited.length;
  // With finding kinds on, the unit's architecture deviations (written once,
  // in the Overview) count and show among its findings.
  const kinds = useExperiment("findingKinds");
  const architectureOn = useExperiment("architecture");
  const deviations =
    kinds && architectureOn
      ? (detail.state.architecture?.deviations ?? [])
          .map((deviation, index) => ({ index, deviation }))
          .filter(({ deviation }) => deviation.code.unit === unit.id)
      : [];
  const flagged = warnings + deviations.length;
  // Entries are written by refreshes (r2 on): each says what that revision changed here.
  const revisions = changelogView(unit.changelog);
  const revisionCount = revisions ? 1 + revisions.earlier.length : 0;
  const currentRevision = detail.state.currentRevision ?? detail.state.revision;
  const available: Record<UnitDetail, boolean> = {
    heart: heart.length > 0,
    files: files.length > 0,
    findings: flagged > 0,
  };
  const open = settings.unitDetail && available[settings.unitDetail] ? settings.unitDetail : null;
  const toggle = (d: UnitDetail) => update({ unitDetail: open === d ? null : d });
  // With finding kinds on, a unit's findings are open until its chip folds
  // them, beside whichever other detail is open; the fold is remembered per
  // unit for this session only.
  const collapseKey = `${detail.meta.owner}/${detail.meta.repo}#${detail.meta.number}:${unit.id}`;
  const [, rerender] = useState(0);
  const findingsOpen = kinds ? available.findings && !collapsedFindings.has(collapseKey) : open === "findings";
  const toggleFindings = () => {
    if (!kinds) return toggle("findings");
    if (collapsedFindings.has(collapseKey)) collapsedFindings.delete(collapseKey);
    else collapsedFindings.add(collapseKey);
    rerender((n) => n + 1);
  };
  // Highlighting a revision (here, or from a hunk's "changed since viewed")
  // opens the list that says which ones are on and takes them off.
  const highlighting = (changelog?.activeRevisions.length ?? 0) > 0;
  const [historyOpen, setHistoryOpen] = useState(highlighting);
  const [editing, setEditing] = useState(false);
  // Another unit opened under the same brief: its edit is not this one's.
  useEffect(() => setEditing(false), [unit.id]);
  const editable = !generated && Boolean(onEdit);
  useEffect(() => {
    if (highlighting) setHistoryOpen(true);
  }, [highlighting]);

  return (
    <div className="flex flex-col gap-3 pb-3 pl-[34px] pr-4 text-xs leading-5" data-testid="unit-brief">
      <div className="flex flex-col gap-2">
        {editing && editable && onEdit ? (
          <UnitEditor
            unit={unit}
            onCancel={() => setEditing(false)}
            onSave={(patch) => {
              setEditing(false);
              onEdit(patch);
            }}
          />
        ) : unit.summary ? (
          <p className="text-[13px] leading-[20px]" style={{ color: "var(--fg)" }}>
            <InlineMarkdown text={unit.summary} />
          </p>
        ) : null}
        {extra}
        {/* The group it sits under already names the attention: only the why. */}
        {unit.attentionWhy ? (
          <p data-testid="unit-why" style={{ color: "var(--fg-muted)" }}>
            <InlineMarkdown text={unit.attentionWhy} />
          </p>
        ) : null}
        {/* After the prose it illustrates, before the counts. */}
        <UnitDiagram diagram={unit.diagram} />
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="-ml-1 flex flex-wrap items-center gap-x-1 gap-y-0.5 tabular-nums" data-testid="unit-counts">
          {available.heart ? (
            <Count
              open={open === "heart"}
              onClick={() => toggle("heart")}
              testId="unit-heart-toggle"
              tip="Where the logic lives: the places the diff marks with a heart"
            >
              <IconHeart width={12} height={12} className="flex-none" style={{ color: "var(--heart)" }} />
              {heart.length}
            </Count>
          ) : null}
          {available.files ? (
            <Count
              open={open === "files"}
              onClick={() => toggle("files")}
              testId="unit-files-toggle"
              tip={[
                `${files.length} ${files.length === 1 ? "file" : "files"}`,
                ...(mix?.rows ?? []).map((r) => `${formatShare(r.percent)} ${CHANGE_LOOK[r.kind].label}`),
              ].join(" · ")}
            >
              <IconFile width={12} height={12} className="flex-none" />
              {files.length}
              {mix && mix.rows.length > 1 ? <ChangeBar mix={mix} className="h-1 w-8" /> : null}
            </Count>
          ) : null}
          {available.findings ? (
            <Count
              open={findingsOpen}
              onClick={toggleFindings}
              testId="findings-toggle"
              tip={[
                warnings ? `${warnings} warning${warnings === 1 ? "" : "s"}` : "",
                deviations.length ? `${deviations.length} architecture deviation${deviations.length === 1 ? "" : "s"}` : "",
              ].filter(Boolean).join(", ")}
            >
              <IconWarning width={12} height={12} className="flex-none" style={{ color: "var(--warn)" }} />
              {flagged}
            </Count>
          ) : null}
          {skipped > 0 ? (
            <Count
              open={settings.foldSkippableHunks}
              onClick={() => update({ foldSkippableHunks: !settings.foldSkippableHunks })}
              testId="unit-skipped-count"
              tipKey="Z"
              tip={
                settings.foldSkippableHunks
                  ? `${skipped} skippable, folded shut; click or Z shows them muted`
                  : `${skipped} skippable: shown muted, they count toward nothing. Click or Z folds them shut`
              }
            >
              <IconEyeOff width={12} height={12} className="flex-none" />
              {skipped}
            </Count>
          ) : null}
        </div>
        {open === "heart" ? <UnitHeart segments={heart} files={detail.files.files} onJump={onJumpHunk} /> : null}
        {open === "files" ? (
          <div className="flex flex-col gap-1">
            {mix && mix.rows.length > 1 ? (
              <p className="text-2xs tabular-nums" style={{ color: "var(--fg-muted)" }} data-testid="unit-mix">
                <UiText>{mix.rows.map((r) => `${formatShare(r.percent)} ${CHANGE_LOOK[r.kind].short}`).join(" · ")}</UiText>
              </p>
            ) : null}
            <UnitFileList detail={detail} unit={unit} onJump={onJumpHunk} />
          </div>
        ) : null}
        {findingsOpen ? <FindingList findings={unit.findings ?? []} unit={unit} cited={cited} deviations={deviations} body={kinds} /> : null}
      </div>

      {/* The last row: the unit's history on the left, the unit's two
          actions always at the bottom right. History is one control: it
          opens what each revision changed here below it, each a toggle for
          the diff's highlight; while a highlight is on, it names it, with its
          way out. */}
      {revisionCount || highlight || (!generated && (onCite || onMove || onEdit)) ? (
        // A little closer than the brief's sections: it reads with the counts.
        <div className="-mt-1 flex items-center gap-1">
          {revisionCount || highlight ? (
          <span
            className="-ml-1 inline-flex items-center rounded tabular-nums"
            style={highlight ? { background: "var(--bg-hover)" } : undefined}
            data-testid={highlight ? "highlight-summary" : undefined}
          >
            <Count
              open={historyOpen}
              onClick={() => (revisionCount ? setHistoryOpen((v) => !v) : undefined)}
              testId="changelog-toggle"
              tip={
                highlight?.tip ??
                `What changed here, in ${revisionCount} revision${revisionCount === 1 ? "" : "s"}${
                  revisions && revisions.latest.revision === currentRevision ? `; updated in r${currentRevision}` : ""
                }`
              }
            >
              {highlight ? (
                <span
                  aria-hidden
                  className="h-2.5 w-[3px] flex-none rounded-full"
                  style={{ background: "var(--changed-in-bar)" }}
                />
              ) : null}
              <IconHistory
                width={12}
                height={12}
                className="flex-none"
                style={
                  !highlight && revisions && revisions.latest.revision === currentRevision
                    ? { color: "var(--accent)" }
                    : undefined
                }
              />
              {highlight ? (
                <span style={highlight.error ? { color: "var(--risk)" } : undefined}><UiText>{highlight.label}</UiText></span>
              ) : (
                <UiText>{`${revisionCount} ${revisionCount === 1 ? "revision" : "revisions"}`}</UiText>
              )}
            </Count>
            {highlight ? (
              <button
                type="button"
                data-testid="highlight-clear"
                className="rounded py-1 pl-0.5 pr-1.5 hover:!text-[var(--fg)]"
                style={{ color: "var(--fg-muted)" }}
                data-tip="Clear the highlight"
                data-tip-key="esc"
                aria-label="Clear the highlight"
                onClick={highlight.onClear}
              >
                <IconClose width={10} height={10} />
              </button>
            ) : null}
          </span>
          ) : null}
          {!generated && (onCite || onMove || onEdit) ? (
            <span className="ml-auto flex items-center">
              {editable ? (
                <button
                  type="button"
                  className="rounded p-1 hover:bg-[var(--bg-hover)] hover:!text-[var(--fg)]"
                  style={editing ? { color: "var(--fg)", background: "var(--bg-hover)" } : { color: "var(--fg-faint)" }}
                  aria-pressed={editing}
                  onClick={() => setEditing((v) => !v)}
                  data-tip="Edit the title and description"
                  aria-label="Edit the title and description"
                  data-testid={`edit-unit-${unit.id}`}
                >
                  <IconEdit width={12} height={12} />
                </button>
              ) : null}
              {onCite ? (
                <button
                  type="button"
                  className="rounded p-1 hover:bg-[var(--bg-hover)] hover:!text-[var(--fg)]"
                  style={{ color: "var(--fg-faint)" }}
                  onClick={onCite}
                  data-tip="Cite this unit in the chat"
                  aria-label="Cite this unit in the chat"
                  data-testid={`cite-unit-${unit.id}`}
                >
                  <IconQuote width={12} height={12} />
                </button>
              ) : null}
              {/* Moving is a correction the analysis learns from: rare, so a menu. */}
              {onMove ? (
                <OverflowMenu
                  fixed
                  testId="move-unit"
                  label="Move to another group"
                  buttonClassName="rounded p-1 hover:bg-[var(--bg-hover)] hover:!text-[var(--fg)]"
                  buttonStyle={{ color: "var(--fg-faint)" }}
                  items={(["must-read", "skim", "skip"] as const)
                    .filter((a) => a !== unit.attention)
                    .map((a) => ({
                      label: `Move to ${ATTENTION_WORD[a]}`,
                      icon: <AttentionIcon attention={a} />,
                      hint: "Corrections are logged for the analysis to learn from",
                      testId: `move-unit-${a}`,
                      onClick: () => onMove(a),
                    }))}
                />
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
      {historyOpen && revisionCount ? (
        <UnitChangelog
          listOnly
          className="-mt-2"
          changelog={unit.changelog}
          activeRevisions={changelog?.activeRevisions}
          onSelectRevision={changelog?.onSelectRevision}
        />
      ) : null}
    </div>
  );
}

/**
 * The unit's title and summary, rewritten in place. Saving sends both through
 * the same route as `reviewer-state set-unit`; the summary is markdown and
 * renders as before once saved. Enter in the title or ⌘↵ anywhere saves, Esc
 * cancels.
 */
function UnitEditor({
  unit,
  onSave,
  onCancel,
}: {
  unit: ReviewUnit;
  onSave: (patch: Pick<ReviewUnit, "title" | "summary">) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(unit.title);
  const [summary, setSummary] = useState(unit.summary ?? "");
  const titleRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const canSave = title.trim().length > 0;
  const changed = title.trim() !== unit.title || summary.trim() !== (unit.summary ?? "").trim();
  const save = () => {
    if (!canSave) return;
    if (!changed) return onCancel();
    onSave({ title: title.trim(), summary: summary.trim() });
  };
  return (
    <div
      className="flex flex-col rounded-md"
      style={{ background: "var(--bg-raised)", border: "1px solid var(--border)" }}
      data-testid="unit-editor"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          e.preventDefault();
          onCancel();
        } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey || e.target === titleRef.current)) {
          e.preventDefault();
          save();
        }
      }}
    >
      {/* A title wraps like the sidebar row's; Enter saves rather than breaking the line. */}
      <textarea
        ref={titleRef}
        rows={2}
        aria-label="Unit title"
        placeholder="Title"
        data-testid="unit-editor-title"
        className="block w-full resize-none bg-transparent px-2.5 pb-1 pt-2 text-[13px] font-semibold leading-[18px] outline-none"
        style={{ color: "var(--fg)", borderBottom: "1px solid var(--border)" }}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <textarea
        rows={5}
        aria-label="Unit description"
        placeholder="What the unit does (markdown)"
        data-testid="unit-editor-summary"
        className="block w-full resize-y bg-transparent px-2.5 py-1.5 text-[13px] leading-[20px] outline-none"
        style={{ color: "var(--fg)" }}
        value={summary}
        onChange={(e) => setSummary(e.target.value)}
      />
      <div className="flex items-center gap-1.5 px-2.5 pb-2">
        <span className="text-2xs" style={{ color: "var(--fg-faint)" }}>
          <UiText>⌘↵ saves · esc cancels</UiText>
        </span>
        <button type="button" className="btn ml-auto" onClick={onCancel} data-testid="unit-editor-cancel">
          <UiText>cancel</UiText>
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canSave}
          onClick={save}
          data-tip="Save the title and description"
          data-tip-key="⌘↵"
          data-testid="unit-editor-save"
        >
          <UiText>save</UiText>
        </button>
      </div>
    </div>
  );
}

/** One count on the open unit's line: an icon and a number, a pill while its list is open. */
function Count({
  open,
  onClick,
  testId,
  tip,
  tipKey,
  children,
}: {
  open: boolean;
  onClick: () => void;
  testId: string;
  tip?: string;
  tipKey?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      data-testid={testId}
      data-tip={tip}
      data-tip-key={tipKey}
      onClick={onClick}
      className="inline-flex items-center gap-1 rounded px-1 transition-colors hover:!text-[var(--fg)]"
      style={open ? { background: "var(--bg-hover)", color: "var(--fg)" } : { color: "var(--fg-muted)" }}
    >
      {children}
    </button>
  );
}

/**
 * The unit's heart: where its logic lives, as places to jump to. Each place's
 * why is on its tooltip and, in full, right above those lines in the diff;
 * written out here too it only restated the summary file by file.
 */
export function UnitHeart({
  segments,
  files,
  onJump,
}: {
  segments: (HeartSegment & { id: string })[];
  files: FileEntry[];
  onJump: (hunkId: string, line?: number) => void;
}) {
  const pathOf = (hunkId: string) => files.find((f) => f.hunks.some((h) => h.id === hunkId))?.path;
  return (
    <div className="-ml-1 flex flex-wrap gap-x-1" data-testid="unit-heart">
      {segments.map((h, i) => {
        const path = pathOf(h.id);
        // A range when the heart is part of a hunk; a whole hunk is its file.
        const lines = h.lines ? `${h.lines[0]}–${h.lines[1]}` : "";
        return (
          <button
            key={`${h.id}:${i}`}
            type="button"
            data-testid={`heart-jump-${h.id}`}
            data-segment={i}
            className="rounded px-1 font-mono text-2xs transition-colors hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--accent)" }}
            onClick={() => onJump(h.id, h.lines?.[0])}
            data-tip={h.why.replace(/`/g, "")}
          >
            {path ? baseName(path) : <UiText>hunk</UiText>}
            {lines ? <span style={{ opacity: 0.75 }}> {lines}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * What comes after the open unit, drawn in the room the diff leaves past its
 * last hunk: mark it and move on, the next unit still to read, or the review.
 * The one next step, where the reader's eye is when the unit runs out.
 */
export function UnitEnd({
  number,
  progress,
  next,
  unitCount,
  draftCount,
  onMarkViewed,
  onOpenNext,
  onFinish,
}: {
  number?: number;
  progress: { viewed: number; total: number };
  /** the next unit with hunks still to read, if any */
  next: { number?: number; title: string } | null;
  unitCount: number;
  /** drafts that go out with the review */
  draftCount: number;
  onMarkViewed: () => void;
  onOpenNext: () => void;
  onFinish: () => void;
}) {
  const left = progress.total - progress.viewed;
  // The state is a sentence, the next step a plain verb on its own button.
  const [status, action, hint] =
    left > 0
      ? [
          `${left} ${left === 1 ? "hunk" : "hunks"} not marked viewed.`,
          <button type="button" className="btn" onClick={onMarkViewed} data-tip-key="V" data-testid="unit-end-mark">
            <UiText>Mark viewed and go on</UiText>
          </button>,
          null,
        ]
      : next
        ? [
            "Unit read.",
            <button type="button" className="btn" onClick={onOpenNext} data-tip-key="J" data-testid="unit-end-next">
              <UiText>{`Next: ${next.number !== undefined ? `${next.number} · ` : ""}`}</UiText>
              <span className="max-w-[28rem] truncate">
                <InlineMarkdown text={next.title} />
              </span>
            </button>,
            null,
          ]
        : [
            unitCount === 1 ? "The unit is read." : `All ${unitCount} units read.`,
            <button type="button" className="btn btn-primary" onClick={onFinish} data-testid="unit-end-finish">
              <UiText>Finish review</UiText>
            </button>,
            draftCount > 0
              ? `${draftCount} ${draftCount === 1 ? "draft" : "drafts"} and your verdict go out from there.`
              : null,
          ];
  return (
    <div className="flex flex-col items-start gap-2 px-6 pb-10 pt-10 text-xs" data-testid="unit-end">
      <p style={{ color: "var(--fg-faint)" }}><UiText>{number !== undefined ? `End of unit ${number}` : "End of this unit"}</UiText></p>
      <p className="text-sm" style={{ color: "var(--fg)" }} data-testid="unit-end-status">
        <UiText>{status}</UiText>
      </p>
      <div className="flex items-center gap-2">
        {action}
        <kbd style={{ color: "var(--fg-faint)" }}><UiText>{left > 0 ? "V" : next ? "J" : "r"}</UiText></kbd>
      </div>
      {hint ? <p style={{ color: "var(--fg-faint)" }}><UiText>{hint}</UiText></p> : null}
    </div>
  );
}
