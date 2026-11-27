import { log } from "./log.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  AgentSelectionSchema,
  ChatAgentSelectionSchema,
  configPath,
  AGENT_SETTINGS_VERSION,
  migrateAgentFields,
  migrateHarnessDefault,
  stateRoot,
} from "@reviewer/core";

/**
 * `~/.purview/config.json` — the one piece of global (not per-PR) state.
 *
 * It is written by the first-run onboarding (see onboarding.ts) and read at
 * boot. Everything in it has a safe default, so a missing or corrupt file is
 * never fatal: the server behaves exactly as it did before the file existed.
 */

/**
 * Origins that are allowed to *send* state-changing requests even though they
 * are not the server's own origin. This exists for one case only: the Vite dev
 * server proxies `/api` to us, and http-proxy forwards the browser's original
 * `Origin` header (`changeOrigin` rewrites Host, not Origin), so a dev-mode
 * request arrives with the Vite origin on it.
 *
 * 5179 is this repo's configured Vite port; 5173 is Vite's own default, kept so
 * a stock `vite` invocation also works.
 */
export const DEFAULT_DEV_ORIGINS = ["http://localhost:5179", "http://localhost:5173"];

export const EditorSelectionSchema = z.object({
  id: z.string().min(1), command: z.string().optional(), name: z.string().optional(),
}).strict().refine(e => e.id !== "custom" || !!e.command?.includes("{path}"), "Custom command must include {path}");
/**
 * A language name as the analysis prompt reads it ("Spanish", "Rioplatense
 * Spanish", "Português"): letters, spaces and a little punctuation, one line.
 * It is spliced into the prompt, so nothing that could pass for an instruction.
 */
