import fs from "node:fs";
import { EventEmitter } from "node:events";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  LEGACY_HARNESS,
  commentsPath,
  computeHunkId,
  disambiguate,
  ghAsync,
  loadState,
  priorRevisions,
  readFilesJson,
  stateRoot,
  type FileDiff,
  type Hunk,
  type PrKey,
} from "@reviewer/core";

/**
 * Local draft comments. Core has no comments module (SPEC's state dir only
 * defines meta/events/state/revisions), so these live alongside it as
 * `comments.json` in the PR's state dir — same durability story, just not
 * folded from events since they're a push-only local scratchpad.
 */
export const CommentSideSchema = z.enum(["LEFT", "RIGHT"]);
export type CommentSide = z.infer<typeof CommentSideSchema>;

/**
 * Three states, not two:
 *   draft     — local only, never sent anywhere.
 *   pushed    — present in the viewer's PENDING review on GitHub. Visible to
 *               nobody but the reviewer; still deletable/discardable.
 *   submitted — the review carrying it was submitted; now public.
 */
export const CommentStatusSchema = z.enum(["draft", "pushed", "submitted"]);
export type CommentStatus = z.infer<typeof CommentStatusSchema>;

/**
 * What the comment is attached to. GitHub calls this `subject_type` and models
 * the same two cases: a diff line, or the file as a whole. It is an explicit
 * discriminator rather than "line is absent -> file-level" so that a malformed
 * line comment can be rejected instead of silently becoming a file comment.
 */
/**
 * Who a comment is for. `github`: part of the reader's review, with the
 * draft → pushed → submitted lifecycle. `agent`: a note for a coding agent —
 * copied out of Purview, never sent to GitHub, so it only ever stays a draft.
 */
export const CommentAudienceSchema = z.enum(["github", "agent"]);
export type CommentAudience = z.infer<typeof CommentAudienceSchema>;

export const CommentSubjectTypeSchema = z.enum(["line", "file"]);
export type CommentSubjectType = z.infer<typeof CommentSubjectTypeSchema>;

/** An agent acting through the review chat, and which harness it ran on. */
export const AgentActorSchema = z.object({ agent: z.string().min(1) });
export type AgentActor = z.infer<typeof AgentActorSchema>;

/**
 * Who wrote or changed a comment: the reader ("you") or an agent in the
 * review chat (identified server-side by the `X-Purview-Actor: chat` header
 * its CLI calls carry — see `actorOf` in app.ts). Absent on disk means "you":
 * every comment written before the chat could write any was the reader's.
 * `"claude"`, the spelling before harness ids, reads as Claude Code's agent.
 */
export const CommentActorSchema = z.preprocess(
  (v) => (v === "claude" ? { agent: LEGACY_HARNESS } : v),
  z.union([z.literal("you"), AgentActorSchema]),
);
export type CommentActor = "you" | AgentActor;

/** Authorization asks this, never a display name. */
export function isAgentActor(actor: CommentActor | undefined): actor is AgentActor {
  return typeof actor === "object" && actor !== null;
}

/** One body a comment used to have, newest last. */
export const CommentBodyRevisionSchema = z.object({
  body: z.string(),
  /** the audience before this change, when an agent moved the draft */
  audience: CommentAudienceSchema.optional(),
  /** when this body was replaced */
  replacedAt: z.string(),
  /** who replaced it */
  replacedBy: CommentActorSchema,
});
export type CommentBodyRevision = z.infer<typeof CommentBodyRevisionSchema>;

/** Previous bodies kept per comment — an undo stack, not an audit log. */
export const COMMENT_HISTORY_CAP = 5;

/**
 * The stored/exposed shape *without* the subject invariant, so `.pick`/`.omit`
 * stay available (a refined schema is a ZodEffects and loses them). Everything
 * that validates rather than merely types goes through `subjectInvariant`.
 */
export const PickedUpSchema = z.object({
  at: z.string().datetime(),
  by: z.string().min(1),
  /** the body the agent received; absent on marks from before it was kept (read as the comment's body) */
  body: z.string().optional(),
});
export type PickedUp = z.infer<typeof PickedUpSchema>;
/** A delivery the agent still holds but the note no longer matches: what it was handed, and when. */
export const PreviousPickupSchema = PickedUpSchema.extend({ body: z.string() });
export type PreviousPickup = z.infer<typeof PreviousPickupSchema>;
export const commentEvents = new EventEmitter();
commentEvents.setMaxListeners(0);

const CommentObjectSchema = z.object({
  id: z.string(),
  revision: z.number().int(),
  outdated: z.object({ line: z.number().int(), startLine: z.number().int().optional(), revision: z.number().int() }).optional(),
  file: z.string(),
  subjectType: CommentSubjectTypeSchema,
  /** Absent on file-level comments. On a multi-line comment, the LAST line of the range. */
  line: z.number().int().optional(),
  /** Absent on file-level comments. */
  side: CommentSideSchema.optional(),
  /**
   * A multi-line comment covers `startLine..line` inclusive, GitHub's own
   * model (`start_line`/`line`). Absent on a single-line comment — never
   * equal to `line`. The range lies inside one hunk, on one side.
   */
  startLine: z.number().int().optional(),
  /**
   * GitHub's `start_side`. In practice always `side` (a range on one side of
   * the diff), stored anyway so the wire shape round-trips faithfully.
   */
  startSide: CommentSideSchema.optional(),
  body: z.string().min(1),
  createdAt: z.string(),
  status: CommentStatusSchema,
  /** Absent in files from before audiences: read as "github" (see `normalize`). */
  audience: CommentAudienceSchema.optional(),
  pickedUp: PickedUpSchema.optional(),
  /**
   * Set when a picked-up note changed under the agent: edited (still for the
   * agent, delivered next as an edit of this body) or moved to GitHub
   * (delivered next as a withdrawal). Cleared once that is delivered.
   */
  previousPickup: PreviousPickupSchema.optional(),
  /**
   * REST id (databaseId) of the review comment on GitHub. Used by the REST
   * delete endpoint (`DELETE /pulls/comments/{id}`), which takes databaseId.
   */
  githubCommentId: z.number().int().optional(),
  /**
   * GraphQL node id of the *comment itself* (not the thread). Distinct from
   * `githubCommentId` — GraphQL mutations that take a comment id (e.g.
   * `updatePullRequestReviewComment`) want this opaque node id, not the REST
   * databaseId; sending the databaseId there fails against real GitHub.
   */
  githubCommentNodeId: z.string().optional(),
  /** GraphQL node id of the thread, when the comment was appended via GraphQL. */
  githubThreadId: z.string().optional(),
  /**
   * A reply to an existing GitHub review thread (its GraphQL node id). The
   * file/line/side are copied from the thread so the reply renders in place,
   * but they are display-only: GitHub anchors a reply by its thread, so the
   * diff checks and re-anchoring below leave replies alone (an outdated
   * thread's line is not in the diff at all).
   */
  inReplyTo: z.string().min(1).optional(),
  pushedAt: z.string().optional(),
  submittedAt: z.string().optional(),
  /** Set whenever the body is edited after creation. Absent on untouched comments. */
  updatedAt: z.string().optional(),
  /** Who created it; absent = "you" (see CommentActorSchema). */
  author: CommentActorSchema.optional(),
  /** Who made the latest body edit still in effect; absent = never edited (or undone). */
  lastEditedBy: CommentActorSchema.optional(),
  /**
   * Bodies this comment had before its edits, oldest first, capped at
   * COMMENT_HISTORY_CAP. Popped by `undoCommentEdit`.
   */
  history: z.array(CommentBodyRevisionSchema).optional(),
});

