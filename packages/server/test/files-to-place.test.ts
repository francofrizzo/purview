import os from "node:os";
import { describe, expect, it } from "vitest";
import { fold, type ReviewerEvent } from "@reviewer/core";
import { hunksToClassifyNote } from "../src/analysis.js";

/** A refresh run is told which files with no hunks are in no unit, and where they go. */

const ts = "2026-01-01T00:00:00.000Z";
const key = { host: "github.com", owner: "acme", repo: "widgets", number: 7 };

function stateWith(units: { id: string; hunks: string[]; files?: string[] }[]) {
  return fold([
    {
      ts,
      type: "revision-added",
      revision: 1,
      baseSha: "b",
      headSha: "h",
      mergeBase: "m",
      baseOnly: false,
      files: [
        { path: "a.ts", hunkIds: ["h1"] },
        { path: "vc_report.go", hunkIds: [] },
      ],
    },
    {
      ts,
      type: "analysis-set",
      revision: 1,
      summary: "s",
      units: units.map((u, i) => ({ title: u.id, summary: "", kind: "refactor", attention: "skip", attentionWhy: "", riskFlags: [], order: i, ...u, hunks: u.hunks.map((id) => ({ id })) })),
      unassigned: [],
    },
  ] as ReviewerEvent[]);
}

describe("hunksToClassifyNote", () => {
  it("lists a file with no hunks in no unit, even when every hunk is placed", () => {
    const note = hunksToClassifyNote(key, os.tmpdir(), stateWith([{ id: "u", hunks: ["h1"] }]), "reviewer-state");
    expect(note).toContain("HUNKS TO CLASSIFY: none");
    expect(note).toContain("FILES TO PLACE (1 with no hunks, in no unit)");
    expect(note).toContain("  vc_report.go");
  });

  it("says nothing of files once a unit holds them", () => {
    const note = hunksToClassifyNote(key, os.tmpdir(), stateWith([{ id: "u", hunks: ["h1"], files: ["vc_report.go"] }]), "reviewer-state");
    expect(note).not.toContain("FILES TO PLACE");
  });
});
