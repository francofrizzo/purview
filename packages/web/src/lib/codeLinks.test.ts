import { describe, expect, it } from "vitest";
import type { PrDetail } from "../api/types";
import { codeLinker, evidenceParts, hunkAtLine, nearestHunk, resolveCodeTarget, resolveDiffPath, lineFlagKind, warningLines } from "./codeLinks";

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

describe("evidenceParts", () => {
  const join = (parts: { text: string }[]) => parts.map((p) => p.text).join("");
  const refs = (evidence: string) => evidenceParts(evidence).filter((p) => p.ref).map((p) => p.text);

  it("cuts a comma list into its places, keeping the separators as text", () => {
    const e = "src/payments/refund.ts:64, src/payments/ledger.ts:31";
    expect(refs(e)).toEqual(["src/payments/refund.ts:64", "src/payments/ledger.ts:31"]);
    expect(join(evidenceParts(e))).toBe(e);
  });

  it("leaves a trailing period and surrounding prose as text", () => {
    const e = "callers in api/pay.ts:88 (and jobs/retry.ts:~41-50).";
    expect(refs(e)).toEqual(["callers", "in", "api/pay.ts:88", "and", "jobs/retry.ts:~41-50"]);
    expect(join(evidenceParts(e))).toBe(e);
  });
});

describe("warningLines", () => {
  const files = [{ path: "src/billing/ledger.ts" }, { path: "src/api/pay.ts" }];

  it("maps each diff line a warning cites to its text, and leaves out places outside the diff", () => {
    const out = warningLines(
      [{ findings: [{ severity: "warning", text: "w", evidence: "src/payments/refund.ts:64, ledger.ts:17" }] }],
      files,
    );
    expect([...out]).toEqual([["src/billing/ledger.ts:17", [{ text: "w" }]]]);
  });

  it("gathers two warnings on one line, and ignores notes and places without a line", () => {
    const out = warningLines(
      [
        { findings: [{ severity: "warning", text: "a", evidence: "src/api/pay.ts:9" }] },
        {
          findings: [
            { severity: "warning", text: "b", evidence: "src/api/pay.ts:9, src/api/pay.ts" },
            { severity: "note", text: "n", evidence: "src/api/pay.ts:12" },
          ],
        },
      ],
      files,
    );
    expect([...out]).toEqual([["src/api/pay.ts:9", [{ text: "a" }, { text: "b" }]]]);
  });

  it("carries each warning's kind, marks a deviation's line, and gives a line one kind only when its flags share it", () => {
    const out = warningLines(
      [{ findings: [{ severity: "warning", kind: "bug", text: "a", evidence: "src/api/pay.ts:9" }] }],
      files,
      [{ what: "d", rule: { source: "docs/a.md", quote: "q" }, code: { unit: "u", file: "ledger.ts", line: 17, excerpt: "x" } } as never],
    );
    expect(out.get("src/api/pay.ts:9")).toEqual([{ text: "a", kind: "bug" }]);
    expect(out.get("src/billing/ledger.ts:17")).toEqual([{ text: "d", kind: "deviation" }]);
    expect(lineFlagKind([{ text: "a", kind: "bug" }, { text: "b", kind: "bug" }])).toBe("bug");
    expect(lineFlagKind([{ text: "a", kind: "bug" }, { text: "b" }])).toBeUndefined();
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
