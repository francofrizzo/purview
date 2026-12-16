import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keyToString } from "@reviewer/core";
import type { AgentEvent, AgentRunRequest } from "../src/agent/types.js";

// Each run's script: what the fake agent's `completed` event says.
const outcomes: Array<{ ok: boolean; error?: string; stalled?: boolean }> = [];
const requests: AgentRunRequest[] = [];

vi.mock("../src/agent/registry.js", async (original) => {
  const real = await original<typeof import("../src/agent/registry.js")>();
  const base = real.getHarness();
  const fake = {
    ...base,
    run(request: AgentRunRequest) {
      requests.push(request);
      const outcome = outcomes.shift() ?? { ok: false, error: "no outcome scripted" };
      return {
        cancel() {},
        events: (async function* (): AsyncGenerator<AgentEvent> {
          yield { type: "completed", ...outcome };
        })(),
      };
    },
  };
  return { ...real, getHarness: () => fake };
});

const { createApp } = await import("../src/app.js");
const { analysisIdle, readJob } = await import("../src/analysis.js");
const { buildFixture, key } = await import("./fixtures.js");

let root: string;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "purview-stall-"));
  buildFixture(root);
  app = createApp({ stateDir: root, webDist: path.join(root, "__no-web-dist__"), analysisTimeoutMs: 10 * 60_000 });
  outcomes.length = 0;
  requests.length = 0;
});
afterEach(async () => {
  await analysisIdle();
  fs.rmSync(root, { recursive: true, force: true });
});

async function analyze() {
  await app.request(`/api/prs/${encodeURIComponent(keyToString(key))}/analysis`, { method: "POST" });
  await analysisIdle();
  return readJob(key, root)!;
}

describe("an analysis whose agent stops answering", () => {
  it("starts once more, and reports the second run's outcome", async () => {
    outcomes.push({ ok: false, error: "Codex stopped answering", stalled: true }, { ok: false, error: "second run's error" });
    const job = await analyze();
    expect(requests).toHaveLength(2);
    expect(job.status).toBe("failed");
    expect(job.error).toBe("second run's error");
    // The retry gets what is left of the time, not a fresh budget.
    expect(requests[1].timeoutMs).toBeLessThanOrEqual(10 * 60_000);
  });

  it("gives up after a second stall", async () => {
    outcomes.push({ ok: false, error: "stall one", stalled: true }, { ok: false, error: "stall two", stalled: true });
    const job = await analyze();
    expect(requests).toHaveLength(2);
    expect(job.error).toBe("stall two");
  });

  it("does not retry a run that failed any other way", async () => {
    outcomes.push({ ok: false, error: "Codex run failed" });
    const job = await analyze();
    expect(requests).toHaveLength(1);
    expect(job.error).toBe("Codex run failed");
  });
});