/**
 * `subjectType` decides which of `line`/`side` are legal — both, or neither —
 * and a range (`startLine`) is only legal on a line comment, ahead of `line`
 * and on the same side.
 */
function subjectInvariant(
  v: {
    subjectType: CommentSubjectType;
    line?: number;
    side?: CommentSide;
    startLine?: number;
    startSide?: CommentSide;
  },
  ctx: z.RefinementCtx,
): void {
  if (v.subjectType === "file") {
    if (v.line !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["line"],
        message: "A file-level comment must not carry a line",
      });
    }
    if (v.side !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["side"],
        message: "A file-level comment must not carry a side",
      });
    }
    if (v.startLine !== undefined || v.startSide !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["startLine"],
        message: "A file-level comment must not carry a line range",
      });
    }
    return;
  }
  if (v.line === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["line"],
      message: "A line comment requires a line",
    });
  }
  if (v.side === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["side"],
      message: "A line comment requires a side (LEFT or RIGHT)",
    });
  }
  if (v.startLine !== undefined && v.line !== undefined && v.startLine >= v.line) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["startLine"],
      message: "A multi-line comment's startLine must come before its line",
    });
  }
  if (v.startSide !== undefined && v.side !== undefined && v.startSide !== v.side) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["startSide"],
      message: "A multi-line comment must stay on one side of the diff",
    });
  }
  if (v.startSide !== undefined && v.startLine === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["startSide"],
      message: "startSide requires a startLine",
    });
  }
}

/** `path:12–18` for a range, `path:18` for one line, `path` for the whole file. */
export function commentPosition(
  c: Pick<Comment, "file" | "subjectType" | "line" | "startLine">,
): string {
  if (c.subjectType === "file" || c.line === undefined) return c.file;
  return `${c.file}:${c.startLine !== undefined ? `${c.startLine}–` : ""}${c.line}`;
}

export const CommentSchema = CommentObjectSchema.superRefine(subjectInvariant);
export type Comment = z.infer<typeof CommentObjectSchema>;

/** Narrow helper for the many call sites that only care about the two cases. */
export function isFileLevel(c: Pick<Comment, "subjectType">): boolean {
  return c.subjectType === "file";
}

export interface AgentChangeRefusal {
  code: "not_draft";
  message: string;
}

/**
 * Why an agent may not edit or delete `target`, or undefined when it may.
 * Any draft is fair game, the reader's included: an edit keeps the previous
 * text and marks the agent as its editor (the drafts panel offers an undo),
 * and a deletion goes to the trash. What is in the reader's pending review
 * or public on GitHub is theirs alone. One rule for the in-app agent's tools
 * and the external agent routes.
 */
export function agentChangeRefusal(
  target: Pick<Comment, "id" | "status">,
): AgentChangeRefusal | undefined {
  if (target.status !== "draft") {
    return { code: "not_draft", message: `Only drafts may be changed; comment ${target.id} is ${target.status}.` };
  }
  return undefined;
}

/**
 * What's actually on disk may predate the three-state vocabulary, where
 * "submitted" meant "pushed into a pending review" — and may predate
 * `subjectType` entirely. Parse loosely, then normalize. `submittedAt` is the
 * status discriminator: only a genuine submit (which always stamps it) keeps
 * the "submitted" status through a read.
 */
const StoredCommentSchema = CommentObjectSchema.omit({
  revision: true,
  status: true,
  subjectType: true,
}).extend({
  revision: z.number().int().optional(),
  status: z.string(),
  /** Absent in every comments.json written before file-level comments existed. */
  subjectType: CommentSubjectTypeSchema.optional(),
});

/**
 * Creation input. `subjectType` may be omitted, in which case it is inferred
 * from the presence of `line` — so the pre-existing `{file, line, side, body}`
 * body keeps working unchanged, and `{file, body}` means "the whole file".
 * An explicit `subjectType` is authoritative and is validated against the
 * other fields rather than quietly overridden.
 */
export const NewCommentSchema = z
  .object({
    file: z.string().min(1),
    subjectType: CommentSubjectTypeSchema.optional(),
    line: z.number().int().optional(),
    side: CommentSideSchema.optional(),
    /** first line of a multi-line comment (`startLine..line`); omit for one line */
    startLine: z.number().int().optional(),
    /** defaults to `side` — a range never straddles the two sides */
    startSide: CommentSideSchema.optional(),
    body: z.string().min(1),
    /** reply to this GitHub thread (node id) rather than start a new one */
    inReplyTo: z.string().min(1).optional(),
    /** omitted → the caller's default (the app's switch) */
    audience: CommentAudienceSchema.optional(),
  })
  .transform((v) => {
    // A "range" of one line is a single-line comment; say so in the stored
    // shape rather than carrying a redundant startLine around.
    const { startLine: rawStart, startSide: rawStartSide, ...rest } = v;
    const startLine = rawStart !== undefined && rawStart === v.line ? undefined : rawStart;
    return {
      ...rest,
      subjectType: v.subjectType ?? (v.line === undefined ? ("file" as const) : ("line" as const)),
      ...(startLine !== undefined ? { startLine, startSide: rawStartSide ?? v.side } : {}),
    };
  })
  .superRefine(subjectInvariant);
