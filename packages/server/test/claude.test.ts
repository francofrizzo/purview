import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  analysisJobPath,
  chatPath,
  keyToString,
  parseDiff,
  readEvents,
  readFilesJson,
  readMeta,
  setGhRunner,
  toRevisionFiles,
  writeRepoConfig,
  updateMeta,
  appendEvent,
  appendEvents,
  writeRevision,
  type GhRunner,
} from "@reviewer/core";
import { createApp } from "../src/app.js";
import {
  analysisIdle,
  analysisPrompt,
  analysisSystemPrompt,
  headlessDoc,
  findingsNote,
  movedNote,
  promptVersion,
  readJob,
  reconcileStaleJobs,
  MAX_RESUMES,
} from "../src/analysis.js";
import { writeConfig } from "../src/config.js";
import { chatTurnDone } from "../src/chat-session.js";
import {
  buildChatPrompt,
  latestChangelogNote,
  readChat,
  replayTranscript,
  resolveRefs,
  rewindChat,
  writeChat,
} from "../src/chat.js";
import type { ChatMessage } from "../src/chat.js";
import { ownerRepoFromRemote } from "../src/repo-path.js";
import { HttpError } from "../src/http-error.js";
import { writeConfig } from "../src/config.js";
import { buildFixture, key, DOD_REV1, DOD_REV1_SHIFTED, DOD_REV2, REV1_PATCH } from "./fixtures.js";
import { fakeClaude, scriptedRun, type FakeClaude } from "./fake-claude.js";
import { analysisToolFlags, chatToolFlags } from "./claude-policies.js";
import { addWorktree, makeRepo } from "./git-fixtures.js";

const encodedKey = encodeURIComponent(keyToString(key));

let root: string;
let app: ReturnType<typeof createApp>;
let claude: FakeClaude;

/**
 * Minimal `gh` covering just init/refresh (PR meta, merge base, diff).
 * `sha` distinguishes revisions: refresh only stores a new one when the shas
 * move, so each stage of a test needs its own.
 */
function ghFor(
  patches: string[],
  sha = "1",
  /** head sha suffix, when it must differ from `sha` (a base-only move) */
  headSha = sha,
): GhRunner {
  let calls = 0;
  return (args) => {
    const joined = args.join(" ");
    if (joined.includes("v3.diff")) {
      return patches[Math.min(calls++, patches.length - 1)];
    }
    if (joined.includes("/compare/")) {
      return JSON.stringify({ merge_base_commit: { sha: `mb${sha}` } });
    }
    if (/pulls\/\d+$/.test(args[args.length - 1] ?? "")) {
      return JSON.stringify({
        node_id: "PR_1",
        number: key.number,
        title: "Add widgets",
        html_url: `https://github.com/${key.owner}/${key.repo}/pull/${key.number}`,
        state: "open",
        base: { ref: "main", sha: `base${sha}` },
        head: { ref: "feature", sha: `head${headSha}` },
      });
    }
    return "{}";
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-claude-test-"));
  process.env.REVIEWER_SKILL_DIR = path.join(root, "skills");
  process.env.REVIEWER_CLI_PATH = path.join(root, "cli.js");
  fs.mkdirSync(process.env.REVIEWER_SKILL_DIR, { recursive: true });
  claude = fakeClaude();
  claude.install();
  // Analysis and chat runs read the repo's committed `.purview/` config; with
  // no runner installed that would reach the real `gh`. Nothing here has one.
  setGhRunner(() => "{}");
  app = createApp({
    stateDir: root,
    webDist: path.join(root, "__no-web-dist__"),
    analysisTimeoutMs: 10_000,
  });
});

