import { claudeSharedHarness } from "./claude-shared/index.js";
import { codexHarness } from "./codex/index.js";
import type { AgentHarness, HarnessId } from "./types.js";

/**
 * The harnesses this server can run. Callers go through here, never to an
 * adapter directly. Claude Code on Purview's own tools (`claude-shared`) is
 * the default. Codex is always offered; its name says it is experimental.
 */
const HARNESSES: AgentHarness[] = [claudeSharedHarness, codexHarness];

/**
 * `PURVIEW_HARNESS=<id>` runs every analysis and chat on that harness, over
 * whatever the settings say, without showing it anywhere: a private switch for
 * trying an adapter. `undefined` when unset or naming nothing.
 */
export function harnessOverride(): HarnessId | undefined {
  const id = process.env.PURVIEW_HARNESS?.trim();
  return id && HARNESSES.some((h) => h.manifest.id === id) ? id : undefined;
}

/** The override as set, even when it names nothing (so the error can say so). */
export function harnessOverrideRaw(): string | undefined {
  const id = process.env.PURVIEW_HARNESS?.trim();
  return id || undefined;
}

function harnesses(): AgentHarness[] {
  return HARNESSES;
}

export const DEFAULT_HARNESS: HarnessId = claudeSharedHarness.manifest.id;

/** Every harness this server can run. */
export function registeredHarnessIds(): HarnessId[] {
  return harnesses().map((harness) => harness.manifest.id);
}

/** What the settings UI offers: every harness. */
export function listedHarnessIds(): HarnessId[] {
  return registeredHarnessIds();
}

/** A registered harness; throws on an unknown id rather than falling back. */
export function getHarness(id: HarnessId = DEFAULT_HARNESS): AgentHarness {
  const harness = findHarness(id);
  if (!harness) throw new Error(`Unknown agent harness "${id}"`);
  return harness;
}

/** A registered harness, or undefined. */
export function findHarness(id: HarnessId): AgentHarness | undefined {
  return harnesses().find(harness => harness.manifest.id === id);
}

export function harnessIds(): HarnessId[] {
  return harnesses().map(harness => harness.manifest.id);
}
