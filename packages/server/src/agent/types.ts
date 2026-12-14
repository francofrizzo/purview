import type { PrKey } from "@reviewer/core";

/**
 * The agent harness contract: what Purview asks of whatever runs its
 * analysis, chat and re-anchoring turns.
 *
 * A harness is more than a model: it owns process execution, tools,
 * permissions, sessions, auth and its own event protocol. Purview describes
 * *what* a run is for (a semantic task with access constraints) and the
 * harness translates that into its own flags and rules. Nothing outside a
 * harness adapter builds CLI arguments, parses native events, locates native
 * transcripts or writes native permission rules.
 */

export type HarnessId = "claude-code" | (string & {});

/* ------------------------------------------------------------- manifest */

export interface HarnessManifest {
  id: HarnessId;
  /** the product, e.g. "Claude Code" */
  name: string;
  /** what the agent is called in copy, e.g. "Claude" */
  agentName: string;
  /** the models a selection may name; ids are what `AgentRunRequest.model` takes */
  models: { id: string; label: string }[];
  /** the effort levels a selection may name ("none": set no effort at all) */
  efforts: string[];
  /**
   * What an unset model or effort resolves to. Always explicit: a run must
   * never fall through to whatever the harness itself defaults to.
   */
  defaults: { model: string; effort: string };
  capabilities: {
    /** a session can be continued by a later run (see `canResume`) */
    resume: boolean;
    /** `createHandoff` exists */
    handoff: boolean;
  };
  /**
   * How prompts refer to the harness's tools. Purview's instructions name
   * them ("the Write tool", "one Bash call"); the words have to be the ones
   * this harness's model actually sees.
   */
  toolNames: {
    shell: string;
    read: string;
    write: string;
    edit: string;
  };
  /**
   * The most output (in characters) the shell tool shows the model inline.
   * The CLI writes anything bigger to a scratch file and prints its path, so
   * the model reads it in one step instead of discovering a truncation.
   */
  inlineOutputLimit: number;
  /** Experimental adapters consume typed review operations, not CLI commands. */
  reviewTools?: boolean;
}

/** Injectable, synchronous process runner for probes. Never throws. */
export type Exec = (cmd: string, args: string[]) => ExecResult;

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface HarnessStatus {
  available: boolean;
  version?: string;
  /** one line for a status display, e.g. the version line or "not found" */
  detail?: string;
  /** where to get the harness when it is unavailable */
  setupHint?: string;
}

/* ---------------------------------------------------------------- tasks */

/**
 * Every `reviewer-state` subcommand. A task lists the ones it may run; a
 * harness denies the rest, so a subcommand added here is denied by default.
 */
export const REVIEWER_COMMANDS = [
  "init",
  "refresh",
  "discard-revision",
  "remove-repo",
  "report",
  "threads",
  "ci",
  "triage",
  "show",
  "changes",
  "base-file",
  "history",
  "description",
  "set-analysis",
  "set-unit",
  "set-units",
  "set-revision-summary",
  "set-shape",
  "units",
  "view",
  "sync",
  "list",
  "comment",
] as const;
export type ReviewerCommand = (typeof REVIEWER_COMMANDS)[number];

/**
 * Automatic analysis: reads PR state, the skill docs and (optionally) a
 * checkout; writes only inside `scratchDir`; changes state only through
 * `reviewerCommands`. No network.
 */
export interface AnalysisTask {
  kind: "analysis";
  scratchDir: string;
  reviewerCommands: readonly ReviewerCommand[];
}

/**
 * A review-chat turn: reads PR state and code; mutates only draft comments,
 * through `reviewerCommands`. The server enforces draft-only on top (the
 * actor marker in `environment`), whatever the harness allows. No network.
 */
export interface ChatTask {
  kind: "chat";
  reviewerCommands: readonly ReviewerCommand[];
}

/** A one-shot, tool-free answer that the caller validates itself. */
export interface ReanchorTask {
  kind: "reanchor";
}

export type AgentTask = AnalysisTask | ChatTask | ReanchorTask;

/* ------------------------------------------------------------------ runs */

export interface AgentSession {
  harness: HarnessId;
  /** opaque to Purview */
  id: string;
  /** the working directory the session was started in */
  cwd: string;
  /**
   * Whatever else the harness needs to decide `canResume` — opaque to
   * Purview, which only stores it with the session and hands it back.
   */
  fingerprint?: string;
}

export interface AgentRunRequest {
  task: AgentTask;
  /** Explicit run authority, supplied by the owner; never inferred from cwd or model input. */
  review?: {
    root: string;
    key: PrKey;
    revision: number;
    checkout?: string;
    serverUrl?: string;
    analysisMode?: "initial" | "incremental";
  };
  /** the stable behavioral contract (appended to the harness's own system prompt) */
  instructions?: string;
  /** the run-specific input; never placed in argv */
  prompt: string;
  cwd: string;
  /** readable roots beyond `cwd` */
  readRoots?: string[];
  /** always explicit: a run must never inherit the harness's own default model */
  model: string;
  /** a harness-specific effort level; "none" means do not set one */
  effort?: string;
  /**
   * "new": start a session a later run can resume (reported as a `session`
   * event before any output). A session: continue it — only one for which
   * `canResume` said yes. Omitted: the run is one-off.
   */
  session?: "new" | AgentSession;
  timeoutMs?: number;
  /** added to the child's environment (non-secret markers only) */
  environment?: Record<string, string>;
}

