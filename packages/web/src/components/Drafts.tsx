import { useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { UnsavedDraft } from "../lib/unsavedDrafts";
import { errorText, isConfirmRequired } from "../api/errors";
import { useAgentName } from "../api/hooks";
import {
  isFileComment,
  type AddCommentInput,
  type ChatRef,
  type CommentAudience,
  type CommentStatus,
  type DeletedComment,
  type ArchivedComment,
  type DraftComment,
  type EditCommentResult,
  type RemoteAuthor,
  RemoteThread,
} from "../api/types";
import {
  authorOf,
  drawerThreads,
  excerpt,
  formatRemoteThread,
  groupThreadsByAuthor,
  isBotHidden,
  type ThreadFilters,
} from "../lib/threads";
import { formatComment, type DiffContext } from "../lib/agentExport";
import { capitalized } from "../lib/agentSelection";
import { useSettings } from "../lib/settings";
import {
  canUndoAgentEdit,
  agentDeletedDrafts,
  compareCommentOrder,
  isAgentActor,
  isByAgent,
  isForAgent,
  isRange,
  lineLabel,
} from "../lib/comments";
import { AUDIENCE_HINT, AudienceSwitch } from "./AudienceSwitch";
import { CopyBundleControls, CopyForAgentButton, type BundleSource } from "./CopyForAgent";
import { IconArchive, IconChat, IconCheck, IconChevron, IconClose, IconEdit, IconGithub, IconReact, IconReply, IconSend, IconSparkles, IconTrash } from "./icons";
import { ReactionError, ReactionPicker, REACTION_EMOJI, type ReactionActions } from "./Reactions";
import { BotChip } from "./Threads";
import { AttachmentContext, Markdown, SuggestionContext } from "./Markdown";
import { suggestionSource, type SuggestionSource } from "../lib/suggestion";
import { AttachButton, AttachmentStrip, DropHint, useAttachmentEditor } from "./Attachments";
import { ComposerPreview, useWritePreview, WritePreviewToggle } from "./WritePreview";
import { FormatRow, FormattingToggle, SuggestButton, useComposerFormat, type ComposerFormat } from "./FormatToolbar";
import { EmojiPicker } from "./EmojiPicker";
import { CommentCard, IconAction, type CommentActionError } from "./CommentCard";
import { UiText } from "./UiText";
import { AmpThreadLine } from "./experiments/AmpThread";

/**
 * What the composer is pointed at. A file-level target carries no line and no
 * side, which is exactly what the POST body will look like.
 */
export type CommentTarget = (
  | {
      subjectType: "line";
      file: string;
      /** the last line, for a multi-line comment */
      line: number;
      side: "LEFT" | "RIGHT";
      /** first line of a multi-line comment: it covers `startLine..line` */
      startLine?: number;
    }
  | { subjectType: "file"; file: string }
) & {
  /** a reply to this GitHub thread (node id), drawn at the end of the thread */
  inReplyTo?: string;
  /** whose thread it is, for the composer's header ("@maria", "CodeRabbit") */
  replyTo?: string;
};

/** One string per target, so switching targets (or threads) resets the composer. */
export function targetKey(target: CommentTarget): string {
  const where =
    target.subjectType === "file"
      ? `f:${target.file}`
      : `${target.file}:${target.startLine !== undefined ? `${target.startLine}-` : ""}${target.line}:${target.side}`;
  return target.inReplyTo ? `${where}>${target.inReplyTo}` : where;
}

/** The chat ref for where a comment box points: its line (or lines), or its whole file. */
export function targetRef(target: CommentTarget): ChatRef {
  if (target.subjectType === "file") return { kind: "file", path: target.file };
  const side = target.side === "LEFT" ? "old" : "new";
  return { kind: "line-range", path: target.file, side, start: target.startLine ?? target.line, end: target.line };
}

/** The chat ref for a comment — file-level ones carry no line to point at. */
export function commentRef(c: DraftComment): ChatRef {
  if (isFileComment(c)) return { kind: "comment", id: c.id, path: c.file };
  return {
    kind: "comment",
    id: c.id,
    path: c.file,
    start: c.startLine ?? c.line ?? undefined,
    ...(isRange(c) ? { end: c.line as number } : {}),
    side: c.side === "LEFT" ? "old" : "new",
  };
}

/** The comment a target would create, once a body is typed. */
export function targetToInput(target: CommentTarget, body: string): AddCommentInput {
  const reply = target.inReplyTo ? { inReplyTo: target.inReplyTo } : {};
  if (target.subjectType === "file") return { subjectType: "file", file: target.file, body, ...reply };
  const range =
    target.startLine !== undefined && target.startLine < target.line
      ? { startLine: target.startLine, startSide: target.side }
      : {};
  return { subjectType: "line", file: target.file, line: target.line, side: target.side, ...range, body, ...reply };
}

/** "src/a.ts:24", "src/a.ts:12–18 (old)" or "src/a.ts (file)" — used wherever a comment is labelled. */
export function commentAnchorLabel(c: {
  file: string;
  line?: number | null;
  side?: "LEFT" | "RIGHT" | null;
  startLine?: number | null;
  subjectType?: "line" | "file";
}): string {
  if (isFileComment(c)) return `${c.file} (file)`;
  return `${c.file}:${lineLabel(c)}${c.side === "LEFT" ? " (old)" : ""}`;
}

export function CommentComposer({
  target,
  pending,
  error,
  exportCtx,
  onCancel,
  onClose,
  onSubmit,
  onSendToChat,
  chatBusy = false,
  variant = "floating",
  value,
  onChange,
  audience = "github",
  onAudienceChange,
}: {
  target: CommentTarget;
  pending: boolean;
  /** why the last save was refused; shown under the box until the next try */
  error?: string | null;
  /** who the comment is for (the global switch); a reply is always for GitHub */
  audience?: CommentAudience;
  onAudienceChange?: (next: CommentAudience) => void;
  /** enables "copy for agent" straight from the composer, before saving */
  exportCtx?: DiffContext;
  /** the × : the text goes */
  onCancel: () => void;
  /** Escape: the box closes and its text is put away for later; the × without one */
  onClose?: () => void;
  onSubmit: (body: string) => void;
  /** ask the review chat instead of drafting: the text goes out with this line attached */
  onSendToChat?: (body: string) => void;
  /** the chat is mid-reply: a message is queued instead of sent */
  chatBusy?: boolean;
  /**
   * "inline" sits under its line in the diff, like the thread it will join;
   * "floating" is the fallback when that line is not on screen.
   */
  variant?: "inline" | "floating";
  /** controlled text: the inline composer is a virtualized row, so it can unmount */
  value?: string;
  onChange?: (body: string) => void;
}) {
  const [own, setOwn] = useState("");
  const body = value ?? own;
  const setBody = onChange ?? setOwn;
  const ref = useRef<HTMLTextAreaElement>(null);
  // Pictures: pasted, dropped or picked, uploaded to the local store and
  // referenced from the body (lib/attachments.ts). Only inside a PR page.
  const prKey = useContext(AttachmentContext)?.prKey ?? "";
  const attach = useAttachmentEditor({ prKey, textareaRef: ref, body, setBody });
  // Write / Preview: the preview stands in for the textarea (lib/composerMode.ts).
  const wp = useWritePreview(ref);
  // "Suggest a change" starts from the covered lines, read off the diff
  // (lib/suggestion.ts); the preview draws a block against those same lines.
  const suggestion = useMemo(
    () => suggestionSource(exportCtx?.files, target, exportCtx?.diff),
    [exportCtx, target],
  );
  // Bold, lists, links…: the toolbar and the ⌘B family (lib/composerFormat.ts).
  const fmt = useComposerFormat({ textareaRef: ref, body, setBody, suggestion });
  const cancel = () => {
    attach.discard();
    onCancel();
  };

  const fileLevel = target.subjectType === "file";
  const anchorKey = targetKey(target);
  const reply = Boolean(target.inReplyTo);
  // A reply joins a GitHub thread; there is no agent version of that.
  const forAgent = !reply && audience === "agent";
  const ink = forAgent ? "var(--agent)" : "var(--accent)";
  const ranged = !fileLevel && isRange(target);
  const lines = fileLevel ? "" : `${lineLabel(target)}${target.side === "LEFT" ? " (old)" : ""}`;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Opened in the remembered Preview mode, the preview is what takes focus.
    if (!wp.writing) {
      wp.focus();
      return;
    }
    el.focus({ preventScroll: variant === "inline" });
    el.setSelectionRange(el.value.length, el.value.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorKey, variant]);

  useGrowingTextarea(ref, body, wp.writing);

  const floating = variant === "floating";
  return (
    <div
      data-testid="comment-composer"
      data-variant={variant}
      className={
        floating
          ? "absolute bottom-3 right-4 z-40 w-[40rem] max-w-[calc(100%-2rem)] rounded-md elev-3"
          : "relative w-full max-w-[46rem] rounded-md elev-2"
      }
      data-audience={forAgent ? "agent" : "github"}
      // The frame takes the audience's colour, quietly: a ring, not a bar.
      style={{ background: "var(--bg-raised)", border: `1px solid ${ink}` }}
      onClick={(e) => e.stopPropagation()}
      {...(prKey && wp.writing ? attach.dropProps : {})}
      onKeyDown={(e) => {
        if (wp.onKeyDown(e)) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          if (onClose) onClose();
          else cancel();
        }
        if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || !body.trim()) return;
        e.preventDefault();
        // ⌘⇧↵ asks the chat; ⌘↵ saves the draft.
        if (e.shiftKey) {
          if (onSendToChat) onSendToChat(body.trim());
        } else onSubmit(body.trim());
      }}
    >
      {/* Floating, the box is away from its line: one line says what is
          being written and where. In place under the line that is plain,
          so there is only the way out, in the corner. */}
      {floating ? (
        <div className="flex items-center gap-2 px-3 pt-2 text-2xs">
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="flex-none font-medium" style={{ color: ink }}>
              <UiText>{reply ? "Reply" : forAgent ? "Note for agent" : "New comment"}</UiText>
            </span>
            <span className="min-w-0 truncate" style={{ color: "var(--fg-faint)" }}>
              {reply ? <><UiText>to</UiText> {target.replyTo ?? <UiText>the thread</UiText>}{" · "}</> : null}
              <span className="font-mono" data-testid="composer-anchor">
                {target.file}
                {fileLevel ? "" : `:${lines}`}
              </span>
            </span>
          </span>
          <DiscardButton onClick={cancel} />
        </div>
      ) : (
        <span className="absolute right-1.5 top-1.5 z-10">
          <DiscardButton onClick={cancel} />
        </span>
      )}
      <textarea
        ref={ref}
        rows={3}
        className={`block w-full resize-none bg-transparent px-3 text-[13px] leading-[20px] outline-none ${floating ? "py-1.5" : "py-2 pr-9"}`}
        style={{ color: "var(--fg)", display: wp.writing ? undefined : "none" }}
        data-testid="composer-textarea"
        placeholder={
          reply
            ? `Reply ${target.replyTo ? `to ${target.replyTo}` : "to the thread"}…`
            : `${forAgent ? "Note for the agent on" : "Comment on"} ${fileLevel ? "this file" : `${ranged ? "lines" : "line"} ${lines}`}…`
        }
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={fmt.onKeyDown}
        onPaste={(e) => {
          if (prKey) attach.onPaste(e);
          if (!e.defaultPrevented) fmt.onPaste(e);
        }}
      />
      {wp.writing ? null : (
        <SuggestionContext.Provider value={suggestion.lines}>
          <ComposerPreview body={body} wp={wp} textClass="text-[13px] leading-[20px]" className="px-3 py-1.5" />
        </SuggestionContext.Provider>
      )}
      {prKey ? (
        <>
          <AttachmentStrip prKey={prKey} body={body} editor={attach} />
          <DropHint active={attach.dragging} />
          {attach.input}
        </>
      ) : null}
      {error ? (
        <p className="px-3 py-1 text-2xs leading-4" data-testid="composer-error" style={{ color: "var(--risk)" }}>
          {error}
        </p>
      ) : null}
      <EditorTools fmt={fmt} wp={wp} attach={attach} prKey={prKey} formatId="composer-format" attachId="composer-attach">
          {/* Who it is for, in words, beside the button that saves it. */}
          {onAudienceChange && !reply ? (
            <AudienceSwitch value={audience} onChange={onAudienceChange} testId="composer-audience" />
          ) : null}
          {exportCtx ? (
            <CopyForAgentButton
              iconOnly
              boxed
              testId="copy-composer"
              tip="Copy with the code it points at, as markdown"
              disabled={!body.trim()}
              text={() =>
                formatComment(
                  fileLevel
                    ? { file: target.file, line: null, side: null, subjectType: "file", body: body.trim() }
                    : {
                        file: target.file,
                        line: target.line,
                        side: target.side,
                        startLine: ranged ? target.startLine : undefined,
                        body: body.trim(),
                      },
                  exportCtx,
                )
              }
            />
          ) : null}
          {onSendToChat ? (
            <button
              type="button"
              className="btn"
              data-testid="composer-send-to-chat"
              aria-label={chatBusy ? "Queue for the chat" : "Ask the chat"}
              disabled={!body.trim()}
              data-tip={
                chatBusy
                  ? "Queued for the chat; sent when it finishes, with this line attached"
                  : "Ask the chat instead, with this line attached; nothing is saved"
              }
              data-tip-key="⌘⇧↵"
              onClick={() => onSendToChat(body.trim())}
            >
              <IconChat width={12} height={12} />
            </button>
          ) : null}
          <button
            type="button"
            className={forAgent ? "btn btn-agent" : "btn btn-primary"}
            data-testid="composer-save"
            data-tip={
              forAgent ? AUDIENCE_HINT.agent : "Saved on this machine until you sync or finish the review"
            }
            data-tip-key="⌘↵"
            disabled={!body.trim() || pending}
            onClick={() => onSubmit(body.trim())}
          >
            <UiText>{pending ? "saving…" : forAgent ? "save note" : "save draft"}</UiText>
          </button>
      </EditorTools>
    </div>
  );
}

