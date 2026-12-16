import { describe, expect, it } from "vitest";
import { cutoffArg, resolvePrArg, resolveRepoArg, nestedPatch, parseValue } from "../src/client/args.js";
import { queryString as queryStringFor } from "../src/client/api.js";
import { runPurviewCli } from "../src/client/program.js";
import { runReviewerState, translateLegacy, LEGACY_COMMANDS } from "../src/client/legacy.js";
import type { CliDeps } from "../src/client/context.js";

/**
 * The purview CLI against a stubbed server: every command's request (method,
 * path, query, body, headers), what it prints, the reviewer-state shim, and
 * the line a stopped server gets. Nothing here opens a socket.
 */

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string>;
}

type Handler = (call: Call) => Response | unknown;

const K = "github.com/acme/widgets/7";
const EK = encodeURIComponent(K);

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function text(value: string, headers: Record<string, string> = {}): Response {
  return new Response(value, { status: 200, headers: { "content-type": "text/plain; charset=UTF-8", ...headers } });
}

function sse(events: [string, unknown][]): Response {
  const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function run(
  args: string[],
  handler: Handler = () => ({}),
  opts: { env?: NodeJS.ProcessEnv; files?: Record<string, string>; legacy?: boolean } = {},
) {
  const calls: Call[] = [];
  let stdout = "";
  let stderr = "";
  const written: Record<string, string> = {};
  const deps: CliDeps = {
    env: { PURVIEW_PORT: "4990", PURVIEW_CLI_SELF: "/bin/pv", ...opts.env },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const call: Call = {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      };
      // The raw (still encoded) path, so the key's encoding is checked too.
      call.path = String(input).replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");
      calls.push(call);
      const res = handler(call);
      return res instanceof Response ? res : json(res);
    }) as typeof fetch,
    stdout: (s) => void (stdout += s),
    stderr: (s) => void (stderr += s),
    readFile: (f) => {
      const v = opts.files?.[f];
      if (v === undefined) throw new Error(`ENOENT: ${f}`);
      return v;
    },
    writeFile: (f, t) => void (written[f] = t),
    sleep: async () => {},
  };
  const code = opts.legacy ? await runReviewerState(args, deps) : await runPurviewCli(args, deps);
  return { code, stdout, stderr, calls, written };
}

describe("PR and repo arguments", () => {
  it("reads a cleanup window as days, weeks, calendar months or a local date", () => {
    const now = new Date(2026, 11, 16, 15, 30);
    expect(cutoffArg("30d", now)).toEqual(new Date(2026, 10, 16, 15, 30));
    expect(cutoffArg("2w", now)).toEqual(new Date(2026, 11, 2, 15, 30));
    expect(cutoffArg("3m", now)).toEqual(new Date(2026, 8, 16, 15, 30));
    expect(cutoffArg("2026-11-01", now)).toEqual(new Date(2026, 10, 1));
    expect(() => cutoffArg("2026-02-30", now)).toThrow(/YYYY-MM-DD/);
    expect(() => cutoffArg("3y", now)).toThrow(/30d, 2w, 3m/);
  });

  it("take a URL, owner/repo#n, host/owner/repo#n or a key", () => {
    expect(resolvePrArg("https://github.com/acme/widgets/pull/7")).toBe(K);
    expect(resolvePrArg("https://github.com/acme/widgets/pull/7/files")).toBe(K);
    expect(resolvePrArg("acme/widgets#7")).toBe(K);
    expect(resolvePrArg("ghe.example.com/acme/widgets#7")).toBe("ghe.example.com/acme/widgets/7");
    expect(resolvePrArg(K)).toBe(K);
    expect(resolvePrArg("acme/widgets/7")).toBe(K);
    expect(() => resolvePrArg("acme/widgets")).toThrow(/is not a PR/);
    expect(() => resolvePrArg("acme/widgets/x")).toThrow(/is not a PR/);
  });

  it("repos take owner/repo, host/owner/repo or a URL", () => {
    expect(resolveRepoArg("acme/widgets")).toBe("github.com/acme/widgets");
    expect(resolveRepoArg("https://github.com/acme/widgets")).toBe("github.com/acme/widgets");
    expect(resolveRepoArg("ghe.io/acme/widgets")).toBe("ghe.io/acme/widgets");
  });

  it("config values are JSON when they parse, else text; a dotted field nests", () => {
    expect(parseValue("true")).toBe(true);
    expect(parseValue("3")).toBe(3);
    expect(parseValue("null")).toBe(null);
    expect(parseValue('{"harness":"codex"}')).toEqual({ harness: "codex" });
    expect(parseValue("sonnet")).toBe("sonnet");
    expect(nestedPatch("experiments.architecture", true)).toEqual({ experiments: { architecture: true } });
    expect(queryStringFor({ a: undefined, b: false, c: true, d: ["x", "y"], e: 2 })).toBe("?c=1&d=x%2Cy&e=2");
  });
});

describe("a stopped server", () => {
  it("gets one line naming the port and how to start it, exit 1", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4990"), { code: "ECONNREFUSED" }),
    });
    const r = await run(["pr", "list"], () => {
      throw refused;
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe("Purview isn't running on port 4990; start it with `purview`\n");
    expect(r.stdout).toBe("");
  });

  it("reviewer-state says the same after its notice", async () => {
    const r = await run(["units", K], () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }, { legacy: true });
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      "reviewer-state units is now `purview unit list`\nPurview isn't running on port 4990; start it with `purview`\n",
    );
  });

  it("a server without the route (it answers with the app's page) is called out as older", async () => {
    const r = await run(["pr", "show", K], () => new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=UTF-8" } }));
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      `error: The Purview running at http://127.0.0.1:4990 has no GET /api/prs/${EK}/report; it is probably older than this CLI. Restart it.\n`,
    );
  });

  it("a server error is printed with its own words and status", async () => {
    const r = await run(["pr", "show", K], () => json({ error: "not_found", detail: `${K} is not tracked` }, 404));
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(`error: ${K} is not tracked (HTTP 404)\n`);
  });
});

