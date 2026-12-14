import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearDefaultBranchCache,
  readMeta,
  repoGithubCachePath,
  repoKeyOf,
  setGhRunner,
  updateMeta,
  type GhRunner,
} from "@reviewer/core";
import { reviewRunPrompt } from "../src/agent/review-tools/prompts.js";
import { baseNote, formatBaseNote } from "../src/base-note.js";
import { terminalContext } from "../src/chat.js";
import { checkStaleness, clearStalenessCache } from "../src/staleness.js";
import { buildFixture, key } from "./fixtures.js";

const BASE_PR = {
  number: 8501,
  title: "Deuda provincia",
  url: "https://github.com/acme/widgets/pull/8501",
};
const STACKED_REF = "codex/provincia-seguros-deuda-ENG-5681";

const NORMAL = "Base: this PR targets main (the default branch).";
const STACKED_PR =
  `Base: this PR is STACKED. It targets ${STACKED_REF}, which is the head of #8501 "Deuda provincia" ` +
  "(https://github.com/acme/widgets/pull/8501), not main. The diff shows only this PR's own changes on top of #8501. " +
  "Code that looks new but isn't in the diff came from #8501, so review it there, not here.";
const STACKED_PR_MANAGED = STACKED_PR + " `base-file` shows files as #8501 leaves them.";
const STACKED_BRANCH =
  `Base: this PR is STACKED. It targets ${STACKED_REF}, not main. The diff shows only this PR's own changes on top of ${STACKED_REF}. ` +
  `Code that looks new but isn't in the diff came from ${STACKED_REF}, so review it there, not here.`;

const managed = {
  path: "/co/7",
  resolvedWorktree: true,
  managed: { headSha: "a".repeat(40) },
};
const unmanaged = { path: "/repo", resolvedWorktree: false };

let root: string;

function seedDefaultBranch(branch: string) {
  const file = repoGithubCachePath(repoKeyOf(key), root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ defaultBranch: branch, fetchedAt: new Date().toISOString() }));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-base-note-"));
  process.env.REVIEWER_SKILL_DIR = path.join(root, "skills");
  process.env.REVIEWER_CLI_PATH = path.join(root, "cli.js");
  clearDefaultBranchCache();
  clearStalenessCache();
  // The prompt path must never reach GitHub.
  setGhRunner((args) => {
    throw new Error(`unexpected gh ${args.join(" ")}`);
  });
  buildFixture(root);
});

afterEach(() => {
  setGhRunner(null);
  clearDefaultBranchCache();
  clearStalenessCache();
  delete process.env.REVIEWER_SKILL_DIR;
  delete process.env.REVIEWER_CLI_PATH;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("formatBaseNote", () => {
  it("normal PR", () => {
    expect(formatBaseNote({ baseRef: "main", basePr: null }, "main", { managed: true })).toBe(NORMAL);
  });

  it("stacked on a known PR; base-file only with a managed checkout", () => {
    const meta = { baseRef: STACKED_REF, basePr: BASE_PR };
    expect(formatBaseNote(meta, "main", { managed: false })).toBe(STACKED_PR);
    expect(formatBaseNote(meta, "main", { managed: true })).toBe(STACKED_PR_MANAGED);
  });

  it("stacked, base PR unknown", () => {
    const meta = { baseRef: STACKED_REF, basePr: null };
    expect(formatBaseNote(meta, "main", { managed: false })).toBe(STACKED_BRANCH);
    expect(formatBaseNote(meta, "main", { managed: true })).toBe(
      STACKED_BRANCH + ` \`base-file\` shows files as they are on ${STACKED_REF}.`,
    );
  });

  it("prints nothing when baseRef or the default branch is unknown", () => {
    expect(formatBaseNote({}, "main", { managed: true })).toBe("");
    expect(formatBaseNote({ baseRef: STACKED_REF, basePr: BASE_PR }, null, { managed: true })).toBe("");
  });
});

describe("the base line in the prompts", () => {
  const setStacked = () => {
    seedDefaultBranch("main");
    updateMeta(key, { baseRef: STACKED_REF, basePr: BASE_PR }, root);
  };

  it("analysis prompt: stacked with PR, and no base-file mention (the run reads the base with its own tool)", () => {
    setStacked();
    for (const checkout of [managed, unmanaged]) {
      const prompt = reviewRunPrompt(key, root, checkout, false);
      expect(prompt).toContain(STACKED_PR);
      expect(prompt).not.toContain("`base-file` shows");
    }
  });

  it("terminal context: stacked with PR", () => {
    setStacked();
    expect(terminalContext(key, root)).toContain(`current revision 1\n${STACKED_PR}\n`);
  });

  it("terminal context: normal and stacked-without-PR", () => {
    seedDefaultBranch("main");
    updateMeta(key, { baseRef: "main", basePr: null }, root);
    expect(terminalContext(key, root)).toContain(`current revision 1\n${NORMAL}\n`);
    updateMeta(key, { baseRef: STACKED_REF, basePr: null }, root);
    expect(terminalContext(key, root)).toContain(STACKED_BRANCH);
  });

  it("unknown (old meta, or no cached default branch): nothing, and no gh call", () => {
    // Old meta: no baseRef at all.
    seedDefaultBranch("main");
    expect(baseNote(key, root, managed)).toBe("");
    expect(terminalContext(key, root)).not.toContain("Base:");
    expect(reviewRunPrompt(key, root, managed, false)).not.toContain("Base:");
    // baseRef known but the default branch was never read.
    fs.rmSync(repoGithubCachePath(repoKeyOf(key), root));
    clearDefaultBranchCache();
    updateMeta(key, { baseRef: STACKED_REF }, root);
    expect(terminalContext(key, root)).not.toContain("Base:");
  });
});

describe("staleness backfills baseRef/basePr on old meta", () => {
  it("fills them in on the next poll, then stops asking", async () => {
    const calls: string[][] = [];
    const runner: GhRunner = (args) => {
      calls.push([...args]);
      if (args[0] === "pr" && args[1] === "list") return JSON.stringify([BASE_PR]);
      if (args[1] === "graphql") return JSON.stringify({ data: {} });
      if (args[1] === "repos/acme/widgets") return JSON.stringify({ default_branch: "main" });
      return JSON.stringify({
        node_id: "PR_1",
        number: key.number,
        title: "Add widgets",
        html_url: "https://github.com/acme/widgets/pull/7",
        state: "open",
        base: { ref: STACKED_REF, sha: "base1" },
        head: { ref: "feature", sha: "head1" },
      });
    };
    setGhRunner(runner);
    expect(readMeta(key, root).baseRef).toBeUndefined();

    await checkStaleness(key, root, { force: true });
    expect(readMeta(key, root)).toMatchObject({ baseRef: STACKED_REF, basePr: BASE_PR });
    expect(terminalContext(key, root)).toContain(STACKED_PR);

    const before = calls.length;
    await checkStaleness(key, root, { force: true });
    const extra = calls.slice(before).filter((c) => c[0] === "pr" || c[1] === "repos/acme/widgets");
    expect(extra).toHaveLength(0);
  });
});
