import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setSharedClaudeSpawner } from "../src/agent/claude-shared/index.js";
import type { ChildProcessLike } from "../src/agent/process-runner.js";

const CHILD = fileURLToPath(new URL("./fake-claude-child.mjs", import.meta.url));

export interface FakeClaudeOptions {
  /** raw stream-json objects the child prints */
  lines?: Record<string, unknown>[];
  exitCode?: number;
  /** run forever until SIGTERM (cancel / timeout tests) */
  hang?: boolean;
  stderr?: string;
  /**
   * A run that may save a whole analysis saves one (a unit covering every
   * hunk) right after its init line, as a full analysis must. Default on.
   */
  autoAnalysis?: boolean;
}

export interface FakeClaude {
  /** one entry per spawn, in order */
  runs: { argv: string[]; cwd: string; prompt: string; env?: Record<string, string | undefined> }[];
  install(): void;
  restore(): void;
  /** prompt of the nth run, readable even while that run is still going */
  promptOf(index: number): string;
  /** SIGTERM every child spawned so far — for `hang: true` runs a test leaves running */
  killAll(): void;
  dir: string;
}

/**
 * The stream-json a well-behaved run emits: init, some work, a result. The
 * fake fills in the init line's tools and MCP servers, and every line's
 * session id, from what the run was given. A tool named after one of the
 * run's review tools (`review_diff`, or `mcp__purview__review_diff`) is
 * really called.
 */
export function scriptedRun(opts: {
  sessionId?: string;
  text?: string;
  tools?: { name: string; input: Record<string, unknown> }[];
  isError?: boolean;
  /** stream-json `result` line fields — timing/cost/usage for metrics tests */
  result?: {
    numTurns?: number;
    durationMs?: number;
    durationApiMs?: number;
    costUsd?: number;
    usage?: {
      inputTokens?: number;
      cacheCreationInputTokens?: number;
      cacheReadInputTokens?: number;
      outputTokens?: number;
    };
  };
} = {}): Record<string, unknown>[] {
  const sessionId = opts.sessionId ?? "11111111-2222-3333-4444-555555555555";
  const lines: Record<string, unknown>[] = [
    { type: "system", subtype: "init", session_id: sessionId },
  ];
  for (const tool of opts.tools ?? []) {
    lines.push({
      type: "assistant",
      session_id: sessionId,
      message: { content: [{ type: "tool_use", name: tool.name, input: tool.input }] },
    });
  }
  if (opts.text !== undefined) {
    lines.push({
      type: "assistant",
      session_id: sessionId,
      message: { content: [{ type: "text", text: opts.text }] },
    });
  }
  const r = opts.result;
  lines.push({
    type: "result",
    subtype: opts.isError ? "error_during_execution" : "success",
    is_error: !!opts.isError,
    session_id: sessionId,
    ...(r?.numTurns !== undefined ? { num_turns: r.numTurns } : {}),
    ...(r?.durationMs !== undefined ? { duration_ms: r.durationMs } : {}),
    ...(r?.durationApiMs !== undefined ? { duration_api_ms: r.durationApiMs } : {}),
    ...(r?.costUsd !== undefined ? { total_cost_usd: r.costUsd } : {}),
    ...(r?.usage
      ? {
          usage: {
            input_tokens: r.usage.inputTokens,
            cache_creation_input_tokens: r.usage.cacheCreationInputTokens,
            cache_read_input_tokens: r.usage.cacheReadInputTokens,
            output_tokens: r.usage.outputTokens,
          },
        }
      : {}),
  });
  return lines;
}

/**
 * Replaces the `claude` spawn of the Claude Code harness with a real child
 * process running fake-claude-child.mjs: the process, pipes, line framing,
 * signals and the review tools' MCP server are all genuine, only the model
 * is not.
 */
export function fakeClaude(opts: FakeClaudeOptions = {}): FakeClaude {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
  const argvFile = path.join(dir, "argv.jsonl");
  // What the harness asks for before it spawns anything: the CLI's version.
  const binary = path.join(dir, "claude");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '2.1.305 (Claude Code)\\n'\n", { mode: 0o700 });
  const runs: FakeClaude["runs"] = [];
  const children: ReturnType<typeof spawn>[] = [];
  let previousHarness: string | undefined;
  let previousBinary: string | undefined;

  const after = (args: string[], flag: string) => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args[at + 1];
  };

  const install = () => {
    // Every run goes to the harness the fake stands in for, whatever the
    // settings name.
    previousHarness = process.env.PURVIEW_HARNESS;
    previousBinary = process.env.PURVIEW_CLAUDE_BIN;
    process.env.PURVIEW_HARNESS = "claude-shared";
    process.env.PURVIEW_CLAUDE_BIN = binary;
    setSharedClaudeSpawner((_command, argv, spawnOpts) => {
      const promptFile = path.join(dir, `prompt-${runs.length}.txt`);
      const index = runs.length;
      runs.push({ argv, cwd: spawnOpts.cwd, prompt: "", env: spawnOpts.env });
      const allowed = argv.slice(argv.indexOf("--allowedTools") + 1).filter((a) => a.startsWith("mcp__purview__"));
      const mcpConfig = after(argv, "--mcp-config");
      const mcp = mcpConfig ? (JSON.parse(mcpConfig) as { mcpServers: { purview?: { url: string } } }).mcpServers.purview?.url : undefined;
      const child = spawn(process.execPath, [CHILD], {
        cwd: spawnOpts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          FAKE_CLAUDE_LINES: JSON.stringify(opts.lines ?? scriptedRun()),
          FAKE_CLAUDE_EXIT: String(opts.exitCode ?? 0),
          FAKE_CLAUDE_PROMPT_FILE: promptFile,
          FAKE_CLAUDE_ARGV_FILE: argvFile,
          FAKE_CLAUDE_SESSION: after(argv, "--resume") ?? after(argv, "--session-id") ?? "",
          FAKE_CLAUDE_TOOLS: JSON.stringify(argv.includes("--allowedTools") ? allowed : []),
          FAKE_CLAUDE_MCP: mcp ?? "",
          ...(opts.autoAnalysis === false ? {} : { FAKE_CLAUDE_AUTO_ANALYSIS: "1" }),
          ...(opts.hang ? { FAKE_CLAUDE_HANG: "1" } : {}),
          ...(opts.stderr ? { FAKE_CLAUDE_STDERR: opts.stderr } : {}),
        },
      });
      child.on("exit", () => {
        if (fs.existsSync(promptFile)) runs[index].prompt = fs.readFileSync(promptFile, "utf8");
      });
      children.push(child);
      return child as unknown as ChildProcessLike;
    });
  };

  return {
    runs,
    install,
    promptOf: (index: number) => {
      const file = path.join(dir, `prompt-${index}.txt`);
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    },
    killAll: () => {
      for (const child of children) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      }
    },
    restore: () => {
      setSharedClaudeSpawner(null);
      if (previousHarness === undefined) delete process.env.PURVIEW_HARNESS;
      else process.env.PURVIEW_HARNESS = previousHarness;
      if (previousBinary === undefined) delete process.env.PURVIEW_CLAUDE_BIN;
      else process.env.PURVIEW_CLAUDE_BIN = previousBinary;
      fs.rmSync(dir, { recursive: true, force: true });
    },
    dir,
  };
}
