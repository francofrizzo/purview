import { describe, expect, it } from "vitest";
import { findingForAgent, findingsForAgent } from "./findingForAgent";

describe("findingsForAgent", () => {
  it("names the PR once, then each finding as a numbered task", () => {
    const text = findingsForAgent("acme/billing#482", ["### One\n\nWhere: a.ts:1\n", "### Two\n"]);
    expect(text).toBe(
      "Findings from a review of acme/billing#482. Work through them in order, one task each: for each, fix it if it holds, or explain why it does not.\n\n" +
        "## Task 1\n\n### One\n\nWhere: a.ts:1\n\n" +
        "## Task 2\n\n### Two\n",
    );
  });
});

describe("findingForAgent", () => {
  it("gives the finding, where it was read, its change and the ask", () => {
    const text = findingForAgent(
      { severity: "warning", text: "`handleRefund` ignores `ErrRateLimited`", evidence: ["internal/billing/refund.go:212"] },
      "Refunds retry on rate limits",
    );
    expect(text).toBe(
      "A possible problem a review of this PR found by reading the code. Check it: fix it if it holds, or explain why it does not.\n\n" +
        "### `handleRefund` ignores `ErrRateLimited`\n\n" +
        "Where: internal/billing/refund.go:212\n\n" +
        "In the change: Refunds retry on rate limits\n",
    );
  });
});
