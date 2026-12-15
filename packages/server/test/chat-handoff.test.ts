import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chatPath, codingCheckoutPath, keyToString, prDir, setGhRunner, updateMeta } from "@reviewer/core";
import { createApp } from "../src/app.js";
import { chatTurnDone, terminalContextPath } from "../src/chat-session.js";
import { readChat, terminalContext, writeChat } from "../src/chat.js";
import type { CommittedConfig } from "../src/team-config.js";
import { skillDir } from "../src/skill-paths.js";
import { writeConfig } from "../src/config.js";
import { handoffCommand, shellQuote } from "../src/agent/claude-shared/handoff.js";
import { buildFixture, key, SKILL_SOURCE } from "./fixtures.js";
import { fakeClaude, type FakeClaude } from "./fake-claude.js";
import { cloneRepo, makePrRemote } from "./git-fixtures.js";

const PORT = 4779;
const LAN_HOST = "192.168.1.24";
const TOKEN = "t0ken-abcdefghijklmnopqrstuv";
const SESSION = "0f8c2b1e-5d4a-4c3b-9a1f-2e7d6c5b4a39";
const encodedKey = encodeURIComponent(keyToString(key));
/** The coding worktree as the server reports it: resolved (macOS tmp is under /private). */
const codingPath = () => fs.realpathSync(codingCheckoutPath(key, root));

let root: string;
let work: string;
let headSha: string;
let app: ReturnType<typeof createApp>;
let claude: FakeClaude;
// purviewCommand() is one executable: a wrapper generated beside the CLI script.
const cli = () => path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "purview");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-handoff-test-"));
  process.env.REVIEWER_SKILL_DIR = path.join(root, "skills");
  process.env.REVIEWER_CLI_PATH = path.join(root, "cli.js");
  fs.cpSync(SKILL_SOURCE, process.env.REVIEWER_SKILL_DIR, { recursive: true });
  claude = fakeClaude();
  claude.install();
  setGhRunner(() => "{}");
  work = fs.mkdtempSync(path.join(os.tmpdir(), "purview-handoff-repo-"));
  const remote = makePrRemote(path.join(work, "acme", "widgets"), key.number);
  headSha = remote.headSha;
  const repoPath = cloneRepo(remote.path, path.join(work, "reader's checkout"));
  buildFixture(root, undefined, { baseSha: remote.baseSha, mergeBase: remote.baseSha, headSha });
  updateMeta(key, { repoPath }, root);
  app = createApp({ stateDir: root, webDist: path.join(root, "__no-web-dist__"), port: PORT });
});