describe("headers", () => {
  it("send the actor, and the chat's harness only for the chat", async () => {
    const you = await run(["comment", "list", K], () => ({ comments: [] }));
    expect(you.calls[0].headers).toEqual({ "X-Purview-Actor": "you" });
    const chat = await run(["comment", "list", K], () => ({ comments: [] }), {
      env: { PURVIEW_ACTOR: "chat", PURVIEW_AGENT: "codex" },
    });
    expect(chat.calls[0].headers).toEqual({ "X-Purview-Actor": "chat", "X-Purview-Agent": "codex" });
  });

  it("use PURVIEW_PORT for the server", async () => {
    let url = "";
    const deps: CliDeps = {
      env: { PURVIEW_PORT: "4123" },
      fetch: (async (input: string) => {
        url = String(input);
        return json({ prs: [] });
      }) as typeof fetch,
      stdout: () => {},
      stderr: () => {},
      readFile: () => "",
      writeFile: () => {},
      sleep: async () => {},
    };
    await runPurviewCli(["pr", "list"], deps);
    expect(url).toBe("http://127.0.0.1:4123/api/prs");
  });
});

/** [args, method, path, query, body] for every command whose request is plain. */
const REQUESTS: [string[], string, string, Record<string, string>, unknown][] = [
  [["pr", "list"], "GET", "/api/prs", {}, undefined],
  [["pr", "add", "acme/widgets#7"], "POST", "/api/prs", {}, { url: K }],
  [["pr", "add", "https://github.com/acme/widgets/pull/7", "--no-analyze"], "POST", "/api/prs", { analyze: "false" }, { url: K }],
  [["pr", "show", K], "GET", `/api/prs/${EK}/report`, { format: "text" }, undefined],
  [["pr", "show", K, "--json"], "GET", `/api/prs/${EK}/report`, { format: "json" }, undefined],
  [["pr", "refresh", K], "POST", `/api/prs/${EK}/refresh`, {}, undefined],
  [["pr", "refresh", K, "--no-analyze"], "POST", `/api/prs/${EK}/refresh`, { analyze: "false" }, undefined],
  [["pr", "discard-revision", K, "3"], "POST", `/api/prs/${EK}/revisions/3/discard`, {}, undefined],
  [["pr", "archive", K], "POST", `/api/prs/${EK}/archive`, {}, { archived: true }],
  [["pr", "unarchive", K], "POST", `/api/prs/${EK}/archive`, {}, { archived: false }],
  [["pr", "tag", K, "infra"], "POST", `/api/prs/${EK}/tag`, {}, { tag: "infra", stack: false }],
  [["pr", "tag", K, "--clear", "--stack"], "POST", `/api/prs/${EK}/tag`, {}, { tag: null, stack: true }],
  [["pr", "rename-tag", "a", "b"], "POST", "/api/tags/rename", {}, { from: "a", to: "b" }],
  [["pr", "sync", K], "POST", `/api/prs/${EK}/sync`, {}, undefined],
  [["pr", "ci", K], "GET", `/api/prs/${EK}/ci`, {}, undefined],
  [["pr", "description", K], "GET", `/api/prs/${EK}/description`, { format: "text" }, undefined],
  [["pr", "reviewers", K], "GET", `/api/prs/${EK}/reviewers/candidates`, {}, undefined],
  [["pr", "open", K], "POST", `/api/prs/${EK}/open-in-editor`, {}, {}],
  [["code", "triage", K, "--rev", "2"], "GET", `/api/prs/${EK}/triage`, { rev: "2", cli: "/bin/pv code", format: "text" }, undefined],
  [["code", "show", K, "abc123", "src/*.ts", "--inline"], "GET", `/api/prs/${EK}/hunks`, { select: "abc123,src/*.ts", inline: "1", format: "text" }, undefined],
  [["code", "show", K, "--all", "--rev", "1"], "GET", `/api/prs/${EK}/hunks`, { all: "1", rev: "1", format: "text" }, undefined],
  [["code", "show", K, "unit:u1", "--needs"], "GET", `/api/prs/${EK}/hunks`, { select: "unit:u1", needs: "1", format: "text" }, undefined],
  [["code", "changes", K, "--rev", "4", "--inline"], "GET", `/api/prs/${EK}/revisions/4/changes`, { inline: "1", cli: "/bin/pv code", format: "text" }, undefined],
  [["code", "file", K, "./src/a.ts"], "GET", `/api/prs/${EK}/file`, { path: "src/a.ts" }, undefined],
  [["code", "file", K, "src/a.ts", "--base", "--rev", "2"], "GET", `/api/prs/${EK}/file`, { path: "src/a.ts", side: "base", rev: "2", format: "text" }, undefined],
  [["code", "history", K, "src/a.ts", "--lines", "40-60"], "GET", `/api/prs/${EK}/history`, { path: "src/a.ts", lines: "40-60", format: "text" }, undefined],
  [["code", "history", K, "src/a.ts", "--limit", "5"], "GET", `/api/prs/${EK}/history`, { path: "src/a.ts", limit: "5", format: "text" }, undefined],
  [["code", "blame", K, "src/a.ts", "--old"], "GET", `/api/prs/${EK}/blame`, { path: "src/a.ts", side: "old" }, undefined],
  [["analysis", "start", K, "--fresh"], "POST", `/api/prs/${EK}/analysis`, {}, { fresh: true }],
  [["analysis", "status", K], "GET", `/api/prs/${EK}/analysis`, {}, undefined],
  [["analysis", "cancel", K], "DELETE", `/api/prs/${EK}/analysis`, {}, undefined],
  [["analysis", "export", K], "GET", `/api/prs/${EK}/analysis/export`, {}, undefined],
  [["analysis", "share", K], "POST", `/api/prs/${EK}/analysis/shared`, {}, undefined],
  [["analysis", "import-from-pr", K], "POST", `/api/prs/${EK}/analysis/shared/import`, {}, undefined],
  [["analysis", "revision-summary", K, "--text", "Moved X", "--rev", "3"], "PUT", `/api/prs/${EK}/revisions/3/summary`, { format: "text" }, { text: "Moved X" }],
  [["unit", "list", K, "u1", "u2"], "GET", `/api/prs/${EK}/units`, { ids: "u1,u2", format: "text" }, undefined],
  [["unit", "list", K], "GET", `/api/prs/${EK}/units`, { format: "text" }, undefined],
  [["comment", "list", K], "GET", `/api/prs/${EK}/comments`, {}, undefined],
  [["comment", "add", K, "--file", "src/a.ts", "--line", "4", "--start-line", "2", "--for", "agent", "--body", "hi"], "POST", `/api/prs/${EK}/comments`, {},
    { file: "src/a.ts", subjectType: "line", line: 4, side: "RIGHT", startLine: 2, audience: "agent", body: "hi" }],
  [["comment", "add", K, "--file", "a.ts", "--whole-file", "--in-reply-to", "T1", "--body", "re"], "POST", `/api/prs/${EK}/comments`, {},
    { file: "a.ts", subjectType: "file", inReplyTo: "T1", audience: "github", body: "re" }],
  [["comment", "restore", K, "c1"], "POST", `/api/prs/${EK}/comments/c1/restore`, {}, undefined],
  [["comment", "undo", K, "c1"], "POST", `/api/prs/${EK}/comments/c1/undo-edit`, {}, undefined],
  [["comment", "move", K, "c1", "--line", "9", "--file", "b.ts"], "PATCH", `/api/prs/${EK}/comments/c1`, {}, { line: 9, file: "b.ts" }],
  [["comment", "publish", K, "c1", "--yes"], "POST", `/api/prs/${EK}/comments/c1/publish`, {}, { confirm: true }],
  [["comment", "audience", K, "agent"], "PUT", `/api/prs/${EK}/comments/audience`, {}, { audience: "agent" }],
  [["comment", "audience", K, "default"], "PUT", `/api/prs/${EK}/comments/audience`, {}, { audience: null }],
  [["review", "show", K], "GET", `/api/prs/${EK}/review`, {}, undefined],
  [["review", "body", K, "--text", "LGTM"], "POST", `/api/prs/${EK}/review`, {}, { body: "LGTM" }],
  [["review", "discard", K], "DELETE", `/api/prs/${EK}/review/pending`, {}, undefined],
  [["thread", "list", K, "--unresolved"], "GET", `/api/prs/${EK}/threads`, { cached: "1", only: "unresolved" }, undefined],
  [["thread", "list", K], "GET", `/api/prs/${EK}/threads`, { cached: "1" }, undefined],
  [["thread", "list", K, "--fetch"], "GET", `/api/prs/${EK}/threads`, {}, undefined],
  [["thread", "resolve", K, "T1"], "POST", `/api/prs/${EK}/threads/T1/resolve`, {}, undefined],
  [["thread", "unresolve", K, "T1"], "POST", `/api/prs/${EK}/threads/T1/unresolve`, {}, undefined],
  [["thread", "react", K, "123", "+1"], "POST", `/api/prs/${EK}/comments/123/reactions`, {}, { content: "THUMBS_UP", on: true }],
  [["thread", "react", K, "123", "🚀", "--remove"], "POST", `/api/prs/${EK}/comments/123/reactions`, {}, { content: "ROCKET", on: false }],
  [["chat", K], "GET", `/api/prs/${EK}/chat`, {}, undefined],
  [["chat", "stop", K], "POST", `/api/prs/${EK}/chat/stop`, {}, undefined],
  [["chat", "clear", K], "DELETE", `/api/prs/${EK}/chat`, {}, undefined],
  [["chat", "rewind", K, "2"], "POST", `/api/prs/${EK}/chat/rewind`, {}, { index: 2 }],
  [["chat", "agent", K, "codex", "--model", "gpt-5"], "POST", `/api/prs/${EK}/chat/agent`, {}, { agent: { harness: "codex", model: "gpt-5" } }],
  [["chat", "agent", K, "inherit"], "POST", `/api/prs/${EK}/chat/agent`, {}, { agent: null }],
  [["repo", "list"], "GET", "/api/repos", {}, undefined],
  [["repo", "archive", "acme/widgets"], "POST", "/api/repos/github.com%2Facme%2Fwidgets/archive", {}, { archived: true }],
  [["repo", "import", "acme/widgets", "--dry-run", "--own", "--days", "3"], "GET", "/api/repos/github.com%2Facme%2Fwidgets/import-candidates", { days: "3", sources: "own" }, undefined],
  [["repo", "import", "acme/widgets", "--pick", "12,#15"], "POST", "/api/repos/github.com%2Facme%2Fwidgets/import-reviews", {}, { days: 7, numbers: [12, 15] }],
  [["repo", "import", "acme/widgets", "--own", "--requests"], "POST", "/api/repos/github.com%2Facme%2Fwidgets/import-reviews", {}, { days: 7, sources: ["requests", "own"] }],
  [["repo", "config", "acme/widgets"], "GET", "/api/repos/github.com%2Facme%2Fwidgets/config", {}, undefined],
  [["repo", "config", "acme/widgets", "set", "autoAnalyze", "false"], "PUT", "/api/repos/github.com%2Facme%2Fwidgets/config", {}, { autoAnalyze: false }],
  [["config"], "GET", "/api/config", {}, undefined],
  [["config", "set", "experiments.architecture", "true"], "PUT", "/api/config", {}, { experiments: { architecture: true } }],
  [["config", "set", "analysisLanguage", "Spanish"], "PUT", "/api/config", {}, { analysisLanguage: "Spanish" }],
  [["agents"], "GET", "/api/agents", {}, undefined],
  [["version"], "GET", "/api/version", {}, undefined],
  [["skill", "status"], "GET", "/api/skill/targets", {}, undefined],
];

