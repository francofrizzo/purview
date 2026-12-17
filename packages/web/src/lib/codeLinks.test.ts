import { describe, expect, it } from "vitest";
import type { Finding, PrDetail, ReviewUnit } from "../api/types";
import { citingFindings, codeLinker, commentPlace, findingStops, hunkAtLine, nearestHunk, resolveCodeTarget, resolveDiffPath, lineFlagKind, warningLines, type LineFlag } from "./codeLinks";
import { mockDetail } from "../mocks/fixture";
import { unitDisplayOrder } from "./unitOrder";

describe("commentPlace", () => {
  const diff = {
    files: [
      { path: "src/a.ts", hunks: [{ id: "h1", oldStart: 10, oldLines: 3, newStart: 10, newLines: 5 }] },
      { path: "src/gone.ts", hunks: [{ id: "h2", oldStart: 1, oldLines: 4, newStart: 0, newLines: 0 }] },
    ],
  } as unknown as PrDetail["files"];
  it("takes the first place that is a diff line, on the new side, else the old", () => {
    expect(commentPlace(["src/outside.ts:3", "src/a.ts:40", "a.ts:12-14", "src/a.ts:11"], diff)).toEqual({ file: "src/a.ts", line: 12, side: "RIGHT" });
    expect(commentPlace(["gone.ts:2"], diff)).toEqual({ file: "src/gone.ts", line: 2, side: "LEFT" });
  });
  it("has none for whole files, globs and places outside the diff", () => {
    expect(commentPlace(["src/a.ts", "src/*.ts:11", "src/a.ts:99", "."], diff)).toBeNull();
  });
});

describe("findingStops", () => {
  it("lists the fixture's marked lines in reading order, once each", () => {
    const stops = findingStops(unitDisplayOrder(mockDetail.state.units), mockDetail.files.files, mockDetail.state.architecture!.deviations);
    // The charge unit's bug, then the reconciliation's warning (ledger.ts:17 already a stop), then its deviation.
    expect(stops).toEqual(["src/billing/ledger.ts:17", "src/billing/reconcile.ts:27", "src/billing/reconcile.ts:114"]);
  });
});

const files = [
  { path: "pkg/openairesponses/rollout.go" },
  { path: "pkg/llm/chatbot/chatbot.go" },
  { path: "pkg/llm/chatbotv2/chatbot.go" },
  { path: "evals/whatsapp_intermediary_la_segunda.go" },
];
const ctx = { unitIds: new Set(["bedrock-failover-config-overrides"]), files };

describe("resolveCodeTarget", () => {
  it("reads a unit id exactly", () => {
    expect(resolveCodeTarget("bedrock-failover-config-overrides", ctx)).toEqual({
      kind: "unit",
      unitId: "bedrock-failover-config-overrides",
    });
    expect(resolveCodeTarget("bedrock-failover", ctx)).toBeNull();
  });

  it("reads a path with a line, an approximate line, or a range", () => {
    expect(resolveCodeTarget("pkg/openairesponses/rollout.go:23", ctx)).toEqual({
      kind: "file",
      path: "pkg/openairesponses/rollout.go",
      line: 23,
    });
    expect(resolveCodeTarget("whatsapp_intermediary_la_segunda.go:~551-567", ctx)).toEqual({
      kind: "file",
      path: "evals/whatsapp_intermediary_la_segunda.go",
      line: 551,
    });
    expect(resolveCodeTarget("rollout.go", ctx)).toEqual({
      kind: "file",
      path: "pkg/openairesponses/rollout.go",
    });
  });

  it("links nothing it would have to guess", () => {
    expect(resolveCodeTarget("chatbot.go:10", ctx)).toBeNull(); // two files end with it
    expect(resolveCodeTarget("main.go:1161", ctx)).toBeNull(); // not in the diff
    expect(resolveCodeTarget("sync.Once", ctx)).toBeNull();
    expect(resolveCodeTarget("invalidOnce", ctx)).toBeNull();
  });
});

describe("resolveDiffPath", () => {
  it("prefers the exact path, else a unique suffix at a path boundary", () => {
    expect(resolveDiffPath("llm/chatbot/chatbot.go", files)).toBe("pkg/llm/chatbot/chatbot.go");
    expect(resolveDiffPath("otbot.go", files)).toBeNull();
  });
});

describe("hunkAtLine", () => {
  const hunks = [
    { id: "a", newStart: 10, newLines: 5 },
    { id: "b", newStart: 40, newLines: 0 },
  ];
  it("finds the hunk covering a new-side line", () => {
    expect(hunkAtLine(hunks, 12)).toBe("a");
    expect(hunkAtLine(hunks, 15)).toBeNull();
    expect(hunkAtLine(hunks, 40)).toBe("b");
  });
});

describe("nearestHunk", () => {
  const hunks = [
    { id: "a", newStart: 10, newLines: 5 },
    { id: "b", newStart: 40, newLines: 3 },
  ];
  it("picks the hunk whose range ends closest to a line outside every hunk", () => {
    expect(nearestHunk(hunks, 2)).toBe("a");
    expect(nearestHunk(hunks, 20)).toBe("a");
    expect(nearestHunk(hunks, 30)).toBe("b");
    expect(nearestHunk(hunks, 90)).toBe("b");
    expect(nearestHunk([], 5)).toBeNull();
  });
});