/** Grow with the text, up to a cap. Not while hidden behind the preview: a display:none textarea measures 0. */
function useGrowingTextarea(ref: RefObject<HTMLTextAreaElement>, text: string, writing: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !writing) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 280)}px`;
  }, [ref, text, writing]);
}

/**
 * What sits under a comment's text, new or being edited: the formatting row
 * when `Aa` has it open, then the tools on the left and the ways out on the
 * right. It wraps instead of overflowing. Shortcuts are on the tooltips.
 */
function EditorTools({
  fmt,
  wp,
  attach,
  prKey,
  formatId,
  attachId,
  modeId,
  children,
}: {
  fmt: ComposerFormat;
  wp: ReturnType<typeof useWritePreview>;
  attach: ReturnType<typeof useAttachmentEditor>;
  prKey: string;
  formatId: string;
  attachId: string;
  modeId?: string;
  children: ReactNode;
}) {
  const { settings, update } = useSettings();
  return (
    <>
      {settings.composerFormatting ? (
        <div className="border-t px-2 py-1" style={{ borderColor: "var(--border)" }}>
          <FormatRow fmt={fmt} disabled={!wp.writing} testId={formatId} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border-t px-2 py-1.5" style={{ borderColor: "var(--border)" }}>
        <FormattingToggle
          open={settings.composerFormatting}
          onToggle={() => update({ composerFormatting: !settings.composerFormatting })}
          testId={`${formatId}-toggle`}
        />
        {/* An emoji is not formatting: it stays out from behind Aa. */}
        <EmojiPicker onPick={fmt.insert} disabled={!wp.writing} testId={`${formatId}-emoji`} />
        {prKey ? <AttachButton editor={attach} testId={attachId} disabled={!wp.writing} /> : null}
        <SuggestButton fmt={fmt} disabled={!wp.writing} testId={`${formatId}-suggestion`} />
        <WritePreviewToggle mode={wp.mode} onChange={wp.setMode} testId={modeId} />
        <span className="ml-auto flex items-center gap-1.5">{children}</span>
      </div>
    </>
  );
}

function DiscardButton({ onClick, label = "Discard" }: { onClick: () => void; label?: string }) {
  return (
    <button
      type="button"
      className="flex-none rounded p-1 hover:bg-[var(--bg-hover)]"
      onClick={onClick}
      data-tip={label}
      data-tip-key="esc"
      aria-label={label}
      style={{ color: "var(--fg-faint)" }}
    >
      <IconClose width={10} height={10} />
    </button>
  );
}

/** "by Claude" — on a draft the review chat created, named after the harness that wrote it. */
export function ByAgentChip({ comment }: { comment: Pick<DraftComment, "author"> }) {
  const name = useAgentName(isAgentActor(comment.author) ? comment.author.agent : null);
  if (!isByAgent(comment)) return null;
  return (
    <span
      className="chip flex-none"
      data-testid="by-agent"
      style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
      data-tip={`Drafted by ${name} in the review chat`}
    >
      <UiText>by</UiText> {name}
    </span>
  );
}

/**
 * "edited by Claude · undo" (or "moved by", when the edit moved the draft
 * between audiences) — while an agent's latest edit to a draft is in effect.
 */
export function AgentEditNote({
  comment,
  onUndo,
  busy,
}: {
  comment: Pick<DraftComment, "id" | "status" | "lastEditedBy" | "history">;
  onUndo?: (id: string) => void;
  busy?: boolean;
}) {
  const name = useAgentName(isAgentActor(comment.lastEditedBy) ? comment.lastEditedBy.agent : null);
  if (!canUndoAgentEdit(comment)) return null;
  const movedFrom = comment.history?.at(-1)?.audience;
  return (
    <p className="mt-1 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
      <UiText>{movedFrom ? "moved by" : "edited by"}</UiText> {name}
      {onUndo ? (
        <>
          {" · "}
          <button
            type="button"
            data-testid={`undo-edit-${comment.id}`}
            className="underline"
            style={{ color: "var(--fg-muted)" }}
            disabled={busy}
            onClick={() => onUndo(comment.id)}
            data-tip={
              movedFrom
                ? `Put it back ${movedFrom === "agent" ? "with the notes for agents" : "in your review"}`
                : `Go back to the text before ${name}'s edit`
            }
          >
            <UiText>undo</UiText>
          </button>
        </>
      ) : null}
    </p>
  );
}

