import { useState, type ReactNode } from "react";
import type {
  AnalysisImportReport,
  ArchivedCleanupResult,
  MigrationReport,
  ShareAnalysisResult,
  SyncResult,
} from "../api/types";
import { IconChevron, IconClose, IconSpinner } from "./icons";
import { Modal } from "./Modal";
import { NOTICE_FADE_MS, Notice } from "./Notices";
import { revisionFileChanges, revisionNoticeText } from "../lib/revisionNotice";
import { UiText } from "./UiText";

/**
 * A question a menu item asks before it acts (replace the analysis, post a
 * public comment): a small dialog over the page, Cancel or the action.
 */
function ConfirmDialog({
  title,
  action,
  busyAction,
  busy,
  error,
  testId,
  onConfirm,
  onCancel,
  danger = false,
  alternative,
  actionDisabled = false,
  actionHint,
  children,
}: {
  title: string;
  action: string;
  busyAction: string;
  busy: boolean;
  /** the last attempt's refusal; the dialog stays open for another try */
  error?: string | null;
  testId: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** the action destroys something: drawn in the risk color, not as the primary */
  danger?: boolean;
  /** a gentler way out, offered between Cancel and the action */
  alternative?: { label: string; testId: string; disabled?: boolean; hint?: string; onClick: () => void };
  /** nothing to act on yet (or here): the action stays, greyed, with `actionHint` saying why */
  actionDisabled?: boolean;
  actionHint?: string;
  children: ReactNode;
}) {
  return (
    <Modal title={title} maxWidth={480} onClose={() => (busy ? undefined : onCancel())} testId={`${testId}-dialog`}>
      <div className="text-xs leading-5" style={{ color: "var(--fg-muted)" }}>
        {children}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs" style={{ color: "var(--risk)" }}>
          {error}
        </p>
      ) : null}
      <div className="mt-4 flex items-center justify-end gap-2">
        <button type="button" className="btn" disabled={busy} onClick={onCancel}>
          <UiText>Cancel</UiText>
        </button>
        {alternative ? (
          <button
            type="button"
            className="btn"
            data-testid={alternative.testId}
            data-tip={alternative.hint}
            disabled={busy || alternative.disabled}
            onClick={alternative.onClick}
          >
            <UiText>{alternative.label}</UiText>
          </button>
        ) : null}
        <button
          type="button"
          className={danger ? "btn" : "btn btn-primary"}
          data-testid={testId}
          data-tip={actionHint}
          disabled={busy || actionDisabled}
          style={danger ? { color: "var(--risk)", borderColor: "var(--risk)" } : undefined}
          onClick={onConfirm}
        >
          <UiText>{busy ? busyAction : action}</UiText>
        </button>
      </div>
    </Modal>
  );
}

/**
 * What a refresh brought, as a toast: a sentence in
 * the reader's words, the analysis's summary of the revision once it has
 * written one, and per file only if they ask. The diff itself already marks
 * what changed; this is the receipt, not the reading.
 */
