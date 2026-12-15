import { describe, expect, it } from "vitest";
import type { AgentsInfo } from "../api/types";
import { analysisStatsRows, archivedSkipText, isToolProgress, splitToolProgress } from "./Analysis";

describe("analysisStatsRows", () => {
  it("lists known stats and orders tool calls by count", () => {
    expect(
      analysisStatsRows({
        durationMs: 204_000,
        turns: 20,
        costUsd: 1.144,
        usage: { output: 16_900 },
        toolCalls: { Read: 3, Bash: 9, Write: 1 },
        bash: { cli: 0, state: 0, grep: 0, sed: 0, other: 0 },
        reads: { filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 },
      }),
    ).toEqual([
      ["Duration", "3 min 24 s"],
      ["Turns", "20"],
      ["Cost at API prices", "$1.14"],
      ["Output tokens", "16.9k"],
      ["Tool calls", "Bash 9\nRead 3\nWrite 1"],
    ]);
  });

  it("names the run kind and model, never session ids or prompt hashes", () => {
    const rows = analysisStatsRows({
      turns: 3,
      toolCalls: {},
      bash: { cli: 0, state: 0, grep: 0, sed: 0, other: 0 },
      reads: { filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 },
      run: {
        kind: "refresh",
        model: "opus",
        resolvedModel: "claude-opus-4-6",
        effort: "high",
        sessionId: "11111111-2222-3333-4444-555555555555",
        promptVersion: "abcdef012345",
      },
    });
    expect(rows).toEqual([
      ["Model", "claude-opus-4-6 · high"],
      ["Run", "refresh"],
      ["Turns", "3"],
    ]);
  });

  it("names the agent and model as Settings does, and a short run in seconds", () => {
    const agents = {
      default: "claude-shared",
      harnesses: [{ id: "claude-shared", name: "Claude Code", agentName: "Claude", models: [{ id: "sonnet", label: "Sonnet 5.5" }], efforts: [], defaults: { model: "sonnet", effort: "medium" }, capabilities: { resume: true, handoff: true } }],
    } as AgentsInfo;
    const rows = analysisStatsRows(
      {
        durationMs: 24_400,
        toolCalls: {},
        bash: { cli: 0, state: 0, grep: 0, sed: 0, other: 0 },
        reads: { filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 },
        run: { kind: "initial", harness: "claude-shared", model: "sonnet", resolvedModel: "claude-sonnet-5-5", effort: "medium" },
      },
      agents,
    );
    expect(rows).toEqual([
      ["Agent", "Claude Code"],
      ["Model", "Sonnet 5.5 · medium"],
      ["Run", "initial"],
      ["Duration", "24 s"],
    ]);
  });

  it("leaves out what the run did not record", () => {
    expect(
      analysisStatsRows({
        toolCalls: {},
        bash: { cli: 0, state: 0, grep: 0, sed: 0, other: 0 },
        reads: { filesJson: 0, diffPatch: 0, skill: 0, checkout: 0, other: 0 },
      }),
    ).toEqual([]);
  });
});

describe("archivedSkipText", () => {
  it("names the revision and counts the unplaced hunks", () => {
    expect(archivedSkipText(2, 16)).toEqual({
      title: "This PR is archived, so revision 2 wasn't analyzed.",
      detail: "16 hunks aren't in any unit yet.",
    });
    expect(archivedSkipText(3, 1).detail).toBe("1 hunk isn't in any unit yet.");
  });

  it("names the repo when the archive comes from it", () => {
    expect(archivedSkipText(2, 3, "repo").title).toBe(
      "This PR's repo is archived, so revision 2 wasn't analyzed.",
    );
  });

  it("still explains itself when every hunk is placed (reworked units only)", () => {
    expect(archivedSkipText(4, 0).detail).toBe(
      "Some unit descriptions may not reflect its latest changes.",
    );
  });
});


describe("isToolProgress", () => {
  it("tells a running tool call from a phase", () => {
    expect(isToolProgress("Bash grep -rn foo internal/")).toBe(true);
    expect(isToolProgress("Read /tmp/x.txt")).toBe(true);
    expect(isToolProgress("fetching the PR head")).toBe(false);
    expect(isToolProgress("starting")).toBe(false);
    expect(isToolProgress("cancelling")).toBe(false);
  });
});

describe("splitToolProgress", () => {
  it("separates what the agent is doing from what it is doing it to, and keeps a one-line text whole", () => {
    expect(splitToolProgress("Reading the diff\nsrc/a.ts:12")).toEqual({ doing: "Reading the diff", target: "src/a.ts:12" });
    expect(splitToolProgress("Saving the analysis\n")).toEqual({ doing: "Saving the analysis" });
    expect(splitToolProgress("Bash grep -rn foo")).toEqual({ doing: "Bash grep -rn foo" });
  });
});