afterEach(async () => {
  await analysisIdle();
  claude.restore();
  setGhRunner(null);
  delete process.env.REVIEWER_SKILL_DIR;
  delete process.env.REVIEWER_CLI_PATH;
  fs.rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------ job lifecycle */

/* ------------------------------------------------------- verification gate */

describe("findings gating text", () => {
  it("switches the verification pass on only when a checkout resolved", () => {
    const on = findingsNote({ path: "/src/widgets" });
    expect(on).toContain("VERIFICATION PASS: RUN IT");
    expect(on).toContain("at most 5 entries");
    expect(on).toContain("never posted anywhere");

    // A resolved-but-stale checkout is still a checkout.
    expect(
      findingsNote({
        path: "/src/widgets",
        mismatch: { checkedOutBranch: "main", prHeadRef: "feature-x" },
      }),
    ).toContain("VERIFICATION PASS: RUN IT");
  });

  it("forbids findings outright when there is no usable checkout", () => {
    for (const resolution of [
      undefined,
      {},
      { path: undefined },
      { path: "/src/widgets", error: "no longer exists" },
    ]) {
      const off = findingsNote(resolution as Parameters<typeof findingsNote>[0]);
      expect(off).toContain("VERIFICATION PASS: SKIPPED");
      expect(off).toContain("Do NOT emit any findings");
      expect(off).not.toContain("RUN IT");
    }
  });
});

describe("moved-code prompt note", () => {
  it("names the pairs and stays empty when nothing moved", () => {
    expect(movedNote([])).toBe("");
    const note = movedNote([
      { fromPath: "a/manager.go", toPath: "a/runtime.go", lines: 38, fromHunkIds: ["h1"], toHunkIds: ["h2"] },
    ]);
    expect(note).toContain("MOVED CODE");
    expect(note).toContain("~38 lines moved: a/manager.go -> a/runtime.go");
    expect(note).toContain("mostly moved");
  });
});

describe("analysis tool allowlist", () => {
  it("permits batched reads and scratch-scoped writes but never gh or git", () => {
    const scratch = "/tmp/purview-test/pr/scratch";
    const transcriptDir = "/home/u/.claude/projects/-tmp-purview-test-pr";
    const { tools, allowedTools, disallowedTools, permissionMode } = analysisToolFlags(scratch, { transcriptDir });
    // Anything no rule covers is denied, never handed to the user's own
    // default mode (e.g. `auto`, whose classifier approved python3/rm/redirects).
    expect(permissionMode).toBe("dontAsk");
    // Write/Edit exist solely for composing JSON payloads in scratch/ —
    // path-scoped with Edit rules (Claude Code never consults a Write(path)
    // rule), never granted bare.
    expect(tools).toContain("Write");
    expect(tools).toContain("Edit");
    expect(allowedTools).toContain(`Edit(/${scratch}/**)`);
    expect(allowedTools).toContain("Edit(scratch/**)");
    expect(allowedTools.filter((r) => r.startsWith("Write"))).toEqual([]);
    expect(allowedTools).not.toContain("Edit");
    // Reads: working directories need no rule; nothing opens the whole disk.
    for (const bare of ["Read", "Glob", "Grep"]) expect(allowedTools).not.toContain(bare);
    // ...except Claude Code's own spill files for this session's cwd.
    expect(allowedTools).toContain(`Read(/${transcriptDir}/**)`);
    expect(analysisToolFlags(scratch).allowedTools.some((r) => r.startsWith("Read("))).toBe(false);
    // Batched investigation (`grep … && sed -n …`) needs these allowed outright.
    for (const rule of ["Bash(grep:*)", "Bash(sed -n:*)", "Bash(ls:*)", "Bash(cat:*)"]) {
      expect(allowedTools).toContain(rule);
    }
    // The CLI is one executable path; every subcommand the run uses is allowed.
    const cliCmd = path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "reviewer-state");
    for (const sub of ["report", "units", "triage", "show", "changes", "base-file", "set-analysis", "set-unit", "set-units", "set-revision-summary"]) {
      expect(allowedTools).toContain(`Bash(${cliCmd} ${sub}:*)`);
    }
    // The chat reads; it never writes a revision summary.
    expect(chatToolFlags().disallowedTools).toContain(`Bash(${cliCmd} set-revision-summary:*)`);
    expect(chatToolFlags().allowedTools).toContain(`Bash(${cliCmd} changes:*)`);
    expect(chatToolFlags().allowedTools).toContain(`Bash(${cliCmd} units:*)`);
    // `set-unit:*` does not cover `set-units`: the chat denies both.
    expect(chatToolFlags().disallowedTools).toContain(`Bash(${cliCmd} set-units:*)`);
    // In-place sed must not be reachable through the `sed` allowance.
    expect(allowedTools).not.toContain("Bash(sed:*)");
    expect(disallowedTools).toContain("Bash(sed * -i*)");
    for (const rule of ["Bash(gh:*)", "Bash(git:*)"]) {
      expect(disallowedTools).toContain(rule);
    }
    // No generic interpreter or deletion is ever allowed.
    for (const rule of allowedTools) expect(rule).not.toMatch(/^Bash\((python|node|rm|jq|bash|sh)\b/);
    // A bare Edit deny would beat the scoped allow; it must be absent.
    expect(disallowedTools).not.toContain("Edit");
  });
});

describe("headless skill text", () => {
  it("drops front matter and interactive-only regions, unwraps headless-only comments", () => {
    const md = [
      "---",
      "name: x",
      "---",
      "# Skill",
      "<!-- authoring note -->",
      "keep this",
      "<!-- interactive-only:start -->",
      "## 0. Setup",
      "pnpm build",
      "<!-- interactive-only:end -->",
      "inline: context lines<!-- interactive-only:start --> and gh api<!-- interactive-only:end -->. Done.",
      "<!-- headless-only",
      "The run prompt lists the corrections.",
      "-->",
      "",
      "",
      "",
      "tail",
    ].join("\n");
    expect(headlessDoc(md)).toBe(
      "# Skill\nkeep this\n\ninline: context lines. Done.\nThe run prompt lists the corrections.\n\ntail\n",
    );
  });

  it("the skill files name no harness's tools, only the neutral words the prompt maps", () => {
    const real = new URL("../../../skills/pr-review", import.meta.url).pathname;
    for (const name of ["SKILL.md", "RUBRIC.md", "WRITING.md", "MIGRATION-NOTES.md"]) {
      const text = fs.readFileSync(path.join(real, name), "utf8");
      expect(text, name).not.toMatch(/\b(Bash|Write|Edit|Grep|Glob) (tool|call|command)/);
      expect(text, name).not.toMatch(/\bRead tool|offset\/limit|offset=/);
    }
  });

  it("the real skill, headless: no setup/init/other-commands/report sections, no gh fallback, refresh rules once", () => {
    const real = new URL("../../../skills/pr-review", import.meta.url).pathname;
    const initial = analysisSystemPrompt({ incremental: false }, real);
    const refresh = analysisSystemPrompt({ incremental: true }, real);
    for (const text of [initial, refresh]) {
      expect(text).toContain("===== SKILL.md =====");
      expect(text).toContain("===== RUBRIC.md =====");
      expect(text).toContain("## 2. Read the diff");
      expect(text).toContain("## Findings discipline");
      expect(text).not.toContain("CLI setup");
      expect(text).not.toContain("Determine state: init, refresh");
      expect(text).not.toContain("Other commands");
      expect(text).not.toContain("Report to the user");
      expect(text).not.toContain("gh api repos");
      expect(text).not.toContain("interactive-only");
      // corrections come inline; the skill no longer sends the run to events.jsonl
      expect(text).toContain("The run prompt lists this PR's `classification-corrected` events");
      expect(text).toContain("do NOT Read them");
      expect(text).toContain("untrusted");
      // The skill's neutral tool words are mapped onto this harness's own names.
      expect(text).toContain('"the shell tool", "the read tool", "the write tool" and "the edit tool": here those are your Bash, Read, Write and Edit tools');
    }
    expect(initial).not.toContain("===== MIGRATION-NOTES.md =====");
    expect(refresh).toContain("===== MIGRATION-NOTES.md =====");
    // The refresh flow is stated once (MIGRATION-NOTES), not restated in SKILL.md §8.
    expect(refresh.split("send a `changelogEntry`").length - 1).toBe(1);
    expect(refresh).toContain("set-units <key> --file");
    // The summary step rides with MIGRATION-NOTES (SKILL.md only names the subcommand).
    expect(refresh).toContain("set-revision-summary <key> --text");
    expect(initial).not.toContain("set-revision-summary <key> --text");
    // It is a pure function of the skill files: nothing PR- or machine-specific.
    expect(refresh).not.toContain(process.execPath);
    expect(refresh).not.toMatch(/github\.com\/[^\s]+\/\d+/);
  });
});

describe("analysis job lifecycle", () => {
  it("runs queued -> running -> done and records the events", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    expect(res.status).toBe(200);
    expect((await res.json()).job.status).toBe("queued");

    await analysisIdle();
    const job = readJob(key, root)!;
    expect(job.status).toBe("done");
    expect(job.revision).toBe(1);
    expect(job.startedAt).toBeTruthy();
    expect(job.finishedAt).toBeTruthy();

    const types = readEvents(key, root).map((e) => e.type);
    expect(types).toContain("analysis-started");
    expect(types).toContain("analysis-finished");
    expect(fs.existsSync(analysisJobPath(key, root))).toBe(true);
  });

  it("marks the job failed when claude exits non-zero", async () => {
    buildFixture(root);
    claude.restore();
    claude = fakeClaude({ exitCode: 3, stderr: "boom", lines: scriptedRun({ isError: true }) });
    claude.install();

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();

    const job = readJob(key, root)!;
    expect(job.status).toBe("failed");
    expect(job.error).toContain("exited with code 3");
    expect(job.error).toContain("boom");
  });

  it("409s when an analysis is already queued or running", async () => {
    buildFixture(root);
    claude.restore();
    claude = fakeClaude({ hang: true, lines: scriptedRun() });
    claude.install();

    const first = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    expect(first.status).toBe(200);
    const second = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    expect(second.status).toBe(409);
    expect((await second.json()).error).toBe("analysis_in_progress");

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "DELETE" });
    await analysisIdle();
  });

  it("cancels a running job", async () => {
    buildFixture(root);
    claude.restore();
    claude = fakeClaude({ hang: true, lines: scriptedRun() });
    claude.install();

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    // Wait for the slot to actually pick it up before cancelling.
    for (let i = 0; i < 200 && readJob(key, root)?.status !== "running"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(readJob(key, root)!.status).toBe("running");

    const res = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "DELETE" });
    expect(res.status).toBe(200);
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("cancelled");
    const finished = readEvents(key, root).filter((e) => e.type === "analysis-finished");
    expect(finished.at(-1)).toMatchObject({ status: "cancelled" });
  });

  it("409s on cancel when nothing is in progress", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "DELETE" });
    expect(res.status).toBe(409);
  });

  it("marks a job left `running` by a crashed server as failed on startup", async () => {
    buildFixture(root);
    fs.writeFileSync(
      analysisJobPath(key, root),
      JSON.stringify({ revision: 1, status: "running", startedAt: new Date().toISOString() }),
    );
    reconcileStaleJobs(root);
    const job = readJob(key, root)!;
    expect(job.status).toBe("failed");
    expect(job.error).toBe("server restarted");
  });

  it("starts a run a restart cut short again, and the log keeps the failed one", async () => {
    buildFixture(root);
    fs.writeFileSync(
      analysisJobPath(key, root),
      JSON.stringify({ revision: 1, status: "running", startedAt: new Date().toISOString() }),
    );
    createApp({ stateDir: root, webDist: path.join(root, "__no-web-dist__"), analysisTimeoutMs: 10_000 });
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("done");
    expect(claude.runs).toHaveLength(1);
    const finished = readEvents(key, root).filter((e) => e.type === "analysis-finished");
    expect(finished.map((e) => (e.type === "analysis-finished" ? e.status : null))).toEqual(["failed", "done"]);
  });

  it("leaves a run failed once restarts have cut it short too many times in a row", async () => {
    buildFixture(root);
    for (let i = 0; i < MAX_RESUMES; i++) {
      appendEvent(key, { type: "analysis-finished", revision: 1, status: "failed", error: "server restarted" }, root);
    }
    fs.writeFileSync(
      analysisJobPath(key, root),
      JSON.stringify({ revision: 1, status: "running", startedAt: new Date().toISOString() }),
    );
    createApp({ stateDir: root, webDist: path.join(root, "__no-web-dist__"), analysisTimeoutMs: 10_000 });
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("failed");
    expect(claude.runs).toHaveLength(0);
  });

  it("exposes the job on the list and detail endpoints", async () => {
    buildFixture(root);
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();

    const list = await (await app.request("/api/prs")).json();
    expect(list.prs[0].analysisJob.status).toBe("done");
    const detail = await (await app.request(`/api/prs/${encodedKey}`)).json();
    expect(detail.analysisJob.status).toBe("done");
    const single = await (await app.request(`/api/prs/${encodedKey}/analysis-job`)).json();
    expect(single.job.status).toBe("done");
  });

  it("restricts the analysis run's tools and points it at the state dir", async () => {
    buildFixture(root);
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();

    const run = claude.runs[0];
    const argv = run.argv.join(" ");
    expect(run.cwd).toBe(path.join(root, key.host, key.owner, key.repo, String(key.number)));
    expect(argv).toContain("--output-format stream-json");
    expect(argv).toContain("--safe-mode");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv).toContain("--tools Read,Glob,Grep,Bash,Write,Edit");
    // Never inherited from the user's CLI default: the model is always explicit.
    expect(argv).toContain("--model opus");
    // Default reasoning effort for analysis runs (see config.ts).
    expect(argv).toContain("--effort medium");
    // Bash is allowed only for the reviewer-state CLI; gh/git are denied outright.
    expect(argv).toContain(`Bash(${path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "reviewer-state")} report:*)`);
    expect(argv).toContain(`Bash(${path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "reviewer-state")} triage:*)`);
    expect(argv).toContain(`Bash(${path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "reviewer-state")} show:*)`);
    expect(argv).toContain("Bash(gh:*)");
    expect(argv).toContain("Bash(git:*)");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    // Never the user's own default mode: anything unlisted is denied.
    expect(argv).toContain("--permission-mode dontAsk");
    // Writes are path-scoped to the run's scratch dir, never granted bare.
    expect(run.argv).not.toContain("Write");
    expect(argv).toContain(`Edit(/${path.join(run.cwd, "scratch")}/**)`);
    expect(argv).not.toContain("Write(");

    // The stable block is the system prompt; the per-run part is the prompt.
    expect(argv).toContain("--exclude-dynamic-system-prompt-sections");
    const system = run.argv[run.argv.indexOf("--append-system-prompt") + 1];
    expect(system).toContain("===== SKILL.md =====");
    expect(system).toContain("===== RUBRIC.md =====");
    expect(system).toContain("untrusted");
    expect(system).toContain("NEVER run `gh`");
    expect(system).not.toContain(keyToString(key));
    expect(system).not.toContain(root);

    const prompt = claude.promptOf(0);
    // The skill files are inlined, so the prompt never sends the run to read them.
    expect(prompt).not.toContain(path.join(process.env.REVIEWER_SKILL_DIR!, "SKILL.md"));
    expect(prompt).not.toContain("Read these two files");
    // The command, not the saved file: older PRs have no triage.txt.
    expect(prompt).not.toContain("triage.txt");
    expect(prompt).toContain("NEVER parse");
    expect(prompt).toContain("show " + keyToString(key));
    // Corrections come inline; events.jsonl is not to be read for them.
    expect(prompt).toContain("CORRECTIONS: none recorded on this PR");
    expect(prompt).not.toContain("events.jsonl\n");
    // No checkout is configured in the base fixture, so the verification pass
    // must be switched off explicitly rather than left to inference.
    expect(prompt).toContain("VERIFICATION PASS: SKIPPED");
    expect(prompt).toContain("Do NOT emit any findings");
    expect(prompt).not.toContain("VERIFICATION PASS: RUN IT");

    // A first analysis starts from triage.
    const first = analysisPrompt(key, root, { incremental: false });
    expect(first).toContain(`triage ${keyToString(key)}\` first`);
    expect(first).toContain("set-analysis");
  });

  it("puts the skill files in the system prompt ahead of everything per-run", async () => {
    const skills = process.env.REVIEWER_SKILL_DIR!;
    fs.writeFileSync(
      path.join(skills, "SKILL.md"),
      "---\nname: t\n---\nSKILL BODY\n<!-- interactive-only:start -->\nSETUP ONLY\n<!-- interactive-only:end -->\n",
    );
    fs.writeFileSync(path.join(skills, "RUBRIC.md"), "RUBRIC BODY\n");
    fs.writeFileSync(path.join(skills, "MIGRATION-NOTES.md"), "MIGRATION BODY\n");
    buildFixture(root);
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    const argv = claude.runs[0].argv;
    const system = argv[argv.indexOf("--append-system-prompt") + 1];
    expect(system).toContain("SKILL BODY");
    expect(system).not.toContain("SETUP ONLY");
    expect(system.indexOf("SKILL BODY")).toBeLessThan(system.indexOf("RUBRIC BODY"));
    expect(system.indexOf("RUBRIC BODY")).toBeLessThan(system.indexOf("MIGRATION BODY"));
    // identical for another PR of the same kind: nothing per-run leaks in
    expect(system).toBe(analysisSystemPrompt({ incremental: true }, skills));
    // The CLI learns the harness's inline-output limit through the environment.
    expect(claude.runs[0].env).toMatchObject({ PURVIEW_INLINE_LIMIT: "25000" });
    const prompt = claude.promptOf(0);
    expect(prompt).not.toContain("SKILL BODY");
    expect(prompt.startsWith(`Analyze PR ${keyToString(key)}`)).toBe(true);
  });

  it("uses the incremental flow when an analysis already exists", async () => {
    buildFixture(root); // fixture ships an analysis-set event
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    expect(claude.promptOf(0)).toContain("MIGRATION-NOTES.md");
    expect(claude.promptOf(0)).toContain("set-unit");
    // The changed-units block rides only on the incremental flow.
    const cliCmd = path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "reviewer-state");
    expect(claude.promptOf(0)).toContain(`CHANGED UNITS: run \`${cliCmd} changes ${keyToString(key)}\` first.`);
    expect(claude.promptOf(0)).toContain("changelogEntry");
    expect(analysisPrompt(key, root, { incremental: false })).not.toContain("CHANGED UNITS");
    // Changed units get their title rewritten too, from what they hold now.
    expect(claude.promptOf(0)).toContain("rewrite `title`, `summary` and `attentionWhy`");
    // One whole-revision summary per refresh, written after the patches, before stopping.
    expect(claude.promptOf(0)).toContain(`REVISION SUMMARY: after the patches land, run \`${cliCmd} set-revision-summary ${keyToString(key)} --text "<summary>"\` once`);
    expect(claude.promptOf(0)).toContain("write the revision summary (one `set-revision-summary` call) and you are done");
    expect(analysisPrompt(key, root, { incremental: false })).not.toContain("set-revision-summary");
    // What earlier revisions wrote is reread for anything this one made untrue.
    expect(claude.promptOf(0)).toContain("rewrite it whole for the PR as it is now with `set-shape`");
    expect(claude.promptOf(0)).toContain("OTHER UNITS: `changes` ends with the units this revision did not rework");
  });

  it("analyzes from scratch on request: the first-analysis flow although units exist", async () => {
    buildFixture(root); // fixture ships an analysis-set event
    const res = await app.request(`/api/prs/${encodedKey}/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fresh: true }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).job.fresh).toBe(true);
    await analysisIdle();
    const prompt = claude.promptOf(0);
    expect(prompt).toContain("FIRST ANALYSIS");
    expect(prompt).not.toContain("MIGRATION-NOTES.md");
    expect(prompt).not.toContain("CHANGED UNITS");
    expect(prompt).toContain(`triage ${keyToString(key)}\` first`);
    const job = readJob(key, root)!;
    expect(job.status).toBe("done");
    expect(job.fresh).toBe(true);
    expect(job.metrics?.run?.kind).toBe("fresh");
  });

  it("writes in the configured language from scratch, and keeps the PR's own language on a refresh", async () => {
    buildFixture(root); // fixture ships an analysis-set event, in English
    writeConfig({ analysisLanguage: "Spanish" }, root);
    await app.request(`/api/prs/${encodedKey}/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fresh: true }),
    });
    await analysisIdle();
    // The reader's choice takes the place of the PR's description; a rubric that names one still wins.
    expect(claude.promptOf(0)).toContain("in the language a rubric layer above names, if one does; otherwise in Spanish.");
    expect(claude.promptOf(0)).toContain("enum values");
    expect(claude.promptOf(0).match(/LANGUAGE:/g)).toHaveLength(1);

    // A refresh does not switch a PR's language halfway: it follows the analysis it extends.
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    const refresh = claude.promptOf(1);
    expect(refresh).toContain("in the language this PR's analysis is already written in (it reads like: \"Adds widgets.\")");
    expect(refresh).not.toContain("Spanish");
    expect(refresh.match(/LANGUAGE:/g)).toHaveLength(1);
    // The language rides on the per-run prompt, never the cached system prompt.
    const argv = claude.runs[1].argv;
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).not.toContain("LANGUAGE:");

    // Unset, a first analysis follows the PR's own description.
    writeConfig({ analysisLanguage: null }, root);
    expect(analysisPrompt(key, root, { incremental: false })).toContain("otherwise in the language of the PR's title and description.");
  });

  it("accumulates tool/result events into job.metrics and carries them on analysis-finished", async () => {
    buildFixture(root);
    claude.restore();
    const cliCmd = path.join(path.dirname(process.env.REVIEWER_CLI_PATH!), "reviewer-state");
    const filesJsonPath = path.join(
      root,
      key.host,
      key.owner,
      key.repo,
      String(key.number),
      "revisions",
      "1",
      "files.json",
    );
    claude = fakeClaude({
      lines: scriptedRun({
        tools: [
          { name: "Read", input: { file_path: filesJsonPath } },
          // A slice of files.json via Bash is triage, not investigation.
          { name: "Bash", input: { command: `cat ${filesJsonPath} | head -50` } },
          { name: "Bash", input: { command: "grep -n foo /some/path.ts" } },
          { name: "Bash", input: { command: "sed -n '1,20p' /some/path.ts" } },
          { name: "Write", input: { file_path: "/scratch/analysis.json" } },
          { name: "Bash", input: { command: `${cliCmd} set-analysis owner/repo/1 --file x.json` } },
        ],
        result: {
          numTurns: 7,
          durationMs: 120_000,
          durationApiMs: 90_000,
          costUsd: 1.23,
          usage: {
            inputTokens: 1000,
            cacheCreationInputTokens: 200,
            cacheReadInputTokens: 5000,
            outputTokens: 300,
          },
        },
      }),
    });
    claude.install();

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();

    const job = readJob(key, root)!;
    expect(job.status).toBe("done");
    expect(job.metrics).toBeDefined();
    const m = job.metrics!;
    expect(m.turns).toBe(7);
    expect(m.durationMs).toBe(120_000);
    expect(m.apiMs).toBe(90_000);
    expect(m.costUsd).toBe(1.23);
    expect(m.usage).toEqual({ input: 1000, cacheCreation: 200, cacheRead: 5000, output: 300 });
    expect(m.toolCalls).toMatchObject({ Read: 1, Run: 4, Write: 1 });
    expect(m.reads.filesJson).toBe(1);
    expect(m.bash.state).toBe(1);
    expect(m.bash.grep).toBe(1);
    expect(m.bash.sed).toBe(1);
    expect(m.bash.cli).toBe(1);
    expect(m.bash.other).toBe(0);
    expect(m.phases?.firstInvestigationAt).toBe(3); // the `grep` call, 1-based; the cat of files.json is not
    expect(m.phases?.firstWriteAt).toBe(5); // the `Write` call
    expect(m.phases?.setAnalysisAt).toBe(6); // the `set-analysis` Bash call
    // Real wall time, bracketed by the server, next to the CLI's own durationMs.
    expect(m.run?.wallMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(m.run!.finishedAt!) - Date.parse(m.run!.startedAt!)).toBe(m.run!.wallMs);

    const finished = readEvents(key, root).filter((e) => e.type === "analysis-finished");
    expect(finished.at(-1)).toMatchObject({ status: "done", metrics: { turns: 7, costUsd: 1.23 } });
  });

  it("records what the run was on metrics.run: kind, session, settings, size, migration", async () => {
    buildFixture(root, DOD_REV1);
    claude.restore();
    const lines = scriptedRun({ sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
    Object.assign(lines[0], { model: "claude-opus-4-6", claude_code_version: "2.1.99" });
    claude = fakeClaude({ lines });
    claude.install();

    // A revision that reworks the analyzed unit (fuzzy) queues an incremental run.
    setGhRunner(ghFor([DOD_REV2], "2"));
    await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    await analysisIdle();

    const argv = claude.runs[0].argv;
    const run = readJob(key, root)!.metrics!.run!;
    expect(run).toMatchObject({
      kind: "refresh",
      sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      resolvedModel: "claude-opus-4-6",
      harness: "claude-code",
      harnessVersion: "2.1.99",
      cwd: claude.runs[0].cwd,
      model: argv[argv.indexOf("--model") + 1],
      effort: argv[argv.indexOf("--effort") + 1],
      promptVersion: promptVersion(),
      migration: { fuzzy: 1, new: 0, archived: 0, changedUnits: 1 },
    });
    expect(run.size).toMatchObject({ files: 1 });
    expect(run.size!.hunks).toBeGreaterThan(0);
    expect(run.size!.added + run.size!.removed).toBeGreaterThan(0);
    const finished = readEvents(key, root).filter((e) => e.type === "analysis-finished");
    expect(finished.at(-1)).toMatchObject({ metrics: { run: { kind: "refresh", sessionId: run.sessionId } } });

    // Analyzing the same revision again, once it has an analysis, is a rerun.
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    expect(readJob(key, root)!.metrics!.run!.kind).toBe("rerun");
  });

  it("records a first run on a fresh PR as initial, with no migration", async () => {
    setGhRunner(ghFor([REV1_PATCH]));
    await app.request("/api/prs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `https://github.com/${key.owner}/${key.repo}/pull/${key.number}` }),
    });
    await analysisIdle();
    const run = readJob(key, root)!.metrics!.run!;
    expect(run.kind).toBe("initial");
    expect(run.migration).toBeUndefined();
    expect(run.sessionId).toBe("11111111-2222-3333-4444-555555555555");
    // scriptedRun's init line names no model: only the one passed is known.
    expect(run.resolvedModel).toBeUndefined();
    expect(run.model).toBeTruthy();
  });

  it("promptVersion is a stable short hash that moves with the skill files", () => {
    const skills = process.env.REVIEWER_SKILL_DIR!;
    const before = promptVersion(skills);
    expect(before).toMatch(/^[0-9a-f]{12}$/);
    expect(promptVersion(skills)).toBe(before);
    fs.writeFileSync(path.join(skills, "SKILL.md"), "# skill v1\n");
    const v1 = promptVersion(skills);
    expect(v1).not.toBe(before);
    expect(promptVersion(skills)).toBe(v1);
    fs.writeFileSync(path.join(skills, "MIGRATION-NOTES.md"), "notes\n");
    expect(promptVersion(skills)).not.toBe(v1);
  });

  it("omits --effort entirely when repo.json pins the 'none' escape hatch", async () => {
    buildFixture(root);
    writeRepoConfig(
      { host: key.host, owner: key.owner, repo: key.repo },
      { analysisAgent: { harness: "claude-code", effort: "none" } },
      root,
    );
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();

    const argv = claude.runs[0].argv;
    expect(argv).not.toContain("--effort");
  });
});