/** An agent actor's name, e.g. in "Claude deleted a draft". */
function AgentName({ actor }: { actor: DeletedComment["deletedBy"] }) {
  const name = useAgentName(isAgentActor(actor) ? actor.agent : null);
  return <>{capitalized(name)}</>;
}

export type EditComment = (input: {
  id: string;
  body: string;
  confirm?: boolean;
}) => Promise<EditCommentResult>;

const EDIT_HINT: Record<CommentStatus, string> = {
  draft: "Local only — nothing leaves the machine until you sync.",
  pushed: "Also updates the comment in your pending review on GitHub.",
  submitted: "This comment is already public on GitHub.",
};

/**
 * A comment's body, with an inline editor. Handles the whole edit lifecycle:
 * the explicit confirmation an already-public comment requires, and the
 * "saved locally but GitHub was not updated" outcome the server can return.
 */
export function CommentBody({
  comment,
  edit,
  clamp,
  markdown,
  editLabel,
  bodyClass = "text-xs leading-5",
  editing,
  onEditingChange,
  suggestion,
  ink = "var(--accent)",
}: {
  comment: { id: string; body: string; status?: CommentStatus };
  edit?: EditComment;
  /** what "suggest a change" in the editor starts from (lib/suggestion.ts) */
  suggestion?: SuggestionSource;
  /** truncate the read-only body (the finish-review list is space-starved) */
  clamp?: boolean;
  /** render the body as markdown instead of preformatted text */
  markdown?: boolean;
  /** the edit trigger, when the caller wants it in its own action row */
  editLabel?: string;
  /** size of the read-only body text */
  bodyClass?: string;
  /**
   * Controlled editing: the caller owns the trigger (an icon in its header),
   * this owns the editor. Omitted, the body shows its own "edit" button.
   */
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  /** the editor's frame: who the comment is for, as in the composer */
  ink?: string;
}) {
  const status = comment.status ?? "draft";
  const [mode, setModeState] = useState<"view" | "edit" | "confirm">("view");
  const controlled = onEditingChange !== undefined;
  const setMode = (next: "view" | "edit" | "confirm") => {
    setModeState(next);
    if (next === "view") onEditingChange?.(false);
  };
  useEffect(() => {
    if (controlled && editing && mode === "view") {
      setValue(comment.body);
      setModeState("edit");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);
  const [value, setValue] = useState(comment.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  // Pictures can be added while editing too — same flow as the composer.
  const prKey = useContext(AttachmentContext)?.prKey ?? "";
  const attach = useAttachmentEditor({ prKey, textareaRef: ref, body: value, setBody: setValue });
  const wp = useWritePreview(ref);
  const fmt = useComposerFormat({ textareaRef: ref, body: value, setBody: setValue, suggestion });
  useGrowingTextarea(ref, value, mode === "edit" && wp.writing);

  useEffect(() => {
    if (mode === "edit") wp.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  // Someone else (a sync, a refetch) changed the text while we were idle.
  useEffect(() => {
    if (mode === "view") setValue(comment.body);
  }, [comment.body, mode]);

  const cancel = () => {
    attach.discard();
    setMode("view");
    setValue(comment.body);
    setError(null);
  };

  const save = async (confirm?: boolean) => {
    if (!edit) return;
    const body = value.trim();
    if (!body) {
      setError("A comment cannot be empty.");
      return;
    }
    if (body === comment.body) {
      cancel();
      return;
    }
    if (status === "submitted" && !confirm) {
      setMode("confirm");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await edit({ id: comment.id, body, confirm });
      setWarning(res.remote && res.remote.ok === false ? res.remote.reason : null);
      setMode("view");
    } catch (err) {
      // Defensive: the server is the authority on when confirmation is needed.
      if (isConfirmRequired(err)) setMode("confirm");
      else {
        setError(errorText(err));
        setMode("edit");
      }
    } finally {
      setBusy(false);
    }
  };

  if (mode === "view") {
    return (
      <div>
        {markdown ? (
          <div className={`mt-0.5 max-w-[72ch]${clamp ? " line-clamp-3" : ""}`} style={{ color: "var(--fg)" }}>
            <Markdown text={comment.body} textClass={bodyClass} ink="var(--fg)" />
          </div>
        ) : (
          <p
            className={`mt-0.5 max-w-[72ch] whitespace-pre-wrap ${bodyClass}${clamp ? " line-clamp-3" : ""}`}
            style={{ color: "var(--fg)" }}
          >
            {comment.body}
          </p>
        )}
        {warning ? (
          <p
            className="mt-1 rounded px-1.5 py-1 text-2xs leading-4"
            style={{ background: "var(--warn-soft)", color: "var(--warn)" }}
          >
            <UiText>Saved locally, but GitHub was not updated:</UiText> {warning}
          </p>
        ) : null}
        {edit && !controlled ? (
          <button
            type="button"
            data-testid={`edit-${comment.id}`}
            className="btn mt-1"
            onClick={() => {
              setValue(comment.body);
              setMode("edit");
            }}
          >
            <UiText>{editLabel ?? "edit"}</UiText>
          </button>
        ) : null}
      </div>
    );
  }

  if (mode === "confirm") {
    return (
      <div
        className="mt-1 rounded p-2"
        style={{ background: "var(--risk-soft)", border: "1px solid var(--risk)" }}
      >
        <p className="text-2xs leading-4" style={{ color: "var(--risk)" }}>
          <UiText>This comment is already</UiText> <strong><UiText>submitted and publicly visible</UiText></strong>{" "}
          <UiText>on GitHub. Editing it changes what everyone else sees, and GitHub will show it as edited.</UiText>
        </p>
        <div className="mt-1.5 flex items-center gap-1.5">
          <button type="button" className="btn" disabled={busy} onClick={() => setMode("edit")}>
            <UiText>back</UiText>
          </button>
          <button
            type="button"
            data-testid={`confirm-public-${comment.id}`}
            className="btn ml-auto"
            style={{ color: "var(--risk)", borderColor: "var(--risk)" }}
            disabled={busy}
            onClick={() => void save(true)}
          >
            <UiText>{busy ? "saving…" : "edit publicly"}</UiText>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      // In a card (controlled) the card is the frame: the editor runs to its
      // edges instead of drawing a second border inside the first.
      className={controlled ? "relative -mx-3 -mb-2.5 mt-1 rounded-b-lg" : "relative mt-1 rounded-md"}
      data-testid={`comment-editor-${comment.id}`}
      style={controlled ? undefined : { background: "var(--bg-raised)", border: `1px solid ${ink}` }}
      {...(prKey && wp.writing ? attach.dropProps : {})}
      onKeyDown={(e) => {
        if (wp.onKeyDown(e)) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          cancel();
        }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void save();
        }
      }}
    >
      <span className="absolute right-1.5 top-1.5 z-10">
        <DiscardButton onClick={cancel} label="Cancel" />
      </span>
      <textarea
        ref={ref}
        rows={3}
        data-testid={`editor-${comment.id}`}
        className="block w-full resize-none bg-transparent px-3 py-2 pr-9 text-[13px] leading-[20px] outline-none"
        style={{ color: "var(--fg)", display: wp.writing ? undefined : "none" }}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={fmt.onKeyDown}
        onPaste={(e) => {
          if (prKey) attach.onPaste(e);
          if (!e.defaultPrevented) fmt.onPaste(e);
        }}
      />
      {wp.writing ? null : (
        <ComposerPreview
          body={value}
          wp={wp}
          textClass="text-[13px] leading-[20px]"
          className="px-3 py-1.5"
          testId={`preview-${comment.id}`}
        />
      )}
      {prKey ? (
        <>
          <AttachmentStrip prKey={prKey} body={value} editor={attach} />
          <DropHint active={attach.dragging} />
          {attach.input}
        </>
      ) : null}
      <p className="px-3 pb-1 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
        {EDIT_HINT[status]}
      </p>
      {error ? (
        <p className="px-3 pb-1 text-2xs leading-4" style={{ color: "var(--risk)" }}>
          {error}
        </p>
      ) : null}
      <EditorTools
        fmt={fmt}
        wp={wp}
        attach={attach}
        prKey={prKey}
        formatId={`format-${comment.id}`}
        attachId={`attach-${comment.id}`}
        modeId={`mode-${comment.id}`}
      >
        <button
          type="button"
          data-testid={`save-${comment.id}`}
          className={ink === "var(--agent)" ? "btn btn-agent" : "btn btn-primary"}
          data-tip-key="⌘↵"
          data-tip="Save the change"
          disabled={busy || !value.trim()}
          onClick={() => void save()}
        >
          <UiText>{busy ? "saving…" : "save"}</UiText>
        </button>
      </EditorTools>
    </div>
  );
}

/**
 * Three buckets, in the order the review lifecycle moves through them:
 * local drafts first (still editable), then what is sitting in the pending
 * review on GitHub, then what has already gone public.
 */
export function DraftsDrawer({
  prKey,
  drafts,
  deleting,
  bundle,
  onJump,
  onDelete,
  onArchiveMany,
  archived = [],
  onRestoreArchived,
  onDeleteArchived,
  onEdit,
  onQuote,
  deleted = [],
  onRestore,
  onUndoEdit,
  undoing,
  github,
  audience = "github",
  onAudienceChange,
  onMove,
  moving,
  onPublish,
  publishing,
  justPublished,
  error,
  onSendToChat,
  chatBusy,
  onFinishReview,
  unsaved = [],
  onResumeUnsaved,
  onDiscardUnsaved,
}: {
  drafts: DraftComment[];
  /** comment boxes put away with text in them (lib/unsavedDrafts.ts) */
  unsaved?: readonly UnsavedDraft[];
  onResumeUnsaved?: (u: UnsavedDraft) => void;
  onDiscardUnsaved?: (u: UnsavedDraft) => void;
  /** the PR's GitHub review threads, with the reader's filters */
  github?: DrawerThreads;
  /** the server's trash; drafts the chat deleted get a restore notice */
  deleted?: DeletedComment[];
  onRestore?: (id: string) => void;
  onUndoEdit?: (id: string) => void;
  /** a restore or undo is in flight */
  undoing?: boolean;
  /** the id of the draft whose delete is in flight */
  deleting?: string | null;
  /** the PR, for where its notes for agents go (the Amp integration) */
  prKey?: string;
  /** diff + PR identity the agent-facing markdown needs; omit to hide copying */
  bundle?: Omit<BundleSource, "comments">;
  onJump: (draft: DraftComment) => void;
  onDelete?: (draft: DraftComment) => void;
  /** bulk archive: "copy & archive", "archive picked up", a card's archive */
  onArchiveMany?: (ids: string[]) => Promise<unknown>;
  /** comments set aside, listed folded at the bottom */
  archived?: ArchivedComment[];
  onRestoreArchived?: (id: string) => void;
  onDeleteArchived?: (id: string) => void;
  onEdit?: EditComment;
  onQuote?: (ref: ChatRef) => void;
  /** the global switch: who new comments are for */
  audience?: CommentAudience;
  onAudienceChange?: (next: CommentAudience) => void;
  /** re-file a draft for the other audience */
  onMove?: (draft: DraftComment, audience: CommentAudience) => void;
  moving?: boolean;
  /** post one GitHub draft publicly, now */
  onPublish?: (draft: DraftComment) => void;
  /** the id of the draft whose "publish now" is in flight */
  publishing?: string | null;
  /** a draft that just went public: the list scrolls to where it landed */
  justPublished?: string | null;
  /** the last action on one draft the server refused, shown under its card */
  error?: CommentActionError | null;
  /** hand the notes for the agent to the review chat, as one message */
  onSendToChat?: (notes: DraftComment[]) => void;
  chatBusy?: boolean;
  /** open the finish-review panel */
  onFinishReview?: () => void;
}) {
  // Two audiences, each its own section: the review (GitHub) in the lifecycle
  // order, then the notes for an agent. Within a bucket the ordering matches
  // the agent-export bundle — same comparator, so the drawer and "copy for
  // agent" can never read differently.
  const forGithub = drafts.filter((d) => !isForAgent(d));
  const notes = drafts.filter(isForAgent).sort(compareCommentOrder);
  const pickedUp = notes.filter((d) => d.pickedUp && (d.status ?? "draft") === "draft");
  const local = forGithub.filter((d) => (d.status ?? "draft") === "draft").sort(compareCommentOrder);
  const pushed = forGithub.filter((d) => d.status === "pushed").sort(compareCommentOrder);
  const submitted = forGithub.filter((d) => d.status === "submitted").sort(compareCommentOrder);
  const unsent = local.length + pushed.length;
  // Dismissing a notice only hides it here; the draft stays restorable until
  // the server's trash lets it go.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const chatDeleted = onRestore ? agentDeletedDrafts(deleted, dismissed) : [];
  const threadCount = github ? drawerThreads(github.threads).length : 0;
  const cardActions = {
    onEdit,
    onDelete,
    onArchive: onArchiveMany ? (d: DraftComment) => void onArchiveMany([d.id]) : undefined,
    deleting,
    onQuote,
    exportCtx: bundle?.ctx,
    onUndoEdit,
    undoing,
    onMove,
    moving,
    onPublish,
    publishing,
    error,
  };
  // A published draft leaves "Drafts" for "Submitted", often below the fold:
  // follow it there, or it reads as lost. Keyed on the list too, since the
  // move happens on the refetch after the success that named the id.
  const landedRef = useRef<HTMLLIElement>(null);
  const landedInSubmitted = Boolean(justPublished && submitted.some((d) => d.id === justPublished));
  useEffect(() => {
    if (landedInSubmitted) landedRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [landedInSubmitted]);
  const cards = (list: DraftComment[]) => (
    <ul className="flex flex-col gap-1.5">
      {list.map((d) => (
        <li key={d.id} ref={d.id === justPublished ? landedRef : undefined}>
          <CommentCard
            comment={d}
            anchor={{ label: commentAnchorLabel(d), onJump: () => onJump(d) }}
            actions={cardActions}
            highlight={d.id === justPublished && d.status === "submitted"}
          />
        </li>
      ))}
    </ul>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="comments-panel">
      {/* One line: who a new comment is for. The counts are on the tab and on
          each group; the thread filters are in the view options. */}
      {onAudienceChange ? (
        <div
          className="flex flex-none items-center gap-2 border-b px-3 py-2 text-2xs"
          style={{ borderColor: "var(--border)", color: "var(--fg-faint)" }}
        >
          <UiText>New comments go to</UiText>
          <AudienceSwitch value={audience} onChange={onAudienceChange} testId="drawer-audience" />
        </div>
      ) : null}
      {chatDeleted.length ? (
        <ul className="flex-none border-b" style={{ borderColor: "var(--border)" }}>
          {chatDeleted.map((d) => (
            <li
              key={d.id}
              data-testid={`agent-deleted-${d.id}`}
              className="flex items-center gap-1.5 px-3 py-1.5 text-2xs"
              style={{ background: "var(--bg-inset)", color: "var(--fg-muted)" }}
            >
              <span className="min-w-0 flex-1 truncate" data-tip={d.body}>
                <AgentName actor={d.deletedBy} /> <UiText>deleted a draft on</UiText>{" "}
                <span className="font-mono">{commentAnchorLabel(d)}</span>
              </span>
              <button
                type="button"
                data-testid={`restore-${d.id}`}
                className="flex-none underline"
                disabled={undoing}
                onClick={() => onRestore?.(d.id)}
              >
                <UiText>undo</UiText>
              </button>
              <button
                type="button"
                className="flex-none"
                style={{ color: "var(--fg-faint)" }}
                data-tip="Dismiss"
                aria-label="Dismiss"
                onClick={() => setDismissed((cur) => new Set([...cur, d.id]))}
              >
                <IconClose width={9} height={9} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="quiet-scroll flex-1 overflow-auto">
        {drafts.length === 0 && threadCount === 0 && archived.length === 0 && unsaved.length === 0 ? (
          <p className="p-3 text-xs leading-5" style={{ color: "var(--fg-faint)" }}>
            <UiText>No comments yet. Hover a diff line and press the + button to write one, or use the file header to comment on a whole file.</UiText>
          </p>
        ) : (
          <div className="flex flex-col gap-4 p-2.5">
            {unsaved.length && onResumeUnsaved ? (
              <UnsavedSection unsaved={unsaved} onResume={onResumeUnsaved} onDiscard={onDiscardUnsaved} />
            ) : null}
            {forGithub.length ? (
              <section data-testid="drawer-section-github" className="flex flex-col gap-2.5">
                <DrawerSectionTitle
                  ink="var(--accent)"
                  icon={<IconGithub width={12} height={12} />}
                  title="For GitHub"
                  count={forGithub.length}
                  hint="Your review"
                />
                {(
                  [
                    ["Drafts", "Only on this machine", local],
                    ["Pushed", "In your pending review on GitHub", pushed],
                    ["Submitted", "Public on GitHub", submitted],
                  ] as const
                )
                  .filter(([, , list]) => list.length)
                  .map(([title, hint, list]) => (
                    <section key={title} data-testid={`drawer-group-${title.toLowerCase()}`}>
                      <h4 className="mb-1.5 flex items-baseline gap-1.5 px-0.5 text-2xs" data-tip={hint}>
                        <span className="font-medium" style={{ color: "var(--fg-muted)" }}>
                          <UiText>{title}</UiText>
                        </span>
                        <span className="tabular-nums" style={{ color: "var(--fg-faint)" }}>
                          {list.length}
                        </span>
                      </h4>
                      {cards(list)}
                    </section>
                  ))}
                {onFinishReview && unsent > 0 ? (
                  <div className="flex items-center gap-2 px-0.5 text-2xs" style={{ color: "var(--fg-faint)" }}>
                    <UiText className="min-w-0 flex-1 truncate">
                      {`${unsent} ${unsent === 1 ? "comment goes" : "comments go"} out with the review`}
                    </UiText>
                    <button type="button" className="btn flex-none" data-testid="drawer-finish-review" onClick={onFinishReview}>
                      <IconCheck width={11} height={11} />
                      <UiText>finish review</UiText>
                    </button>
                  </div>
                ) : null}
              </section>
            ) : null}
            {notes.length ? (
              <section data-testid="drawer-section-agent" className="flex flex-col gap-2">
                <DrawerSectionTitle
                  ink="var(--agent)"
                  icon={<IconSparkles width={12} height={12} />}
                  title="For agent"
                  count={notes.length}
                  hint="Never sent to GitHub"
                />
                {bundle ? (
                  <div className="flex flex-wrap items-center gap-1.5 px-0.5">
                    <CopyBundleControls
                      testId="copy-bundle-drawer"
                      source={{ ...bundle, comments: notes }}
                      onArchiveCopied={onArchiveMany}
                    />
                    {onSendToChat ? (
                      <button
                        type="button"
                        className="btn"
                        data-testid="drawer-send-to-chat"
                        data-tip={
                          chatBusy
                            ? "Queued for the chat; sent when it finishes"
                            : "Hand these notes to the chat as one message, each note attached"
                        }
                        onClick={() => onSendToChat(notes)}
                      >
                        <IconSend width={11} height={11} />
                        <UiText>{chatBusy ? "queue for chat" : "send to chat"}</UiText>
                      </button>
                    ) : null}
                    {onArchiveMany && pickedUp.length ? (
                      <button
                        type="button"
                        className="btn"
                        data-testid="drawer-archive-picked-up"
                        data-tip={`Archive the ${pickedUp.length} ${pickedUp.length === 1 ? "note" : "notes"} an agent already picked up`}
                        onClick={() => void onArchiveMany(pickedUp.map((d) => d.id))}
                      >
                        <IconArchive width={11} height={11} />
                        <UiText>{`archive picked up (${pickedUp.length})`}</UiText>
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {prKey ? <AmpThreadLine prKey={prKey} pending={notes.length - pickedUp.length} /> : null}
                {cards(notes)}
              </section>
            ) : null}
            {archived.length ? (
              <ArchivedSection archived={archived} onRestore={onRestoreArchived} onDelete={onDeleteArchived} />
            ) : null}
            {github && threadCount ? <GithubThreadsSection github={github} /> : null}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Boxes put away mid-sentence, newest first: not drafts yet, only in this
 * browser. A row reopens its box where it was; the × lets the text go.
 */
function UnsavedSection({
  unsaved,
  onResume,
  onDiscard,
}: {
  unsaved: readonly UnsavedDraft[];
  onResume: (u: UnsavedDraft) => void;
  onDiscard?: (u: UnsavedDraft) => void;
}) {
  return (
    <section data-testid="drawer-section-unsaved" className="flex flex-col gap-1.5">
      <DrawerSectionTitle
        ink="var(--fg-muted)"
        icon={<IconEdit width={12} height={12} />}
        title="Unsaved"
        count={unsaved.length}
        hint="Started and not saved: only in this browser until you save them"
      />
      <ul className="flex flex-col gap-1">
        {unsaved.map((u) => {
          const key = targetKey(u.target);
          const where = commentAnchorLabel(u.target);
          return (
            <li
              key={key}
              data-testid="unsaved-draft"
              className="group flex items-start gap-1.5 rounded-md border border-dashed px-2 py-1.5 text-2xs hover:bg-[var(--bg-hover)]"
              style={{ borderColor: "var(--border-strong)" }}
            >
              <button
                type="button"
                className="min-w-0 flex-1 text-left"
                data-tip="Keep writing"
                onClick={() => onResume(u)}
              >
                <span className="block truncate font-mono" style={{ color: "var(--fg-faint)" }}>
                  {where}
                  {u.target.inReplyTo ? <UiText>{` · reply to ${u.target.replyTo ?? "a thread"}`}</UiText> : null}
                </span>
                <span className="line-clamp-2 block text-xs leading-4" style={{ color: "var(--fg)" }}>
                  {u.body}
                </span>
              </button>
              {onDiscard ? (
                <RowAction tip="Discard" testId="unsaved-discard" onClick={() => onDiscard(u)}>
                  <IconTrash width={11} height={11} />
                </RowAction>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Comments set aside, newest first, folded until opened: out of the review,
 * kept until restored (back as a draft) or deleted for good.
 */
function ArchivedSection({
  archived,
  onRestore,
  onDelete,
}: {
  archived: ArchivedComment[];
  onRestore?: (id: string) => void;
  onDelete?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const list = [...archived].sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
  return (
    <section data-testid="drawer-section-archived" className="flex flex-col gap-1.5">
      <button
        type="button"
        className="flex items-center gap-1.5 px-0.5 text-xs"
        aria-expanded={open}
        data-testid="drawer-archived-toggle"
        data-tip="Set aside: out of the review until you restore or delete them"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex flex-none" style={{ color: "var(--fg-muted)" }}>
          <IconChevron width={11} height={11} open={open} />
        </span>
        <span className="font-semibold" style={{ color: "var(--fg-muted)" }}>
          <UiText>Archived</UiText>
        </span>
        <span className="text-2xs tabular-nums" style={{ color: "var(--fg-faint)" }}>
          {archived.length}
        </span>
      </button>
      {open ? (
        <ul className="flex flex-col gap-1">
          {list.map((c) => (
            <li
              key={c.id}
              data-testid={`archived-${c.id}`}
              className="flex items-start gap-2 rounded-md px-2 py-1.5 text-xs"
              style={{ background: "var(--bg-inset)" }}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate font-mono text-2xs" style={{ color: "var(--fg-faint)" }} data-tip={commentAnchorLabel(c)}>
                  {isForAgent(c) ? <><UiText>for agent</UiText>{" · "}</> : ""}
                  {commentAnchorLabel(c)}
                </span>
                <span className="line-clamp-2" style={{ color: "var(--fg-muted)" }} data-tip={c.body}>
                  {c.body}
                </span>
              </span>
              {onRestore ? (
                <button
                  type="button"
                  className="btn flex-none"
                  data-testid={`archived-restore-${c.id}`}
                  data-tip="Back into the review, as a draft"
                  onClick={() => onRestore(c.id)}
                >
                  <UiText>restore</UiText>
                </button>
              ) : null}
              {onDelete ? (
                <IconAction
                  tip="Delete for good"
                  testId={`archived-delete-${c.id}`}
                  danger
                  onClick={() => onDelete(c.id)}
                >
                  <IconTrash width={11} height={11} />
                </IconAction>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** A drawer section's title, in its audience's colour; its hint is on hover. */
function DrawerSectionTitle({
  ink,
  icon,
  title,
  count,
  hint,
}: {
  ink: string;
  icon: ReactNode;
  title: string;
  count: number;
  hint: string;
}) {
  return (
    <h3 className="flex items-center gap-1.5 px-0.5 text-xs" data-tip={hint}>
      <span className="flex flex-none" style={{ color: ink }}>
        {icon}
      </span>
      <span className="font-semibold" style={{ color: ink }}>
        <UiText>{title}</UiText>
      </span>
      <span className="text-2xs tabular-nums" style={{ color: "var(--fg-faint)" }}>
        {count}
      </span>
    </h3>
  );
}

/** What the drawer's "On GitHub" group needs: the threads, the filters, a jump. */
export interface DrawerThreads extends ReactionActions {
  threads: RemoteThread[];
  /** authors of the PR's reviews and conversation comments (post-only bots) */
  posts?: readonly RemoteAuthor[];
  filters: ThreadFilters;
  onShowResolved: (v: boolean) => void;
  onShowAiReviewers: (v: boolean) => void;
  onBotHidden: (key: string, hidden: boolean) => void;
  onJump: (thread: RemoteThread) => void;
  /** the diff, so a copied thread carries the code it is about */
  exportCtx?: DiffContext;
  /** open the composer as a reply to this thread, at the thread */
  onReply?: (thread: RemoteThread) => void;
  onResolve?: (thread: RemoteThread, resolved: boolean) => void;
  /** the id of the thread whose resolve/unresolve is in flight */
  resolving?: string | null;
  /** the thread whose last resolve/unresolve the server refused, and why */
  resolveError?: { id: string; message: string } | null;
}

/**
 * Everyone's threads on the PR, by who started them: people first, then each
 * AI reviewer with its own count (and a one-click "hide"). Unresolved first
 * within a group; resolved ones leave when the reader hides resolved threads.
 */
function GithubThreadsSection({ github }: { github: DrawerThreads }) {
  const { filters } = github;
  const groups = groupThreadsByAuthor(drawerThreads(github.threads));
  return (
    <section data-testid="drawer-group-github">
      <h3 className="mb-1.5 flex items-baseline gap-1.5 px-0.5 text-2xs">
        <span className="font-semibold" style={{ color: "var(--fg-muted)" }}>
          <UiText>On GitHub</UiText>
        </span>
        <span className="tabular-nums" style={{ color: "var(--fg-faint)" }}>
          {drawerThreads(github.threads).length}
        </span>
        <span className="truncate" style={{ color: "var(--fg-faint)" }}>
          · <UiText>Everyone's review threads</UiText>
        </span>
      </h3>
      <div className="flex flex-col gap-2.5">
        {groups.map((g) => {
          const hidden = g.bot && isBotHidden(g.key, filters);
          const shown = filters.showResolved ? g.threads : g.threads.filter((t) => !t.isResolved);
          const open = g.threads.filter((t) => !t.isResolved).length;
          return (
            <div key={g.key} data-testid={`drawer-threads-${g.key}`}>
              <div className="mb-1 flex items-center gap-1.5 px-0.5 text-2xs">
                <span className="font-medium" style={{ color: g.bot ? "var(--bot)" : "var(--fg-muted)" }}>
                  {g.bot ? g.label : <UiText>{g.label}</UiText>}
                </span>
                {g.bot ? <BotChip /> : null}
                <span className="tabular-nums" style={{ color: "var(--fg-faint)" }} data-tip={`${open} unresolved of ${g.threads.length}`}>
                  {open}/{g.threads.length} <UiText>open</UiText>
                </span>
                {g.bot ? (
                  <button
                    type="button"
                    data-testid={`drawer-bot-toggle-${g.key}`}
                    className="ml-auto underline"
                    style={{ color: "var(--fg-faint)" }}
                    disabled={hidden && !filters.showAiReviewers}
                    data-tip={
                      hidden
                        ? filters.showAiReviewers
                          ? `Show ${g.label}'s threads again`
                          : "AI reviewers are hidden; turn them on in the filters"
                        : `Hide every thread ${g.label} started`
                    }
                    onClick={() => github.onBotHidden(g.key, !hidden)}
                  >
                    <UiText>{hidden ? (filters.showAiReviewers ? "show" : "hidden") : "hide this bot"}</UiText>
                  </button>
                ) : null}
              </div>
              {hidden ? null : shown.length === 0 ? (
                <p className="px-0.5 text-2xs" style={{ color: "var(--fg-faint)" }}>
                  <UiText>All resolved.</UiText>
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {shown.map((t) => (
                    <li key={t.id}>
                      <GithubThreadRow thread={t} github={github} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * One thread in the drawer: click shows it in the diff; hovering reveals what
 * can be done to it from here (copy with its code, reply, resolve) so the
 * reader need not go to the diff for the routine moves.
 */
function GithubThreadRow({ thread, github }: { thread: RemoteThread; github: DrawerThreads }) {
  const root = thread.comments[0];
  const author = authorOf({ kind: "remote", comment: root });
  const line = thread.line ?? thread.originalLine;
  const lines = lineLabel({ line, startLine: thread.startLine ?? thread.originalStartLine });
  const where = `${thread.path.slice(thread.path.lastIndexOf("/") + 1)}${
    thread.subjectType === "file" || line === null ? "" : `:${lines}`
  }`;
  const replies = thread.comments.length - 1;
  const busy = github.resolving === thread.id;
  const canResolve = thread.isResolved ? thread.viewerCanUnresolve : thread.viewerCanResolve;
  const resolveError = github.resolveError?.id === thread.id ? github.resolveError.message : null;
  const actions = [
    <ReactionPicker key="react" comment={root} onReact={github.onReact} reacting={github.reacting}
      renderButton={(open, disabled) => (
        <RowAction testId={`react-${root.id}`} tip="Add a reaction on GitHub" disabled={disabled} onClick={open}><IconReact width={11} height={11} /></RowAction>
      )} />,
    github.exportCtx ? (
      <CopyForAgentButton
        key="copy"
        iconOnly
        testId={`drawer-thread-copy-${thread.id}`}
        tip={`Copy the thread with its code${replies ? ", replies included" : ""}`}
        text={() => formatRemoteThread(thread, github.exportCtx!)}
      />
    ) : null,
    github.onReply && thread.viewerCanReply ? (
      <RowAction key="reply" testId={`drawer-thread-reply-${thread.id}`} tip="Reply in this thread" onClick={() => github.onReply!(thread)}>
        <IconReply width={11} height={11} />
      </RowAction>
    ) : null,
    github.onResolve && canResolve ? (
      <RowAction
        key="resolve"
        testId={`drawer-thread-resolve-${thread.id}`}
        tip={busy ? (thread.isResolved ? "Unresolving…" : "Resolving…") : thread.isResolved ? "Mark unresolved on GitHub" : "Resolve on GitHub, right away"}
        disabled={busy}
        active={thread.isResolved}
        onClick={() => github.onResolve!(thread, !thread.isResolved)}
      >
        <IconCheck width={11} height={11} />
      </RowAction>
    ) : null,
  ].filter(Boolean);
  return (
    <div className="group/row relative">
    <button
      type="button"
      data-testid={`drawer-thread-${thread.id}`}
      className="block w-full rounded-md px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
      style={{
        border: "1px solid var(--border)",
        background: "var(--bg)",
        opacity: thread.isResolved ? 0.7 : undefined,
      }}
      data-tip={
        thread.isOutdated
          ? `${thread.path}: outdated, the line it was on has changed since. It waits at the top of the file in the diff`
          : `${thread.path}${line !== null && thread.subjectType !== "file" ? `:${lines}` : ""}; show it in the diff`
      }
      onClick={() => github.onJump(thread)}
    >
      <span className="flex items-center gap-1.5 text-2xs">
        {thread.isResolved ? (
          <IconCheck width={10} height={10} style={{ color: "var(--ok)", flex: "none" }} aria-label="resolved" />
        ) : null}
        <span className="min-w-0 truncate font-mono" style={{ color: "var(--fg-muted)" }}>
          {where}
        </span>
        {root.reactions?.map((r) => (
          <span key={r.content} className="flex-none" data-testid={`reaction-${r.content}`} data-mine={String(r.mine)}
            style={{ color: r.mine ? "var(--accent)" : "var(--fg-muted)" }}>
            {REACTION_EMOJI[r.content]}{r.count}
          </span>
        ))}
        {thread.isOutdated ? (
          <span className="flex-none" style={{ color: "var(--warn)" }}>
            <UiText>outdated</UiText>
          </span>
        ) : null}
        <span className="ml-auto flex-none tabular-nums" style={{ color: "var(--fg-faint)" }}>
          {replies ? <UiText>{`${replies} ${replies === 1 ? "reply" : "replies"}`}</UiText> : ""}
        </span>
      </span>
      <span className="mt-0.5 block truncate text-xs" style={{ color: "var(--fg)" }}>
        {author.kind === "bot" ? null : (
          <span className="font-medium" style={{ color: "var(--fg-muted)" }}>
            {author.kind === "you" ? <UiText>you</UiText> : root.author.login}:{" "}
          </span>
        )}
        {excerpt(root.body, 120)}
      </span>
    </button>
      {actions.length ? (
        <span
          data-testid={`drawer-thread-actions-${thread.id}`}
          className="absolute right-1.5 top-1 flex items-center gap-0.5 rounded px-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/row:opacity-100"
          style={{ background: "var(--bg-hover)" }}
        >
          {actions}
        </span>
      ) : null}
      <ReactionError comment={root} reactionError={github.reactionError} />
      {resolveError ? (
        <p className="px-1 pt-0.5 text-2xs leading-4" role="alert" data-testid={`drawer-thread-error-${thread.id}`} style={{ color: "var(--risk)" }}>
          {resolveError}
        </p>
      ) : null}
    </div>
  );
}

/** A small icon action on a drawer row; `active` paints it in the ok color (a resolved thread's check). */
function RowAction({
  onClick,
  tip,
  testId,
  disabled,
  active,
  children,
}: {
  onClick: () => void;
  tip: string;
  testId?: string;
  disabled?: boolean;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-tip={tip}
      aria-label={tip}
      disabled={disabled}
      className="flex-none rounded p-0.5 opacity-60 transition-opacity hover:opacity-100 disabled:opacity-40"
      style={{ color: active ? "var(--ok)" : "var(--fg-muted)" }}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}