afterEach(() => {
  claude.restore();
  setGhRunner(null);
  vi.unstubAllEnvs();
  delete process.env.REVIEWER_SKILL_DIR;
  delete process.env.REVIEWER_CLI_PATH;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const seed = (over: { session?: { harness: string; id: string; cwd: string } | null } = {}) =>
  writeChat(
    key,
    {
      session: { harness: "claude-shared", id: SESSION, cwd: prDir(key, root) },
      agent: null,
      messages: [
        { role: "user", text: "what is risky?", ts: "t1" },
        { role: "assistant", text: "the rounding", ts: "t2" },
      ],
      ...over,
    },
    root,
  );

const handoff = (host = `localhost:${PORT}`, headers: Record<string, string> = {}) =>
  app.request(`http://${host}/api/prs/${encodedKey}/chat/handoff`, { method: "POST", headers });

/* ----------------------------------------------------------------- quoting */

describe("handoffCommand", () => {
  it("single-quotes paths, including ones with spaces and quotes", () => {
    expect(shellQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
    const cmd = handoffCommand({
      cwd: "/Users/me/My Repos/o'brien",
      contextPath: "/Users/me/.purview/it's here/terminal-context.md",
    });
    expect(cmd).toBe(
      `cd '/Users/me/My Repos/o'\\''brien' && claude ` +
        `"$(cat '/Users/me/.purview/it'\\''s here/terminal-context.md')"`,
    );
  });

  it("round-trips through a real POSIX shell", () => {
    const tricky = path.join(root, "dir with space", "o'brien");
    fs.mkdirSync(tricky, { recursive: true });
    const ctx = path.join(tricky, "ctx 'x'.md");
    fs.writeFileSync(ctx, "hello $(not run) `nor this`");
    const cmd = handoffCommand({ cwd: tricky, contextPath: ctx }).replace(
      "claude",
      "printf '%s|%s' \"$PWD\"",
    );
    const out = execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
    expect(out).toBe(`${tricky}|hello $(not run) \`nor this\``);
  });
});

/* ------------------------------------------------------------------- route */

describe("POST /chat/handoff", () => {
  it("returns the command and writes the context file", async () => {
    seed();
    const res = await handoff();
    expect(res.status).toBe(200);
    const body = await res.json();
    const contextPath = terminalContextPath(key, root);
    const cwd = codingPath();
    expect(body).toEqual({
      cwd,
      branch: "purview/fix/7",
      startSha: headSha,
      headSha,
      owned: true,
      contextPath,
      command: handoffCommand({ cwd, contextPath, addDirs: [prDir(key, root), skillDir()] }),
    });
    expect(body.command).toContain(`--add-dir ${shellQuote(skillDir())}`);
    expect(body.command).toContain(`--add-dir ${shellQuote(prDir(key, root))}`);
    expect(body.command).not.toMatch(/--resume|--fork-session|--restricted|--mcp-config/);
    expect(contextPath).toBe(path.join(prDir(key, root), "terminal-context.md"));

    const context = fs.readFileSync(contextPath, "utf8");
    expect(context).toContain("## Your coding session");
    expect(context).toContain("You may edit code and run tests here");
    expect(context).not.toContain("never modify it");
    expect(context).toContain(`Reviewed commit: ${headSha}`);
    expect(context).toContain("Nothing reaches the PR unless the reader pushes it there.");
    expect(context).toContain("## The conversation so far");
    expect(context).toContain("You: what is risky?");
    expect(context).toContain("  - unit-1 [must-read/core-logic] Widget logic (2 hunks)");
    expect(context).toContain(`\`${cli()} code triage ${keyToString(key)}\``);
    expect(context).not.toContain("HARD RULES");
    expect(context).not.toContain("READ-ONLY");
    expect(context).not.toContain("mermaid");
    expect(context).toContain("UNTRUSTED DATA");
  });

  it("overwrites the context file on every hand-off", async () => {
    seed();
    fs.writeFileSync(terminalContextPath(key, root), "stale");
    expect((await handoff()).status).toBe(200);
    expect(fs.readFileSync(terminalContextPath(key, root), "utf8")).not.toContain("stale");
  });

  it("hands shared chat to a fresh terminal with visible history, leaving the panel session intact", async () => {
    const cwd = path.join(root, "checkout with 'quotes'");
    fs.mkdirSync(cwd);
    seed({ session: { harness: "claude-shared", id: SESSION, cwd } });
    const chat = readChat(key, root);
    const sentinel = path.join(root, "must-not-run");
    chat.messages.push({ role: "assistant", text: `literal $(touch '${sentinel}')`, ts: "t3", interrupted: true });
    writeChat(key, chat, root);
    const before = fs.readFileSync(chatPath(key, root), "utf8");
    const res = await handoff();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.command).not.toMatch(/--resume|--fork-session|--restricted|--mcp-config/);
    const context = fs.readFileSync(body.contextPath, "utf8");
    expect(context).toContain("You: what is risky?");
    expect(context).toContain("Assistant: the rounding");
    expect(context).toContain("[the reader stopped this reply here, before it was finished]");
    expect(context).toContain("## Pull request");
    // The terminal is Claude Code whatever harness ran the chat.
    expect(context).toContain("PURVIEW_AGENT=claude-shared");
    expect(context).not.toContain("Use only the Purview MCP tools");
    // Run the actual returned command through a shell; a stand-in CLI
    // records cwd/arguments instead of starting inference or reading auth.
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2)}));\n", { mode: 0o700 });
    const executed = JSON.parse(execFileSync("/bin/sh", ["-c", body.command], {
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, encoding: "utf8",
    }));
    // POSIX command substitution removes trailing newlines from cat's output.
    expect(executed).toEqual({ cwd: codingPath(), args: [context.replace(/\n+$/, ""), "--add-dir", prDir(key, root), "--add-dir", skillDir()] });
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(fs.readFileSync(chatPath(key, root), "utf8")).toBe(before);
    expect((await handoff()).status).toBe(200);
    expect(fs.readFileSync(body.contextPath, "utf8")).toBe(context);
  });

  it("opens before the first message, with the review context alone", async () => {
    const res = await handoff();
    expect(res.status).toBe(200);
    const context = fs.readFileSync((await res.json()).contextPath, "utf8");
    expect(context).toContain("## Pull request");
    expect(context).not.toContain("## The conversation so far");
  });

  it("works on the PR's own branch when the reader wrote the PR", async () => {
    seed();
    updateMeta(key, { author: "octo", headRef: "feature" }, root);
    writeConfig({ extraAuthors: ["octo"] }, root);
    const body = await (await handoff()).json();
    expect(body).toMatchObject({ cwd: codingPath(), branch: "feature", owned: true });
    const context = fs.readFileSync(body.contextPath, "utf8");
    expect(context).toContain("Branch: feature (the PR's own branch)");
    expect(context).toContain("Commits here land on the PR once pushed.");
  });

  it("opens from a legacy conversation without needing its original native session", async () => {
    fs.writeFileSync(
      chatPath(key, root),
      JSON.stringify({ sessionId: SESSION, model: null, messages: [{ role: "user", text: "q", ts: "t1" }] }),
    );
    const res = await handoff();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.cwd).toBe(codingPath());
    expect(fs.readFileSync(body.contextPath, "utf8")).toContain("You: q");
  });

  it("opens Claude Code even when the chat ran on a harness this Purview lacks", async () => {
    seed({ session: { harness: "elsewhere", id: SESSION, cwd: prDir(key, root) } });
    const res = await handoff();
    expect(res.status).toBe(200);
    expect((await res.json()).command).toContain("&& claude ");
  });

  it("does not depend on the old session directory", async () => {
    seed({ session: { harness: "claude-shared", id: SESSION, cwd: path.join(root, "vanished") } });
    const res = await handoff();
    expect(res.status).toBe(200);
    expect((await res.json()).cwd).toBe(codingPath());
  });

  it("refuses a missing local repository instead of opening the state directory", async () => {
    seed();
    updateMeta(key, { repoPath: path.join(root, "vanished") }, root);
    const res = await handoff();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "coding_checkout_unavailable", detail: expect.stringContaining("settings") });
    expect(fs.existsSync(terminalContextPath(key, root))).toBe(false);
  });

  it("409s chat_busy while a turn is streaming", async () => {
    seed();
    claude.restore();
    claude = fakeClaude({ hang: true });
    claude.install();
    const send = app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const res = await handoff();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("chat_busy");
    await (await send).body?.cancel();
    await vi.waitFor(() => expect(claude.runs).toHaveLength(1));
    claude.killAll();
    await chatTurnDone(key);
  });

  it("403s over the LAN, even with the token", async () => {
    seed();
    app = createApp({
      stateDir: root,
      webDist: path.join(root, "__no-web-dist__"),
      port: PORT,
      lan: { token: TOKEN, hosts: [LAN_HOST] },
    });
    const res = await handoff(`${LAN_HOST}:${PORT}`, { Cookie: `purview_token=${TOKEN}` });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("loopback_only");
    expect(fs.existsSync(terminalContextPath(key, root))).toBe(false);

    // The same app still serves it to the Mac itself.
    expect((await handoff()).status).toBe(200);
  });
});