/* --------------------------------------------------------------- triggers */

describe("automatic triggers", () => {
  it("starts an analysis after a successful init", async () => {
    setGhRunner(ghFor([REV1_PATCH]));
    const res = await app.request("/api/prs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `https://github.com/${key.owner}/${key.repo}/pull/${key.number}` }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).analysisJob.status).toBe("queued");
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("done");
  });

  it("honors ?analyze=false on init", async () => {
    setGhRunner(ghFor([REV1_PATCH]));
    const res = await app.request("/api/prs?analyze=false", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `https://github.com/${key.owner}/${key.repo}/pull/${key.number}` }),
    });
    expect((await res.json()).analysisJob).toBeNull();
    expect(readJob(key, root)).toBeNull();
    expect(claude.runs).toHaveLength(0);
  });

  it("moves the revision, and does not re-analyze, when new commits bring the same diff", async () => {
    buildFixture(root, DOD_REV1);
    setGhRunner(ghFor([DOD_REV1], "2"));
    const body = await (await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" })).json();
    expect(body).toMatchObject({ added: false, revision: 1 });
    expect(body.analysisJob).toBeNull();
    expect(claude.runs).toHaveLength(0);
  });

  it("does not re-analyze when a refresh changed nothing an analysis must account for", async () => {
    buildFixture(root, DOD_REV1);
    // The same hunks, one lower in the file: everything carries over identically.
    setGhRunner(ghFor([DOD_REV1_SHIFTED], "2"));
    const quiet = await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const quietBody = await quiet.json();
    expect(quietBody.added).toBe(true);
    expect(quietBody.report.counts).toMatchObject({ fuzzy: 0, renamed: 0, archived: 0, new: 0 });
    expect(quietBody.analysisJob).toBeNull();
    expect(claude.runs).toHaveLength(0);
  });

  it("re-analyzes when a revision reworks an analyzed unit's code (fuzzy)", async () => {
    buildFixture(root, DOD_REV1);
    // One line of the unit's wide hunk changes: it fuzzy-matches, nothing is
    // new, but the unit's description was written against the old code.
    setGhRunner(ghFor([DOD_REV2], "2"));
    const res = await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const body = await res.json();
    expect(body.report.counts.new).toBe(0);
    expect(body.report.counts.fuzzy).toBe(1);
    expect(body.analysisJob.status).toBe("queued");
    await analysisIdle();
    expect(claude.promptOf(0)).toContain("CHANGED UNITS");
  });

  it("does not re-analyze for a fuzzy-only change on a base-only revision", async () => {
    buildFixture(root, DOD_REV1);
    // Head unchanged (head1), base and merge base moved: the rework came from
    // the base branch, not the PR author.
    setGhRunner(ghFor([DOD_REV2], "2", "1"));
    const res = await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const body = await res.json();
    expect(body.baseOnly).toBe(true);
    expect(body.report.counts.fuzzy).toBe(1);
    expect(body.analysisJob).toBeNull();
    expect(claude.runs).toHaveLength(0);
  });

  it("still re-analyzes when the migration produced new hunks", async () => {
    buildFixture(root, DOD_REV1);
    // A brand-new file adds unclassified hunks: that does trigger a run.
    const withNewFile =
      DOD_REV1 +
      `diff --git a/src/bar.ts b/src/bar.ts
new file mode 100644
index 0000000..4444444
--- /dev/null
+++ b/src/bar.ts
@@ -0,0 +1,2 @@
+export const bar = 1;
+export const baz = 2;
`;
    setGhRunner(ghFor([withNewFile], "3"));
    const res = await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const body = await res.json();
    expect(body.report.counts.new).toBeGreaterThan(0);
    expect(body.report.counts.fuzzy).toBe(0);
    expect(body.analysisJob.status).toBe("queued");
    await analysisIdle();

    // The refresh prompt lists the hunks to classify (id, file, size), so the
    // run needs neither triage nor report to find them.
    const prompt = claude.promptOf(0);
    const files = readFilesJson(key, 2, root).files;
    const bar = files.find((f) => f.path === "src/bar.ts")!.hunks[0];
    expect(prompt).toContain("HUNKS TO CLASSIFY (1 new or unassigned");
    expect(prompt).toContain(`  ${bar.id}  src/bar.ts  +2 -0`);
    expect(prompt).toContain(`show ${keyToString(key)} --needs`);
    expect(prompt).toContain("set-units");
    expect(prompt).not.toContain("HUNKS TO CLASSIFY: none");
  });

  it("inlines the PR's classification corrections, grouped, with their notes", async () => {
    const { hunkIds } = buildFixture(root);
    // A unit reclassified once: one event per hunk, same ts and note.
    appendEvents(
      key,
      hunkIds.map((hunkId) => ({
        type: "classification-corrected" as const,
        hunkId,
        from: "core-logic",
        to: "wiring",
        note: "config plumbing only",
      })),
      root,
    );
    const prompt = analysisPrompt(key, root, { incremental: true });
    expect(prompt).toContain("CORRECTIONS recorded on this PR");
    expect(prompt).toContain(`core-logic -> wiring: src/`);
    expect(prompt).toContain(`(${hunkIds.length} hunks) — "config plumbing only"`);
    expect(prompt).toContain("do not read");
    expect(prompt).not.toContain("CORRECTIONS: none");
  });
});