export type NewComment = z.infer<typeof NewCommentSchema>;

function normalize(raw: z.infer<typeof StoredCommentSchema>, currentRevision: number): Comment {
  const revision = raw.revision ?? currentRevision;
  let status: CommentStatus;
  if (raw.status === "submitted") {
    // Legacy value unless the submit path actually stamped a timestamp.
    status = raw.submittedAt ? "submitted" : "pushed";
  } else if (raw.status === "pushed") {
    status = "pushed";
  } else {
    status = "draft";
  }

  // Migration: comments written before file-level support have no
  // `subjectType` but always have a `line`, so "has a line" is the safe
  // reading. A stored comment that claims to be a line comment yet carries no
  // line is unrepresentable — degrade it to file-level rather than throwing
  // and taking the whole file down.
  const subjectType: CommentSubjectType =
    raw.subjectType === "file" || raw.line === undefined ? "file" : "line";
  // An agent note never reaches GitHub, so a stored status beyond "draft" is
  // unrepresentable; "github" is what every comment was before audiences.
  const audience: CommentAudience = raw.audience ?? "github";
  if (audience === "agent") status = "draft";
  if (subjectType === "file") {
    const { line: _line, side: _side, startLine: _start, startSide: _startSide, ...rest } = raw;
    return { ...rest, revision, subjectType, status, audience };
  }
  const side = raw.side ?? "RIGHT";
  // A range that does not precede its line is unrepresentable (GitHub rejects
  // it too); read it as the single-line comment it would have been.
  const { startLine: rawStart, startSide: _rawStartSide, ...rest } = raw;
  const startLine = rawStart !== undefined && rawStart < raw.line! ? rawStart : undefined;
  return {
    ...rest,
    revision,
    subjectType,
    line: raw.line,
    side,
    ...(startLine !== undefined ? { startLine, startSide: side } : {}),
    status,
    audience,
  };
}

export function readComments(key: PrKey, root = stateRoot()): Comment[] {
  const file = commentsPath(key, root);
  if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const stored = z.array(StoredCommentSchema).parse(raw);
  const revision = stored.some(c => c.revision === undefined) ? loadState(key, root).currentRevision : 0;
  const comments = stored.map(c => normalize(c, revision));
  if (stored.some(c => c.revision === undefined)) writeComments(key, comments, root);
  return comments;
}

export function writeComments(key: PrKey, comments: Comment[], root = stateRoot()): void {
  const file = commentsPath(key, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(comments, null, 2) + "\n", "utf8");
  commentEvents.emit("comments", { key });
}

export function addComment(
  key: PrKey,
  input: unknown,
  root = stateRoot(),
  actor: CommentActor = "you",
  defaultAudience: CommentAudience = "github",
): Comment {
  const parsed = NewCommentSchema.parse(input);
  const comment: Comment = {
    revision: loadState(key, root).currentRevision,
    id: randomUUID(),
    ...parsed,
    audience: parsed.audience ?? defaultAudience,
    createdAt: new Date().toISOString(),
    status: "draft",
    author: actor,
  };
  const comments = readComments(key, root);
  comments.push(comment);
  writeComments(key, comments, root);
  return comment;
}

export interface DeleteCommentResult {
  removed: boolean;
  /** the draft went to the trash and can be restored (see `restoreDeletedComment`) */
  trashed?: boolean;
  /** set when we tried to remove it from GitHub too */
  remote?: { attempted: true; ok: boolean; error?: string };
}

function hostArgs(host: string): string[] {
  return host && host !== "github.com" ? ["--hostname", host] : [];
}

/**
 * Take a `pushed` comment back out of the pending review on GitHub. Only
 * `pushed` comments are ours to retract: a `submitted` one is public, and
 * removing it silently on a local action would be a surprise. Reported,
 * never thrown (see `deleteComment`).
 */