/* ----------------------------------------------------------------- prompts */

const committed: CommittedConfig = {
  present: true,
  config: null,
  rubric: "TEAM RUBRIC BODY",
  chatInstructions: "TEAM CHAT BODY",
  source: "github",
  ref: "main",
};

describe("terminalContext", () => {
  it("carries the same PR context and overlays, under the terminal contract", () => {
    const coding = { path: "/coding/7", branch: "purview/fix/7", startSha: "a".repeat(40), headSha: "b".repeat(40), owned: true, prBranch: false };
    const doc = terminalContext(key, root, { coding, committed });
    const dir = prDir(key, root);
    for (const line of [
      "PR: https://github.com/acme/widgets/pull/7",
      "Title: Add widgets",
      "Key: github.com/acme/widgets/7 — current revision 1",
      "Adds widgets.",
      "  - unit-1 [must-read/core-logic] Widget logic (2 hunks)",
      `  - state directory: ${dir}`,
      `  - triage overview (read this first): \`${cli()} code triage github.com/acme/widgets/7\``,
      `  - review rubric: ${process.env.REVIEWER_SKILL_DIR}/RUBRIC.md`,
      `  - read-only status: \`${cli()} pr show github.com/acme/widgets/7\` (add --json for raw state), \`${cli()} pr list\``,
    ]) expect(doc).toContain(line);

    expect(doc).toContain("TEAM RUBRIC BODY");
    expect(doc).toContain("TEAM CHAT BODY");
    expect(doc).toContain("Worktree: /coding/7");
    expect(doc).toContain(`HEAD now: ${"b".repeat(40)}`);
    expect(doc).toContain("Nothing here is ever reset");
    expect(doc).toContain(`code file ${keyToString(key)} <path> --base`);
    expect(doc).toContain("Never post anything to GitHub");
    expect(doc).toContain("purview CLI");
    expect(doc).not.toContain("reviewer-state");
    expect(doc).not.toContain("HARD RULES");
    expect(doc).not.toContain("READ-ONLY");
    expect(doc).not.toContain("```mermaid");
    // The draft-comment rules follow the conversation into the terminal, with
    // the actor prefix the coding session does not inherit from the chat's child env.
    expect(doc).toContain(`PURVIEW_ACTOR=chat PURVIEW_AGENT=claude-shared ${cli()} comment add ${keyToString(key)}`);
    expect(doc).toContain("You may edit or delete any draft when the reader asks");
    expect(doc).toContain("Never touch pushed or submitted comments");
    expect(doc).not.toContain("render in this chat");
    expect(doc).toContain("a markdown pipe table\n");
    expect(doc.startsWith("# Purview review context: Add widgets\n")).toBe(true);
  });
});

