import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fold, readiness } from "../src/reducer.js";
import { remainingWorkFor, setAnalysis, setUnits } from "../src/service.js";
import { appendEvent, writeMeta, writeRevision } from "../src/store.js";
import { computeHunkId } from "../src/hunk-id.js";
import { toRevisionFiles } from "../src/migration.js";
import { filesToPlace, formatRemaining, renderUnits } from "../src/unit-patch.js";
import type { FileDiff, PrKey } from "../src/index.js";
import { ReviewUnitSchema, type ReviewUnitInput, type ReviewerEvent, type ReviewUnit } from "../src/schemas.js";

/**
 * A unit's `files`: the files of the revision with no hunks (a pure rename, a
 * binary) that belong to it. The reducer keeps the list to such files of the
 * current revision, one unit each; they count toward nothing.
 */

const ts = "2026-01-01T00:00:00.000Z";

function unit(over: Partial<ReviewUnitInput> = {}): ReviewUnit {
  return ReviewUnitSchema.parse({
    id: "u1",
    title: "Unit",
    summary: "Summary",
    kind: "refactor",
    attention: "skip",
    attentionWhy: "why",
    riskFlags: [],
    hunks: ["h1"],
    order: 1,
    ...over,
  });
}

const rev = (revision: number, files: { path: string; hunkIds: string[] }[]): ReviewerEvent =>
  ({
    ts,
    type: "revision-added",
    revision,
    baseSha: `b${revision}`,
    headSha: `h${revision}`,
    mergeBase: `m${revision}`,
    baseOnly: false,
    files,
    migration: { previousRevision: revision - 1, revision, entries: files.flatMap((f) => f.hunkIds.map((hunkId) => ({ hunkId, file: f.path, status: "identical", previousHunkId: hunkId }))) },
  }) as ReviewerEvent;

const r1 = [
  { path: "a.ts", hunkIds: ["h1"] },
  { path: "renamed.ts", hunkIds: [] },
  { path: "logo.png", hunkIds: [] },
];

const analysis = (units: ReviewUnit[]): ReviewerEvent => ({ ts, type: "analysis-set", revision: 1, summary: "s", units, unassigned: [] });

describe("unit files through the reducer", () => {
  it("keeps files of the revision with no hunks, and drops a path with hunks, a missing one and a repeat", () => {
    const state = fold([rev(1, r1), analysis([unit({ files: ["renamed.ts", "a.ts", "gone.ts", "renamed.ts"] })])]);
    expect(state.units[0].files).toEqual(["renamed.ts"]);
  });

  it("gives a file claimed by two units to the first by order", () => {
    const state = fold([
      rev(1, r1),
      analysis([unit({ id: "late", order: 2, files: ["renamed.ts"] }), unit({ id: "early", hunks: [], files: ["renamed.ts", "logo.png"] })]),
    ]);
    expect(state.units.find((u) => u.id === "early")?.files).toEqual(["renamed.ts", "logo.png"]);
    expect(state.units.find((u) => u.id === "late")?.files).toBeUndefined();
  });

  it("keeps a unit holding only files live, and counts its files toward nothing", () => {
    const state = fold([rev(1, r1), analysis([unit({ hunks: [], files: ["renamed.ts"] })])]);
    expect(state.units[0].removedAtRevision).toBeUndefined();
    expect(readiness(state).hunks.total).toBe(1);
  });

  it("follows a new revision: a file that still has no hunks stays, one that gained hunks leaves", () => {
    const state = fold([
      rev(1, r1),
      analysis([unit({ files: ["renamed.ts", "logo.png"] })]),
      rev(2, [{ path: "a.ts", hunkIds: ["h1"] }, { path: "renamed.ts", hunkIds: [] }, { path: "logo.png", hunkIds: ["h9"] }]),
    ]);
    expect(state.units[0].files).toEqual(["renamed.ts"]);
  });

  it("makes a unit of files only a husk once its files leave the PR", () => {
    const state = fold([rev(1, r1), analysis([unit({ hunks: [], files: ["renamed.ts"] })]), rev(2, [{ path: "a.ts", hunkIds: ["h1"] }])]);
    expect(state.units[0].files).toBeUndefined();
    expect(state.units[0].removedAtRevision).toBe(2);
  });

  it("lets fileOrder name a file the unit holds without hunks", () => {
    const state = fold([rev(1, r1), analysis([unit({ files: ["renamed.ts"], fileOrder: ["renamed.ts", "a.ts"] })])]);
    expect(state.units[0].fileOrder).toEqual(["renamed.ts", "a.ts"]);
  });

  it("lists the files no unit holds as files to place", () => {
    const state = fold([rev(1, r1), analysis([unit({ files: ["renamed.ts"] })])]);
    expect(filesToPlace(state)).toEqual(["logo.png"]);
  });
});

