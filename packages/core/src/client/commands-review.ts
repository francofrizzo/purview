import type { Command } from "commander";
import { CliExit, readSse } from "./api.js";
import { intArg, resolvePrArg } from "./args.js";
import type { Ctx } from "./context.js";
import {
  commentLocation,
  formatCommentList,
  newCommentPayload,
  parseAudience,
  resolveBody,
  type ServerComment,
} from "../comment-client.js";

const REACTIONS: Record<string, string> = {
  "+1": "THUMBS_UP", "👍": "THUMBS_UP", thumbs_up: "THUMBS_UP", thumbsup: "THUMBS_UP",
  "-1": "THUMBS_DOWN", "👎": "THUMBS_DOWN", thumbs_down: "THUMBS_DOWN", thumbsdown: "THUMBS_DOWN",
  laugh: "LAUGH", "😄": "LAUGH", hooray: "HOORAY", tada: "HOORAY", "🎉": "HOORAY",
  confused: "CONFUSED", "😕": "CONFUSED", heart: "HEART", "❤️": "HEART", "❤": "HEART",
  rocket: "ROCKET", "🚀": "ROCKET", eyes: "EYES", "👀": "EYES",
};

export function reactionContent(raw: string): string {
  const v = raw.trim();
  const found = REACTIONS[v] ?? REACTIONS[v.toLowerCase()] ?? (Object.values(REACTIONS).includes(v.toUpperCase()) ? v.toUpperCase() : undefined);
  if (!found) throw new Error(`Unknown reaction "${raw}": use one of +1 -1 laugh hooray confused heart rocket eyes`);
  return found;
}