/** A plausible answer for each route, so every command runs to the end. */
function answer(call: Call): Response | unknown {
  const p = call.path;
  if (call.query.format === "text") return text("rendered\n");
  if (p === "/api/prs" && call.method === "GET") return { prs: [{ key: K, title: "Add widgets", currentRevision: 3, progress: { hunks: { viewed: 1, total: 4 } } }] };
  if (p === "/api/prs") return { key: K, created: true, revision: 1, state: { files: [], hunks: {} } };
  if (p.endsWith("/refresh")) return { revision: 3, added: false, report: null, state: {} };
  if (p.endsWith("/discard")) return { discarded: 3, revision: 2 };
  if (p.endsWith("/file")) return { lines: ["a", "b"] };
  if (p.endsWith("/blame")) return { available: true, lines: [0], commits: [{ sha: "abcdef1234", author: "ana", time: "2026-01-02T00:00:00Z", summary: "init", inPr: true }] };
  if (p.endsWith("/sync")) return { files: { ok: true, pushed: [], drift: [] }, comments: { ok: true, pushed: 0 } };
  if (p.endsWith("/reviewers/candidates")) return { candidates: [] };
  if (p.endsWith("/open-in-editor")) return { path: "/tmp/x" };
  if (p.endsWith("/analysis") || p.endsWith("/analysis/shared/import") || p.endsWith("/analysis/shared")) return { job: { revision: 3, status: "done" } };
  if (p.endsWith("/analysis/export")) return json({ format: "purview-analysis" });
  if (/\/comments\/[^/]+(\/(restore|undo-edit|publish))?$/.test(p)) return { comment: { id: "c1", file: "b.ts", subjectType: "line", line: 9, body: "x", status: "draft", audience: "github" } };
  if (p.endsWith("/comments")) return call.method === "GET" ? { comments: [] } : { comment: { id: "c2", file: "a.ts", subjectType: "file", body: "x", status: "draft", audience: "github" } };
  if (p.endsWith("/comments/audience")) return { effective: "agent", override: "agent" };
  if (p.endsWith("/review")) return call.method === "GET" ? { draft: { body: "" }, comments: { counts: { draft: 0, pushed: 0, submitted: 0, agent: 0 } }, pending: { known: true, exists: false } } : { draft: {} };
  if (p.endsWith("/review/pending")) return { ok: true, discarded: false, resetToDraft: 0 };
  if (p.endsWith("/chat") && call.method === "GET") return { messages: [] };
  if (p.endsWith("/chat/rewind")) return { removed: 2 };
  if (p.endsWith("/chat/agent")) return { agent: { harness: "codex", model: "gpt-5" } };
  if (p === "/api/repos") return { repos: [] };
  if (p.endsWith("/import-candidates")) return { candidates: [] };
  if (p.endsWith("/import-reviews")) return { imported: [], alreadyTracked: [], failed: [] };
  if (p === "/api/config") return { analysisLanguage: "Spanish", experiments: { architecture: true } };
  if (p.endsWith("/config")) return { local: { autoAnalyze: false } };
  if (p === "/api/agents") return { default: "claude-shared", harnesses: [] };
  if (p === "/api/version") return { version: "2026.12.15.1" };
  if (p === "/api/skill/targets") return { targets: [] };
  return {};
}

