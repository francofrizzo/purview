import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewSystemPrompt } from "../src/agent/review-tools/prompts.js";
import { withExperiments } from "../src/experiment-docs.js";
import { EXPERIMENT_IDS, writeConfig, type ExperimentId } from "../src/config.js";
import { buildFixture, key } from "./fixtures.js";

describe("withExperiments", () => {
  const doc = [
    "Intro.",
    "<!-- experiment:alpha -->",
    "### Alpha",
    "Alpha body.",
    "<!-- /experiment:alpha -->",
    "",
    "Outro.",
    "",
  ].join("\n");

  it("drops a block whose experiment is off, markers included", () => {
    expect(withExperiments(doc, () => false)).toBe("Intro.\n\nOutro.\n");
  });

  it("keeps a block whose experiment is on, without its markers", () => {
    expect(withExperiments(doc, (id) => id === "alpha")).toBe("Intro.\n### Alpha\nAlpha body.\n\nOutro.\n");
  });
});

describe("the analysis prompt with every experiment off", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-experiment-docs-"));
    buildFixture(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const incremental of [false, true]) {
    it(`never mentions an experiment (${incremental ? "refresh" : "first analysis"})`, () => {
      const off = reviewSystemPrompt(key, root, { task: "analysis", incremental });
      // Graduated: behavior changes and unit diagrams are asked for with every experiment off.
      expect(off).toContain("### Behavior changes");
      expect(off).toContain("### Unit diagrams");
      expect(off).not.toContain("<!-- experiment:");
      // An experiment that is on never leaks its markers; with none, nothing to check.
      for (const id of EXPERIMENT_IDS as readonly string[]) {
        writeConfig({ experiments: { [id as ExperimentId]: true } }, root);
        const on = reviewSystemPrompt(key, root, { task: "analysis", incremental });
        writeConfig({ experiments: {} }, root);
        expect(on).not.toContain("<!-- experiment:");
      }
    });
  }
});