export function registerReview(program: Command, ctx: Ctx): void {
  /* ------------------------------------------------------------- comments */
  const comment = program
    .command("comment")
    .description("draft review comments and notes for agents: list, add, edit, delete, restore, undo, move, publish");

  const readBodyFile = (file: string) => ctx.deps.readFile(file);
  const commentsPath = (p: string, rest = "") => ctx.prPath(p, `/comments${rest}`);

  async function findComment(p: string, id: string): Promise<ServerComment> {
    const { comments } = await ctx.api.json<{ comments: ServerComment[] }>("GET", commentsPath(p));
    const found = comments.find((c) => c.id === id);
    if (!found) {
      throw new Error(`No comment ${id} on ${resolvePrArg(p)}. \`purview comment list ${resolvePrArg(p)}\` shows the ids.`);
    }
    return found;
  }

  comment.command("list")
    .argument("<pr>")
    .option("--json", "print the server's JSON (comments, deleted, archived)")
    .description("the PR's comments: id, status, audience, author, location, first line")
    .action(async (p: string, opts: { json?: boolean }) => {
      const res = await ctx.api.json<{ comments: ServerComment[] }>("GET", commentsPath(p));
      if (opts.json) return ctx.json(res);
      ctx.out(formatCommentList(res.comments));
    });

  comment.command("add")
    .argument("<pr>")
    .requiredOption("--file <path>", "file path as it appears in the diff")
    .option("--line <n>", "line number on --side (new side by default); the last line of a range")
    .option("--start-line <n>", "first line of a multi-line comment (covers start-line..line, same hunk)")
    .option("--side <RIGHT|LEFT>", "RIGHT = the new version (default), LEFT = the old one")
    .option("--in-reply-to <threadId>", "draft a reply anchored to a GitHub thread")
    .option("--whole-file", "comment on the file as a whole instead of a line")
    .option("--for <github|agent>", "github = part of your review (default: the PR's switch), agent = a note for a coding agent, never sent to GitHub")
    .option("--body <text>", "the comment text (single-quote it)")
    .option("--body-file <path>", 'file with the comment text ("-" for stdin)')
    .description("create a draft comment; prints its id")
    .action(async (p: string, opts: {
      file: string; line?: string; startLine?: string; side?: string; wholeFile?: boolean;
      inReplyTo?: string; for?: string; body?: string; bodyFile?: string;
    }) => {
      const payload = {
        ...newCommentPayload(opts),
        ...(opts.inReplyTo ? { inReplyTo: opts.inReplyTo, audience: "github" } : {}),
        body: resolveBody(opts, readBodyFile),
      };
      const { comment: created } = await ctx.api.json<{ comment: ServerComment }>("POST", commentsPath(p), { body: payload });
      ctx.line(`Created draft comment ${created.id} (for ${created.audience ?? "github"}) at ${commentLocation(created)}.`);
    });

  comment.command("edit")
    .argument("<pr>")
    .argument("<commentId>")
    .option("--body <text>", "the new text (single-quote it)")
    .option("--body-file <path>", 'file with the new text ("-" for stdin)')
    .option("--for <github|agent>", "move a draft: github = part of your review, agent = a note for a coding agent")
    .option("--yes", "confirm editing a submitted (public) comment")
    .description("replace a comment's text (the previous text stays undoable), or move a draft with --for")
    .action(async (p: string, id: string, opts: { body?: string; bodyFile?: string; for?: string; yes?: boolean }) => {
      const audience = parseAudience(opts.for);
      const hasBody = opts.body !== undefined || opts.bodyFile !== undefined;
      if (!hasBody && audience === undefined) throw new Error("Pass --body, --body-file or --for");
      const body = hasBody ? resolveBody(opts, readBodyFile) : undefined;
      const target = await findComment(p, id);
      const res = await ctx.api.json<{ comment: ServerComment; remote?: { ok: boolean; reason?: string } | null }>(
        "PATCH",
        commentsPath(p, `/${encodeURIComponent(id)}`),
        {
          body: {
            ...(body !== undefined ? { body } : {}),
            ...(audience !== undefined ? { audience } : {}),
            ...(opts.yes ? { confirm: true } : {}),
          },
        },
      );
      ctx.line(
        `${hasBody ? "Edited" : "Moved"} ${target.status} comment ${res.comment.id} (for ${res.comment.audience ?? "github"}) at ${commentLocation(res.comment)}.`,
      );
      if (res.remote && !res.remote.ok) ctx.line(`GitHub was not updated: ${res.remote.reason ?? "unknown error"}`);
    });

  comment.command("delete")
    .argument("<pr>")
    .argument("<commentId>")
    .description("delete a comment (a deleted draft stays restorable for a day)")
    .action(async (p: string, id: string) => {
      const target = await findComment(p, id);
      const res = await ctx.api.json<{ trashed?: boolean }>("DELETE", commentsPath(p, `/${encodeURIComponent(id)}`));
      ctx.line(
        `Deleted ${target.status} comment ${id} at ${commentLocation(target)}` +
          (res.trashed ? "; it can be restored from Purview's comments panel." : "."),
      );
    });

  comment.command("restore")
    .argument("<pr>")
    .argument("<commentId>")
    .description("bring a deleted draft back")
    .action(async (p: string, id: string) => {
      const { comment: c } = await ctx.api.json<{ comment: ServerComment }>("POST", commentsPath(p, `/${encodeURIComponent(id)}/restore`));
      ctx.line(`Restored draft comment ${c.id} at ${commentLocation(c)}.`);
    });

  comment.command("undo")
    .argument("<pr>")
    .argument("<commentId>")
    .description("put back the text a draft had before its latest edit")
    .action(async (p: string, id: string) => {
      const { comment: c } = await ctx.api.json<{ comment: ServerComment }>("POST", commentsPath(p, `/${encodeURIComponent(id)}/undo-edit`));
      ctx.line(`Undid the latest edit of comment ${c.id} at ${commentLocation(c)}.`);
    });

  comment.command("move")
    .argument("<pr>")
    .argument("<commentId>")
    .option("--line <n>", "the new line (inside the current diff)")
    .option("--file <path>", "the new file")
    .description("move a draft line comment to another line or file")
    .action(async (p: string, id: string, opts: { line?: string; file?: string }) => {
      if (opts.line === undefined && opts.file === undefined) throw new Error("Pass --line and/or --file");
      const { comment: c } = await ctx.api.json<{ comment: ServerComment }>("PATCH", commentsPath(p, `/${encodeURIComponent(id)}`), {
        body: {
          ...(opts.line !== undefined ? { line: intArg(opts.line, "--line") } : {}),
          ...(opts.file !== undefined ? { file: opts.file.replace(/^\.\//, "") } : {}),
        },
      });
      ctx.line(`Moved comment ${c.id} to ${commentLocation(c)}.`);
    });

  comment.command("publish")
    .argument("<pr>")
    .argument("<commentId>")
    .option("--yes", "confirm: the comment goes out on GitHub now, publicly, and cannot be taken back")
    .description("post one GitHub draft as a standalone review comment, right away")
    .action(async (p: string, id: string, opts: { yes?: boolean }) => {
      if (!opts.yes) {
        throw new CliExit(
          `Publishing posts comment ${id} on GitHub now, publicly. Re-run with --yes (\`purview comment publish ${resolvePrArg(p)} ${id} --yes\`).`,
        );
      }
      const res = await ctx.api.json<{ comment: ServerComment; url?: string }>("POST", commentsPath(p, `/${encodeURIComponent(id)}/publish`), {
        body: { confirm: true },
      });
      ctx.line(`Published comment ${res.comment.id} at ${commentLocation(res.comment)}${res.url ? `: ${res.url}` : "."}`);
    });

  comment.command("audience")
    .argument("<pr>")
    .argument("<audience>", "github, agent, or default (by author: notes for an agent on your own PRs)")
    .description("who new comments on this PR are for")
    .action(async (p: string, raw: string) => {
      const audience = raw.trim().toLowerCase() === "default" ? null : parseAudience(raw);
      const res = await ctx.api.json<{ effective?: string }>("PUT", commentsPath(p, "/audience"), { body: { audience } });
      ctx.line(`New comments on ${resolvePrArg(p)} are for ${res.effective ?? audience ?? "the default"}.`);
    });

  /* --------------------------------------------------------------- review */
  const review = program.command("review").description("your review of the PR: show, body, submit, discard");

  review.command("show")
    .argument("<pr>")
    .option("--json", "print the server's JSON")
    .description("the review in progress: its body, the comments that go with it, and GitHub's pending review")
    .action(async (p: string, opts: { json?: boolean }) => {
      const res = await ctx.api.json<{
        draft: { body?: string };
        comments: { counts: { draft: number; pushed: number; submitted: number; agent: number } };
        pending: { known: boolean; exists: boolean; error?: string };
      }>("GET", ctx.prPath(p, "/review"));
      if (opts.json) return ctx.json(res);
      const n = res.comments.counts;
      ctx.line(`Comments: ${n.draft} draft, ${n.pushed} in your pending review, ${n.submitted} submitted, ${n.agent} notes for agents`);
      ctx.line(
        `Pending review on GitHub: ${!res.pending.known ? `unknown${res.pending.error ? ` (${res.pending.error})` : ""}` : res.pending.exists ? "yes" : "no"}`,
      );
      ctx.line("");
      ctx.line(res.draft.body?.trim() ? res.draft.body : "(no review body)");
    });

  review.command("body")
    .argument("<pr>")
    .option("--text <text>", "the review body")
    .option("--file <path>", 'file with the review body ("-" for stdin)')
    .description("print the review body, or replace it with --text or --file")
    .action(async (p: string, opts: { text?: string; file?: string }) => {
      if (opts.text === undefined && opts.file === undefined) {
        const res = await ctx.api.json<{ draft: { body?: string } }>("GET", ctx.prPath(p, "/review"), { query: { remote: "0" } });
        return ctx.line(res.draft.body ?? "");
      }
      if (opts.text !== undefined && opts.file !== undefined) throw new Error("Pass either --text or --file, not both");
      const body = opts.text ?? ctx.deps.readFile(opts.file!);
      await ctx.api.json("POST", ctx.prPath(p, "/review"), { body: { body } });
      ctx.line("Review body saved.");
    });

  review.command("submit")
    .argument("<pr>")
    .option("--approve", "approve the PR")
    .option("--request-changes", "request changes")
    .option("--comment", "comment without a verdict")
    .option("--body <text>", "the review body (default: the saved one)")
    .option("--yes", "confirm: the review and its comments go out on GitHub, publicly")
    .description("submit your review with its draft comments to GitHub")
    .action(async (p: string, opts: { approve?: boolean; requestChanges?: boolean; comment?: boolean; body?: string; yes?: boolean }) => {
      const events = [opts.approve && "APPROVE", opts.requestChanges && "REQUEST_CHANGES", opts.comment && "COMMENT"].filter(Boolean);
      if (events.length !== 1) throw new Error("Pass exactly one of --approve, --request-changes or --comment");
      if (!opts.yes) {
        throw new CliExit(
          `Submitting posts your review on ${resolvePrArg(p)} to GitHub, publicly. Re-run with --yes to submit.`,
        );
      }
      const res = await ctx.api.send("POST", ctx.prPath(p, "/review/submit"), {
        body: { event: events[0], ...(opts.body !== undefined ? { body: opts.body } : {}), confirm: true },
        headers: { Accept: "text/event-stream" },
      });
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        const json = (await res.json().catch(() => ({}))) as { error?: string; detail?: string; url?: string; commentCount?: number };
        if (!res.ok) throw new Error(`${json.detail ?? json.error ?? `HTTP ${res.status}`} (HTTP ${res.status})`);
        return ctx.line(`Submitted (${events[0]}) with ${json.commentCount ?? 0} comments${json.url ? `: ${json.url}` : "."}`);
      }
      for await (const { event, data } of readSse(res)) {
        const d = (data ?? {}) as Record<string, unknown>;
        if (event === "step") {
          if (d.step === "post") ctx.err(`Posting ${d.count} draft comment${d.count === 1 ? "" : "s"}…`);
          else if (d.step === "submit") ctx.err("Submitting the review…");
          else if (d.step === "status") ctx.err("Reading back the PR's status…");
        } else if (event === "result") {
          ctx.line(`Submitted (${d.event ?? events[0]}) with ${d.commentCount ?? 0} comments${d.url ? `: ${d.url}` : "."}`);
        } else if (event === "error") {
          throw new Error(`${(d.detail as string | undefined) ?? d.error ?? "the submit failed"}`);
        }
      }
    });

  review.command("discard")
    .argument("<pr>")
    .description("delete your pending review on GitHub; its comments come back as local drafts")
    .action(async (p: string) => {
      const res = await ctx.api.json<{ discarded: boolean; resetToDraft: number }>("DELETE", ctx.prPath(p, "/review/pending"));
      ctx.line(
        res.discarded
          ? `Discarded the pending review; ${res.resetToDraft} comment${res.resetToDraft === 1 ? " is" : "s are"} drafts again.`
          : "There was no pending review on GitHub.",
      );
    });

  /* -------------------------------------------------------------- threads */
  const thread = program.command("thread").description("GitHub review threads: list, resolve, unresolve, react");

  thread.command("list")
    .argument("<pr>")
    .option("--mine", "threads containing your comments")
    .option("--unresolved", "unresolved threads")
    .option("--fetch", "ask GitHub now instead of reading Purview's copy (the whole payload)")
    .description("the PR's review threads and reviews as Purview last fetched them (fetchedAt says when)")
    .action(async (p: string, opts: { mine?: boolean; unresolved?: boolean; fetch?: boolean }) => {
      if (opts.mine && opts.unresolved) throw new Error("Choose --mine or --unresolved");
      const only = opts.mine ? "mine" : opts.unresolved ? "unresolved" : undefined;
      ctx.json(await ctx.api.json("GET", ctx.prPath(p, "/threads"), { query: opts.fetch ? {} : { cached: "1", only } }));
    });

  for (const action of ["resolve", "unresolve"] as const) {
    thread.command(action)
      .argument("<pr>")
      .argument("<threadId>")
      .description(action === "resolve" ? "resolve a thread on GitHub" : "reopen a resolved thread on GitHub")
      .action(async (p: string, id: string) => {
        await ctx.api.json("POST", ctx.prPath(p, `/threads/${encodeURIComponent(id)}/${action}`));
        ctx.line(`Thread ${id} ${action}d.`);
      });
  }

  thread.command("react")
    .argument("<pr>")
    .argument("<commentId>", "the GitHub comment's id")
    .argument("<emoji>", "+1 -1 laugh hooray confused heart rocket eyes (or the emoji)")
    .option("--remove", "take your reaction back")
    .description("react to a comment on GitHub")
    .action(async (p: string, id: string, emoji: string, opts: { remove?: boolean }) => {
      const content = reactionContent(emoji);
      await ctx.api.json("POST", ctx.prPath(p, `/comments/${encodeURIComponent(id)}/reactions`), {
        body: { content, on: !opts.remove },
      });
      ctx.line(`${opts.remove ? "Removed" : "Added"} ${content} on ${id}.`);
    });

  /* ----------------------------------------------------------------- chat */
  const chat = program
    .command("chat")
    .argument("[pr]")
    .argument("[message]", "send this to the PR's chat and stream the reply; without it, print the conversation")
    .description("the PR's review chat: read it, send a message; also chat stop|clear|rewind|agent")
    .action(async (p: string | undefined, message: string | undefined) => {
      if (!p) {
        chat.outputHelp();
        return;
      }
      if (message === undefined) {
        const res = await ctx.api.json<{
          messages: { role: string; text: string; ts: string; interrupted?: boolean; agent?: { harness: string; model?: string } }[];
          busy?: boolean;
        }>("GET", ctx.prPath(p, "/chat"));
        if (res.messages.length === 0) return ctx.line("No messages yet.");
        res.messages.forEach((m, i) => {
          const who = m.role === "user" ? "you" : m.agent ? [m.agent.harness, m.agent.model].filter(Boolean).join(" · ") : "assistant";
          ctx.line(`--- [${i}] ${who}  ${m.ts}${m.interrupted ? "  (stopped)" : ""}`);
          ctx.line(m.text);
        });
        if (res.busy) ctx.line("--- (a reply is still being written)");
        return;
      }
      const text = message === "-" ? ctx.deps.readFile("-") : message;
      const res = await ctx.api.send("POST", ctx.prPath(p, "/chat"), { body: { text }, headers: { Accept: "text/event-stream" } });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };
        throw new Error(`${json.detail ?? json.error ?? `HTTP ${res.status}`} (HTTP ${res.status})`);
      }
      let wrote = false;
      for await (const { event, data } of readSse(res)) {
        const d = (data ?? {}) as Record<string, unknown>;
        if (event === "delta" && typeof d.text === "string") {
          ctx.out(d.text);
          if (d.text) wrote = !d.text.endsWith("\n");
        } else if (event === "tool") {
          if (wrote) ctx.out("\n");
          wrote = false;
          ctx.err(`[${d.name}${d.detail ? ` ${d.detail}` : ""}]`);
        } else if (event === "error") {
          if (wrote) ctx.out("\n");
          throw new Error(String(d.error ?? "the chat turn failed"));
        }
      }
      if (wrote) ctx.out("\n");
    });

  chat.command("stop")
    .argument("<pr>")
    .description("stop the reply being written; what it wrote so far is kept")
    .action(async (p: string) => {
      await ctx.api.json("POST", ctx.prPath(p, "/chat/stop"));
      ctx.line("Stopped.");
    });

  chat.command("clear")
    .argument("<pr>")
    .description("delete the conversation")
    .action(async (p: string) => {
      await ctx.api.json("DELETE", ctx.prPath(p, "/chat"));
      ctx.line("Chat cleared.");
    });

  chat.command("rewind")
    .argument("<pr>")
    .argument("<index>", "the message to drop, with everything after it (`purview chat <pr>` numbers them)")
    .description("drop a message and everything after it")
    .action(async (p: string, index: string) => {
      const res = await ctx.api.json<{ removed: number }>("POST", ctx.prPath(p, "/chat/rewind"), { body: { index: intArg(index, "index", 0) } });
      ctx.line(`Removed ${res.removed} message${res.removed === 1 ? "" : "s"}.`);
    });

  chat.command("agent")
    .argument("<pr>")
    .argument("[harness]", "the agent for the next message (`purview agents` lists them), or `inherit` for the configured one")
    .option("--model <model>", "the model on that agent")
    .description("show or pin the agent and model the chat's next message runs on")
    .action(async (p: string, harness: string | undefined, opts: { model?: string }) => {
      type Payload = { agent?: { harness?: string; model?: string; agentName?: string; modelLabel?: string }; restartedSession?: boolean };
      const res =
        harness === undefined
          ? await ctx.api.json<Payload>("GET", ctx.prPath(p, "/chat"))
          : await ctx.api.json<Payload>("POST", ctx.prPath(p, "/chat/agent"), {
              body: { agent: harness === "inherit" ? null : { harness, ...(opts.model ? { model: opts.model } : {}) } },
            });
      const a = res.agent ?? {};
      ctx.line(`Next message runs on ${[a.agentName ?? a.harness, a.modelLabel ?? a.model].filter(Boolean).join(" · ")}.`);
      if (res.restartedSession) ctx.line("Another agent: it starts a new session and gets the conversation replayed.");
    });
}