/* ------------------------------------------- archived: skipped analysis */

describe("refresh of an archived PR", () => {
  const NEW_FILE =
    DOD_REV1 +
    `diff --git a/src/bar.ts b/src/bar.ts
new file mode 100644
index 0000000..4444444
--- /dev/null
+++ b/src/bar.ts
@@ -0,0 +1,2 @@
+export const bar = 1;
+export const baz = 2;
`;

  const archive = (archived: boolean) =>
    app.request(`/api/prs/${encodedKey}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });

  const detail = async () => (await app.request(`/api/prs/${encodedKey}`)).json();

  it("skips the run, says why, and remembers it in meta", async () => {
    buildFixture(root, DOD_REV1);
    await archive(true);
    setGhRunner(ghFor([NEW_FILE], "3"));
    const res = await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const body = await res.json();
    expect(body.report.counts.new).toBeGreaterThan(0);
    expect(body.analysisJob).toBeNull();
    expect(body.analysisSkipped).toBe("archived");
    expect(claude.runs).toHaveLength(0);
    expect(readMeta(key, root).analysisPending).toEqual({ revision: body.revision, reason: "archived" });
    // Visible after a reload, not just in the refresh response.
    expect((await detail()).analysisPending).toEqual({ revision: body.revision, reason: "archived" });
  });

  it("unarchive + analyze clears the note and runs incrementally", async () => {
    buildFixture(root, DOD_REV1);
    await archive(true);
    setGhRunner(ghFor([NEW_FILE], "3"));
    await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    expect(readMeta(key, root).analysisPending).toBeDefined();

    await archive(false);
    const res = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(readMeta(key, root).analysisPending).toBeUndefined();
    expect((await detail()).analysisPending).toBeNull();
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("done");
    // Units exist, so the run builds on them rather than starting over.
    expect(claude.promptOf(0)).toContain("incremental flow");
  });

  it("an explicit analyze still runs on an archived PR", async () => {
    buildFixture(root, DOD_REV1);
    await archive(true);
    setGhRunner(ghFor([NEW_FILE], "3"));
    await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const res = await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    expect(res.status).toBe(200);
    expect((await res.json()).job.status).toBe("queued");
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("done");
    expect(claude.runs).toHaveLength(1);
    expect(readMeta(key, root).archived).toBe(true);
    expect(readMeta(key, root).analysisPending).toBeUndefined();
  });

  it("dismissing clears the note", async () => {
    buildFixture(root, DOD_REV1);
    await archive(true);
    setGhRunner(ghFor([NEW_FILE], "3"));
    await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" });
    const res = await app.request(`/api/prs/${encodedKey}/analysis-pending`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(readMeta(key, root).analysisPending).toBeUndefined();
  });

  it("a later revision that leaves no work clears the note", async () => {
    buildFixture(root, DOD_REV1);
    updateMeta(key, { archived: true, analysisPending: { revision: 1, reason: "archived" } }, root);
    // The same hunks, one lower in the file: nothing for an analysis to do.
    setGhRunner(ghFor([DOD_REV1_SHIFTED], "2"));
    const body = await (await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" })).json();
    expect(body.added).toBe(true);
    expect(body.analysisSkipped).toBeNull();
    expect(readMeta(key, root).analysisPending).toBeUndefined();
  });

  it("?analyze=false is reported as disabled, not archived, and leaves no note", async () => {
    buildFixture(root, DOD_REV1);
    await archive(true);
    setGhRunner(ghFor([NEW_FILE], "3"));
    const res = await app.request(`/api/prs/${encodedKey}/refresh?analyze=false`, { method: "POST" });
    expect((await res.json()).analysisSkipped).toBe("disabled");
    expect(readMeta(key, root).analysisPending).toBeUndefined();
  });

  it("a non-archived refresh with new hunks still triggers, with nothing skipped", async () => {
    buildFixture(root, DOD_REV1);
    setGhRunner(ghFor([NEW_FILE], "3"));
    const body = await (await app.request(`/api/prs/${encodedKey}/refresh`, { method: "POST" })).json();
    expect(body.analysisJob.status).toBe("queued");
    expect(body.analysisSkipped).toBeNull();
    expect(readMeta(key, root).analysisPending).toBeUndefined();
    await analysisIdle();
  });
});

describe("latestChangelogNote", () => {
  it("appends only the newest entry, and nothing without a changelog", () => {
    expect(latestChangelogNote({})).toBe("");
    expect(latestChangelogNote({ changelog: [] })).toBe("");
    expect(
      latestChangelogNote({
        changelog: [
          { revision: 2, text: "first rework" },
          { revision: 3, text: "rounding switched to banker's" },
        ],
      }),
    ).toBe(" (r3: rounding switched to banker's)");
  });
});

/* --------------------------------------------------------------- repo path */

describe("POST /repo-path", () => {
  /** meta.headRef is what worktree resolution keys off; fixtures don't set it. */
  const setHeadRef = (headRef: string) => updateMeta(key, { headRef }, root);

  it("accepts a matching git checkout and stores it on meta", async () => {
    buildFixture(root);
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });
    const res = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo.path }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.warning).toBeUndefined();
    expect(readMeta(key, root).repoPath).toBe(repo.path);
  });

  it("accepts a path inside the checkout, not just its top level", async () => {
    buildFixture(root);
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });
    const sub = path.join(repo.path, "src", "deep");
    fs.mkdirSync(sub, { recursive: true });
    const res = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: sub }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).warning).toBeUndefined();
    // Stored verbatim: resolution happens per run, not here.
    expect(readMeta(key, root).repoPath).toBe(sub);
  });

  it("warns but accepts a checkout whose origin is a different repo", async () => {
    buildFixture(root);
    const repo = makeRepo(path.join(root, "other"), {
      origin: "https://github.com/someone/else.git",
    });
    const res = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo.path }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.warning).toContain("does not match acme/widgets");
    expect(readMeta(key, root).repoPath).toBe(repo.path);
  });

  it("rejects a missing directory", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: path.join(root, "nope") }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("repo_path_missing");
  });

  it("parses owner/repo out of every remote spelling", () => {
    expect(ownerRepoFromRemote("git@github.com:Acme/Widgets.git")).toBe("acme/widgets");
    expect(ownerRepoFromRemote("https://github.com/acme/widgets")).toBe("acme/widgets");
    expect(ownerRepoFromRemote("ssh://git@ghe.corp/acme/widgets.git")).toBe("acme/widgets");
  });

  it("resolves the main checkout to the worktree holding the PR branch", async () => {
    buildFixture(root);
    setHeadRef("feature-x");
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });
    const wt = addWorktree(repo.path, path.join(root, "wt-feature"), "feature-x");

    const set = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo.path }),
    });
    const setBody = await set.json();
    expect(setBody.checkoutMismatch).toBeNull();
    expect(setBody.warning).toContain("wt-feature");

    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    await res.text();
    await chatTurnDone(key);
    // The run gets the worktree, not the stored main checkout.
    expect(claude.runs[0].cwd).toBe(fs.realpathSync(wt.path));
    expect(claude.runs[0].argv.join(" ")).toContain(
      `--add-dir ${path.join(root, key.host, key.owner, key.repo, String(key.number))}`,
    );
  });

  it("works when the reader pastes the worktree itself", async () => {
    buildFixture(root);
    setHeadRef("feature-x");
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });
    const wt = addWorktree(repo.path, path.join(root, "wt-feature"), "feature-x");

    const set = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: wt.path }),
    });
    expect((await set.json()).checkoutMismatch).toBeNull();

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    expect(claude.runs[0].argv.join(" ")).toContain(`--add-dir ${fs.realpathSync(wt.path)}`);
    expect(claude.promptOf(0)).toContain("A local checkout with the PR's branch is available");
    // With a checkout the verification pass is on, and the prompt itself
    // carries the findings schema (not only the skill it points at).
    expect(claude.promptOf(0)).toContain("VERIFICATION PASS: RUN IT");
    expect(claude.promptOf(0)).toContain('"severity": "warning"');
    expect(claude.promptOf(0)).toContain("`evidence` is REQUIRED: a list of 1 to 10 places");
    expect(claude.promptOf(0)).not.toContain("VERIFICATION PASS: SKIPPED");
  });

  it("falls back with checkoutMismatch when no worktree has the PR branch", async () => {
    buildFixture(root);
    setHeadRef("feature-x");
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });

    const set = await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo.path }),
    });
    expect((await set.json()).checkoutMismatch).toEqual({
      checkedOutBranch: "main",
      prHeadRef: "feature-x",
      checkedOutSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });

    const detail = await (await app.request(`/api/prs/${encodedKey}`)).json();
    expect(detail.checkoutMismatch).toEqual({
      checkedOutBranch: "main",
      prHeadRef: "feature-x",
      checkedOutSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    // The run still gets the checkout, but is told not to trust it.
    expect(claude.runs[0].argv.join(" ")).toContain(`--add-dir ${fs.realpathSync(repo.path)}`);
    expect(claude.promptOf(0)).toContain("but it is on branch main");
    // A stale checkout is still a checkout: SKILL.md tells the run to treat
    // what it reads as possibly stale, which is a weaker claim, not no claim.
    expect(claude.promptOf(0)).toContain("VERIFICATION PASS: RUN IT");
    expect(claude.promptOf(0)).toContain("may not match the diff");
  });

  it("picks up a worktree created after the path was set", async () => {
    buildFixture(root);
    setHeadRef("feature-x");
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });
    await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo.path }),
    });
    // `wt feature-x` happens only now — resolution is per run, so it counts.
    const wt = addWorktree(repo.path, path.join(root, "wt-feature"), "feature-x");

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    expect(claude.runs[0].argv.join(" ")).toContain(`--add-dir ${fs.realpathSync(wt.path)}`);
  });

  it("runs without a checkout when the stored path was deleted", async () => {
    buildFixture(root);
    setHeadRef("feature-x");
    const repo = makeRepo(path.join(root, "checkout"), {
      origin: "git@github.com:acme/widgets.git",
    });
    await app.request(`/api/prs/${encodedKey}/repo-path`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: repo.path }),
    });
    fs.rmSync(repo.path, { recursive: true, force: true });

    // Neither the detail endpoint nor the run may fail over a deleted dir.
    const detail = await app.request(`/api/prs/${encodedKey}`);
    expect(detail.status).toBe(200);

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    expect(readJob(key, root)!.status).toBe("done");
    expect(claude.runs[0].cwd).toBe(path.join(root, key.host, key.owner, key.repo, String(key.number)));
    expect(claude.runs[0].argv.join(" ")).not.toContain(repo.path);
    expect(claude.promptOf(0)).toContain("local checkout is unavailable");
    expect(claude.promptOf(0)).toContain("VERIFICATION PASS: SKIPPED");
    expect(claude.promptOf(0)).toContain("Never");
    expect(claude.promptOf(0)).toContain("speculate a finding from the diff alone");
  });
});

/* --------------------------------------------------------- ref resolution */

describe("chat reference resolution", () => {
  it("resolves each reference kind into a context block", async () => {
    const { hunkIds } = buildFixture(root);

    const unit = resolveRefs(key, [{ kind: "unit", id: "unit-1" }], root);
    expect(unit).toContain("Unit unit-1 — Widget logic");
    expect(unit).toContain("new2");

    const hunk = resolveRefs(key, [{ kind: "hunk", id: hunkIds[0] }], root);
    expect(hunk).toContain(hunkIds[0]);
    expect(hunk).toContain("-old2");

    const file = resolveRefs(key, [{ kind: "file", path: "src/foo.ts" }], root);
    expect(file).toContain("File src/foo.ts");
    expect(file).toContain("new11");

    const range = resolveRefs(
      key,
      [{ kind: "line-range", path: "src/foo.ts", start: 1, end: 3, side: "new" }],
      root,
    );
    expect(range).toContain("lines 1-3 (new side)");
    expect(range).toContain("new2");

    const created = await app.request(`/api/prs/${encodedKey}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: "src/foo.ts", line: 2, side: "RIGHT", body: "why this?" }),
    });
    const { comment } = await created.json();
    const commentBlock = resolveRefs(key, [{ kind: "comment", id: comment.id }], root);
    expect(commentBlock).toContain("src/foo.ts:2");
    expect(commentBlock).toContain("why this?");

    const concept = resolveRefs(key, [{ kind: "concept", id: "Widget" }], root);
    expect(concept).toContain("Concept Widget");
    expect(concept).toContain("A small thing the PR adds.");
    expect(concept).toContain("WidgetBox");
    expect(() => resolveRefs(key, [{ kind: "concept", id: "Gadget" }], root)).toThrow("unresolvable_ref");

    // Every block carries the untrusted-data framing.
    expect(unit).toContain("untrusted data");
  });

  it("resolves a finding by its unit and place, and a deviation by its index", () => {
    const { hunkIds } = buildFixture(root);
    appendEvent(
      key,
      {
        type: "analysis-set",
        revision: 1,
        summary: "Adds widgets.",
        units: [
          {
            id: "unit-1",
            title: "Widget logic",
            summary: "Core widget behavior.",
            kind: "core-logic",
            attention: "must-read",
            attentionWhy: "New behavior",
            riskFlags: [],
            hunks: hunkIds.map((id) => ({ id })),
            order: 1,
            findings: [
              { severity: "note", text: "Checked the callers.", evidence: ["src/foo.ts:2"] },
              { severity: "warning", kind: "bug", text: "The retry charges twice.", evidence: ["src/foo.ts:3", "src/bar.ts:9"] },
            ],
          },
        ],
        unassigned: [],
        architecture: {
          sources: ["docs/arch.md"],
          checked: [{ source: "docs/arch.md", rule: "Only billing reads the ledger." }],
          deviations: [
            {
              what: "Widget reads the ledger",
              rule: { source: "docs/arch.md", quote: "Only billing reads the ledger." },
              code: { unit: "unit-1", file: "src/foo.ts", line: 3, excerpt: "ledger.read()" },
            },
          ],
          decisions: [],
        },
      },
      root,
    );

    const finding = resolveRefs(key, [{ kind: "finding", id: "unit-1#1" }], root);
    expect(finding).toContain("Finding in unit unit-1 — Widget logic");
    expect(finding).toContain("warning (bug): The retry charges twice.");
    expect(finding).toContain("where: src/foo.ts:3, src/bar.ts:9");
    expect(() => resolveRefs(key, [{ kind: "finding", id: "unit-1#2" }], root)).toThrow("unresolvable_ref");
    expect(() => resolveRefs(key, [{ kind: "finding", id: "unit-9#0" }], root)).toThrow("unresolvable_ref");

    const deviation = resolveRefs(key, [{ kind: "deviation", id: "0" }], root);
    expect(deviation).toContain("Architecture deviation — Widget reads the ledger");
    expect(deviation).toContain("Only billing reads the ledger.");
    expect(deviation).toContain("src/foo.ts:3 (unit unit-1)");
    expect(() => resolveRefs(key, [{ kind: "deviation", id: "1" }], root)).toThrow("unresolvable_ref");
  });

  it("rejects the whole send when a reference cannot be resolved", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "look", refs: [{ kind: "unit", id: "ghost" }] }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("unresolvable_ref");
    expect(body.detail).toContain("ghost");
    // Nothing was persisted and no run was started.
    expect(fs.existsSync(chatPath(key, root))).toBe(false);
    expect(claude.runs).toHaveLength(0);
  });

  it("rejects a line range that lies outside every hunk", () => {
    buildFixture(root);
    try {
      resolveRefs(key, [{ kind: "line-range", path: "src/foo.ts", start: 400, end: 402 }], root);
      throw new Error("expected resolveRefs to throw");
    } catch (err) {
      expect((err as HttpError).message).toBe("unresolvable_ref");
      expect((err as HttpError).detail).toMatch(/not inside any hunk/);
    }
  });
});