describe("each command's request", () => {
  for (const [args, method, path, query, body] of REQUESTS) {
    it(`${args.join(" ")} → ${method} ${path}`, async () => {
      const r = await run(args, answer);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      const call = r.calls.at(-1)!;
      expect({ method: call.method, path: call.path, query: call.query, body: call.body }).toEqual({ method, path, query, body });
    });
  }

  it("rejects what the server would only refuse later", async () => {
    expect((await run(["code", "show", K])).stderr).toContain("Pass at least one selector, --needs, or --all");
    expect((await run(["code", "history", K, "a.ts", "--lines", "x"])).stderr).toContain("--lines takes a line or a range");
    expect((await run(["pr", "tag", K])).stderr).toContain("Supply a tag name or --clear");
    expect((await run(["thread", "list", K, "--mine", "--unresolved"])).stderr).toContain("Choose --mine or --unresolved");
    expect((await run(["thread", "react", K, "1", "wave"])).stderr).toContain('Unknown reaction "wave"');
    expect((await run(["analysis", "revision-summary", K])).stderr).toContain("exactly one of --text");
    expect((await run(["review", "submit", K, "--approve", "--comment", "--yes"])).stderr).toContain("exactly one of --approve");
    expect((await run(["pr", "list", "--bogus"])).stderr).toContain("unknown option '--bogus'");
    expect((await run(["comment", "add", K, "--file", "a.ts", "--body", "x"])).stderr).toContain("Pass --line <n>");
  });

  it("asks for --yes before anything public or destructive, sending nothing", async () => {
    for (const args of [
      ["comment", "publish", K, "c1"],
      ["review", "submit", K, "--approve"],
    ]) {
      const r = await run(args, answer);
      expect(r.code).toBe(1);
      expect(r.calls).toEqual([]);
      expect(r.stderr).toMatch(/Re-run with --yes/);
    }
  });
});

