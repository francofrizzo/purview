import { describe, expect, it } from "vitest";
import type { ArchitectureDeviation } from "../api/types";
import { deviationForAgent } from "./architectureForAgent";

const deviation: ArchitectureDeviation = {
  what: "Reconciler queries the ledger table itself",
  rule: { source: "docs/architecture.md", heading: "Persistence", quote: "Only `ledger.ts` writes `charge_ledger`." },
  code: { unit: "reconcile", file: "src/billing/reconcile.ts", line: 114, excerpt: "const x = \"```\";" },
  why: "Ledger has no paged read.",
};

describe("architecture for an agent", () => {
  it("gives one deviation with the rule quoted, the place, the code and what to do", () => {
    const text = deviationForAgent(deviation);
    expect(text).toContain("may break. Check it against the code");
    expect(text).toContain("### Reconciler queries the ledger table itself");
    expect(text).toContain("`src/billing/reconcile.ts:114` may break this rule from `docs/architecture.md` (Persistence):");
    expect(text).toContain("> Only `ledger.ts` writes `charge_ledger`.");
    // A fence longer than the backticks inside the code.
    expect(text).toContain("````\nconst x = \"```\";\n````");
    expect(text).toContain("Ledger has no paged read.");
  });
});