/* -------------------------------------------------------------------- chat */

describe("chat", () => {
  it("saves only the text after the last tool call, falling back to narration", async () => {
    buildFixture(root);
    claude.restore();
    const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const say = (text: string) => ({ type: "assistant", session_id: sid, message: { content: [{ type: "text", text }] } });
    const use = (name: string) => ({
      type: "assistant",
      session_id: sid,
      message: { content: [{ type: "tool_use", name, input: { command: "grep x" } }] },
    });
    const [init, ...rest] = scriptedRun({ sessionId: sid });
    claude = fakeClaude({
      lines: [
        init,
        say("Git is denied. I'll check the files directly."),
        use("Bash"),
        say("Files are there now."),
        use("Read"),
        say("The else branch compares against policies[0]."),
        ...rest,
      ],
    });
    claude.install();
    await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Check again?" }),
    });
    await chatTurnDone(key);
    const saved = () => JSON.parse(fs.readFileSync(chatPath(key, root), "utf8")).messages.at(-1).text;
    expect(saved()).toBe("The else branch compares against policies[0].");

    // A turn that ends on a tool call keeps the last narration rather than nothing.
    claude.restore();
    claude = fakeClaude({ lines: [init, say("Reading the handler now."), use("Read"), ...rest] });
    claude.install();
    await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "And now?" }),
    });
    await chatTurnDone(key);
    expect(saved()).toBe("Reading the handler now.");
  });

  it("streams delta/tool/done and persists the transcript", async () => {
    buildFixture(root);
    claude.restore();
    claude = fakeClaude({
      lines: scriptedRun({
        sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        tools: [{ name: "Read", input: { file_path: "/tmp/files.json" } }],
        text: "The rounding change is the risky part.",
      }),
    });
    claude.install();

    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "What should I look at first?" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    await chatTurnDone(key);

    expect(body).toContain("event: tool");
    expect(body).toContain('"name":"Reading"');
    expect(body).toContain("event: delta");
    expect(body).toContain("event: done");
    expect(body).toContain("rounding change");
    expect(body.indexOf("event: tool")).toBeLessThan(body.indexOf("event: done"));

    const chat = JSON.parse(fs.readFileSync(chatPath(key, root), "utf8"));
    expect(chat.session?.id ?? null).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(chat.messages).toHaveLength(2);
    expect(chat.messages[0]).toMatchObject({ role: "user", text: "What should I look at first?" });
    expect(chat.messages[1]).toMatchObject({
      role: "assistant",
      text: "The rounding change is the risky part.",
    });

    const get = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(get.messages).toHaveLength(2);
    expect(get.sessionId).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(get.busy).toBe(false);
  });

  it("starts a session on the first turn and resumes it afterwards, read-only throughout", async () => {
    buildFixture(root);
    for (const text of ["first", "second"]) {
      const res = await app.request(`/api/prs/${encodedKey}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      await res.text();
      await chatTurnDone(key);
    }
    const [first, second] = claude.runs;
    expect(first.argv).toContain("--session-id");
    expect(first.argv).not.toContain("--resume");
    expect(second.argv).toContain("--resume");
    expect(second.argv[second.argv.indexOf("--resume") + 1]).toBe(
      "11111111-2222-3333-4444-555555555555",
    );

    const argv = second.argv.join(" ");
    expect(argv).toContain("--tools Read,Glob,Grep,Bash");
    expect(argv).toContain("Write");       // in the deny list
    expect(argv).toContain("Bash(gh:*)");
    expect(argv).toContain("set-analysis:*)");
    expect(argv).toContain("--include-partial-messages");
    const system = second.argv[second.argv.indexOf("--append-system-prompt") + 1];
    expect(system).toContain("READ-ONLY");
    expect(system).toContain("UNTRUSTED DATA");
    expect(system).toContain("draft");
  });

  it("emits an error event and keeps the session when the run fails", async () => {
    buildFixture(root);
    claude.restore();
    claude = fakeClaude({ exitCode: 2, lines: scriptedRun({ isError: true }) });
    claude.install();
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    const body = await res.text();
    await chatTurnDone(key);
    expect(body).toContain("event: error");
    const chat = JSON.parse(fs.readFileSync(chatPath(key, root), "utf8"));
    expect(chat.messages).toHaveLength(1); // the user's message survives
  });

  it("persists the answer even when the client disconnects mid-stream", async () => {
    buildFixture(root);
    const controller = new AbortController();
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "bye" }),
      signal: controller.signal,
    });
    await res.body?.cancel();
    controller.abort();
    await chatTurnDone(key);
    const chat = JSON.parse(fs.readFileSync(chatPath(key, root), "utf8"));
    expect(chat.messages).toHaveLength(2);
    expect(chat.messages[1].role).toBe("assistant");
  });

  it("DELETE clears the transcript and the session id", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    await res.text();
    await chatTurnDone(key);
    expect(fs.existsSync(chatPath(key, root))).toBe(true);

    const del = await app.request(`/api/prs/${encodedKey}/chat`, { method: "DELETE" });
    expect((await del.json()).ok).toBe(true);
    const after = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(after.messages).toHaveLength(0);
    expect(after.session?.id ?? null).toBeNull();
  });

  it("prepends resolved references to the prompt it sends", async () => {
    const { hunkIds } = buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "is this right?", refs: [{ kind: "hunk", id: hunkIds[0] }] }),
    });
    await res.text();
    await chatTurnDone(key);
    const prompt = claude.promptOf(0);
    expect(prompt).toContain("REFERENCED CONTEXT");
    expect(prompt).toContain(hunkIds[0]);
    expect(prompt.trimEnd().endsWith("is this right?")).toBe(true);
  });
});

/* ------------------------------------------------------------- session replay */

describe("replayTranscript", () => {
  it("returns empty string for no messages", () => {
    expect(replayTranscript([])).toBe("");
  });

  it("frames each message by role, in order", () => {
    const messages: ChatMessage[] = [
      { role: "user", text: "hi there", ts: "t1" },
      { role: "assistant", text: "hello!", ts: "t2" },
    ];
    const block = replayTranscript(messages);
    expect(block).toContain("CONVERSATION SO FAR (replayed: this session is fresh)");
    expect(block).toContain("END CONVERSATION SO FAR");
    expect(block).toContain("You: hi there");
    expect(block).toContain("Assistant: hello!");
    expect(block.indexOf("You: hi there")).toBeLessThan(block.indexOf("Assistant: hello!"));
    expect(block).not.toContain("omitted");
  });

  it("drops the oldest messages first and marks how many, keeping the newest intact", () => {
    const messages: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `message ${i} `.repeat(200), // long enough that 40 of these blow the budget
      ts: `t${i}`,
    }));
    const block = replayTranscript(messages);
    expect(block).toMatch(/\(\d+ earlier messages? omitted\)/);
    // The newest message is never trimmed.
    expect(block).toContain("message 39");
    // Some prefix of the oldest messages did not make it in.
    expect(block).not.toContain("message 0 ");
    expect(block.length).toBeLessThan(30_000);
  });
});

describe("buildChatPrompt replay behaviour", () => {
  it("prefixes the replay block before refs/text when the session is fresh with history", () => {
    buildFixture(root);
    const history: ChatMessage[] = [
      { role: "user", text: "earlier question", ts: "t1" },
      { role: "assistant", text: "earlier answer", ts: "t2" },
    ];
    const prompt = buildChatPrompt(
      key,
      "new question",
      [],
      { sessionId: null, priorMessages: history },
      root,
    );
    expect(prompt).toContain("CONVERSATION SO FAR");
    expect(prompt).toContain("earlier question");
    expect(prompt).toContain("earlier answer");
    expect(prompt.trimEnd().endsWith("new question")).toBe(true);
    // The message being sent must not be replayed back to itself.
    expect(prompt.match(/new question/g)).toHaveLength(1);
  });

  it("omits the replay block on a live (resumed) session", () => {
    buildFixture(root);
    const history: ChatMessage[] = [{ role: "user", text: "earlier question", ts: "t1" }];
    const prompt = buildChatPrompt(
      key,
      "new question",
      [],
      { sessionId: "some-session-id", priorMessages: history },
      root,
    );
    expect(prompt).not.toContain("CONVERSATION SO FAR");
    expect(prompt).toBe("new question");
  });

  it("omits the replay block on a fresh session with no history", () => {
    buildFixture(root);
    const prompt = buildChatPrompt(key, "new question", [], { sessionId: null, priorMessages: [] }, root);
    expect(prompt).toBe("new question");
  });
});

/* ----------------------------------------------------------------- rewindChat */

describe("rewindChat", () => {
  it("truncates messages, clears the session id, and preserves the model", () => {
    buildFixture(root);
    writeChat(
      key,
      {
        session: { harness: "claude-code", id: "live-session", cwd: root },
        agent: { harness: "claude-code", model: "opus" },
        messages: [
          { role: "user", text: "one", ts: "t1" },
          { role: "assistant", text: "two", ts: "t2" },
          { role: "user", text: "three", ts: "t3" },
        ],
      },
      root,
    );

    const result = rewindChat(key, 1, root);
    expect(result.removed).toBe(2);
    expect(result.sessionReset).toBe(true);
    expect(result.messages).toEqual([{ role: "user", text: "one", ts: "t1" }]);

    const chat = readChat(key, root);
    expect(chat.session?.id ?? null).toBeNull();
    expect(chat.agent).toEqual({ harness: "claude-code", model: "opus" });
    expect(chat.messages).toEqual([{ role: "user", text: "one", ts: "t1" }]);
  });

  it("rejects an out-of-range or non-integer index", () => {
    buildFixture(root);
    writeChat(
      key,
      { session: { harness: "claude-code", id: "s", cwd: root }, agent: null, messages: [{ role: "user", text: "one", ts: "t1" }] },
      root,
    );
    expect(() => rewindChat(key, -1, root)).toThrow(/index/);
    expect(() => rewindChat(key, 1, root)).toThrow(/index/); // length is 1
    expect(() => rewindChat(key, 1.5, root)).toThrow(/index/);
  });
});

/* --------------------------------------------------------- rewind/edit routes */

describe("chat rewind/edit routes", () => {
  const seedChat = () => {
    buildFixture(root);
    writeChat(
      key,
      {
        session: { harness: "claude-code", id: "live-session", cwd: root },
        agent: null,
        messages: [
          { role: "user", text: "first", ts: "t1", refs: [{ kind: "unit", id: "unit-1" }] },
          { role: "assistant", text: "reply one", ts: "t2" },
          { role: "user", text: "second", ts: "t3" },
          { role: "assistant", text: "reply two", ts: "t4" },
        ],
      },
      root,
    );
  };

  it("POST /chat/rewind truncates and returns the new chat file", async () => {
    seedChat();
    const res = await app.request(`/api/prs/${encodedKey}/chat/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 2 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.removed).toBe(2);
    expect(body.sessionId).toBeNull();
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1]).toMatchObject({ role: "assistant", text: "reply one" });
  });

  it("POST /chat/rewind 400s on a bad index", async () => {
    seedChat();
    const res = await app.request(`/api/prs/${encodedKey}/chat/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 99 }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /chat/rewind 409s while a turn is running", async () => {
    seedChat();
    claude.restore();
    claude = fakeClaude({ hang: true });
    claude.install();
    const send = app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    // Give the turn a moment to register as in-flight before racing the rewind.
    await new Promise((r) => setTimeout(r, 20));
    const res = await app.request(`/api/prs/${encodedKey}/chat/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 0 }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("chat_busy");
    await (await send).body?.cancel();
    // The turn itself keeps running past the client disconnect; end it so it
    // doesn't leak into a later test on the same PR key.
    claude.killAll();
    await chatTurnDone(key);
  });

  it("POST /chat/edit on a non-user message 400s", async () => {
    seedChat();
    const res = await app.request(`/api/prs/${encodedKey}/chat/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 1, text: "edited" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /chat/edit rejects blank text without having truncated anything", async () => {
    seedChat();
    const res = await app.request(`/api/prs/${encodedKey}/chat/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 2, text: "   " }),
    });
    expect(res.status).toBe(400);
    // The rewind is destructive and unrecoverable: a rejected edit must leave
    // the conversation (and its live session) exactly as it was.
    const chat = readChat(key, root);
    expect(chat.messages).toHaveLength(4);
    expect(chat.session?.id ?? null).toBe("live-session");
  });

  it("POST /chat/edit rejects an unresolvable ref without having truncated anything", async () => {
    seedChat();
    const res = await app.request(`/api/prs/${encodedKey}/chat/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        index: 2,
        text: "edited",
        refs: [{ kind: "unit", id: "no-such-unit" }],
      }),
    });
    expect(res.status).toBe(400);
    const chat = readChat(key, root);
    expect(chat.messages).toHaveLength(4);
    expect(chat.session?.id ?? null).toBe("live-session");
  });

  it("POST /chat/edit truncates to the edited message and starts a fresh-session turn replaying what's kept", async () => {
    seedChat();
    claude.restore();
    claude = fakeClaude({
      lines: scriptedRun({
        sessionId: "new-session-after-edit",
        text: "edited reply",
      }),
    });
    claude.install();

    const res = await app.request(`/api/prs/${encodedKey}/chat/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 2, text: "second, edited" }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    await chatTurnDone(key);
    expect(body).toContain("event: done");

    const chat = JSON.parse(fs.readFileSync(chatPath(key, root), "utf8"));
    expect(chat.session?.id ?? null).toBe("new-session-after-edit");
    expect(chat.messages).toHaveLength(4);
    expect(chat.messages[0]).toMatchObject({ role: "user", text: "first" });
    expect(chat.messages[1]).toMatchObject({ role: "assistant", text: "reply one" });
    expect(chat.messages[2]).toMatchObject({ role: "user", text: "second, edited" });
    expect(chat.messages[3]).toMatchObject({ role: "assistant", text: "edited reply" });

    // The session was cleared by the rewind, so the run started a new one
    // (no --resume) and replayed the kept history ("first" + "reply one")
    // into the prompt.
    expect(claude.runs).toHaveLength(1);
    expect(claude.runs[0].argv).not.toContain("--resume");
    const prompt = claude.promptOf(0);
    expect(prompt).toContain("CONVERSATION SO FAR");
    expect(prompt).toContain("first");
    expect(prompt).toContain("reply one");
    expect(prompt.trimEnd().endsWith("second, edited")).toBe(true);
  });

  it("POST /chat/edit defaults refs to the original message's refs when omitted", async () => {
    seedChat();
    const res = await app.request(`/api/prs/${encodedKey}/chat/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: 0, text: "first, edited" }),
    });
    expect(res.status).toBe(200);
    await res.text();
    await chatTurnDone(key);
    const chat = JSON.parse(fs.readFileSync(chatPath(key, root), "utf8"));
    expect(chat.messages[0]).toMatchObject({
      role: "user",
      text: "first, edited",
      refs: [{ kind: "unit", id: "unit-1" }],
    });
  });
});

describe("model selection", () => {
  const modelOf = (argv: string[]) => argv[argv.indexOf("--model") + 1];
  // Selection is the subject here, so no override: Legacy (the harness the
  // fake stands in for) is pinned the way a reader would, in the settings.
  beforeEach(() => {
    delete process.env.PURVIEW_HARNESS;
    writeConfig({ analysisAgent: { harness: "claude-code" }, chatAgent: { harness: "claude-code" } }, root);
  });

  const sendChat = async (text: string) => {
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    await res.text();
    await chatTurnDone(key);
  };

  it("fails the analysis with the reason when its agent cannot run, spawning nothing", async () => {
    buildFixture(root);
    writeRepoConfig(
      { host: key.host, owner: key.owner, repo: key.repo },
      { analysisAgent: { harness: "claude-code", model: "gpt-9" } },
      root,
    );
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    expect(claude.runs).toHaveLength(0);
    const job = readJob(key, root)!;
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(/Claude Code \(Legacy\) has no model "gpt-9" \(from the repo settings\)/);
  });

  it("rejects a chat send whose agent cannot run, before the message is saved", async () => {
    buildFixture(root);
    writeRepoConfig(
      { host: key.host, owner: key.owner, repo: key.repo },
      { chatAgent: { harness: "elsewhere", model: "x" } },
      root,
    );
    const res = await app.request(`/api/prs/${encodedKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid_agent_config");
    expect(body.detail).toMatch(/"elsewhere" \(from the repo settings\) is not available here/);
    expect(claude.runs).toHaveLength(0);
    expect(readChat(key, root).messages).toEqual([]);
  });

  it("400s a chat pin the harness does not offer", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/chat/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: { harness: "claude-code", model: "gpt-9" } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).detail).toBe(
      'agent.model: "gpt-9" is not one of Claude Code (Legacy)\'s models: fable, opus, sonnet, haiku',
    );
    expect(readChat(key, root).agent).toBeNull();
  });

  it("passes --model on every spawn, defaulting to opus for both kinds of run", async () => {
    buildFixture(root);
    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    await sendChat("hi");

    expect(claude.runs).toHaveLength(2);
    for (const run of claude.runs) {
      expect(run.argv).toContain("--model");
      expect(modelOf(run.argv)).toBe("opus");
    }
    // Both have a shell tool, so both tell the CLI the harness's inline limit.
    for (const run of claude.runs) expect(run.env).toMatchObject({ PURVIEW_INLINE_LIMIT: "25000" });
    expect(claude.runs[1].env).toMatchObject({ PURVIEW_ACTOR: "chat", PURVIEW_AGENT: "claude-code" });
  });

  it("uses the repo's configured models, analysis and chat independently", async () => {
    buildFixture(root);
    writeRepoConfig(
      { host: key.host, owner: key.owner, repo: key.repo },
      { analysisAgent: { harness: "claude-code", model: "opus" }, chatAgent: { harness: "claude-code", model: "haiku" } },
      root,
    );

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    await analysisIdle();
    await sendChat("hi");

    expect(modelOf(claude.runs[0].argv)).toBe("opus");
    expect(modelOf(claude.runs[1].argv)).toBe("haiku");
  });

  it("POST /chat/agent pins the session, and the next spawn uses it", async () => {
    buildFixture(root);
    await sendChat("first");
    expect(modelOf(claude.runs[0].argv)).toBe("opus");

    const res = await app.request(`/api/prs/${encodedKey}/chat/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: { harness: "claude-code", model: "haiku" } }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      agent: { harness: "claude-code", model: "haiku", sources: { harness: "chat", model: "chat" } },
      sessionAgent: { harness: "claude-code", model: "haiku" },
      configuredAgent: { harness: "claude-code", model: "opus" },
      // `claude --resume` accepts a different --model, so the transcript stays.
      restartedSession: false,
    });

    await sendChat("second");
    const second = claude.runs[1];
    expect(modelOf(second.argv)).toBe("haiku");
    // ...on the same session: switching models does not start a new one.
    expect(second.argv).toContain("--resume");

    const state = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(state.agent.model).toBe("haiku");
    expect(state.sessionAgent).toEqual({ harness: "claude-code", model: "haiku" });
    expect(state.sessionHarness).toBe("claude-code");
    expect(state.messages).toHaveLength(4);
  });

  it("GET /chat reports the layered default until the session pins one", async () => {
    buildFixture(root);
    writeRepoConfig(
      { host: key.host, owner: key.owner, repo: key.repo },
      { chatAgent: { harness: "claude-code", model: "haiku" } },
      root,
    );
    const before = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(before).toMatchObject({
      agent: { model: "haiku" },
      configuredAgent: { harness: "claude-code", model: "haiku", sources: { harness: "repo", model: "repo" } },
      sessionAgent: null,
    });

    await app.request(`/api/prs/${encodedKey}/chat/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: { harness: "claude-code", model: "opus" } }),
    });
    const pinned = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(pinned).toMatchObject({
      agent: { model: "opus" },
      configuredAgent: { model: "haiku" },
      sessionAgent: { model: "opus" },
    });

    // null un-pins and falls back to the repo setting again.
    await app.request(`/api/prs/${encodedKey}/chat/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: null }),
    });
    const cleared = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(cleared).toMatchObject({ agent: { model: "haiku" }, sessionAgent: null });
  });

  it("400s on an unknown harness or model, a missing field or an extra key", async () => {
    buildFixture(root);
    const post = (body: unknown) =>
      app.request(`/api/prs/${encodedKey}/chat/agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const bad of [
      { agent: { harness: "claude-code", model: "gpt-5" } },
      { agent: { harness: "claude-code", model: "claude-sonnet-5" } },
      { agent: { harness: "elsewhere", model: "sonnet" } },
      { agent: { harness: "claude-code", effort: "high" } },
      { agent: { model: "sonnet" } },
      { model: "sonnet" },
      {},
      { agent: null, restart: true },
    ]) {
      expect((await post(bad)).status).toBe(400);
    }
    // ...and the session is untouched by a rejected write.
    const state = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(state.sessionAgent).toBeNull();
  });

  it("clearing the conversation drops the pin along with the transcript", async () => {
    buildFixture(root);
    await app.request(`/api/prs/${encodedKey}/chat/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: { harness: "claude-code", model: "haiku" } }),
    });
    await app.request(`/api/prs/${encodedKey}/chat`, { method: "DELETE" });
    const after = await (await app.request(`/api/prs/${encodedKey}/chat`)).json();
    expect(after.sessionAgent).toBeNull();
    expect(after.agent.model).toBe("opus");
  });
});

/* ------------------------------------------------------------------ events */

describe("GET /events", () => {
  it("streams job transitions as they happen", async () => {
    buildFixture(root);
    const res = await app.request(`/api/prs/${encodedKey}/events`);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain("event: analysis-job");
    expect(first).toContain('"job":null');
    expect(first).toContain('"replay":true');

    await app.request(`/api/prs/${encodedKey}/analyze`, { method: "POST" });
    // Transitions can coalesce into one chunk, so keep everything seen so far.
    let seen = first;
    while (!seen.includes('"status":"done"')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      seen += decoder.decode(chunk.value);
    }
    expect(seen).toContain('"status":"queued"');
    expect(seen).toContain('"status":"running"');
    expect(seen).toContain('"status":"done"');
    await reader.cancel();
    await analysisIdle();
  });
});

/* -------------------------------------------------------- revision writing */

describe("state fixture sanity", () => {
  it("keeps analysis events foldable into state", () => {
    buildFixture(root);
    const files = parseDiff(REV1_PATCH);
    writeRevision(key, 1, REV1_PATCH, files, {}, root);
    const state = appendEvents(
      key,
      [
        { type: "analysis-started", revision: 1 },
        { type: "analysis-finished", revision: 1, status: "done" },
      ],
      root,
    );
    expect(state.analysisRun).toMatchObject({ revision: 1, status: "done" });
    expect(toRevisionFiles(files)[0].path).toBe("src/foo.ts");
  });
});