export const DEFAULT_ANALYSIS_LANGUAGE = "English";
export const AnalysisLanguageSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^\p{L}[\p{L}\p{M} '’(),-]*$/u, "a language name: letters, spaces, ( ) , ' -");

/**
 * Experiments: features still being tried, each off until the reader turns
 * it on in Settings. One flag gates both what the analysis is asked to write
 * and what the app shows, so an experiment that is off costs nothing.
 */
export const EXPERIMENT_IDS = ["architecture", "findingKinds"] as const;
export type ExperimentId = (typeof EXPERIMENT_IDS)[number];
export const ExperimentsSchema = z
  .object(Object.fromEntries(EXPERIMENT_IDS.map((id) => [id, z.boolean().default(false)])) as Record<ExperimentId, z.ZodDefault<z.ZodBoolean>>)
  .default({})
  .catch(() => Object.fromEntries(EXPERIMENT_IDS.map((id) => [id, false])) as Record<ExperimentId, boolean>);
export type Experiments = Record<ExperimentId, boolean>;

/** Whether an experiment is on in this state directory's config. */
export function experimentOn(id: ExperimentId, root?: string): boolean {
  return readConfig(root).experiments[id] === true;
}

export const ConfigSchema = z.object({
  /** Consent for the automatic Claude analysis run on init/refresh. */
  autoAnalyze: z.boolean().default(true),
  /** ISO timestamp of the onboarding run that produced this file. */
  onboardedAt: z.string().optional(),
  /**
   * Extra origins accepted by the Origin check. This relaxes *who may send*
   * requests; it does not add any CORS response header, so it never lets a
   * foreign page read a response.
   */
  devOrigins: z.array(z.string()).default(DEFAULT_DEV_ORIGINS),
  /**
   * Machine-wide agent defaults for the two kinds of run. `null` means
   * "inherit", which at this (outermost) layer means the default harness with
   * its manifest's default model and effort — never the harness's own
   * default, which is exactly what these settings exist to stop us from
   * picking up. See repo-config.ts for the layering.
   */
  analysisAgent: AgentSelectionSchema.nullable().default(null),
  chatAgent: ChatAgentSelectionSchema.nullable().default(null),
  /**
   * The language the analysis writes its prose in (titles, summaries, labels,
   * notes); null = the PR description's. A rubric layer that names one still
   * wins (rubric.ts `languageRule`). It picks a PR's language at its first
   * analysis, or one from scratch: a refresh keeps writing in whatever the
   * PR's analysis already reads in (analysis.ts `languageNote`). A hand-edited
   * value that does not parse falls back to the default instead of voiding
   * the whole file.
   */
  analysisLanguage: AnalysisLanguageSchema.nullable().default(DEFAULT_ANALYSIS_LANGUAGE).catch(DEFAULT_ANALYSIS_LANGUAGE),
  /**
   * How many analysis runs may execute at once. Each run is its own agent
   * process, so this multiplies the *rate* of spend, never the total; 2 keeps
   * a big PR from making every later one wait out its whole wall time.
   * `PURVIEW_ANALYSIS_CONCURRENCY` overrides without editing the file.
   */
  analysisConcurrency: z.number().int().min(1).max(4).default(2),
  /** features being tried, all off by default (see EXPERIMENT_IDS) */
  experiments: ExperimentsSchema,
  /**
   * Give every analysis run and chat turn Purview's own detached worktree of
   * the PR's exact head commit, under `~/.purview/checkouts/` (see
   * pr-checkout.ts), instead of whatever the reader's configured checkout
   * happens to be on. `false` restores the old behavior: the configured path,
   * or the sibling worktree holding the PR's branch.
   */
  managedCheckouts: z.boolean().default(true),
  /**
   * The secret for LAN access (`--lan`; see main.ts). *Whether* the server
   * listens on the network is a per-run decision and is deliberately not
   * stored — only the token is, because a device that scanned the QR code has
   * to keep working across restarts.
   *
   * It is the *whole* authentication for a LAN client: loopback is exempt (see
   * security.ts), so anything arriving over the network must present it. Minted
   * the first time `--lan` is used, and replaced only when the user asks.
   */
  lan: z.object({ token: z.string().nullable().default(null) }).default({}),
  /**
   * GitHub logins treated as AI reviewers in review threads, on top of what
   * GitHub itself marks as a bot (a Bot actor or a `[bot]` login) — for AI
   * reviewers that post through ordinary user accounts. Compared
   * case-insensitively, `[bot]` suffix ignored (see github-threads.ts).
   */
  aiReviewers: z.array(z.string()).default([]),
  /**
   * GitHub logins whose PRs the list files under "Your PRs" alongside the
   * viewer's own — an agent that opens PRs from a bot account (`acme-agent[bot]`)
   * on your behalf, say. Compared like `aiReviewers`: case-insensitively,
   * `[bot]` suffix ignored. Review threads and verdicts still take only the
   * viewer login as "mine".
   */
  extraAuthors: z.array(z.string()).default([]),
  editor: EditorSelectionSchema.nullable().default(null),
  editorConfirmed: z.boolean().default(false),
  /**
   * The global switch for new comments: part of the GitHub review, or notes
   * for a coding agent (see comments.ts). Read by the web, the CLI and the
   * chat alike, so a comment written anywhere lands where the reader is
   * currently writing for.
   */
  /** The newest changelog version the reader has been shown; null = never. */
  lastSeenVersion: z.string().nullable().default(null),
  /**
   * Ask origin once a day for a newer release tag and say so in the app (see
   * updates.ts). The only thing it reveals to GitHub is that a checkout exists.
   */
  updateCheck: z.boolean().default(true),
  /**
   * Whether your own PRs that name an Amp thread send their notes for agents
   * to it (see amp.ts) until you switch a PR on or off by itself.
   */
  ampByDefault: z.boolean().default(false),
  /**
   * Hand coding agents your GitHub review drafts too, labelled as such, along
   * with your notes for agents (pickup and Amp). Off: agents get notes only.
   */
  agentGithubDrafts: z.boolean().default(false),
  /** See `migrateHarnessDefault` in core. */
  agentsVersion: z.number().int().default(AGENT_SETTINGS_VERSION),
});

export type ReviewerConfig = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG: ReviewerConfig = ConfigSchema.parse({});

export function configExists(root = stateRoot()): boolean {
  return fs.existsSync(configPath(root));
}

/**
 * Reads config.json, falling back to defaults for anything missing. A file that
 * is absent, unreadable or invalid yields the defaults rather than an error —
 * the server must always be able to boot.
 */
export function readConfig(root = stateRoot()): ReviewerConfig {
  const file = configPath(root);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  // Files from before agent selections carry `analysisModel` & co., and
  // files from before the harness default changed name the old one.
  const parsed = ConfigSchema.safeParse(migrateHarnessDefault(migrateAgentFields(raw)));
  if (!parsed.success) {
    log.warn("config", "invalid config ignored", { path: file, reason: parsed.error.issues[0]?.message });
    return { ...DEFAULT_CONFIG };
  }
  return parsed.data;
}

/** Merges `patch` over what is on disk (or the defaults) and writes it back. */
export function writeConfig(patch: Partial<ReviewerConfig>, root = stateRoot()): ReviewerConfig {
  const file = configPath(root);
  const next = ConfigSchema.parse({ ...(configExists(root) ? readConfig(root) : {}), ...patch });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
  // Once the file carries the LAN token it is a credential, so it must not be
  // world-readable. `mode` on writeFileSync only applies when the file is
  // created, hence the explicit chmod — and only ever downwards: a file that
  // never held a token keeps whatever permissions the user gave it.
  if (next.lan.token !== null) fs.chmodSync(file, 0o600);
  return next;
}

/**
 * Whether this run serves the LAN. A per-run decision on purpose: it changes
 * what the server binds to, so it belongs to the command that started it and
 * never to a file that could switch it on behind the user's back.
 * `PURVIEW_LAN=1` is the same switch for a non-interactive start.
 */
export function lanEnabled(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return argv.includes("--lan") || env.PURVIEW_LAN === "1";
}

/**
 * The LAN token, minted and persisted the first time one is needed. A token
 * already on disk is never replaced here — devices that scanned an older QR
 * code must keep working across restarts; only an explicit regenerate
 * invalidates them.
 */
export function lanToken(root = stateRoot()): string {
  const existing = readConfig(root).lan.token;
  if (existing !== null) return existing;
  const token = generateLanToken();
  writeConfig({ lan: { token } }, root);
  return token;
}

/** 24 bytes of CSPRNG output — url-safe, so it survives a QR code and a query string. */
export function generateLanToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * The env kill switch for automatic analysis. `PURVIEW_AUTO_ANALYZE=0` (or the
 * legacy `REVIEWER_AUTO_ANALYZE=0`) wins over every configuration layer, so a
 * user who wants a guaranteed-no-spend run gets one without editing any file.
 */
export function autoAnalyzeEnvAllows(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PURVIEW_AUTO_ANALYZE !== "0" && env.REVIEWER_AUTO_ANALYZE !== "0";
}

/**
 * Effective auto-analysis setting for the *global* layer alone. The per-repo
 * layering lives in repo-config.ts; this remains the answer for callers that
 * only have the global config in hand.
 */
export function resolveAutoAnalyze(
  config: Pick<ReviewerConfig, "autoAnalyze">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!autoAnalyzeEnvAllows(env)) return false;
  return config.autoAnalyze;
}
