import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setSharedClaudeSpawner } from "../src/agent/claude-shared/index.js";
import { getHarness } from "../src/agent/registry.js";

/**
 * The one test that really spawns `claude`. It exists to catch a CLI whose
 * flags have drifted out from under the runner — every other test fakes the
 * child, so nothing else would notice. Skipped on CI and wherever the CLI is
 * absent or unauthenticated.
 */
function claudeAvailable(): boolean {
  if (process.env.CI) return false;
  if (process.env.REVIEWER_SKIP_CLAUDE_SMOKE) return false;
  try {
    execFileSync("claude", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!claudeAvailable())("real claude CLI", () => {
  it(
    "answers a trivial prompt over stream-json with no tools",
    async () => {
      setSharedClaudeSpawner(null);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-smoke-"));
      // The harness keeps its working directory under the state root.
      vi.stubEnv("PURVIEW_STATE_DIR", cwd);
      const run = getHarness().run({
        task: { kind: "reanchor" },
        prompt: "reply with exactly: pong",
        cwd,
        model: "haiku",
        timeoutMs: 120_000,
      });

      let text = "";
      let ok = false;
      let error: string | undefined;
      for await (const event of run.events) {
        if (event.type === "output") text += event.text;
        if (event.type === "completed") {
          ok = event.ok;
          error = event.error;
        }
      }
      vi.unstubAllEnvs();
      fs.rmSync(cwd, { recursive: true, force: true });

      expect(error).toBeUndefined();
      expect(ok).toBe(true);
      expect(text.toLowerCase()).toContain("pong");
    },
    150_000,
  );
});
