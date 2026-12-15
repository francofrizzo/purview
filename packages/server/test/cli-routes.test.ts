import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildAnalysisExport, keyToString, loadState, setGhRunner } from "@reviewer/core";
import { createApp, UNKNOWN_HEADER } from "../src/app.js";
import { addComment, readComments } from "../src/comments.js";
import { buildFixture, key, REV2_PATCH } from "./fixtures.js";
import { fakeGh, type FakeGh } from "./fake-gh.js";
import { appendEvents, parseDiff, toRevisionFiles, writeRevision } from "@reviewer/core";

/*
 * The routes `reviewer-state` calls: the old paths still answer (marked
 * deprecated), the reads print exactly what the CLI prints, and the analysis
 * writes do what the CLI's set-* commands do.
 */

const cliPath = fileURLToPath(new URL("../../core/dist/cli.js", import.meta.url));

let root: string;
let app: ReturnType<typeof createApp>;
let gh: FakeGh;
let hunkIds: string[];
const k = encodeURIComponent(keyToString(key));
const pr = `/api/prs/${k}`;
const CHAT = { "X-Purview-Actor": "chat" };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "purview-cli-routes-"));
  ({ hunkIds } = buildFixture(root));
  app = createApp({ stateDir: root, webDist: path.join(root, "none"), autoAnalyze: false });
  gh = fakeGh();
  gh.install();
});
afterEach(() => {
  setGhRunner(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(url, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

/*
 * What `reviewer-state` prints, run for real against this state dir through
 * a live server (it is a shim onto the purview commands, which ask these
 * routes): its stdout must be the route's text, byte for byte.
 */
const execFileAsync = promisify(execFile);
let server: ServerType | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function cli(...args: string[]): Promise<string> {
  if (!server) {
    let live: ReturnType<typeof createApp> | undefined;
    let port = 0;
    await new Promise<void>((resolve) => {
      server = serve({ fetch: (r) => live!.fetch(r), port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => {
        port = info.port;
        live = createApp({ stateDir: root, webDist: path.join(root, "none"), autoAnalyze: false, port });
        resolve();
      });
    });
    serverPort = port;
  }
  try {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
      env: { ...process.env, PURVIEW_STATE_DIR: root, PURVIEW_CLI_SELF: "reviewer-state", PURVIEW_PORT: String(serverPort), PURVIEW_SERVER_URL: "", PURVIEW_ACTOR: "" },
      encoding: "utf8",
    });
    return stdout;
  } catch (err) {
    return (err as { stdout: string }).stdout;
  }
}
let serverPort = 0;

/** Add revision 2 (REV2_PATCH) so there is a migration to read. */
function addRevision2() {
  const files = parseDiff(REV2_PATCH);
  const shas = { baseSha: "base2", headSha: "head2", mergeBase: "mb2" };
  writeRevision(key, 2, REV2_PATCH, files, shas, root);
  appendEvents(key, [{ type: "revision-added", revision: 2, ...shas, baseOnly: false, files: toRevisionFiles(files) }], root);
}

describe("renamed routes keep their old paths", () => {
  const deprecated = (res: Response, successor: string) => {
    expect(res.headers.get("deprecation")).toBe("true");
    expect(res.headers.get("link")).toBe(`<${successor}>; rel="successor-version"`);
  };

  it("analysis status, start, cancel and the pending banner", async () => {
    const now = await req("GET", `${pr}/analysis`);
    expect(now.headers.get("deprecation")).toBeNull();
    const old = await req("GET", `${pr}/analysis-job`);
    expect(await old.json()).toEqual(await now.json());
    deprecated(old, `${pr}/analysis`);

    // Nothing to cancel: the same refusal either way.
    const cancel = await req("DELETE", `${pr}/analyze`);
    deprecated(cancel, `${pr}/analysis`);
    expect((await req("DELETE", `${pr}/analysis`)).status).toBe(cancel.status);

    const pending = await req("DELETE", `${pr}/analysis-pending`);
    expect(await pending.json()).toEqual({ ok: true });
    deprecated(pending, `${pr}/analysis/pending`);

    // Same handler, so the same refusal on an untracked PR.
    const other = `/api/prs/${encodeURIComponent("github.com/acme/other/1")}`;
    const start = await req("POST", `${other}/analyze`, {});
    expect(start.status).toBe(404);
    deprecated(start, `${other}/analysis`);
  });

  it("sharing an analysis on the PR", async () => {
    const other = `/api/prs/${encodeURIComponent("github.com/acme/other/1")}`;
    for (const [old, now] of [
      ["analysis/share-to-pr", "analysis/shared"],
      ["analysis/import-from-pr", "analysis/shared/import"],
    ]) {
      const res = await req("POST", `${other}/${old}`);
      expect(res.status).toBe(404);
      deprecated(res, `${other}/${now}`);
      expect((await req("POST", `${other}/${now}`)).status).toBe(404);
    }
  });

  it("the comment audience switch", async () => {
    const old = await req("POST", `${pr}/comment-audience`, { audience: "agent" });
    expect(old.status).toBe(200);
    deprecated(old, `${pr}/comments/audience`);
    const now = await req("PUT", `${pr}/comments/audience`, { audience: null });
    expect(now.status).toBe(200);
    expect(Object.keys(await now.json()).sort()).toEqual(Object.keys(await old.json()).sort());
  });

  it("the debug reads", async () => {
    const now = await req("GET", `/api/debug/prs/${k}/coverage`);
    const old = await req("GET", `${pr}/coverage`);
    expect(await old.json()).toEqual(await now.json());
    deprecated(old, `/api/debug/prs/${k}/coverage`);

    addRevision2();
    // No migration report was written for the hand-built revision: both 404.
    const oldMig = await req("GET", `${pr}/migration/2`);
    expect(oldMig.status).toBe((await req("GET", `/api/debug/prs/${k}/migration/2`)).status);
    deprecated(oldMig, `/api/debug/prs/${k}/migration/2`);
  });

  it("the agent comment routes", async () => {
    const line = { file: "src/foo.ts", line: 2, side: "RIGHT" };
    const created = await req("POST", `${pr}/agent/drafts`, { agent: "claude-code", ...line, body: "x" });
    expect(created.status).toBe(201);
    deprecated(created, `${pr}/comments?view=agent`);
    const { comment } = await created.json();

    const list = await req("GET", `${pr}/agent/comments`);
    expect(await list.json()).toEqual(await (await req("GET", `${pr}/comments?view=agent`)).json());
    deprecated(list, `${pr}/comments?view=agent`);

    const threads = await req("GET", `${pr}/agent/threads`);
    expect(await threads.json()).toEqual(await (await req("GET", `${pr}/threads?cached=1`)).json());
    deprecated(threads, `${pr}/threads?cached=1`);

    const edited = await req("PATCH", `${pr}/agent/drafts/${comment.id}`, { agent: "claude-code", body: "y" });
    expect((await edited.json()).comment.body).toBe("y");
    deprecated(edited, `${pr}/comments/${comment.id}?view=agent`);

    // Through an /agent path the agent must name itself, as before.
    expect((await req("DELETE", `${pr}/agent/drafts/${comment.id}`, {})).status).toBe(400);
    const removed = await req("DELETE", `${pr}/agent/drafts/${comment.id}?agent=claude-code`);
    expect(await removed.json()).toEqual({ ok: true, trashed: true });
  });
});

describe("comments, one surface", () => {
  const line = { file: "src/foo.ts", line: 2, side: "RIGHT" };

  it("takes an agent's draft on /comments and keeps the agent rules", async () => {
    const created = await req("POST", `${pr}/comments`, { agent: "claude-code", file: "src/foo.ts", line: 2, body: "x" });
    expect(created.status).toBe(201);
    const { comment } = await created.json();
    expect(comment).toMatchObject({ author: { agent: "claude-code" }, side: "RIGHT" });

    // An agent's draft must sit in the diff; a bad name is refused.
    expect((await req("POST", `${pr}/comments`, { agent: "claude-code", ...line, line: 900, body: "x" })).status).toBe(422);
    expect((await req("POST", `${pr}/comments`, { agent: "Claude Code", ...line, body: "x" })).status).toBe(400);

    // Only text and audience change, and only on a draft.
    expect((await req("PATCH", `${pr}/comments/${comment.id}`, { agent: "claude-code", line: 3 })).status).toBe(400);
    const edited = await req("PATCH", `${pr}/comments/${comment.id}`, { agent: "claude-code", body: "y", audience: "agent" });
    expect((await edited.json()).comment).toMatchObject({ body: "y", audience: "agent", lastEditedBy: { agent: "claude-code" } });

    const pushed = addComment(key, { ...line, body: "mine" }, root);
    const all = readComments(key, root).map((c) => (c.id === pushed.id ? { ...c, status: "pushed" as const } : c));
    fs.writeFileSync(path.join(root, key.host, key.owner, key.repo, String(key.number), "comments.json"), JSON.stringify(all));
    const refused = await req("DELETE", `${pr}/comments/${pushed.id}?agent=claude-code`);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("not_draft");

    const removed = await req("DELETE", `${pr}/comments/${comment.id}`, { agent: "claude-code" });
    expect(await removed.json()).toEqual({ ok: true, trashed: true });
  });

  it("leaves the reader's and the chat's comment writes as they were", async () => {
    const mine = await req("POST", `${pr}/comments`, { ...line, body: "mine" });
    expect((await mine.json()).comment.author).toBe("you");
    // The chat's header names it; an `agent` it sends changes nothing.
    const chat = await req("POST", `${pr}/comments`, { agent: "someone", ...line, body: "chat" }, CHAT);
    expect(chat.status).toBe(201);
    expect((await chat.json()).comment.author).not.toEqual({ agent: "someone" });
  });

  it("serves the agent's reading of comments and threads", async () => {
    addComment(key, { ...line, body: "mine" }, root);
    const view = await (await req("GET", `${pr}/comments?view=agent`)).json();
    expect(Object.keys(view)).toEqual(["comments"]);
    const threads = await (await req("GET", `${pr}/threads?cached=1`)).json();
    expect(threads).toMatchObject({ threads: [], error: "no_threads_cache" });
    expect(gh.calls).toEqual([]);
  });
});

describe("reads print what the CLI prints", () => {
  const text = async (url: string) => {
    const res = await req("GET", url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    return res;
  };

  it("report", async () => {
    expect(await (await text(`${pr}/report?format=text`)).text()).toBe(await cli("report", keyToString(key)));
    expect(await (await req("GET", `${pr}/report`)).json()).toEqual(JSON.parse(await cli("report", keyToString(key), "--json")));
  });

  it("triage", async () => {
    expect(await (await text(`${pr}/triage?format=text&cli=reviewer-state`)).text()).toBe(await cli("triage", keyToString(key)));
    const json = await (await req("GET", `${pr}/triage`)).json();
    expect(json.revision).toBe(1);
    expect(json.files[0].hunks[0]).toMatchObject({ id: hunkIds[0], added: expect.any(Number) });
    expect(json.files[0].hunks[0].text).toBeUndefined();
  });

  it("hunks (show), with unknown selectors reported apart", async () => {
    const res = await text(`${pr}/hunks?format=text&select=unit:unit-1,nope99`);
    expect(await res.text()).toBe(await cli("show", keyToString(key), "unit:unit-1", "nope99"));
    expect(res.headers.get(UNKNOWN_HEADER)).toBe("nope99");
    expect(await (await text(`${pr}/hunks?format=text&all=1`)).text()).toBe(await cli("show", keyToString(key), "--all"));
    expect(await (await text(`${pr}/hunks?format=text&needs=1`)).text()).toBe(await cli("show", keyToString(key), "--needs"));

    const json = await (await req("GET", `${pr}/hunks?select=src/foo.ts`)).json();
    expect(json).toMatchObject({ revision: 1, unknown: [], hunks: hunkIds.map((id) => ({ id, path: "src/foo.ts" })) });
    expect((await req("GET", `${pr}/hunks`)).status).toBe(400);
  });

  it("units", async () => {
    expect(await (await text(`${pr}/units?format=text`)).text()).toBe(await cli("units", keyToString(key)));
    const res = await text(`${pr}/units?format=text&ids=unit-1,ghost`);
    expect(await res.text()).toBe(await cli("units", keyToString(key), "unit-1", "ghost"));
    expect(res.headers.get(UNKNOWN_HEADER)).toBe("ghost");
    const json = await (await req("GET", `${pr}/units?ids=unit-1`)).json();
    expect(json.units.map((u: { id: string }) => u.id)).toEqual(["unit-1"]);
  });

  it("changes", async () => {
    addRevision2();
    expect(await (await text(`${pr}/revisions/2/changes?format=text&cli=reviewer-state`)).text()).toBe(
      await cli("changes", keyToString(key), "--rev", "2"),
    );
    const json = await (await req("GET", `${pr}/revisions/2/changes`)).json();
    expect(json).toMatchObject({ revision: 2, units: expect.any(Array) });
  });

  it("description", async () => {
    expect(await (await text(`${pr}/description?format=text`)).text()).toBe(await cli("description", keyToString(key)));
    expect(await (await req("GET", `${pr}/description`)).json()).toEqual({ title: "Add widgets", author: null, body: null });
  });

  it("ci", async () => {
    expect(await (await req("GET", `${pr}/ci`)).json()).toEqual(JSON.parse(await cli("ci", keyToString(key))));
  });

  it("history and the base file need the managed checkout", async () => {
    for (const url of [`${pr}/history?path=src/foo.ts`, `${pr}/file?path=src/foo.ts&side=base`]) {
      const res = await req("GET", url);
      expect(res.status).toBe(409);
      expect((await res.json()).detail).toMatch(/^No managed checkout for /);
    }
    expect((await req("GET", `${pr}/history`)).status).toBe(400);
    expect((await req("GET", `${pr}/file?path=x&side=sideways`)).status).toBe(400);
  });

  it("refuses an unknown format", async () => {
    expect((await req("GET", `${pr}/units?format=yaml`)).status).toBe(400);
  });
});

describe("analysis writes", () => {
  it("set-shape", async () => {
    const res = await req("PATCH", `${pr}/shape`, { concepts: null });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.text).toBe("Shape for revision 1: no file notes, no concepts, no behavior changes\n");
    expect(loadState(key, root).concepts).toBeUndefined();
    expect((await req("PATCH", `${pr}/shape`, { concepts: "nope" })).status).toBe(400);
  });

  it("set-units: all or nothing", async () => {
    const units = [{ id: "unit-1", title: "Renamed" }, { id: "unit-2", title: "Half a unit" }];
    const refused = await req("POST", `${pr}/units`, { units });
    expect(refused.status).toBe(400);
    expect(loadState(key, root).units.find((u) => u.id === "unit-1")?.title).toBe("Widget logic");

    const res = await req("POST", `${pr}/units?format=text`, { units: [units[0]], note: "clearer" });
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/^Unit unit-1 saved: \[must-read\/core-logic\] Renamed \(2 hunks\)\n/);
    expect((await req("POST", `${pr}/units`, { units: [] })).status).toBe(400);
  });

  it("set-revision-summary", async () => {
    addRevision2();
    const res = await req("PUT", `${pr}/revisions/2/summary`, { text: "Moves the widget." });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revision: 2, summary: "Moves the widget.", text: "Revision 2 summary saved: Moves the widget.\n" });
    expect((await req("PUT", `${pr}/revisions/2/summary`, {})).status).toBe(400);
  });

  it("set-analysis through the import route, beside the envelope", async () => {
    const envelope = buildAnalysisExport(key, root);
    const raw = {
      summary: "Adds widgets, again.",
      units: [{ ...loadState(key, root).units[0], title: "Widget logic again" }],
    };
    const res = await req("POST", `${pr}/analysis/import`, raw);
    expect(res.status).toBe(200);
    expect((await res.json()).text).toMatch(/^Analysis set for revision 1: 1 units covering 2 hunks\n/);
    expect(loadState(key, root).summary).toBe("Adds widgets, again.");

    // A raw analysis that leaves a hunk out is refused whole.
    const partial = await req("POST", `${pr}/analysis/import`, { summary: "x", units: [] });
    expect(partial.status).toBe(400);

    // The envelope still imports, but never from the chat.
    expect((await req("POST", `${pr}/analysis/import`, envelope, CHAT)).status).toBe(403);
    expect((await req("POST", `${pr}/analysis/import`, envelope)).status).toBe(200);
  });

  it("view: several targets, units included, and unview", async () => {
    const res = await req("POST", `${pr}/hunks/viewed?format=text`, { hunkIds: ["unit:unit-1"], viewed: true });
    expect(await res.text()).toBe("Unit unit-1: 2 hunks marked viewed.\n2/2 hunks viewed.\n");
    const back = await req("POST", `${pr}/hunks/viewed`, { hunkIds: [hunkIds[0]], viewed: false });
    expect((await back.json()).text).toBe(`Hunk ${hunkIds[0]} marked unviewed.\n1/2 hunks viewed.\n`);
    const unknown = await req("POST", `${pr}/hunks/viewed`, { hunkIds: [hunkIds[0], "nope"], viewed: true });
    expect(unknown.status).toBe(400);
    expect(loadState(key, root).hunks[hunkIds[0]].viewed).toBe(false);
    const unit = await req("POST", `${pr}/units/unit-1/viewed?format=text`, { viewed: true });
    expect(await unit.text()).toBe("Unit unit-1: 2 hunks marked viewed.\n2/2 hunks viewed.\n");
  });

  it("lets the chat make the analysis writes, not the reader's switches", async () => {
    expect((await req("PATCH", `${pr}/shape`, { concepts: null }, CHAT)).status).toBe(200);
    expect((await req("POST", `${pr}/units`, { units: [{ id: "unit-1", title: "T" }] }, CHAT)).status).toBe(200);
    expect((await req("POST", `${pr}/units/unit-1/viewed`, { viewed: true }, CHAT)).status).toBe(200);
    for (const [method, url] of [
      ["PUT", `${pr}/comments/audience`],
      ["POST", `${pr}/analysis`],
      ["POST", `${pr}/refresh`],
      ["POST", `${pr}/units/unit-1`],
    ]) {
      const res = await req(method, url, { audience: "agent" }, CHAT);
      expect(res.status, url).toBe(403);
    }
  });
});

describe("PR removal summary", () => {
  it("counts what removing the PR would lose", async () => {
    const line = { file: "src/foo.ts", line: 2, side: "RIGHT" as const };
    addComment(key, { ...line, body: "draft" }, root);
    addComment(key, { ...line, body: "note", audience: "agent" }, root);
    const res = await req("GET", `${pr}/removal`);
    expect(await res.json()).toEqual({
      key: keyToString(key),
      draftComments: 1,
      pushedComments: 0,
      agentNotes: 1,
      busy: null,
    });
    expect((await req("GET", `/api/prs/${encodeURIComponent("github.com/acme/other/1")}/removal`)).status).toBe(404);
  });
});

describe("adding, refreshing and discarding print what the CLI prints", () => {
  it("discard-revision", async () => {
    addRevision2();
    const res = await req("POST", `${pr}/revisions/2/discard`);
    expect((await res.json()).text).toBe(
      "Discarded revision 2; back at revision 1.\n" +
        "Revision 2's number is not reused: the next refresh adds revision 3, migrated from revision 1.\n",
    );
  });
});