describe("chat sessions and harness ownership", () => {
  const send = async (text: string) => {
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    await res.text();
    await chatTurnDone(key);
  };
  const history = [
    { role: "user", text: "old question", ts: "t1" },
    { role: "assistant", text: "old answer", ts: "t2" },
  ];

  it("reads a pre-harness chat.json as no session, replays it once, and rewrites the new shape", async () => {
    fs.writeFileSync(
      chatPath(key, root),
      JSON.stringify({ sessionId: SESSION, sessionCwd: prDir(key, root), model: "opus", messages: history }),
    );
    expect(readChat(key, root)).toEqual({
      // Its session was Claude Code (Legacy)'s, which no harness can resume.
      session: null,
      // The pin was Claude Code before it became Legacy: it moves to today's.
      agent: { harness: "claude-shared", model: "opus" },
      messages: history,
      agentsVersion: 3,
    });

    await send("follow-up");
    const argv = claude.runs[0].argv;
    // A fresh session with the kept transcript, not a resume.
    expect(argv).not.toContain("--resume");
    expect(argv[argv.indexOf("--model") + 1]).toBe("opus");
    expect(claude.promptOf(0)).toContain("You: old question");

    const onDisk = JSON.parse(fs.readFileSync(chatPath(key, root), "utf8"));
    expect(onDisk).not.toHaveProperty("sessionId");
    expect(onDisk).not.toHaveProperty("sessionCwd");
    expect(onDisk).not.toHaveProperty("model");
    expect(onDisk.agent).toEqual({ harness: "claude-shared", model: "opus" });
    expect(onDisk.messages).toHaveLength(4);
    expect(onDisk.session.harness).toBe("claude-shared");
    expect(onDisk.session.fingerprint).toMatch(/^shared1:/);

    // From here on the session is the harness's own, so the next turn resumes it.
    await send("and then?");
    expect(claude.runs[1].argv).toContain("--resume");
  });

  it("starts a stored Claude Code (Legacy) session over on Claude Code, keeping the transcript and the pin's model", async () => {
    fs.writeFileSync(
      chatPath(key, root),
      JSON.stringify({
        session: { harness: "claude-code", id: SESSION, cwd: prDir(key, root), fingerprint: "i1:abc" },
        agent: { harness: "claude-code", model: "sonnet" },
        messages: history,
        agentsVersion: 2,
      }),
    );
    expect(readChat(key, root)).toMatchObject({ session: null, agent: { harness: "claude-shared", model: "sonnet" }, messages: history });
    const status = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(status.sessionHarness).toBeNull();

    await send("follow-up");
    const argv = claude.runs[0].argv;
    expect(argv).not.toContain("--resume");
    expect(argv[argv.indexOf("--session-id") + 1]).not.toBe(SESSION);
    expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");
    expect(claude.promptOf(0)).toContain("You: old question");
    expect(readChat(key, root)).toMatchObject({ session: { harness: "claude-shared" }, messages: [...history, expect.anything(), expect.anything()] });
  });

  it("starts a fresh session when the chat's instructions change, instead of resuming a stale one", async () => {
    await send("first");
    const first = readChat(key, root).session!;
    await send("second");
    expect(claude.runs[1].argv[claude.runs[1].argv.indexOf("--resume") + 1]).toBe(first.id);

    // A committed chat-instructions overlay changes what the chat is told.
    fs.writeFileSync(path.join(root, "github.com", key.owner, key.repo, "CHAT.local.md"), "Be terse.\n");
    await send("third");
    const third = claude.runs[2].argv;
    expect(third).not.toContain("--resume");
    expect(claude.promptOf(2)).toContain("You: first");
    expect(readChat(key, root).session!.fingerprint).not.toBe(first.fingerprint);
  });

  it("never hands a session to a harness that does not own it: starts fresh and replays", async () => {
    writeChat(
      key,
      { session: { harness: "elsewhere", id: SESSION, cwd: prDir(key, root) }, agent: null, messages: history },
      root,
    );
    await send("follow-up");
    const argv = claude.runs[0].argv;
    expect(argv).not.toContain("--resume");
    expect(argv[argv.indexOf("--session-id") + 1]).not.toBe(SESSION);
    expect(claude.promptOf(0)).toContain("You: old question");
    expect(readChat(key, root).session?.harness).toBe("claude-shared");
  });
});