async function retractPushed(key: PrKey, target: Comment): Promise<DeleteCommentResult["remote"]> {
  if (target.status !== "pushed" || target.githubCommentId === undefined) return undefined;
  try {
    await ghAsync([
      "api",
      "--method",
      "DELETE",
      ...hostArgs(key.host),
      `repos/${key.owner}/${key.repo}/pulls/comments/${target.githubCommentId}`,
    ]);
    return { attempted: true, ok: true };
  } catch (err) {
    return { attempted: true, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Deleting a `pushed` comment should also remove it from the pending review on
 * GitHub, but a failure there must never fail the request: the local drafts
 * file is the source of truth, and a stale pending comment is recoverable (the
 * reader can discard the pending review). The remote outcome is reported, not
 * thrown.
 */
export async function deleteComment(
  key: PrKey,
  id: string,
  root = stateRoot(),
  actor: CommentActor = "you",
): Promise<DeleteCommentResult> {
  const comments = readComments(key, root);
  const target = comments.find((c) => c.id === id);
  if (!target) return { removed: false };

  const remote = await retractPushed(key, target);

  // A draft never left this machine, so deleting it would lose the text for
  // good: it goes to the trash instead, restorable for a while. Pushed and
  // submitted comments already exist (or existed) on GitHub; restoring one as
  // a draft would duplicate it on the next push, so they are simply removed.
  const trashed = target.status === "draft";
  if (trashed) {
    const trash = readDeletedComments(key, root);
    trash.push({ ...target, deletedAt: new Date().toISOString(), deletedBy: actor });
    writeDeletedComments(key, trash, root);
  }

  writeComments(
    key,
    comments.filter((c) => c.id !== id),
    root,
  );
  return { removed: true, trashed, remote };
}

/* ------------------------------------------------------------------ trash */

/**
 * Deleted drafts live in their own file, `deleted-comments.json`, beside
 * `comments.json` — not as a flag inside it. Everything that reads
 * comments.json (push, submit, counts, re-anchoring, the chat's refs, the web)
 * then ignores them by construction; a `deletedAt` flag would need a filter
 * at every one of those call sites, and a missed one would push a deleted
 * comment to GitHub.
 *
 * Kept for DELETED_COMMENT_TTL_MS and at most DELETED_COMMENT_CAP entries
 * (oldest dropped first), purged whenever the trash is read.
 */
export const DELETED_COMMENT_TTL_MS = 24 * 60 * 60_000;
export const DELETED_COMMENT_CAP = 20;

export const DeletedCommentSchema = CommentObjectSchema.extend({
  deletedAt: z.string(),
  deletedBy: CommentActorSchema,
  /** when the agent was told this note it had picked up is withdrawn */
  withdrawnAt: z.string().optional(),
});
export type DeletedComment = z.infer<typeof DeletedCommentSchema>;

export function deletedCommentsPath(key: PrKey, root = stateRoot()): string {
  return path.join(path.dirname(commentsPath(key, root)), "deleted-comments.json");
}

/** The trash, purged of expired entries (the purge is written back). */
export function readDeletedComments(
  key: PrKey,
  root = stateRoot(),
  now = Date.now(),
): DeletedComment[] {
  const file = deletedCommentsPath(key, root);
  if (!fs.existsSync(file)) return [];
  let entries: DeletedComment[];
  try {
    entries = z.array(DeletedCommentSchema).parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    // The trash is a convenience; a corrupt one must never break comments.
    return [];
  }
  const kept = entries.filter((e) => now - Date.parse(e.deletedAt) < DELETED_COMMENT_TTL_MS);
  if (kept.length !== entries.length) writeDeletedComments(key, kept, root);
  return kept;
}

function writeDeletedComments(key: PrKey, entries: DeletedComment[], root = stateRoot()): void {
  const file = deletedCommentsPath(key, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify(entries.slice(-DELETED_COMMENT_CAP), null, 2) + "\n",
    "utf8",
  );
}

/** Put a trashed draft back, same id, still a draft. `undefined` when it is not in the trash. */
export function restoreDeletedComment(
  key: PrKey,
  id: string,
  root = stateRoot(),
): Comment | undefined {
  const trash = readDeletedComments(key, root);
  const entry = trash.find((e) => e.id === id);
  if (!entry) return undefined;
  const { deletedAt: _at, deletedBy: _by, withdrawnAt, ...comment } = entry;
  // Once the agent was told to drop it, a restored note is a new one to it.
  const restored: Comment = withdrawnAt
    ? { ...comment, status: "draft", pickedUp: undefined, previousPickup: undefined }
    : { ...comment, status: "draft" };
  const comments = readComments(key, root);
  if (!comments.some((c) => c.id === id)) comments.push(restored);
  writeComments(key, comments, root);
  writeDeletedComments(
    key,
    trash.filter((e) => e.id !== id),
    root,
  );
  return restored;
}

/* ---------------------------------------------------------------- archive */

/**
 * Archived comments are set aside, not gone: the notes handed to an agent,
 * a draft not worth sending yet. Their own file, `archived-comments.json`,
 * for the trash's reason: nothing that reads comments.json can push one by
 * mistake. Unlike the trash they stay until restored or deleted.
 */
export const ArchivedCommentSchema = CommentObjectSchema.extend({ archivedAt: z.string() });
export type ArchivedComment = z.infer<typeof ArchivedCommentSchema>;

export function archivedCommentsPath(key: PrKey, root = stateRoot()): string {
  return path.join(path.dirname(commentsPath(key, root)), "archived-comments.json");
}

export function readArchivedComments(key: PrKey, root = stateRoot()): ArchivedComment[] {
  const file = archivedCommentsPath(key, root);
  if (!fs.existsSync(file)) return [];
  return z.array(ArchivedCommentSchema).parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

function writeArchivedComments(key: PrKey, entries: ArchivedComment[], root = stateRoot()): void {
  const file = archivedCommentsPath(key, root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + "\n", "utf8");
  commentEvents.emit("comments", { key });
}

export interface ArchiveCommentsResult {
  archived: string[];
  /** submitted ones: public review history, never archived */
  skipped: string[];
  /** pushed ones GitHub would not take back; archived anyway (see `deleteComment`) */
  remoteErrors: string[];
}

/**
 * Archive comments by id. A pushed one leaves the pending review on GitHub
 * first and is archived as a draft, so restoring it pushes it again rather
 * than duplicating it.
 */
export async function archiveComments(key: PrKey, ids: string[], root = stateRoot()): Promise<ArchiveCommentsResult> {
  const wanted = new Set(ids);
  const targets = readComments(key, root).filter((c) => wanted.has(c.id));
  const result: ArchiveCommentsResult = { archived: [], skipped: [], remoteErrors: [] };
  const entries: ArchivedComment[] = [];
  const archivedAt = new Date().toISOString();
  for (const target of targets) {
    if (target.status === "submitted") {
      result.skipped.push(target.id);
      continue;
    }
    const remote = await retractPushed(key, target);
    if (remote && !remote.ok) result.remoteErrors.push(`${target.id}: ${remote.error ?? "failed"}`);
    const { githubCommentId, githubCommentNodeId, githubThreadId, pushedAt, ...rest } = target;
    entries.push({ ...rest, status: "draft", archivedAt });
    result.archived.push(target.id);
  }
  if (entries.length === 0) return result;
  const done = new Set(result.archived);
  // Re-read: the remote calls above may have given a concurrent edit time to land.
  writeComments(key, readComments(key, root).filter((c) => !done.has(c.id)), root);
  writeArchivedComments(key, [...readArchivedComments(key, root).filter((e) => !done.has(e.id)), ...entries], root);
  return result;
}

/** Put an archived comment back as a draft (same id). `undefined` when it is not archived. */
export function restoreArchivedComment(key: PrKey, id: string, root = stateRoot()): Comment | undefined {
  const archive = readArchivedComments(key, root);
  const entry = archive.find((e) => e.id === id);
  if (!entry) return undefined;
  const { archivedAt: _at, ...comment } = entry;
  const comments = readComments(key, root);
  if (!comments.some((c) => c.id === id)) comments.push(comment);
  writeComments(key, comments, root);
  writeArchivedComments(key, archive.filter((e) => e.id !== id), root);
  return comment;
}

/** Delete an archived comment for good. False when it is not archived. */
export function deleteArchivedComment(key: PrKey, id: string, root = stateRoot()): boolean {
  const archive = readArchivedComments(key, root);
  if (!archive.some((e) => e.id === id)) return false;
  writeArchivedComments(key, archive.filter((e) => e.id !== id), root);
  return true;
}

export interface UpdateCommentBodyResult {
  found: boolean;
  /** false when the new body equals the stored one — caller should treat as a no-op. */
  changed: boolean;
  comment?: Comment;
}

/**
 * Local-only body edit. Whether/how to reflect the change on GitHub is a
 * routing decision that depends on the comment's status (draft/pushed/
 * submitted), so that lives in the route handler; this just updates the
 * source of truth on disk and reports whether anything actually changed, so
 * callers can skip remote work on a true no-op edit.
 */
export function updateCommentBody(
  key: PrKey,
  id: string,
  body: string,
  root = stateRoot(),
  actor: CommentActor = "you",
): UpdateCommentBodyResult {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1) return { found: false, changed: false };
  const target = comments[idx];
  if (target.body === body) {
    return { found: true, changed: false, comment: target };
  }
  const now = new Date().toISOString();
  const history = [
    ...(target.history ?? []),
    { body: target.body, replacedAt: now, replacedBy: actor },
  ].slice(-COMMENT_HISTORY_CAP);
  const updated = settlePickup(target, { ...target, body, updatedAt: now, lastEditedBy: actor, history });
  const next = [...comments];
  next[idx] = updated;
  writeComments(key, next, root);
  return { found: true, changed: true, comment: updated };
}

export type UndoCommentEditResult =
  | { ok: true; comment: Comment }
  | { ok: false; reason: "not_found" | "no_history" | "not_draft" };

/**
 * Put back the body (and the audience, when the edit moved it) a comment had
 * before its latest edit. Drafts only: a
 * pushed comment's body also lives on GitHub, and undo is a local safety net,
 * not a second way to edit remotely (the regular edit route does that).
 */
export function undoCommentEdit(key: PrKey, id: string, root = stateRoot()): UndoCommentEditResult {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1) return { ok: false, reason: "not_found" };
  const target = comments[idx];
  if (target.status !== "draft") return { ok: false, reason: "not_draft" };
  const history = target.history ?? [];
  const last = history[history.length - 1];
  if (!last) return { ok: false, reason: "no_history" };
  const rest = history.slice(0, -1);
  const prev = rest[rest.length - 1];
  const { history: _h, lastEditedBy: _l, ...base } = target;
  const updated = settlePickup(target, {
    ...base,
    body: last.body,
    ...(last.audience ? { audience: last.audience } : {}),
    updatedAt: new Date().toISOString(),
    // Whoever made the edit before the one undone is now the latest editor.
    ...(prev ? { lastEditedBy: prev.replacedBy } : {}),
    ...(rest.length ? { history: rest } : {}),
  });
  const next = [...comments];
  next[idx] = updated;
  writeComments(key, next, root);
  return { ok: true, comment: updated };
}

export interface UpdateCommentPositionResult {
  found: boolean;
  /** false when the patch is a no-op (same line/file as stored) */
  changed: boolean;
  comment?: Comment;
}

/**
 * Local-only re-anchor of a draft comment's position, used both by the
 * "Suggest new anchor" apply step and by a reader manually dragging a comment
 * onto the right line. Callers are responsible for the draft-only and
 * in-diff invariants (the route validates against the current diff before
 * calling this) — this just moves the pointer and persists it.
 */
export function updateCommentPosition(
  key: PrKey,
  id: string,
  patch: { line?: number; file?: string },
  root = stateRoot(),
): UpdateCommentPositionResult {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1) return { found: false, changed: false };
  const target = comments[idx];
  const line = patch.line ?? target.line;
  const file = patch.file ?? target.file;
  if (line === target.line && file === target.file && !target.outdated) {
    return { found: true, changed: false, comment: target };
  }
  // A range moves as a whole: its first line shifts by the same amount as its
  // last. (The route has already checked the shifted range is in the diff.)
  const startLine =
    target.startLine !== undefined && line !== undefined && target.line !== undefined
      ? target.startLine + (line - target.line)
      : target.startLine;
  const updated: Comment = { ...target, revision: loadState(key, root).currentRevision, outdated: undefined, line, file, ...(startLine !== undefined ? { startLine } : {}) };
  const next = [...comments];
  next[idx] = updated;
  writeComments(key, next, root);
  return { found: true, changed: true, comment: updated };
}

/**
 * Mark comments as living in the pending review on GitHub. `body` is the text
 * as it went out when the push rewrote it (local attachment references
 * become GitHub asset URLs — see attachments.ts); it replaces the local body
 * without a history entry, since the reader never typed the difference.
 */
export function markPushed(
  key: PrKey,
  updates: {
    id: string;
    githubCommentId?: number;
    githubCommentNodeId?: string;
    githubThreadId?: string;
    body?: string;
  }[],
  root = stateRoot(),
): void {
  if (updates.length === 0) return;
  const byId = new Map(updates.map((u) => [u.id, u]));
  const now = new Date().toISOString();
  writeComments(
    key,
    readComments(key, root).map((c) => {
      const u = byId.get(c.id);
      if (!u) return c;
      return {
        ...c,
        status: "pushed" as const,
        pushedAt: now,
        body: u.body ?? c.body,
        githubCommentId: u.githubCommentId ?? c.githubCommentId,
        githubCommentNodeId: u.githubCommentNodeId ?? c.githubCommentNodeId,
        githubThreadId: u.githubThreadId ?? c.githubThreadId,
      };
    }),
    root,
  );
}

/** Persist a recovered GraphQL node id for a comment without touching anything else. */
export function setCommentNodeId(
  key: PrKey,
  id: string,
  githubCommentNodeId: string,
  root = stateRoot(),
): void {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1) return;
  const next = [...comments];
  next[idx] = { ...next[idx], githubCommentNodeId };
  writeComments(key, next, root);
}