export function MigrationReportPanel({
  report,
  summary,
  onDismiss,
}: {
  report: MigrationReport;
  /** what the revision changed, in the analysis's words (written after the refresh's patches) */
  summary?: string;
  onDismiss: () => void;
}) {
  const [open, setOpen] = useState(false);
  const files = revisionFileChanges(report);
  return (
    // Held while the file list is open: the reader is in it.
    <Notice title={revisionNoticeText(report)} fadeMs={open ? undefined : NOTICE_FADE_MS * 1.5} onDismiss={onDismiss} testId="revision-notice">
      {summary ? <div data-testid="revision-notice-summary">{summary}</div> : null}
      {files.length ? (
        <button
          type="button"
          className="inline-flex items-center gap-1 text-2xs hover:!text-[var(--fg)]"
          style={{ color: "var(--fg-muted)" }}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <UiText>by file</UiText>
          <IconChevron open={open} width={9} height={9} />
        </button>
      ) : null}
      {open ? (
        <ul className="mt-1 max-h-48 overflow-y-auto pb-1 text-2xs">
          {files.map((f) => (
            <li key={f.file} className="flex items-baseline gap-3 leading-5">
              <span className="min-w-0 truncate font-mono" style={{ color: "var(--fg-muted)" }}>
                {f.file}
              </span>
              <span className="ml-auto flex-none tabular-nums" style={{ color: "var(--fg-faint)" }}>
                <UiText>
                  {[
                    f.added ? `${f.added} new` : "",
                    f.changed ? `${f.changed} changed` : "",
                    f.moved ? `${f.moved} renamed` : "",
                    f.gone ? `${f.gone} gone` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </UiText>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </Notice>
  );
}

/**
 * Shown once, right after adding a PR whose analysis was imported for free
 * from a teammate's shared comment — without this the import is invisible
 * and indistinguishable from a suspiciously instant analysis run.
 */
export function AutoImportedAnalysisPanel({
  author,
  postedAt,
  onDismiss,
}: {
  author?: string;
  postedAt: string;
  onDismiss: () => void;
}) {
  return (
    <Notice title="Analysis imported" fadeMs={NOTICE_FADE_MS} onDismiss={onDismiss} testId="auto-imported-notice">
      <div>
        <UiText>A shared analysis</UiText>
        {author ? <>{" "}<UiText>by</UiText> {author}</> : null}{" "}
        <UiText>{`was found on the PR (posted ${new Date(postedAt).toLocaleString()}) and imported — no analysis run was needed.`}</UiText>
      </div>
    </Notice>
  );
}

export function SyncResultPanel({
  result,
  onDismiss,
}: {
  result: SyncResult;
  onDismiss: () => void;
}) {
  return (
    <Notice title="Synced to GitHub" fadeMs={NOTICE_FADE_MS} onDismiss={onDismiss} testId="sync-notice">
      <div>
        <UiText>{`${result.filesSynced ?? 0} files marked viewed on GitHub · ${result.commentsPosted ?? 0} comments posted as a pending review`}</UiText>
        {result.reviewUrl ? (
          <>
            <UiText>{" · "}</UiText>
            <a
              href={result.reviewUrl}
              target="_blank"
              rel="noreferrer"
              className="underline"
              style={{ color: "var(--accent)" }}
            >
              <UiText>open review</UiText>
            </a>
          </>
        ) : null}
        {result.message ? <div className="mt-1">{result.message}</div> : null}
        {result.drift?.length ? (
          <div className="mt-1" style={{ color: "var(--warn)" }}>
            <UiText>drift detected on:</UiText> {result.drift.join(", ")}
          </div>
        ) : null}
      </div>
    </Notice>
  );
}

/**
 * "import analysis from file…" is a two-step act (it replaces the current analysis):
 * this dialog is the confirm step, shown after a file was picked and parsed
 * but before anything is posted. `onDismiss`/`onCancel` are the same "back
 * out" action.
 */
export function AnalysisImportConfirmPanel({
  filename,
  importing,
  error,
  onConfirm,
  onCancel,
}: {
  filename: string;
  importing: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      error={error}
      title="Replace the current analysis?"
      action="Import"
      busyAction="Importing…"
      busy={importing}
      testId="analysis-import-confirm"
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <UiText>Importing</UiText> <span style={{ color: "var(--fg)" }}>{filename}</span>{" "}
      <UiText>replaces the current analysis (units, kinds, findings). What you've already viewed is untouched.</UiText>
    </ConfirmDialog>
  );
}

export function AnalysisImportResultPanel({
  report,
  source,
  onDismiss,
}: {
  report: AnalysisImportReport;
  /** set when the import came from a PR comment rather than a picked file */
  source?: { author?: string; postedAt: string };
  onDismiss: () => void;
}) {
  return (
    <Notice title="Analysis imported" fadeMs={NOTICE_FADE_MS} onDismiss={onDismiss} testId="import-notice">
      <div>
        {source ? (
          <div className="mb-1">
            <UiText>shared</UiText>
            {source.author ? <>{" "}<UiText>by</UiText> {source.author}</> : null}{" "}
            <UiText>{`on ${new Date(source.postedAt).toLocaleDateString()}`}</UiText>
          </div>
        ) : null}
        <span style={{ color: "var(--fg)" }}>{report.unitsImported}</span>{" "}
        <UiText>
          {`unit${report.unitsImported === 1 ? "" : "s"} imported${
            report.unitsDropped > 0 ? `, ${report.unitsDropped} dropped (no longer in this revision)` : ""
          } · `}
        </UiText>
        <span style={{ color: "var(--fg)" }}>{report.hunksMatched}</span>{" "}
        <UiText>
          {`hunk${report.hunksMatched === 1 ? "" : "s"} matched${
            report.hunksUnassigned > 0 ? `, ${report.hunksUnassigned} left unassigned` : ""
          }`}
        </UiText>
        {!report.sameRevision ? (
          <div className="mt-1" style={{ color: "var(--warn)" }}>
            <UiText>imported onto a different revision than it was exported from — unassigned hunks may need classifying.</UiText>
          </div>
        ) : null}
      </div>
    </Notice>
  );
}

/**
 * "share analysis to PR" is a public write (a comment lands on GitHub) — this
 * is the confirm step, shown after the overflow menu item is picked and
 * before anything is posted.
 */
export function ShareAnalysisConfirmPanel({
  sharing,
  error,
  onConfirm,
  onCancel,
}: {
  sharing: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      error={error}
      title="Share the analysis on this PR?"
      action="Share"
      busyAction="Sharing…"
      busy={sharing}
      testId="share-analysis-confirm"
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <UiText>Posts the current analysis as a comment on this PR's conversation tab, publicly on GitHub. A teammate tracking the same PR can import it from there instead of paying for their own analysis run.</UiText>
    </ConfirmDialog>
  );
}

export function ShareAnalysisResultPanel({
  result,
  onDismiss,
}: {
  result: ShareAnalysisResult;
  onDismiss: () => void;
}) {
  return (
    <Notice title={result.updated ? "Analysis comment updated" : "Analysis shared"} fadeMs={NOTICE_FADE_MS} onDismiss={onDismiss} testId="share-notice">
      <div>
        <UiText>
          {`${result.updated ? "Updated the existing analysis comment on this PR." : "Posted a new analysis comment on this PR."} · `}
        </UiText>
        <a
          href={result.commentUrl}
          target="_blank"
          rel="noreferrer"
          className="underline"
          style={{ color: "var(--accent)" }}
        >
          <UiText>view comment</UiText>
        </a>
      </div>
    </Notice>
  );
}

/**
 * "import analysis from PR" is two steps too — it replaces the current
 * analysis, same as the file import, just sourced from the PR's own
 * conversation tab instead of a picked file.
 */
export function ImportFromPrConfirmPanel({
  importing,
  error,
  onConfirm,
  onCancel,
}: {
  importing: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ConfirmDialog
      error={error}
      title="Replace the current analysis?"
      action="Import"
      busyAction="Importing…"
      busy={importing}
      testId="import-from-pr-confirm"
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <UiText>Imports the analysis shared as a comment on this PR, replacing the current one (units, kinds, findings). What you've already viewed is untouched.</UiText>
    </ConfirmDialog>
  );
}

/**
 * "remove from Purview…" in a PR's ⋯ menu: what goes with it, what stays,
 * and the reversible way out (archive) next to the irreversible one.
 */
export function RemovePrConfirmPanel({
  draftComments,
  agentNotes,
  pushedComments,
  watched,
  archived,
  removing,
  archiving,
  error,
  onConfirm,
  onArchiveInstead,
  onCancel,
}: {
  /** review comments not yet on GitHub */
  draftComments: number;
  /** notes for a coding agent */
  agentNotes: number;
  /** in a pending review on GitHub: they stay there */
  pushedComments: number;
  /** the repo's watcher may import the PR again */
  watched: boolean;
  /** already archived: no "archive instead" */
  archived: boolean;
  removing: boolean;
  archiving: boolean;
  error?: string | null;
  onConfirm: () => void;
  onArchiveInstead: () => void;
  onCancel: () => void;
}) {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const lost = [
    "the analysis",
    "what you have viewed",
    "the chat",
    ...(draftComments ? [plural(draftComments, "draft comment", "draft comments")] : []),
    ...(agentNotes ? [plural(agentNotes, "note for agents", "notes for agents")] : []),
  ];
  return (
    <ConfirmDialog
      error={error}
      title="Remove this PR from Purview?"
      action="Remove"
      busyAction="Removing…"
      busy={removing}
      danger
      testId="remove-pr-confirm"
      onConfirm={onConfirm}
      onCancel={onCancel}
      alternative={
        archived
          ? undefined
          : {
              label: archiving ? "archiving…" : "Archive instead",
              testId: "remove-pr-archive-instead",
              disabled: archiving,
              hint: "Hide it in the PR list and keep everything",
              onClick: onArchiveInstead,
            }
      }
    >
      <span data-testid="remove-pr-losses">
        <UiText>{`Deletes ${lost.slice(0, -1).join(", ")} and ${lost[lost.length - 1]}. It cannot be undone.`}</UiText>
      </span>{" "}
      <UiText>
        {`Nothing on GitHub changes${
          pushedComments ? `: the ${plural(pushedComments, "comment", "comments")} in your pending review stay there` : ""
        }, and your own checkout is not touched.`}
      </UiText>
      {watched ? (
        <>
          {" "}
          <span data-testid="remove-pr-watched">
            <UiText>This repo is watched, so the PR may come back the next time it changes on GitHub; archiving keeps it out.</UiText>
          </span>
        </>
      ) : null}
    </ConfirmDialog>
  );
}

/**
 * Removing PRs from the list (an archived row, or the selection): the same
 * removal as the PR's own ⋯ menu, without the per-PR counts the list lacks.
 */
export function RemovePrsConfirmPanel({
  count,
  canArchive,
  removing,
  archiving,
  error,
  onConfirm,
  onArchiveInstead,
  onCancel,
}: {
  count: number;
  /** some of them are not archived yet: offer that instead */
  canArchive: boolean;
  removing: boolean;
  archiving: boolean;
  error?: string | null;
  onConfirm: () => void;
  onArchiveInstead: () => void;
  onCancel: () => void;
}) {
  const one = count === 1;
  return (
    <ConfirmDialog
      error={error}
      title={one ? "Remove this PR from Purview?" : `Remove ${count} PRs from Purview?`}
      action={one ? "Remove" : `Remove ${count}`}
      busyAction="Removing…"
      busy={removing}
      danger
      testId="remove-prs-confirm"
      onConfirm={onConfirm}
      onCancel={onCancel}
      alternative={
        canArchive
          ? {
              label: archiving ? "archiving…" : "Archive instead",
              testId: "remove-prs-archive-instead",
              disabled: archiving,
              hint: "Hide them in the PR list and keep everything",
              onClick: onArchiveInstead,
            }
          : undefined
      }
    >
      <UiText>
        {`Deletes ${one ? "its" : "their"} analysis, what you have viewed, the chat, and any draft comments and notes for agents. It cannot be undone. Nothing on GitHub changes, and your own checkout is not touched. A PR in a watched repo may come back the next time it changes on GitHub; archiving keeps it out.`}
      </UiText>
    </ConfirmDialog>
  );
}

/** The archived-PR cleanup's windows: how long ago a PR was archived to go. */
export const CLEANUP_WINDOWS = [
  { id: "1w", label: "1 week", days: 7, months: 0 },
  { id: "1m", label: "1 month", days: 0, months: 1 },
  { id: "3m", label: "3 months", days: 0, months: 3 },
  { id: "6m", label: "6 months", days: 0, months: 6 },
] as const;
export type CleanupWindow = (typeof CLEANUP_WINDOWS)[number]["id"];

/**
 * Removing every PR archived longer ago than a window, from the home's ⋯
 * menu. The dry run behind `preview` answers what would go for the chosen
 * window; the action removes exactly that, each as "Remove from Purview" does.
 */
export function ArchivedCleanupPanel({
  window: chosen,
  cutoffLabel,
  preview,
  checking,
  removing,
  error,
  onWindow,
  onConfirm,
  onCancel,
}: {
  window: CleanupWindow;
  /** the cutoff as the reader reads a date ("Nov 16") */
  cutoffLabel: string;
  /** the dry run for this window, once it answered */
  preview: ArchivedCleanupResult | null;
  checking: boolean;
  removing: boolean;
  error?: string | null;
  onWindow: (w: CleanupWindow) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const n = preview?.removed.length ?? 0;
  const prs = (k: number) => `${k} PR${k === 1 ? "" : "s"}`;
  const radio =
    "inline-flex h-6 items-center rounded px-2 text-xs transition-colors disabled:opacity-50 aria-[checked=true]:bg-[var(--accent-soft)] aria-[checked=true]:text-[var(--accent)] aria-[checked=false]:text-[var(--fg-muted)] aria-[checked=false]:hover:bg-[var(--bg-hover)]";
  return (
    <ConfirmDialog
      error={error}
      title="Clean up archived PRs"
      action={n ? `Remove ${n}` : "Remove"}
      busyAction="Removing…"
      busy={removing}
      danger
      testId="cleanup-archived-confirm"
      actionDisabled={checking || n === 0}
      actionHint={checking ? undefined : n === 0 ? `No PR was archived before ${cutoffLabel}` : undefined}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <UiText>Archived longer ago than</UiText>
        <span role="radiogroup" aria-label="Archived longer ago than" className="flex items-center gap-0.5">
          {CLEANUP_WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              role="radio"
              aria-checked={chosen === w.id}
              className={radio}
              data-testid={`cleanup-window-${w.id}`}
              disabled={removing}
              onClick={() => onWindow(w.id)}
            >
              <UiText>{w.label}</UiText>
            </button>
          ))}
        </span>
      </div>
      <div className="mt-3 flex min-h-5 items-center gap-1.5" data-testid="cleanup-archived-count" style={{ color: "var(--fg)" }}>
        {checking && !preview ? (
          <>
            <IconSpinner width={11} height={11} style={{ color: "var(--fg-faint)" }} />
            <UiText>Checking…</UiText>
          </>
        ) : (
          <UiText>
            {n ? `Removes ${prs(n)} archived before ${cutoffLabel}.` : `No PR was archived before ${cutoffLabel}.`}
          </UiText>
        )}
      </div>
      {preview?.skippedUndated ? (
        <p className="mt-1" data-testid="cleanup-archived-undated">
          <UiText>
            {`${prs(preview.skippedUndated)} archived before Purview kept the date ${preview.skippedUndated === 1 ? "is" : "are"} left alone.`}
          </UiText>
        </p>
      ) : null}
      {preview?.skippedBusy.length ? (
        <p className="mt-1" data-testid="cleanup-archived-busy">
          <UiText>
            {`Kept while busy: ${preview.skippedBusy
              .map((b) => `${b.title || b.key} (${b.reason === "analysis" ? "analysis running" : "chat replying"})`)
              .join(", ")}.`}
          </UiText>
        </p>
      ) : null}
      <p className="mt-3">
        <UiText>
          Each goes as Remove from Purview does: its analysis, chat and draft comments are deleted. Nothing on GitHub changes.
        </UiText>
      </p>
    </ConfirmDialog>
  );
}

/**
 * The sidebar card for an auto-detected shared analysis: shown only when
 * there is no local analysis, no live analysis job, and the one-shot probe
 * found something. Session-local — `onDismiss` never persists.
 */
export function SharedAnalysisBanner({
  author,
  sameCommit,
  importing,
  onImport,
  onAnalyzeFresh,
  onDismiss,
}: {
  author?: string;
  sameCommit: boolean;
  importing: boolean;
  onImport: () => void;
  onAnalyzeFresh: () => void;
  onDismiss: () => void;
}) {
  return (
    <section
      data-testid="shared-analysis-banner"
      className="flex-none border-b px-3 py-2.5 text-xs"
      style={{ borderColor: "var(--border)" }}
    >
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 font-semibold leading-5" style={{ color: "var(--accent)" }}>
          <UiText>Shared analysis</UiText>
          {author ? <>{" "}<UiText>by</UiText> {author}</> : null}
        </span>
        <button
          type="button"
          className="flex-none rounded p-1 hover:bg-[var(--bg-hover)]"
          data-testid="shared-analysis-dismiss"
          aria-label="Dismiss"
          data-tip="Dismiss"
          style={{ color: "var(--fg-faint)" }}
          onClick={onDismiss}
        >
          <IconClose width={10} height={10} />
        </button>
      </div>
      <p className="leading-5" style={{ color: "var(--fg-muted)" }}>
        <UiText>{`Posted on this PR for ${sameCommit ? "the same commit" : "an older commit"}. Import it instead of running your own.`}</UiText>
      </p>
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          className="btn btn-primary"
          data-testid="shared-analysis-import"
          disabled={importing}
          onClick={onImport}
        >
          <UiText>{importing ? "importing…" : "import"}</UiText>
        </button>
        <button
          type="button"
          className="btn"
          data-testid="shared-analysis-analyze-fresh"
          onClick={onAnalyzeFresh}
        >
          <UiText>analyze fresh</UiText>
        </button>
      </div>
    </section>
  );
}