describe("what commands print", () => {
  it("pr list: key, revision, hunks, title, leaving archived PRs out unless asked", async () => {
    const prs = [
      { key: K, title: "Add widgets", currentRevision: 3, progress: { hunks: { viewed: 1, total: 4 } }, meta: { tag: "infra" } },
      { key: "github.com/acme/widgets/8", title: "Old", currentRevision: 1, archived: true, progress: { hunks: { viewed: 0, total: 2 } } },
    ];
    expect((await run(["pr", "list"], () => ({ prs }))).stdout).toBe(`${K}  r3  1/4 hunks  Add widgets\n`);
    expect((await run(["pr", "list", "--archived"], () => ({ prs }))).stdout).toBe("github.com/acme/widgets/8  r1  0/2 hunks  Old\n");
    expect((await run(["pr", "list", "--all"], () => ({ prs }))).stdout.split("\n")).toHaveLength(3);
    expect((await run(["pr", "list", "--all", "--tag", "infra"], () => ({ prs }))).stdout).toBe(`${K}  r3  1/4 hunks  Add widgets\n`);
    expect((await run(["pr", "list"], () => ({ prs: [] }))).stdout).toBe("No PRs tracked yet.\n");
    expect(JSON.parse((await run(["pr", "list", "--json"], () => ({ prs }))).stdout)).toHaveLength(1);
  });

  it("text reads print the server's text as is, and what it did not know on stderr with exit 1", async () => {
    const r = await run(["code", "show", K, "abc123", "no pe", "a,b"], () =>
      text("@@ hunk\n-- 1 hunks, 1 files\n", { "x-purview-unknown": ["no pe", "a,b"].map(encodeURIComponent).join(",") }),
    );
    expect(r.stdout).toBe("@@ hunk\n-- 1 hunks, 1 files\n");
    expect(r.stderr).toBe("error: unknown selector(s): no pe, a,b\n");
    expect(r.code).toBe(1);
    const units = await run(["unit", "list", K, "u9"], () => text("", { "x-purview-unknown": "u9" }));
    expect(units.stderr).toBe("error: unknown unit(s): u9\n");
    expect(units.code).toBe(1);
  });

  it("text that names the CLI gets the invocation: purview's `code`, reviewer-state's own", async () => {
    const purview = await run(["code", "triage", K], () => text("bodies: /bin/pv code show …\n"));
    expect(purview.calls[0].query.cli).toBe("/bin/pv code");
    const legacy = await run(["triage", K], () => text("bodies: /bin/pv show …\n"), { legacy: true });
    expect(legacy.calls[0].query.cli).toBe("/bin/pv");
    expect(legacy.stdout).toBe("bodies: /bin/pv show …\n");
  });

  it("code changes without --rev asks for the current revision first", async () => {
    const r = await run(["code", "changes", K], answer);
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/prs", `GET /api/prs/${EK}/revisions/3/changes`]);
    expect(r.stdout).toBe("rendered\n");
  });

  it("code file prints the lines, and says when the file is not there", async () => {
    expect((await run(["code", "file", K, "a.ts"], answer)).stdout).toBe("a\nb\n");
    expect((await run(["code", "file", K, "a.ts", "--base"], () => text("old\nno newline"))).stdout).toBe("old\nno newline");
    const gone = await run(["code", "file", K, "a.ts", "--base"], () =>
      json({ error: "not_at_base", detail: "a.ts: not present at base (added by this PR)" }, 404),
    );
    expect(gone.code).toBe(1);
    expect(gone.stderr).toBe("a.ts: not present at base (added by this PR)\n");
  });

  it("code blame prints one line per file line, then the commits", async () => {
    const r = await run(["code", "blame", K, "a.ts"], () => ({
      available: true,
      lines: [0, null, 1],
      commits: [
        { sha: "aaaaaaaa11", author: "ana", time: "2026-01-02T10:00:00Z", summary: "first", inPr: false },
        { sha: "bbbbbbbb22", author: "bo", time: 1767312000, summary: "second", inPr: true },
      ],
    }));
    expect(r.stdout).toBe(
      "1  aaaaaaaa  2026-01-02  ana\n2  --------\n3  bbbbbbbb* 2026-01-02  bo\n\n" +
        "aaaaaaaa  2026-01-02  ana  first\nbbbbbbbb* 2026-01-02  bo  second\n",
    );
    const none = await run(["code", "blame", K, "a.ts"], () => ({ available: false, reason: "no checkout" }));
    expect(none.stderr).toBe("No blame for a.ts: no checkout\n");
  });

  it("pr refresh prints the old lines and the migration report", async () => {
    const same = await run(["pr", "refresh", K], () => ({ revision: 3, added: false, advanced: true, report: null, state: {} }));
    expect(same.stdout).toBe("New commits with the same diff; revision 3 moved to them.\n");
    const none = await run(["pr", "refresh", K], () => ({ revision: 3, added: false, report: null, state: {} }));
    expect(none.stdout).toBe("No change; still at revision 3.\n");
  });

  it("pr add prints what init printed", async () => {
    const r = await run(["pr", "add", "acme/widgets#7", "--no-analyze"], () => ({
      key: K, created: true, revision: 1, state: { files: [{}, {}], hunks: { a: {}, b: {}, c: {} } }, analysisJob: null,
    }), { env: { PURVIEW_STATE_DIR: "/tmp/purview-state" } });
    expect(r.stdout).toBe(
      `Initialized ${K}\nState dir: /tmp/purview-state/github.com/acme/widgets/7\nCurrent revision: 1\n2 files, 3 hunks\n`,
    );
  });

  it("pr rm shows what is lost and deletes only with --yes", async () => {
    const summary = { draftComments: 2, pushedComments: 0 };
    const dry = await run(["pr", "rm", K], () => summary);
    expect(dry.code).toBe(1);
    expect(dry.calls.map((c) => c.method)).toEqual(["GET"]);
    expect(dry.calls[0].path).toBe(`/api/prs/${EK}/removal`);
    expect(dry.stderr).toContain("2 draft comments");
    const yes = await run(["pr", "rm", K, "--yes"], (c) => (c.method === "GET" ? summary : { ok: true }));
    expect(yes.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /api/prs/${EK}/removal`, `DELETE /api/prs/${EK}`]);
    expect(yes.stdout).toContain(`Removed ${K} from Purview`);
  });

  it("pr cleanup is a dry run without --yes, and says how to remove", async () => {
    const answer = (dryRun: boolean) => ({
      cutoff: "2026-11-16T03:00:00.000Z",
      removed: [{ key: K, title: "Old one", archivedAt: "2026-10-01T12:00:00.000Z" }],
      skippedBusy: [{ key: "github.com/acme/widgets/9", title: "Busy", reason: "analysis" }],
      skippedUndated: 2,
      dryRun,
    });
    const dry = await run(["pr", "cleanup", "--archived-before", "2026-11-16"], (c) => answer((c.body as { dryRun: boolean }).dryRun));
    expect(dry.code).toBe(0);
    expect(dry.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/prs/cleanup"]);
    expect(dry.calls[0].body).toEqual({ archivedBefore: new Date(2026, 10, 16).toISOString(), dryRun: true });
    expect(dry.stdout).toBe(
      "Would remove 1 archived PR (archived before 2026-11-16):\n" +
        `  ${K}  Old one  (archived 2026-10-01)\n` +
        "Kept github.com/acme/widgets/9: an analysis is queued or running.\n" +
        "Left alone: 2 archived PRs archived before Purview kept the date.\n" +
        "Run again with --yes to remove them.\n",
    );

    const yes = await run(["pr", "cleanup", "--archived-before", "30d", "--yes"], (c) => answer((c.body as { dryRun: boolean }).dryRun));
    expect((yes.calls[0].body as { dryRun: boolean }).dryRun).toBe(false);
    expect(yes.stdout).toContain("Removed 1 archived PR (archived before 2026-11-16):");
    expect(yes.stdout).toContain("Nothing on GitHub was changed.");
    expect(yes.stdout).not.toContain("--yes");

    const explicit = await run(["pr", "cleanup", "--archived-before", "2w", "--dry-run", "--yes"], (c) => answer((c.body as { dryRun: boolean }).dryRun));
    expect((explicit.calls[0].body as { dryRun: boolean }).dryRun).toBe(true);
    expect(explicit.stdout).not.toContain("Run again");

    const bad = await run(["pr", "cleanup", "--archived-before", "soon"]);
    expect(bad.code).toBe(1);
    expect(bad.calls).toEqual([]);
    expect(bad.stderr).toContain("30d, 2w, 3m or YYYY-MM-DD");
  });

  it("repo rm keeps remove-repo's confirmation", async () => {
    const summary = { prCount: 2, draftComments: 1, pushedComments: 0 };
    const dry = await run(["repo", "rm", "acme/widgets"], () => summary);
    expect(dry.stderr).toBe(
      "This would delete all local state for github.com/acme/widgets: 2 PRs, 1 draft comment. " +
        "Re-run with --yes to remove it (`purview repo rm github.com/acme/widgets --yes`).\n",
    );
    const yes = await run(["repo", "rm", "acme/widgets", "--yes"], (c) => (c.method === "GET" ? summary : { ok: true, removedCheckouts: ["/x"] }));
    expect(yes.stdout).toBe(
      "Removed github.com/acme/widgets from Purview: 2 PRs, 1 draft comment.\nRemoved 1 managed checkout(s).\nNothing on GitHub was changed.\n",
    );
  });

  it("pr sync prints pushed files, drift, and the comments pushed", async () => {
    const r = await run(["pr", "sync", K], () => ({
      files: { ok: true, pushed: [{ file: "a.ts", viewed: true }], drift: [{ file: "b.ts", local: false, remote: "VIEWED" }] },
      comments: { ok: true, pushed: 2, reviewUrl: "https://gh/r" },
    }));
    expect(r.stdout).toBe(
      "viewed   a.ts\n\nDrift detected (local wins, nothing was overwritten locally):\n  b.ts: local=unviewed remote=VIEWED\n" +
        "Pushed 2 draft comments to your pending review: https://gh/r\n",
    );
  });

  it("view sends hunks and units in one batch and prints the server's lines", async () => {
    const r = await run(["view", K, "unit:u1", "h3", "--unview"], () => text("Unit u1: 2 hunks marked unviewed.\nHunk h3 marked unviewed.\n0/3 hunks viewed.\n"));
    expect(r.calls.map((c) => [c.method, c.path, c.query, c.body])).toEqual([
      ["POST", `/api/prs/${EK}/hunks/viewed`, { format: "text" }, { hunkIds: ["unit:u1", "h3"], viewed: false }],
    ]);
    expect(r.stdout).toBe("Unit u1: 2 hunks marked unviewed.\nHunk h3 marked unviewed.\n0/3 hunks viewed.\n");
  });

  it("unit set sends one unit as a batch of one (with its note), or the batch", async () => {
    const files = {
      "one.json": JSON.stringify({ title: "T", note: "moved" }),
      "batch.json": JSON.stringify({ units: [{ id: "u1", addHunks: ["abc"] }, { id: "u2", removeHunkIds: ["abc"], note: "n" }] }),
    };
    const one = await run(["unit", "set", K, "--file", "one.json", "--id", "u1"], () => text("Unit u1 saved: [high/feature] T (1 hunks)\n"), { files });
    expect(one.calls[0]).toMatchObject({
      method: "POST",
      path: `/api/prs/${EK}/units`,
      query: { format: "text" },
      body: { units: [{ id: "u1", title: "T", note: "moved" }] },
    });
    expect(one.stdout).toBe("Unit u1 saved: [high/feature] T (1 hunks)\n");
    const batch = await run(["unit", "set", K, "--file", "batch.json", "--note", "why"], () => text("Unit u1 saved\n"), { files });
    expect(batch.calls[0].body).toEqual({ units: [{ id: "u1", addHunks: ["abc"] }, { id: "u2", removeHunkIds: ["abc"], note: "n" }], note: "why" });
    expect(batch.stdout).toBe("Unit u1 saved\n");
    expect((await run(["unit", "set", K, "--file", "one.json"], () => ({}), { files })).stderr).toContain("Unit id missing");
  });

  it("analysis write, shape and import send the file's JSON", async () => {
    const files = { "a.json": JSON.stringify({ summary: "S", units: [] }), "s.json": JSON.stringify({ summary: "S2" }) };
    const w = await run(["analysis", "write", K, "--file", "a.json"], () => text("Analysis set for revision 2: 0 units covering 0 hunks\n"), { files });
    expect(w.calls[0]).toMatchObject({ method: "POST", path: `/api/prs/${EK}/analysis/import`, query: { format: "text" }, body: { summary: "S", units: [] } });
    expect(w.stdout).toBe("Analysis set for revision 2: 0 units covering 0 hunks\n");
    const invalid = await run(["analysis", "write", K, "--file", "a.json"], () =>
      json({ error: "validation_error", detail: [{ path: ["units", 0, "summary"], message: "Required" }] }, 400), { files });
    expect(invalid.stderr).toBe("error: validation_error: units.0.summary: Required (HTTP 400)\n");
    const busy = await run(["analysis", "write", K, "--file", "a.json"], () => json({ error: "analysis_in_progress", detail: "An analysis is currently running" }, 409), { files });
    expect(busy.stderr).toBe("error: An analysis is currently running (HTTP 409)\n");
    const s = await run(["analysis", "shape", K, "--file", "s.json"], () => text("Shape for revision 2: no file notes\n"), { files });
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: `/api/prs/${EK}/shape`, query: { format: "text" }, body: { summary: "S2" } });
    expect(s.stdout).toBe("Shape for revision 2: no file notes\n");
    const imp = await run(["analysis", "import", K, "a.json"], () => ({ report: {} }), { files });
    expect(imp.calls[0]).toMatchObject({ method: "POST", path: `/api/prs/${EK}/analysis/import`, body: { summary: "S", units: [] } });
  });

  it("analysis export writes the file with -o", async () => {
    const r = await run(["analysis", "export", K, "-o", "out.json"], () => json({ format: "purview-analysis" }));
    expect(r.written["out.json"]).toBe('{"format":"purview-analysis"}');
    expect(r.stdout).toBe("Wrote out.json\n");
  });

  it("analysis status prints the run's agent, model and metrics", async () => {
    const job = {
      revision: 3, status: "done", harness: "claude-shared",
      metrics: { model: "sonnet", effort: "medium", wallMs: 125_000, turns: 12, costUsd: 0.456,
        usage: { input: 10, cacheRead: 200, output: 30 }, toolCalls: { Bash: 4, Read: 9 } },
    };
    const r = await run(["analysis", "status", K], () => ({ job }));
    expect(r.stdout).toBe(
      "Analysis done (revision 3)\nAgent: claude-shared · sonnet · medium\nRun: 2.1 min · 12 turns · $0.46 at API prices\n" +
        "Tokens: 10 in · 200 cache read · 30 out\nTool calls: Read 9, Bash 4\n",
    );
    expect((await run(["analysis", "status", K], () => ({ job: null }))).stdout).toBe(`No analysis has run for ${K}.\n`);
  });

  it("analysis start --wait polls until the run ends, progress on stderr, exit 1 when it failed", async () => {
    const seq = [
      { job: { revision: 3, status: "running", progress: "reading the diff" } },
      { job: { revision: 3, status: "running", progress: "reading the diff" } },
      { job: { revision: 3, status: "running", progress: "writing units" } },
      { job: { revision: 3, status: "failed", error: "boom" } },
    ];
    let i = 0;
    const r = await run(["analysis", "start", K, "--wait"], (c) =>
      c.method === "POST" ? { job: { revision: 3, status: "queued" } } : seq[Math.min(i++, seq.length - 1)],
    );
    expect(r.stderr).toBe("[running] reading the diff\n[running] writing units\n");
    expect(r.stdout).toBe(`Analysis queued for ${K} (revision 3).\nAnalysis failed (revision 3)\nError: boom\n`);
    expect(r.code).toBe(1);
  });

  it("chat with a message streams the reply, tools on stderr", async () => {
    const r = await run(["chat", K, "why?"], () =>
      sse([["delta", { text: "Because " }], ["tool", { name: "Read", detail: "a.ts" }], ["delta", { text: "it is." }], ["done", { message: {} }]]),
    );
    expect(r.calls[0]).toMatchObject({ method: "POST", path: `/api/prs/${EK}/chat`, body: { text: "why?" } });
    expect(r.calls[0].headers.Accept).toBe("text/event-stream");
    expect(r.stdout).toBe("Because \nit is.\n");
    expect(r.stderr).toBe("[Read a.ts]\n");
    const failed = await run(["chat", K, "x"], () => sse([["error", { error: "chat_busy" }]]));
    expect(failed.code).toBe(1);
    expect(failed.stderr).toBe("error: chat_busy\n");
  });

  it("chat without a message prints the conversation", async () => {
    const r = await run(["chat", K], () => ({
      messages: [
        { role: "user", text: "hi", ts: "t1" },
        { role: "assistant", text: "hello", ts: "t2", agent: { harness: "codex", model: "gpt-5" }, interrupted: true },
      ],
    }));
    expect(r.stdout).toBe("--- [0] you  t1\nhi\n--- [1] codex · gpt-5  t2  (stopped)\nhello\n");
  });

  it("review submit streams its steps and sends the verdict with confirm", async () => {
    const r = await run(["review", "submit", K, "--request-changes", "--body", "Fix it", "--yes"], () =>
      sse([["step", { step: "post", count: 2 }], ["step", { step: "submit" }], ["result", { event: "REQUEST_CHANGES", commentCount: 2, url: "https://gh/r" }]]),
    );
    expect(r.calls[0]).toMatchObject({
      method: "POST",
      path: `/api/prs/${EK}/review/submit`,
      body: { event: "REQUEST_CHANGES", body: "Fix it", confirm: true },
    });
    expect(r.stderr).toBe("Posting 2 draft comments…\nSubmitting the review…\n");
    expect(r.stdout).toBe("Submitted (REQUEST_CHANGES) with 2 comments: https://gh/r\n");
    const failed = await run(["review", "submit", K, "--approve", "--yes"], () => sse([["error", { error: "gh_failed", detail: "GitHub said no" }]]));
    expect(failed.code).toBe(1);
    expect(failed.stderr).toBe("error: GitHub said no\n");
  });

  it("pr reviewers --add/--remove split users and teams", async () => {
    const r = await run(["pr", "reviewers", K, "--add", "ana", "--add", "team:core", "--remove", "bo"], () => ({ reviewers: [{ login: "ana" }] }));
    expect(r.calls.map((c) => c.body)).toEqual([
      { users: ["ana"], teams: ["core"] },
      { users: ["bo"], teams: [], remove: true },
    ]);
    expect(r.stdout).toBe("Reviewers now:\n  ana\n");
  });

  it("config get and repo config get read one field", async () => {
    expect((await run(["config", "get", "experiments.architecture"], answer)).stdout).toBe("true\n");
    expect((await run(["config", "get", "analysisLanguage"], answer)).stdout).toBe("Spanish\n");
    expect((await run(["repo", "config", "acme/widgets", "get", "autoAnalyze"], answer)).stdout).toBe("false\n");
    expect((await run(["config", "get", "nope"], answer)).stderr).toBe("No such field.\n");
  });

  it("version --check asks origin", async () => {
    const r = await run(["version", "--check"], (c) => (c.method === "POST" ? { latest: { version: "2027.1.1.1" } } : { version: "2026.12.15.1", sha: "abcdef12345" }));
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /api/version", "POST /api/version/check"]);
    expect(r.stdout).toBe("Purview 2026.12.15.1 (abcdef1)\nA newer version is out: 2027.1.1.1\n");
  });

  it("comment edit finds the comment, then patches it", async () => {
    const c1 = { id: "c1", file: "a.ts", subjectType: "line", line: 3, body: "x", status: "draft", audience: "github" };
    const r = await run(["comment", "edit", K, "c1", "--body", "new", "--for", "agent"], (c) =>
      c.method === "GET" ? { comments: [c1] } : { comment: { ...c1, body: "new", audience: "agent" } },
    );
    expect(r.calls[1]).toMatchObject({ method: "PATCH", path: `/api/prs/${EK}/comments/c1`, body: { body: "new", audience: "agent" } });
    expect(r.stdout).toBe("Edited draft comment c1 (for agent) at a.ts:3.\n");
    const missing = await run(["comment", "delete", K, "zz"], () => ({ comments: [] }));
    expect(missing.stderr).toBe(`error: No comment zz on ${K}. \`purview comment list ${K}\` shows the ids.\n`);
  });

  it("help lists the groups and the commands that need no server", async () => {
    const r = await run(["help"]);
    expect(r.code).toBe(0);
    for (const group of ["pr", "code", "analysis", "unit", "view", "comment", "review", "thread", "chat", "repo", "config", "agents", "version", "skill"]) {
      expect(r.stdout).toMatch(new RegExp(`\\n  ${group}\\b`));
    }
    expect(r.stdout).toContain("purview skill install");
    expect(r.stdout).toContain("purview notes <pr>");
    const sub = await run(["pr", "--help"]);
    expect(sub.stdout).toContain("Usage: purview pr");
    expect(sub.stdout).toContain("discard-revision");
  });
});