/**
 * Replace a body without touching history or the edit stamps: the push-time
 * rewrite of attachment references (attachments.ts), applied after GitHub
 * accepted the rewritten text. Nothing the reader would want to undo.
 */
export function setCommentBody(key: PrKey, id: string, body: string, root = stateRoot()): void {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1 || comments[idx].body === body) return;
  const next = [...comments];
  next[idx] = { ...next[idx], body };
  writeComments(key, next, root);
}

/**
 * Every body that may still refer to an attachment: current texts, the
 * earlier ones undo can bring back, and deleted drafts still in the trash.
 * What `pruneAttachments` keeps alive.
 */
export function allCommentBodies(key: PrKey, root = stateRoot()): string[] {
  const live = readComments(key, root).flatMap((c) => [c.body, ...(c.history ?? []).map((h) => h.body)]);
  const trashed = readDeletedComments(key, root).flatMap((c) => [
    c.body,
    ...(c.history ?? []).map((h) => h.body),
  ]);
  const archived = readArchivedComments(key, root).flatMap((c) => [
    c.body,
    ...(c.history ?? []).map((h) => h.body),
  ]);
  return [...live, ...trashed, ...archived];
}

/** The review went public: every pushed comment went with it. */
export function markSubmitted(key: PrKey, ids: string[], root = stateRoot()): void {
  if (ids.length === 0) return;
  const set = new Set(ids);
  const now = new Date().toISOString();
  writeComments(
    key,
    readComments(key, root).map((c) =>
      set.has(c.id) ? { ...c, status: "submitted" as const, submittedAt: now } : c,
    ),
    root,
  );
}

