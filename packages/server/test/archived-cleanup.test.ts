import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyToString, listPrs, readMeta, setGhRunner, writeMeta, writeRepoConfig, type PrKey } from "@reviewer/core";
import { createApp } from "../src/app.js";
import { analysisIdle } from "../src/analysis.js";
import { buildFixture, key, SKILL_SOURCE } from "./fixtures.js";
import { fakeClaude, scriptedRun, type FakeClaude } from "./fake-claude.js";

/**
 * `POST /api/prs/cleanup`: every PR archived before the cutoff goes, each as
 * `DELETE /api/prs/:key` would remove it; undated and busy ones stay.
 */

let root: string;
let app: ReturnType<typeof createApp>;
let claude: FakeClaude;

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

function track(k: PrKey, extra: { archived?: boolean; archivedAt?: string; title?: string } = {}) {
  writeMeta(
    k,
    {
      host: k.host,
      owner: k.owner,
      repo: k.repo,
      number: k.number,
      url: `https://github.com/${k.owner}/${k.repo}/pull/${k.number}`,
      createdAt: ago(400),
      ...extra,
    },
    root,
  );
}

function cleanup(body: unknown, headers: Record<string, string> = {}) {
  return app.request("/api/prs/cleanup", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const old: PrKey = { ...key, number: 20 };
const recent: PrKey = { ...key, number: 21 };
const undated: PrKey = { ...key, number: 22 };
const open: PrKey = { ...key, number: 23 };
const inArchivedRepo: PrKey = { host: "github.com", owner: "acme", repo: "gadgets", number: 3 };

const keys = () => listPrs(root).map(keyToString).sort();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "purview-archived-cleanup-"));
  process.env.PURVIEW_SKILL_DIR = path.join(root, "skills");
  fs.cpSync(SKILL_SOURCE, process.env.PURVIEW_SKILL_DIR, { recursive: true });
  buildFixture(root);
  track(old, { archived: true, archivedAt: ago(60), title: "Old one" });
  track(recent, { archived: true, archivedAt: ago(3), title: "Recent one" });
  track(undated, { archived: true, title: "Archived long ago" });
  track(open, { title: "Still open" });
  // Hidden only because its repo is archived: its own flag is off.
  track(inArchivedRepo, { title: "In an archived repo" });
  writeRepoConfig({ host: "github.com", owner: "acme", repo: "gadgets" }, { archived: true }, root);
  app = createApp({ stateDir: root, webDist: path.join(root, "__no-web-dist__"), reviewRequestRefresh: false });
  claude = fakeClaude({ lines: scriptedRun() });
  claude.install();
});

afterEach(async () => {
  await analysisIdle();
  claude.restore();
  setGhRunner(null);
  delete process.env.PURVIEW_SKILL_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("POST /api/prs/cleanup", () => {
  it("removes only PRs archived before the cutoff, and counts the undated ones", async () => {
    const before = keys();
    const oldAt = readMeta(old, root).archivedAt;
    const res = await cleanup({ olderThanDays: 30 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      removed: [{ key: keyToString(old), title: "Old one", archivedAt: oldAt }],
      skippedBusy: [],
      skippedUndated: 1,
      dryRun: false,
    });
    expect(Math.abs(Date.parse(body.cutoff) - (Date.now() - 30 * DAY))).toBeLessThan(5_000);
    expect(keys()).toEqual(before.filter((k) => k !== keyToString(old)));
    expect((await app.request(`/api/prs/${encodeURIComponent(keyToString(old))}`)).status).toBe(404);
  });

  it("takes an absolute date", async () => {
    const res = await cleanup({ archivedBefore: ago(1) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.removed.map((r: { key: string }) => r.key)).toEqual([keyToString(old), keyToString(recent)]);
    expect(keys()).not.toContain(keyToString(recent));
    expect(keys()).toContain(keyToString(undated));
    expect(keys()).toContain(keyToString(inArchivedRepo));
  });

  it("removes nothing in a dry run, and lists what would go", async () => {
    const before = keys();
    const res = await cleanup({ olderThanDays: 30, dryRun: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dryRun).toBe(true);
    expect(body.removed.map((r: { key: string }) => r.key)).toEqual([keyToString(old)]);
    expect(keys()).toEqual(before);
  });

  it("skips a PR whose analysis is running, and removes the rest", async () => {
    claude.restore();
    claude = fakeClaude({ hang: true, lines: scriptedRun() });
    claude.install();
    writeMeta(key, { ...readMeta(key, root), archived: true, archivedAt: ago(90), title: "Busy one" }, root);
    const encoded = encodeURIComponent(keyToString(key));
    expect((await app.request(`/api/prs/${encoded}/analyze`, { method: "POST" })).status).toBe(200);

    const res = await cleanup({ olderThanDays: 30 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.skippedBusy).toEqual([{ key: keyToString(key), title: "Busy one", reason: "analysis" }]);
    expect(body.removed.map((r: { key: string }) => r.key)).toEqual([keyToString(old)]);
    expect(keys()).toContain(keyToString(key));

    await app.request(`/api/prs/${encoded}/analyze`, { method: "DELETE" });
  });

  it("refuses the review chat, and removes nothing", async () => {
    const before = keys();
    const res = await cleanup({ olderThanDays: 30 }, { "X-Purview-Actor": "chat" });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("forbidden_actor");
    expect(keys()).toEqual(before);
  });

  it("rejects a body with no window, or both", async () => {
    expect((await cleanup({})).status).toBe(400);
    expect((await cleanup({ archivedBefore: "nope" })).status).toBe(400);
    expect((await cleanup({ archivedBefore: ago(1), olderThanDays: 3 })).status).toBe(400);
    expect((await cleanup({ olderThanDays: -1 })).status).toBe(400);
  });

  it("is loopback-only, even for a LAN device holding the token", async () => {
    const TOKEN = "t0ken-abcdefghijklmnopqrstuv";
    const lanApp = createApp({
      stateDir: root,
      webDist: path.join(root, "__no-web-dist__"),
      port: 4779,
      lan: { token: TOKEN, hosts: ["192.168.1.24"] },
      reviewRequestRefresh: false,
    });
    const res = await lanApp.request("http://192.168.1.24:4779/api/prs/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `purview_token=${TOKEN}`, Origin: "http://192.168.1.24:4779" },
      body: JSON.stringify({ olderThanDays: 0 }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("loopback_only");
    expect(keys()).toContain(keyToString(old));
  });
});