describe("reviewer-state shim", () => {
  it("maps every old command to its purview command", () => {
    const cases: [string[], string[]][] = [
      [["list"], ["pr", "list", "--all"]],
      [["init", "https://github.com/a/b/pull/1"], ["pr", "add", "https://github.com/a/b/pull/1", "--no-analyze"]],
      [["report", K, "--json"], ["pr", "show", K, "--json"]],
      [["refresh", K], ["pr", "refresh", K, "--no-analyze"]],
      [["discard-revision", K, "3"], ["pr", "discard-revision", K, "3"]],
      [["remove-repo", "a/b", "--yes"], ["repo", "rm", "a/b", "--yes"]],
      [["tag", K, "x", "--stack"], ["pr", "tag", K, "x", "--stack"]],
      [["threads", K, "--mine"], ["thread", "list", K, "--mine"]],
      [["ci", K], ["pr", "ci", K]],
      [["triage", K, "--rev", "2"], ["code", "triage", K, "--rev", "2"]],
      [["show", K, "abc", "--all"], ["code", "show", K, "abc", "--all"]],
      [["changes", K], ["code", "changes", K]],
      [["base-file", K, "a.ts", "--rev", "1"], ["code", "file", K, "a.ts", "--rev", "1", "--base"]],
      [["history", K, "a.ts", "--lines", "4"], ["code", "history", K, "a.ts", "--lines", "4"]],
      [["description", K], ["pr", "description", K]],
      [["set-analysis", K, "--file", "f"], ["analysis", "write", K, "--file", "f"]],
      [["set-shape", K, "--file", "f"], ["analysis", "shape", K, "--file", "f"]],
      [["set-unit", K, "--file", "f", "--id", "u"], ["unit", "set", K, "--file", "f", "--id", "u"]],
      [["set-units", K, "--file", "f"], ["unit", "set", K, "--file", "f"]],
      [["set-revision-summary", K, "--text", "t"], ["analysis", "revision-summary", K, "--text", "t"]],
      [["units", K, "u1"], ["unit", "list", K, "u1"]],
      [["view", K, "unit:u1", "--unview"], ["view", K, "unit:u1", "--unview"]],
      [["sync", K], ["pr", "sync", K]],
      [["comment", "add", K, "--file", "a", "--line", "1", "--body", "b"], ["comment", "add", K, "--file", "a", "--line", "1", "--body", "b"]],
      [["comment", "list", K], ["comment", "list", K]],
    ];
    for (const [old, now] of cases) expect(translateLegacy(old)?.args, old.join(" ")).toEqual(now);
    expect(new Set(cases.map(([o]) => o[0]))).toEqual(new Set(Object.keys(LEGACY_COMMANDS)));
    expect(translateLegacy(["bogus"])).toBeUndefined();
    expect(translateLegacy(["comment", "edit", K, "c1"])?.notice).toBe("reviewer-state comment edit is now `purview comment edit`");
  });

  it("prints one notice on stderr and keeps stdout to what the command prints", async () => {
    const r = await run(["units", K, "u1"], () => text("u1 [high/feature] T\n"), { legacy: true });
    expect(r.calls[0]).toMatchObject({ method: "GET", path: `/api/prs/${EK}/units`, query: { ids: "u1", format: "text" } });
    expect(r.stderr).toBe("reviewer-state units is now `purview unit list`\n");
    expect(r.stdout).toBe("u1 [high/feature] T\n");
    expect(r.code).toBe(0);
  });

  it("keeps the old outputs: base-file, discard-revision, tag, threads, ci", async () => {
    const base = await run(["base-file", K, "a.ts"], () => text("x\n"), { legacy: true });
    expect(base.calls[0].query).toEqual({ path: "a.ts", side: "base", format: "text" });
    expect(base.stdout).toBe("x\n");
    const discard = await run(["discard-revision", K, "3"], () => ({ discarded: 3, revision: 2 }), { legacy: true });
    expect(discard.stdout).toBe(
      "Discarded revision 3; back at revision 2.\nRevision 3's number is not reused: the next refresh adds revision 4, migrated from revision 2.\n",
    );
    const tag = await run(["tag", K, "x"], () => ({ updated: [K] }), { legacy: true });
    expect(tag.stdout).toBe(`{"updated":["${K}"]}\n`);
    const threads = await run(["threads", K, "--unresolved"], () => ({ threads: [] }), { legacy: true });
    expect(threads.calls[0].query).toEqual({ cached: "1", only: "unresolved" });
    expect(threads.stdout).toBe('{\n  "threads": []\n}\n');
    const ci = await run(["ci", K], () => ({ state: null, checks: [], error: "no_ci_cache" }), { legacy: true });
    expect(ci.stdout).toBe('{\n  "state": null,\n  "checks": [],\n  "error": "no_ci_cache"\n}\n');
  });

  it("init and refresh never start an analysis, and print the server's text", async () => {
    const init = await run(["init", "https://github.com/acme/widgets/pull/7"], () => ({
      key: K, created: true, revision: 1, state: {}, analysisJob: null, text: "Initialized x\nState dir: /s\n",
    }), { legacy: true });
    expect(init.calls[0].query).toEqual({ analyze: "false" });
    expect(init.stdout).toBe("Initialized x\nState dir: /s\n");
    const refresh = await run(["refresh", K], answer, { legacy: true });
    expect(refresh.calls[0].query).toEqual({ analyze: "false" });
  });

  it("help lists the old names with their new ones; an unknown one fails", async () => {
    const help = await run(["--help"], undefined, { legacy: true });
    expect(help.stdout).toMatch(/^Usage: reviewer-state/);
    expect(help.stdout).toContain("base-file              purview code file --base");
    const bad = await run(["bogus"], undefined, { legacy: true });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("unknown command 'bogus'");
  });
});