/**
 * The pending review was discarded on GitHub, so anything we had pushed into
 * it no longer exists remotely — it becomes a local draft again.
 */
export function resetPushedToDraft(key: PrKey, root = stateRoot()): number {
  const comments = readComments(key, root);
  let reset = 0;
  const next = comments.map((c) => {
    if (c.status !== "pushed") return c;
    reset += 1;
    const { githubCommentId, githubCommentNodeId, githubThreadId, pushedAt, ...rest } = c;
    return { ...rest, status: "draft" as const };
  });
  if (reset > 0) writeComments(key, next, root);
  return reset;
}

export function commentCounts(comments: Comment[]) {
  return {
    /** GitHub drafts only: what a sync would push */
    draft: comments.filter((c) => c.status === "draft" && c.audience !== "agent").length,
    pushed: comments.filter((c) => c.status === "pushed").length,
    submitted: comments.filter((c) => c.status === "submitted").length,
    /** notes for an agent; never leave the machine */
    agent: comments.filter((c) => c.audience === "agent").length,
  };
}

/** Thrown by `setCommentAudience` on a comment that already left the machine. */
export class CommentNotDraftError extends Error {
  constructor(readonly comment: Comment) {
    super(
      `Only a draft can change audience; comment ${comment.id} is ${comment.status}` +
        (comment.status === "pushed" ? " (in your pending GitHub review)." : " (public on GitHub)."),
    );
  }
}

/**
 * Move a draft between "part of the review" and "note for an agent". Only a
 * draft can move: a pushed or submitted comment already exists on GitHub.
 * An agent's move is an edit like any other: stamped and undoable. The
 * reader's own toggle is one click back, so it leaves no history.
 * Returns the comment, or null when there is no such id.
 */
export function setCommentAudience(
  key: PrKey,
  id: string,
  audience: CommentAudience,
  root = stateRoot(),
  actor: CommentActor = "you",
): Comment | null {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const target = comments[idx];
  if (target.audience === audience) return target;
  if (target.status !== "draft") throw new CommentNotDraftError(target);
  const next = [...comments];
  next[idx] = settlePickup(target, { ...target, audience });
  if (actor !== "you") {
    const now = new Date().toISOString();
    next[idx] = {
      ...next[idx],
      updatedAt: now,
      lastEditedBy: actor,
      history: [
        ...(target.history ?? []),
        { body: target.body, audience: target.audience, replacedAt: now, replacedBy: actor },
      ].slice(-COMMENT_HISTORY_CAP),
    };
  }
  writeComments(key, next, root);
  return next[idx];
}

/** A standalone public comment went out: the draft is submitted, with its GitHub ids. */
export function markPublished(
  key: PrKey,
  id: string,
  github: { githubCommentId?: number; githubCommentNodeId?: string; body?: string },
  root = stateRoot(),
): Comment | null {
  const comments = readComments(key, root);
  const idx = comments.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const next = [...comments];
  next[idx] = {
    ...next[idx],
    status: "submitted",
    submittedAt: new Date().toISOString(),
    body: github.body ?? next[idx].body,
    githubCommentId: github.githubCommentId ?? next[idx].githubCommentId,
    githubCommentNodeId: github.githubCommentNodeId ?? next[idx].githubCommentNodeId,
  };
  writeComments(key, next, root);
  return next[idx];
}

/*
 * ------------------------------------------------------------- re-anchoring
 *
 * Draft comments are stored with an absolute file+line+side (see the module
 * doc comment above): unlike hunk *viewed state*, which core migrates across
 * revisions by content-derived hunk id (packages/core/src/migration.ts),
 * nothing re-anchors a draft when the PR gains a revision and the commented
 * line slides. A content-identical hunk keeps the same id across revisions
 * (packages/core/src/hunk-id.ts), so a within-hunk offset carries over
 * exactly — that's the fact this whole section leans on.
 */

/** Does `line` (on `side`) fall inside this hunk, in the revision it belongs to? */
function hunkAnchorsLine(hunk: Hunk, line: number, side: CommentSide): boolean {
  if (side === "RIGHT") {
    return hunk.newLines > 0 && line >= hunk.newStart && line < hunk.newStart + hunk.newLines;
  }
  return hunk.oldLines > 0 && line >= hunk.oldStart && line < hunk.oldStart + hunk.oldLines;
}

