import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateMeta } from "@reviewer/core";
import { createApp } from "../src/app.js";
import { blameRuns, parseBlamePorcelain } from "../src/blame.js";
import { buildFixture, key } from "./fixtures.js";

const encodedKey = encodeURIComponent(`${key.host}/${key.owner}/${key.repo}/${key.number}`);
let root: string;
let work: string;

function git(args: string[], cwd: string, author = "Test", when = "2024-01-01T00:00:00Z"): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: `${author.toLowerCase()}@example.com`,
      GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_NAME: author,
      GIT_COMMITTER_EMAIL: `${author.toLowerCase()}@example.com`,
      GIT_COMMITTER_DATE: when,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  }).trim();
}

/**
 * main: Ana writes old.ts and keep.ts, Bob edits keep.ts line 2 (the merge
 * base). The PR: Cy renames old.ts to new.ts, edits a line of it and line 3
 * of keep.ts.
 */
function makeRepo(dir: string) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  const write = (f: string, lines: string[]) => fs.writeFileSync(path.join(dir, f), lines.join("\n") + "\n");
  write("src/old.ts", ["a1", "a2", "a3", "a4", "a5"]);
  write("src/keep.ts", ["k1", "k2", "k3"]);
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "Initial files"], dir, "Ana", "2023-01-01T00:00:00Z");
  write("src/keep.ts", ["k1", "k2 by bob", "k3"]);
  git(["commit", "-q", "-am", "Tweak keep (#12)"], dir, "Bob", "2024-06-01T00:00:00Z");
  const mergeBase = git(["rev-parse", "HEAD"], dir);
  git(["checkout", "-q", "-b", "feature"], dir);
  git(["mv", "src/old.ts", "src/new.ts"], dir);
  write("src/new.ts", ["a1", "a2", "c3", "a4", "a5"]);
  write("src/keep.ts", ["k1", "k2 by bob", "k3 by cy"]);
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "Rename and edit"], dir, "Cy", "2024-09-01T00:00:00Z");
  const headSha = git(["rev-parse", "HEAD"], dir);
  const patch = git(["diff", "-M", mergeBase, headSha], dir) + "\n";
  git(["checkout", "-q", "main"], dir);
  return { mergeBase, headSha, patch };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "purview-blame-state-"));
  work = fs.mkdtempSync(path.join(os.tmpdir(), "purview-blame-work-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

function setup(withRepo = true) {
  const repo = path.join(work, "widgets");
  const { mergeBase, headSha, patch } = makeRepo(repo);
  buildFixture(root, patch, { baseSha: mergeBase, headSha, mergeBase });
  if (withRepo) updateMeta(key, { repoPath: repo }, root);
  const app = createApp({ stateDir: root, webDist: "/nonexistent", reviewRequestRefresh: false });
  const get = async (p: string, side: string) =>
    (await app.request(`/api/prs/${encodedKey}/blame?path=${encodeURIComponent(p)}&side=${side}`)).json();
  return { get, mergeBase, headSha };
}

const who = (res: any, line: number) => res.commits[res.lines[line - 1]];

describe("GET /api/prs/:key/blame", () => {
  it("blames the new side at the head, marking the PR's own commits", async () => {
    const { get, headSha } = setup();
    const res = await get("src/keep.ts", "new");
    expect(res).toMatchObject({ available: true, sha: headSha, side: "new", path: "src/keep.ts" });
    expect(res.lines).toHaveLength(3);
    expect(who(res, 1)).toMatchObject({ author: "Ana", summary: "Initial files", inPr: false });
    expect(who(res, 2)).toMatchObject({ author: "Bob", summary: "Tweak keep (#12)", inPr: false });
    expect(who(res, 3)).toMatchObject({ author: "Cy", summary: "Rename and edit", inPr: true, sha: headSha });
    expect(who(res, 2).time).toBe(Date.parse("2024-06-01T00:00:00Z") / 1000);
  });

  it("blames the old side at the merge base, under a renamed file's old path", async () => {
    const { get, mergeBase } = setup();
    const res = await get("src/new.ts", "old");
    expect(res).toMatchObject({ available: true, sha: mergeBase, side: "old", path: "src/old.ts" });
    expect(res.lines).toHaveLength(5);
    expect(who(res, 3)).toMatchObject({ author: "Ana", inPr: false });
    const head = await get("src/new.ts", "new");
    expect(who(head, 3)).toMatchObject({ author: "Cy", inPr: true });
    // git follows the rename: untouched lines keep their first author
    expect(who(head, 1)).toMatchObject({ author: "Ana", inPr: false });
  });

  it("runs git once per file and side, then answers from memory", async () => {
    const { get } = setup();
    const first = await get("src/keep.ts", "old");
    const n = blameRuns();
    expect(await get("src/keep.ts", "old")).toEqual(first);
    expect(blameRuns()).toBe(n);
  });

  it("is a soft no without a local clone, or without the commit", async () => {
    const { get } = setup(false);
    expect(await get("src/keep.ts", "new")).toEqual({ available: false, reason: "no_local_repo" });
    const other = path.join(work, "other");
    fs.mkdirSync(other);
    git(["init", "-q", "-b", "main"], other);
    updateMeta(key, { repoPath: other }, root);
    expect(await get("src/keep.ts", "new")).toEqual({ available: false, reason: "commit_missing" });
  });

  it("400s without a path or with a bad side", async () => {
    setup();
    const app = createApp({ stateDir: root, webDist: "/nonexistent", reviewRequestRefresh: false });
    expect((await app.request(`/api/prs/${encodedKey}/blame`)).status).toBe(400);
    expect((await app.request(`/api/prs/${encodedKey}/blame?path=x&side=left`)).status).toBe(400);
  });
});

describe("parseBlamePorcelain", () => {
  it("reads each line's commit, with the commit's headers given once", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const out = [
      `${a} 1 1 2`,
      "author Ana",
      "author-mail <ana@example.com>",
      "author-time 1700000000",
      "author-tz +0000",
      "summary First",
      "filename f.ts",
      "\tline one",
      `${a} 2 2`,
      "\tline two",
      `${b} 3 3 1`,
      "author Bob",
      "author-time 1710000000",
      "summary Second (#4)",
      "previous " + a + " f.ts",
      "filename f.ts",
      "\tauthor looks like a header",
    ].join("\n");
    const { commits, rows } = parseBlamePorcelain(out);
    expect(rows).toEqual([
      { line: 1, sha: a },
      { line: 2, sha: a },
      { line: 3, sha: b },
    ]);
    expect(commits.get(a)).toEqual({ author: "Ana", time: 1700000000, summary: "First" });
    expect(commits.get(b)).toEqual({ author: "Bob", time: 1710000000, summary: "Second (#4)" });
  });
});