describe("warningLines", () => {
  const files = [{ path: "src/billing/ledger.ts" }, { path: "src/api/pay.ts" }];
  const texts = (flags: LineFlag[] | undefined) => flags?.map((f) => f.text);

  it("maps each diff line a warning cites to the warning, and leaves out places outside the diff", () => {
    const finding: Finding = { severity: "warning", text: "w", evidence: ["src/payments/refund.ts:64", "ledger.ts:17"] };
    const out = warningLines([{ id: "u1", title: "One", findings: [finding] }], files);
    expect([...out.keys()]).toEqual(["src/billing/ledger.ts:17"]);
    expect(out.get("src/billing/ledger.ts:17")).toEqual([
      { text: "w", ref: { kind: "finding", id: "u1#0" }, unit: { id: "u1", title: "One" }, finding },
    ]);
  });

  it("with finding kinds on, marks only the warning's site: its first place in the PR's files", () => {
    const finding: Finding = { severity: "warning", text: "w", evidence: ["src/payments/refund.ts:64", "ledger.ts:17", "src/api/pay.ts:9"] };
    const units = [{ id: "u1", title: "One", findings: [finding] }];
    expect([...warningLines(units, files, [], true).keys()]).toEqual(["src/billing/ledger.ts:17"]);
    expect([...warningLines(units, files).keys()]).toEqual(["src/billing/ledger.ts:17", "src/api/pay.ts:9"]);
  });

  it("gathers two warnings on one line, ignores notes and places without a line, and points each at its place in its unit", () => {
    const out = warningLines(
      [
        { id: "u1", title: "One", findings: [{ severity: "warning", text: "a", evidence: ["src/api/pay.ts:9"] }] },
        {
          id: "u2",
          title: "Two",
          findings: [
            { severity: "note", text: "n", evidence: ["src/api/pay.ts:12"] },
            { severity: "warning", text: "b", evidence: ["src/api/pay.ts:9", "src/api/pay.ts"] },
          ],
        },
      ],
      files,
    );
    expect([...out.keys()]).toEqual(["src/api/pay.ts:9"]);
    expect(texts(out.get("src/api/pay.ts:9"))).toEqual(["a", "b"]);
    expect(out.get("src/api/pay.ts:9")?.map((f) => f.ref.id)).toEqual(["u1#0", "u2#1"]);
  });

  it("carries each warning's kind, marks a deviation's line, and gives a line one kind only when its flags share it", () => {
    const out = warningLines(
      [{ id: "u1", title: "One", findings: [{ severity: "warning", kind: "bug", text: "a", evidence: ["src/api/pay.ts:9"] }] }],
      files,
      [{ what: "d", rule: { source: "docs/a.md", quote: "q" }, code: { unit: "u", file: "ledger.ts", line: 17, excerpt: "x" } } as never],
    );
    expect(out.get("src/api/pay.ts:9")?.[0].kind).toBe("bug");
    expect(out.get("src/billing/ledger.ts:17")?.[0]).toMatchObject({ text: "d", kind: "deviation", ref: { kind: "deviation", id: "0" } });
    expect(lineFlagKind([{ kind: "bug" }, { kind: "bug" }])).toBe("bug");
    expect(lineFlagKind([{ kind: "bug" }, {}])).toBeUndefined();
  });
});

describe("citingFindings", () => {
  const hunk = (id: string, file: string, newStart: number, newLines: number) => ({ id, file, newStart, newLines, oldStart: newStart, oldLines: newLines });
  const detail = {
    files: { files: [{ path: "src/engine.go", hunks: [hunk("h1", "src/engine.go", 400, 50), hunk("h2", "src/engine.go", 600, 10)] }] },
  } as never as Pick<PrDetail, "files">;
  const unit = (id: string, hunks: string[], findings: ReviewUnit["findings"] = []) =>
    ({ id, title: id, hunks: hunks.map((h) => ({ id: h })), findings }) as never as ReviewUnit;

  it("lists another unit's warnings that cite a line inside this unit's hunks, not its own nor notes", () => {
    const engine = unit("engine", ["h1"], [{ severity: "warning", text: "own", evidence: ["src/engine.go:410"] }]);
    const cli = unit("cli", ["h2"], [
      { severity: "note", text: "n", evidence: ["src/engine.go:434"] },
      { severity: "warning", text: "w", evidence: ["cmd/main.go:3", "src/engine.go:434-438"] },
      { severity: "warning", text: "elsewhere", evidence: ["src/engine.go:605"] },
    ]);
    const out = citingFindings({ ...detail, state: { units: [engine, cli] } }, engine);
    expect(out.map((c) => [c.unit.id, c.index, c.finding.text])).toEqual([["cli", 1, "w"]]);
    expect(citingFindings({ ...detail, state: { units: [engine, cli] } }, cli).map((c) => c.finding.text)).toEqual([]);
  });
});

describe("hunk ids", () => {
  const detail = {
    state: { units: [] },
    files: { files: [{ path: "cmd/main.go", hunks: [{ id: "33f3566ed5be27f2", newStart: 18 }, { id: "33f3566ed5be27f2#2", newStart: 40 }] }] },
  } as unknown as PrDetail;

  it("reads a current hunk's id as its file and line, and opens it there", () => {
    const opened: [string, number?][] = [];
    const link = codeLinker(detail, { onOpenFile: (p, l) => opened.push([p, l]) })!;
    expect(link("33f3566ed5be27f2")).toMatchObject({ code: "main.go:18", title: "Hunk at cmd/main.go, line 18" });
    expect(link("33f3566ed5be27f2#2")).toMatchObject({ code: "main.go:40" });
    link("33f3566ed5be27f2")!.onOpen();
    expect(opened).toEqual([["cmd/main.go", 18]]);
    expect(link("0000000000000000")).toBeNull();
  });
});