describe("unit files through the CLI-facing service", () => {
  const key: PrKey = { host: "github.com", owner: "acme", repo: "widgets", number: 46 };
  let tmp: string;
  let a1: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-unit-files-"));
    writeMeta(
      key,
      { host: key.host, owner: key.owner, repo: key.repo, number: key.number, url: "https://github.com/acme/widgets/pull/46", createdAt: ts, archived: false },
      tmp,
    );
    const added = ["a1()"];
    a1 = computeHunkId("src/a.ts", added, []);
    const files: FileDiff[] = [
      {
        path: "src/a.ts",
        status: "modified",
        binary: false,
        hunks: [{ id: a1, file: "src/a.ts", oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, header: "", addedLines: added, removedLines: [], text: "" }],
      },
      { path: "src/new_name.go", oldPath: "src/old_name.go", status: "renamed", binary: false, similarity: 100, hunks: [] },
      { path: "src/other.go", oldPath: "src/vc_other.go", status: "renamed", binary: false, similarity: 100, hunks: [] },
    ];
    writeRevision(key, 1, "diff", files, { baseSha: "b", headSha: "h", mergeBase: "m" }, tmp);
    appendEvent(key, { type: "revision-added", revision: 1, baseSha: "b", headSha: "h", mergeBase: "m", baseOnly: false, files: toRevisionFiles(files) }, tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("takes files in a full analysis, and refuses a path with hunks or one in two units", () => {
    const ok = setAnalysis(key, { summary: "s", units: [unit({ id: "alpha", hunks: [a1], files: ["src/new_name.go"] })] }, {}, tmp);
    expect(ok.state.units[0].files).toEqual(["src/new_name.go"]);

    expect(() => setAnalysis(key, { summary: "s", units: [unit({ id: "alpha", hunks: [a1], files: ["src/a.ts"] })] }, {}, tmp)).toThrow(
      /src\/a\.ts" has hunks/,
    );
    expect(() =>
      setAnalysis(
        key,
        { summary: "s", units: [unit({ id: "alpha", hunks: [a1], files: ["src/other.go"] }), unit({ id: "beta", hunks: [], order: 2, files: ["src/other.go"] })] },
        {},
        tmp,
      ),
    ).toThrow(/in more than one unit/);
  });

  it("reports the files still in no unit, and a patch that places them clears it", () => {
    setAnalysis(key, { summary: "s", units: [unit({ id: "alpha", hunks: [a1] })] }, {}, tmp);
    expect(formatRemaining(remainingWorkFor(key, tmp))).toContain("Files with no hunks in no unit (2");

    const after = setUnits(key, [{ unitId: "alpha", payload: { files: ["src/new_name.go", "src/other.go"] } }], tmp);
    expect(remainingWorkFor(key, tmp).filesToPlace).toEqual([]);
    expect(renderUnits(after.state).text).toContain("files without hunks: src/new_name.go, src/other.go");
  });

  it("refuses a patch that puts a file in a second unit unless the batch takes it out of the first", () => {
    setAnalysis(key, { summary: "s", units: [unit({ id: "alpha", hunks: [a1], files: ["src/other.go"] })] }, {}, tmp);
    expect(() => setUnits(key, [{ unitId: "beta", payload: { ...unit({ id: "beta", hunks: [], order: 2 }), files: ["src/other.go"] } }], tmp)).toThrow(
      /more than one unit/,
    );
    const moved = setUnits(
      key,
      [
        { unitId: "alpha", payload: { files: [] } },
        { unitId: "beta", payload: { ...unit({ id: "beta", hunks: [], order: 2 }), files: ["src/other.go"] } },
      ],
      tmp,
    );
    expect(moved.state.units.find((u) => u.id === "beta")?.files).toEqual(["src/other.go"]);
    expect(moved.state.units.find((u) => u.id === "alpha")?.files).toBeUndefined();
  });
});