/**
 * The hunk (if any) that anchors `file:line` on `side`, in a given revision's
 * files. With `startLine` (a multi-line comment), the one hunk that anchors
 * the whole `startLine..line` range — GitHub refuses a range that straddles
 * two hunks, so one that does is "not in the diff" here too.
 */
export function findAnchoringHunk(
  files: FileDiff[],
  file: string,
  line: number,
  side: CommentSide,
  startLine?: number,
): Hunk | undefined {
  const f = files.find((f) => f.path === file);
  if (!f) return undefined;
  return f.hunks.find(
    (h) =>
      hunkAnchorsLine(h, line, side) && (startLine === undefined || hunkAnchorsLine(h, startLine, side)),
  );
}

/** `findAnchoringHunk` for a stored line comment, range and all. */
export function anchoringHunkOf(files: FileDiff[], c: Comment): Hunk | undefined {
  return findAnchoringHunk(files, c.file, c.line!, c.side!, c.startLine);
}

/**
 * id -> hunk+file for a revision's files, indexed under *both* the hunk's
 * actual id and — for a renamed file — the id it would have had under its
 * previous path. A hunk id bakes in the file path (hunk-id.ts), so a rename
 * alone changes every one of its hunks' ids even when the content is
 * unchanged; this recomputes what the id used to be so a hunk carried over
 * from before the rename is still reachable by its old id. Mirrors
 * migration.ts's `indexNew`, which solves the identical problem there.
 */
function indexByIdRenameAware(files: FileDiff[]): Map<string, { hunk: Hunk; file: string }> {
  const out = new Map<string, { hunk: Hunk; file: string }>();
  for (const f of files) {
    const matchPath = f.oldPath ?? f.path;
    const renamed = matchPath !== f.path;
    const seen = new Map<string, number>();
    for (const h of f.hunks) {
      out.set(h.id, { hunk: h, file: f.path });
      if (renamed) {
        const matchId = disambiguate(computeHunkId(matchPath, h.addedLines, h.removedLines), seen);
        out.set(matchId, { hunk: h, file: f.path });
      }
    }
  }
  return out;
}

export interface DraftCommentMove {
  id: string;
  file: string;
  fromLine: number;
  toLine: number;
  /** set only when the anchoring hunk now lives under a different path (rename) */
  toFile?: string;
  /** a multi-line comment's first line, before and after (absent on a single-line one) */
  fromStartLine?: number;
  toStartLine?: number;
}

/**
 * Re-anchor draft line comments that fell outside the diff when the PR moved
 * to a new revision.
 *
 * A comment that still anchors in the current revision is left alone. One
 * that doesn't is looked up in every prior revision still on record (a
 * discarded one is not history — see core's `priorRevisions`), newest first: the first
 * one where it *did* anchor gives us the hunk it was resting on. That hunk's
 * id is then looked up in the current revision (identical id => identical
 * added/removed lines, so the offset from the hunk's start transfers exactly)
 * — if found, the comment's line (and file, under a rename) is updated to the
 * same offset within the current hunk. If the id isn't found in the current
 * revision either (the hunk itself changed or vanished), the comment is left
 * untouched — there's nothing safe to do deterministically; see the agentic
 * fallback (`comment-reanchor.ts`) for that case.
 *
 * Best-effort by construction: any read failure (missing files.json for an
 * intermediate revision, etc.) just makes that revision unavailable to search,
 * never throws. `only` limits it to those comment ids (the ones Git could
 * not map).
 */
export function reanchorDraftComments(key: PrKey, root = stateRoot(), only?: ReadonlySet<string>): DraftCommentMove[] {
  const comments = readComments(key, root);
  // Replies are anchored by their thread, not by a line (see `inReplyTo`).
  // Both audiences: a fresh anchor helps the agent bundle as much as a push.
  const drafts = comments.filter(
    (c) => c.status === "draft" && c.subjectType === "line" && !c.inReplyTo && !c.outdated && (!only || only.has(c.id)),
  );
  if (drafts.length === 0) return [];

  const state = loadState(key, root);
  const currentRevision = state.currentRevision;
  const currentFiles = readFilesJson(key, currentRevision, root).files;

  const currentById = indexByIdRenameAware(currentFiles);

  const moves: DraftCommentMove[] = [];
  const byId = new Map(comments.map((c) => [c.id, c]));

  for (const draft of drafts) {
    const line = draft.line!;
    const side = draft.side!;
    if (anchoringHunkOf(currentFiles, draft)) continue;

    // A multi-line comment is looked up as a whole: the hunk must have held
    // both ends. One that only ever held one end gives no safe offset, so the
    // comment stays put and is reported as outside the diff rather than
    // quietly shrunk to the end that survived.
    let anchoringHunk: Hunk | undefined;
    for (const rev of priorRevisions(state)) {
      let files: FileDiff[];
      try {
        files = readFilesJson(key, rev, root).files;
      } catch {
        continue; // no files.json for this revision — tolerate and keep looking
      }
      const hunk = anchoringHunkOf(files, draft);
      if (hunk) {
        anchoringHunk = hunk;
        break;
      }
    }
    if (!anchoringHunk) continue; // never anchored anywhere we can see — leave it

    const current = currentById.get(anchoringHunk.id);
    if (!current) continue; // the hunk itself is gone from the current revision

    // Same id => same added/removed lines, so an offset into the hunk
    // transfers. Context lines are not part of the id, though: a hunk that
    // lost some can be shorter than it was, and an offset that fit before
    // can fall off its end — for a range, either end. Leave such a comment
    // alone (it is then reported as outside the diff) rather than move it
    // somewhere it does not anchor, or shrink it to the end that survived.
    const shift =
      side === "RIGHT"
        ? current.hunk.newStart - anchoringHunk.newStart
        : current.hunk.oldStart - anchoringHunk.oldStart;
    const toLine = line + shift;
    const toStartLine = draft.startLine !== undefined ? draft.startLine + shift : undefined;
    if (!hunkAnchorsLine(current.hunk, toLine, side)) continue;
    if (toStartLine !== undefined && !hunkAnchorsLine(current.hunk, toStartLine, side)) continue;
    const toFile = current.file !== draft.file ? current.file : undefined;
    const range = toStartLine !== undefined ? { fromStartLine: draft.startLine!, toStartLine } : {};

    byId.set(draft.id, {
      ...draft,
      revision: currentRevision,
      line: toLine,
      file: toFile ?? draft.file,
      ...(range.toStartLine !== undefined ? { startLine: range.toStartLine } : {}),
    });
    moves.push({ id: draft.id, file: draft.file, fromLine: line, toLine, toFile, ...range });
  }

  if (moves.length > 0) {
    writeComments(key, comments.map((c) => byId.get(c.id) ?? c), root);
  }
  return moves;
}

