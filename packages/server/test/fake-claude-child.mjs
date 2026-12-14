/**
 * Stand-in for the `claude` CLI under the Claude Code harness: emits canned
 * stream-json lines, then exits (or hangs until SIGTERM, for
 * cancellation/timeout tests). A `tool_use` block that names one of the run's
 * review tools is really called, over the run's own MCP server, so the
 * operations (and the actions the harness reports for them) are genuine.
 * Driven entirely by env vars so one script covers every scenario.
 *
 *   FAKE_CLAUDE_LINES          JSON array of objects to print, one per line
 *   FAKE_CLAUDE_EXIT           exit code (default 0)
 *   FAKE_CLAUDE_HANG           if set, never exit on its own
 *   FAKE_CLAUDE_PROMPT_FILE    where to dump the prompt read from stdin
 *   FAKE_CLAUDE_ARGV_FILE      where to dump argv (one JSON array per run, appended)
 *   FAKE_CLAUDE_STDERR         text to write on stderr
 *   FAKE_CLAUDE_SESSION        the session id the run was given (--session-id / --resume)
 *   FAKE_CLAUDE_TOOLS          JSON array of the allowed tools (mcp__purview__*)
 *   FAKE_CLAUDE_MCP            the review tools' MCP url
 *   FAKE_CLAUDE_AUTO_ANALYSIS  if set, a run that may set_analysis saves one
 *                              unit covering every hunk before its lines
 */
import fs from "node:fs";

const lines = JSON.parse(process.env.FAKE_CLAUDE_LINES ?? "[]");
const session = process.env.FAKE_CLAUDE_SESSION || undefined;
const tools = JSON.parse(process.env.FAKE_CLAUDE_TOOLS ?? "[]");
const mcp = process.env.FAKE_CLAUDE_MCP || undefined;
const PREFIX = "mcp__purview__";

if (process.env.FAKE_CLAUDE_ARGV_FILE) {
  fs.appendFileSync(
    process.env.FAKE_CLAUDE_ARGV_FILE,
    JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\n",
  );
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
if (process.env.FAKE_CLAUDE_PROMPT_FILE) {
  fs.writeFileSync(process.env.FAKE_CLAUDE_PROMPT_FILE, Buffer.concat(chunks).toString());
}

let rpc = 0;
/** One review tool call over the run's MCP server; its JSON result, or `{ error }`. */
async function call(name, args) {
  const res = await fetch(mcp, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpc, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json();
  const text = body.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : { error: body.error?.message ?? "no result" };
}

/** A whole analysis: one unit holding every hunk the overview lists. */
async function autoAnalysis() {
  const hunks = [];
  const files = [];
  let cursor;
  do {
    const page = await call("review_context", cursor ? { cursor } : {});
    for (const f of page.filesWithoutHunks ?? []) if (!files.includes(f.path)) files.push(f.path);
    for (const h of page.files?.items ?? []) hunks.push(h.id);
    cursor = page.files?.nextCursor ?? undefined;
  } while (cursor);
  const units = hunks.length || files.length
    ? [{ id: "all", title: "All changes", summary: "Everything this PR changes.", kind: "core-logic",
        attention: "must-read", attentionWhy: "The fake analysis puts everything here.", order: 0, hunks,
        ...(files.length ? { files } : {}) }]
    : [];
  await call("set_analysis", { summary: "Fake analysis", units, unassigned: [] });
}

const write = (line) => fs.writeSync(1, JSON.stringify(line) + "\n");
for (const line of lines) {
  const out = session && "session_id" in line ? { ...line, session_id: session } : { ...line };
  if (out.type === "system" && out.subtype === "init") {
    out.tools ??= tools;
    out.mcp_servers ??= mcp ? [{ name: "purview", status: "connected" }] : [];
  }
  // writeSync so nothing is lost to an unflushed stream on exit.
  write(out);
  if (out.type === "system" && out.subtype === "init" && process.env.FAKE_CLAUDE_AUTO_ANALYSIS && tools.includes(`${PREFIX}set_analysis`)) {
    await autoAnalysis();
  }
  if (out.type === "assistant" && mcp) {
    for (const block of out.message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      const name = block.name.startsWith(PREFIX) ? block.name.slice(PREFIX.length) : block.name;
      if (tools.includes(PREFIX + name)) await call(name, block.input ?? {});
    }
  }
}
if (process.env.FAKE_CLAUDE_STDERR) fs.writeSync(2, process.env.FAKE_CLAUDE_STDERR);

if (process.env.FAKE_CLAUDE_HANG) {
  setInterval(() => {}, 1000);
} else {
  process.exit(Number(process.env.FAKE_CLAUDE_EXIT ?? 0));
}