export interface AgentAction {
  kind: "command" | "read" | "write" | "search" | "tool";
  /** the harness's own tool name, for display */
  name: string;
  /** the full command or path the action targets, untruncated */
  target: string;
  /** `target` shortened for display */
  summary: string;
}

/**
 * What an action is called where the reader sees it: the chat's tool lines,
 * the analysis progress line and the metrics row. Harness tool names stay
 * on the action (`name`) for everything that keys on them.
 */
const ACTION_LABELS: Record<string, string> = {
  Bash: "Run",
  Read: "Read",
  Write: "Write",
  Edit: "Edit",
  MultiEdit: "Edit",
  NotebookEdit: "Edit",
  Glob: "Find files",
  Grep: "Search",
  LS: "List",
  WebFetch: "Fetch",
  WebSearch: "Web search",
  Task: "Subagent",
  TodoWrite: "Plan",
  checkout: "Checkout",
};

/**
 * The same tools as the reader watches them happen: "Reading the diff",
 * "Searching code". A noun names a tool in the stats; a gerund says what the
 * agent is doing right now, in the chat and the analysis progress.
 */
const ACTION_GERUNDS: Record<string, string> = {
  Bash: "Running a command",
  Read: "Reading",
  Write: "Writing",
  Edit: "Editing",
  MultiEdit: "Editing",
  NotebookEdit: "Editing",
  Glob: "Finding files",
  Grep: "Searching",
  LS: "Listing",
  WebFetch: "Fetching",
  WebSearch: "Searching the web",
  Task: "Delegating",
  TodoWrite: "Planning",
  checkout: "Checking out",
  review_context: "Reading the PR",
  review_description: "Reading the description",
  review_changes: "Reading what changed",
  review_diff: "Reading the diff",
  review_units: "Reading the units",
  read_code: "Reading code",
  read_base_file: "Reading the base",
  search_code: "Searching code",
  list_paths: "Listing paths",
  file_history: "Reading file history",
  revision_diff: "Comparing revisions",
  list_comments: "Reading comments",
  create_draft: "Drafting a comment",
  edit_draft: "Editing a draft",
  delete_draft: "Deleting a draft",
  list_threads: "Reading review threads",
  ci_status: "Checking cached CI",
  blame: "Reading line authors",
  mark_viewed: "Marking viewed",
  set_analysis: "Saving the analysis",
  patch_units: "Patching units",
  set_revision_summary: "Summarizing the revision",
  set_shape: "Updating the summary, concepts and file notes",
};

/** `mcp__purview__review_units` -> `review_units`; a bare name stays as is. */
function bareToolName(name: string): string {
  return name.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, "").replace(/^purview_/, "");
}

export function actionGerund(name: string): string {
  const bare = bareToolName(name);
  if (ACTION_GERUNDS[bare]) return ACTION_GERUNDS[bare];
  if (ACTION_GERUNDS[name]) return ACTION_GERUNDS[name];
  return `Calling ${actionLabel(name)}`;
}

export function actionLabel(name: string): string {
  if (ACTION_LABELS[name]) return ACTION_LABELS[name];
  // mcp__purview__review_units -> review_units; snake_case -> "Review units"
  const bare = bareToolName(name);
  if (/^[a-z0-9]+(_[a-z0-9]+)*$/.test(bare)) {
    const words = bare.split("_").join(" ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return name;
}

export interface AgentUsage {
  inputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  outputTokens?: number;
  turns?: number;
  durationMs?: number;
  apiDurationMs?: number;
  costUsd?: number;
}

/** Ephemeral tool telemetry; never contains arguments, results or source text. */
export interface AgentOperationResult {
  name: string;
  ok: boolean;
  code?: string;
  durationMs: number;
}

export type AgentEvent =
  /** the session this run belongs to, plus what the harness reported about itself */
  | { type: "session"; session: AgentSession; resolvedModel?: string; harnessVersion?: string }
  /** incremental text (chat only) */
  | { type: "output-delta"; text: string }
  /** a complete block of text */
  | { type: "output"; text: string }
  | { type: "action"; action: AgentAction }
  | { type: "operation-result"; operation: AgentOperationResult }
  | { type: "usage"; usage: AgentUsage }
  /** terminal; always emitted exactly once, even when the run never started */
  | { type: "completed"; ok: boolean; error?: string; session?: AgentSession };

export interface AgentRun {
  events: AsyncIterable<AgentEvent>;
  /** stop now; the stream still ends with `completed` */
  cancel(): void;
}

/* --------------------------------------------------------------- handoff */

export interface HandoffContext {
  /** The writable coding workspace, never the review session's cwd. */
  cwd: string;
  /** a file holding review context and the visible conversation */
  contextPath: string;
  /** readable roots the context file points at */
  readRoots: string[];
}

export interface AgentHandoff {
  /** a shell one-liner the reader pastes into a terminal */
  command: string;
}

/* --------------------------------------------------------------- harness */

export interface AgentHarness {
  readonly manifest: HarnessManifest;
  probe(exec: Exec): HarnessStatus;
  run(request: AgentRunRequest): AgentRun;
  /**
   * Whether `session` can be continued by a run in `cwd` with `instructions`.
   * No means: start a new session (and replay whatever context matters).
   */
  canResume(session: AgentSession, next: { cwd: string; instructions?: string }): boolean;
  createHandoff?(context: HandoffContext): AgentHandoff;
  /**
   * Brings `manifest.models` (and its efforts and defaults) from the harness
   * itself, for one whose models depend on its install or account. Never
   * throws; the manifest keeps its own list when this fails.
   */
  refreshModels?(): Promise<void>;
}