/**
 * Draft line comments that don't anchor into the current revision's diff —
 * what `reanchorDraftComments` couldn't fix deterministically. Used to fail a
 * push before GitHub 422s on it (see comment-sync.ts). Never throws: if the
 * current revision's files can't be read, validation can't say anything
 * useful, so it reports nothing wrong rather than blocking the push.
 */
export function unanchoredDraftLineComments(key: PrKey, root = stateRoot()): Comment[] {
  const comments = readComments(key, root);
  // Replies are anchored by their thread, not by a line (see `inReplyTo`).
  // Agent notes never go to GitHub: one on a slid line is the reader's business.
  const drafts = comments.filter(
    (c) => c.status === "draft" && c.audience !== "agent" && c.subjectType === "line" && !c.inReplyTo,
  );
  if (drafts.length === 0) return [];
  let currentFiles: FileDiff[];
  try {
    const state = loadState(key, root);
    currentFiles = readFilesJson(key, state.currentRevision, root).files;
  } catch {
    return [];
  }
  return drafts.filter((c) => c.outdated || !anchoringHunkOf(currentFiles, c));
}

/** Notes for agents not yet picked up; with `githubDrafts`, the GitHub review's drafts too. */
export function pendingAgentNotes(comments: Comment[], { githubDrafts = false } = {}): Comment[] {
  const pending = (c: Comment) => !c.pickedUp && (c.audience === "agent" || (githubDrafts && c.status === "draft"));
  return comments.filter(pending).sort((a, b) =>
    a.file.localeCompare(b.file) ||
    Number(a.subjectType !== "file") - Number(b.subjectType !== "file") ||
    (a.line ?? 0) - (b.line ?? 0) || (a.side ?? "").localeCompare(b.side ?? ""));
}

export function markPickedUp(key: PrKey, ids: string[], by: string, root = stateRoot()): Comment[] {
  const selected = new Set(ids);
  const at = new Date().toISOString();
  const notes: Comment[] = [];
  const comments = readComments(key, root).map((c) => {
    if (c.pickedUp || !selected.has(c.id)) return c;
    const { previousPickup: _previous, ...rest } = c;
    const note = { ...rest, pickedUp: PickedUpSchema.parse({ at, by, body: c.body }) };
    notes.push(note);
    return note;
  });
  if (notes.length) writeComments(key, comments, root);
  return notes;
}

/**
 * What the agent last received of this comment and still holds: a pending
 * edit or withdrawal, else the current delivery. A mark from before bodies
 * were kept means the current body: every edit used to clear the mark.
 */
function heldByAgent(c: Comment): PreviousPickup | undefined {
  if (c.previousPickup) return c.previousPickup;
  if (c.audience === "agent" && c.pickedUp) return { ...c.pickedUp, body: c.pickedUp.body ?? c.body };
  return undefined;
}

/**
 * The delivery fields of `after`, a change to `before`. A note the agent
 * holds that no longer matches keeps what it was handed (`previousPickup`),
 * so the next pickup says it changed; back to the text it was handed (an
 * undo, a move back), it is delivered again as it was.
 */
function settlePickup(before: Comment, after: Comment): Comment {
  const { pickedUp: _p, previousPickup: _pp, ...rest } = after;
  const held = heldByAgent(before);
  if (!held) return rest;
  if (after.audience === "agent" && held.body === after.body) return { ...rest, pickedUp: held };
  return { ...rest, previousPickup: held };
}

/** A note the agent picked up that it should now ignore: deleted, or moved to the GitHub review. */
export interface AgentNoteWithdrawal {
  id: string;
  reason: "deleted" | "moved-to-github";
  file: string;
  subjectType: CommentSubjectType;
  line?: number;
  startLine?: number;
  side?: CommentSide;
  inReplyTo?: string;
  /** the body the agent had */
  body: string;
}

/** Withdrawals not yet delivered, from the comments and the trash, in note order. */
export function pendingAgentWithdrawals(comments: Comment[], trash: DeletedComment[]): AgentNoteWithdrawal[] {
  const of = (c: Comment, reason: AgentNoteWithdrawal["reason"], held: PreviousPickup): AgentNoteWithdrawal => ({
    id: c.id, reason, file: c.file, subjectType: c.subjectType, line: c.line, startLine: c.startLine, side: c.side,
    inReplyTo: c.inReplyTo, body: held.body,
  });
  const moved = comments.flatMap((c) => c.audience !== "agent" && c.previousPickup ? [of(c, "moved-to-github", c.previousPickup)] : []);
  const deleted = trash.flatMap((e) => {
    const held = e.withdrawnAt ? undefined : heldByAgent(e);
    return held && !comments.some((c) => c.id === e.id) ? [of(e, "deleted", held)] : [];
  });
  return [...moved, ...deleted].sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

/** The agent was told: moved notes drop what it held, trashed ones are stamped so they go once. */
export function markWithdrawalsDelivered(key: PrKey, ids: string[], root = stateRoot()): void {
  const selected = new Set(ids);
  if (!selected.size) return;
  const comments = readComments(key, root);
  if (comments.some((c) => selected.has(c.id) && c.audience !== "agent" && c.previousPickup)) {
    writeComments(key, comments.map((c) => {
      if (!selected.has(c.id) || c.audience === "agent" || !c.previousPickup) return c;
      const { previousPickup: _previous, ...rest } = c;
      return rest;
    }), root);
  }
  const trash = readDeletedComments(key, root);
  const at = new Date().toISOString();
  if (trash.some((e) => selected.has(e.id) && !e.withdrawnAt)) {
    writeDeletedComments(key, trash.map((e) => selected.has(e.id) && !e.withdrawnAt ? { ...e, withdrawnAt: at } : e), root);
  }
}
