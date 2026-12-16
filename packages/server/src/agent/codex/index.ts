import { log } from "../../log.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { stateRoot } from "@reviewer/core";
import { startReviewTools } from "../review-tools/run.js";
import type { AgentEvent, AgentHarness, AgentRunRequest, AgentSession, AgentUsage, Exec, HarnessManifest } from "../types.js";

/**
 * The oldest native Codex whose app-server configuration keys were verified
 * to behave as this adapter assumes. Newer versions are accepted; the
 * effective configuration is still read back before the first turn, so a key
 * a future version drops or renames fails the run instead of widening it.
 */
const MIN_VERSION = "0.163.0";
/** `codex-cli 0.164.0` -> `0.164.0`; undefined for anything else or older than MIN_VERSION. */
export function acceptedCodexVersion(output: string): string | undefined {
  const m = /^codex-cli (\d+)\.(\d+)\.(\d+)$/.exec(output.trim());
  if (!m) return undefined;
  const have = [Number(m[1]), Number(m[2]), Number(m[3])];
  const min = MIN_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (have[i] > min[i]) return `${m[1]}.${m[2]}.${m[3]}`;
    if (have[i] < min[i]) return undefined;
  }
  return `${m[1]}.${m[2]}.${m[3]}`;
}
const ADDENDUM = "[Purview Codex adaptation]\nKeep each evidence place <=200 characters and text fields <=300 characters. For full analysis cover all relevant hunks. These limits do not change the task's permissions.";
const instructions = (value?: string) => `${value ?? ""}\n\n${ADDENDUM}`;
const fingerprint = (value?: string) => createHash("sha256").update(instructions(value)).digest("hex");
const NATIVE_MAGIC = ["7f454c46", "cffaedfe", "cefaedfe", "feedfacf", "feedface", "cafebabe"];
function header(file: string): Buffer {
  const fd = openSync(file, "r");
  const bytes = Buffer.alloc(4);
  try { readSync(fd, bytes, 0, 4, 0); } finally { closeSync(fd); }
  return bytes;
}
const isNative = (file: string) => { try { return NATIVE_MAGIC.includes(header(file).toString("hex")); } catch { return false; } };
/** The target triple and platform package npm's `@openai/codex` launcher picks for this machine (its Windows targets are not native here). */
function codexTarget(): { triple: string; pkg: string } | undefined {
  const triples: Record<string, string> = {
    "linux:x64": "x86_64-unknown-linux-musl", "linux:arm64": "aarch64-unknown-linux-musl",
    "android:x64": "x86_64-unknown-linux-musl", "android:arm64": "aarch64-unknown-linux-musl",
    "darwin:x64": "x86_64-apple-darwin", "darwin:arm64": "aarch64-apple-darwin",
  };
  const packages: Record<string, string> = {
    "x86_64-unknown-linux-musl": "@openai/codex-linux-x64", "aarch64-unknown-linux-musl": "@openai/codex-linux-arm64",
    "x86_64-apple-darwin": "@openai/codex-darwin-x64", "aarch64-apple-darwin": "@openai/codex-darwin-arm64",
  };
  const triple = triples[`${process.platform}:${process.arch}`];
  return triple ? { triple, pkg: packages[triple] } : undefined;
}
/** `<root>` when `file` is `<root>/bin/<launcher>` of an `@openai/codex` package. */
function codexPackageRoot(file: string): string | undefined {
  if (path.basename(path.dirname(file)) !== "bin") return undefined;
  const root = path.dirname(path.dirname(file));
  try { return JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name === "@openai/codex" ? root : undefined; } catch { return undefined; }
}
/**
 * The native binary behind npm's launcher, where the launcher itself finds
 * it: the platform package resolved from the launcher's directory (each
 * node_modules up the tree, which covers one nested in the package and one
 * hoisted beside it), then the package's own vendor/ directory.
 */
function nativeFromLauncher(launcher: string, pkgRoot: string): { found?: string; looked: string[] } {
  const target = codexTarget();
  if (!target) return { looked: [] };
  const tail = path.join("vendor", target.triple, "bin", "codex");
  const looked: string[] = [];
  for (let dir = path.dirname(launcher); ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") looked.push(path.join(dir, "node_modules", target.pkg, tail));
    if (dir === path.dirname(dir)) break;
  }
  looked.push(path.join(pkgRoot, tail));
  const found = looked.find(file => existsSync(file) && isNative(realpathSync(file)));
  return { found: found && realpathSync(found), looked };
}
/**
 * The one native Codex executable every probe, run and model listing uses:
 * PURVIEW_CODEX_BIN when set, else `codex` on PATH. npm's JS launcher is
 * never run (it does not reliably own the native server group Purview kills
 * on stop); the native binary inside its package is used instead.
 */
function codexBinary(): string {
  const command = process.env.PURVIEW_CODEX_BIN || "codex";
  const found = command.includes(path.sep) ? command : (process.env.PATH ?? "").split(path.delimiter).map(dir => path.join(dir, command)).find(file => existsSync(file));
  if (!found) throw new Error(`Requires native Codex ${MIN_VERSION} or newer; install it or set PURVIEW_CODEX_BIN to its executable path`);
  const file = realpathSync(found);
  if (isNative(file)) return file;
  const pkgRoot = codexPackageRoot(file);
  if (pkgRoot && header(file).toString("latin1").startsWith("#!")) {
    const { found: native, looked } = nativeFromLauncher(file, pkgRoot);
    if (native) return native;
    throw new Error(`Requires native Codex ${MIN_VERSION} executable, not npm's script launcher (${file}); no native binary for ${process.platform} ${process.arch} at ${looked.length ? looked.join(", ") : "any supported location"}. Set PURVIEW_CODEX_BIN to the native binary`);
  }
  throw new Error(`Requires native Codex ${MIN_VERSION} executable, not a script launcher (${file}). Set PURVIEW_CODEX_BIN to the native binary`);
}
const loginHint = "Manually log in with HOME=<private-home> CODEX_HOME=<private-codex-home> codex login, then retry. Purview never logs in automatically or copies ~/.codex.";
export type CodexSpawner = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; detached: true; stdio: ["pipe", "pipe", "pipe"] }) => ChildProcessWithoutNullStreams;
let spawner: CodexSpawner = spawn;
export function setCodexSpawner(next: CodexSpawner | null): void { spawner = next ?? spawn; }

const manifest: HarnessManifest = {
  id: "codex", name: "Codex (experimental)", agentName: "Codex",
  models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }], efforts: ["low", "medium", "high"],
  defaults: { model: "gpt-6.1-sol", effort: "medium" }, capabilities: { resume: true, handoff: false },
};
function probe(exec: Exec) {
  let binary: string | undefined;
  let problem: string | undefined;
  try { binary = codexBinary(); } catch (e) { problem = (e as Error).message; }
  const result = binary ? exec(binary, ["--version"]) : undefined;
  const version = result?.ok ? acceptedCodexVersion(result.stdout) : undefined;
  return { available: !!version, version,
    detail: version ? `Codex ${version} (experimental)` : problem ?? `Requires native Codex ${MIN_VERSION} or newer`,
    setupHint: `Install native Codex ${MIN_VERSION} or newer. ${loginHint}` };
}
function canResume(session: AgentSession, next: { cwd: string; instructions?: string }) {
  return session.harness === "codex" && session.cwd === next.cwd && session.fingerprint === fingerprint(next.instructions);
}
function toml(value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`).join(",")}}`;
  return JSON.stringify(value);
}

/**
 * Everything a Codex process starts from: the native binary, the private
 * HOME and store under `stateRoot`, and a fresh neutral working directory
 * (the caller removes it). Throws on a missing login or ambient config.
 */
function prepare(stateDir: string, check: () => void = () => {}) {
  const binary = codexBinary();
  // Packaged native installs (an npm platform package's vendor/<triple>/
  // included) keep resources beside bin/. A standalone
  // override must not accidentally grant its grandparent (possibly /).
  const install = path.dirname(path.dirname(binary));
  const runtimeRoot = path.basename(path.dirname(binary)) === "bin" && install !== path.parse(install).root && existsSync(path.join(install, "codex-package.json")) ? install : binary;
  check();
  const root = path.join(stateDir, "agents", "codex");
  const home = path.join(root, "home");
  const codexHome = path.resolve(process.env.PURVIEW_CODEX_HOME || path.join(root, "store"));
  for (const dir of [root, home, codexHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Never merge ambient private configuration: unknown future keys can grant tools.
  if (existsSync(path.join(codexHome, "config.toml")) && readFileSync(path.join(codexHome, "config.toml"), "utf8").trim()) throw new Error("Unsafe ambient Codex config; use a separately authenticated empty store");
  if (!existsSync(path.join(codexHome, "auth.json"))) throw new Error(`Codex login required. Private HOME=${home}; CODEX_HOME=${codexHome}. ${loginHint}`);
  // Under the system temp dir, not the state dir: the state dir usually sits
  // in the home folder, where the person's own ~/.codex/config.toml would be
  // a project config above the working directory.
  const neutral = realpathSync(mkdtempSync(path.join(realpathSync(os.tmpdir()), "purview-codex-")));
  try {
    for (let dir = neutral; ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, ".codex", "config.toml"))) throw new Error("Unsafe ambient project Codex config above private working directory");
      if (dir === path.dirname(dir)) break;
    }
  } catch (e) { rmSync(neutral, { recursive: true, force: true }); throw e; }
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: neutral, LANG: "C.UTF-8" };
  for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]) if (process.env[key]) env[key] = process.env[key];
  return { binary, runtimeRoot, neutral, env };
}

/** The configuration every app-server starts with: no shell, no network, only Purview's tools (if any). */
function lockedConfig(o: { model: string; effort: string; neutral: string; runtimeRoot: string; binding?: { url: string; names: string[] } }) {
  return {
    model: o.model, model_reasoning_effort: o.effort, cli_auth_credentials_store: "file",
    approval_policy: "never", web_search: "disabled", notify: [],
    plugins: { _default: { enabled: false } }, orchestrator: { mcp: { enabled: false } },
    features: { shell_tool: false, view_image: false, multi_agent: false, multi_agent_v2: false, apps: false,
      browser_use: false, computer_use: false, goals: false, hooks: false, plugins: false, remote_plugin: false,
      code_mode_only_strict_3p_tools: false, code_mode: { enabled: false, direct_only_tool_namespaces: ["mcp__purview"] } },
    agents: { enabled: false }, tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
    analytics: { enabled: false }, default_permissions: "purview",
    permissions: { purview: { filesystem: { ":minimal": "read", [o.neutral]: "read", [o.runtimeRoot]: "read" }, network: { enabled: false } } },
    mcp_servers: o.binding ? { purview: { url: o.binding.url, required: true, enabled_tools: o.binding.names, default_tools_approval_mode: "approve" } } : {},
  };
}

/**
 * The efforts Purview offers on Codex, in order. A model's others ("ultra"
 * delegates to sub-agents, "persistent" keeps working) reach for what a run
 * turns off, so they stay out.
 */
const OFFERED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** One entry of the app-server's `model/list`, as far as Purview reads it. */
export interface CodexModel {
  model: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
}

/**
 * The manifest's models, efforts and defaults for the models Codex lists:
 * the visible ones, each with the efforts it takes (of those Purview offers),
 * and Codex's own default model. Undefined when nothing usable is left.
 */
export function manifestFromModels(listed: CodexModel[]): Pick<HarnessManifest, "models" | "efforts" | "defaults"> | undefined {
  const shown = listed
    .filter((m) => !m.hidden && typeof m.model === "string" && m.model)
    .map((m) => ({ ...m, efforts: OFFERED_EFFORTS.filter((e) => (m.supportedReasoningEfforts ?? []).some((o) => o.reasoningEffort === e)) }))
    .filter((m) => m.efforts.length);
  if (!shown.length) return undefined;
  const efforts = OFFERED_EFFORTS.filter((e) => shown.some((m) => m.efforts.includes(e)));
  const model = shown.find((m) => m.isDefault) ?? shown[0];
  return {
    models: shown.map((m) => ({ id: m.model, label: m.displayName || m.model, efforts: m.efforts })),
    efforts,
    defaults: { model: model.model, effort: model.efforts.includes("medium") ? "medium" : model.efforts[0] },
  };
}

/** Asks a locked-down app-server, on the private login, for the models it offers. */
async function listModels(stateDir: string, timeoutMs: number): Promise<CodexModel[]> {
  const place = prepare(stateDir);
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = lockedConfig({ model: manifest.defaults.model, effort: manifest.defaults.effort, neutral: place.neutral, runtimeRoot: place.runtimeRoot });
    child = spawner(place.binary, ["app-server", "--listen", "stdio://", ...Object.entries(config).flatMap(([k, v]) => ["-c", `${k}=${toml(v)}`])], { cwd: place.neutral, env: place.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const proc = child;
    closed = new Promise((resolve) => proc.once("close", resolve));
    proc.stderr.resume(); // Never surface native auth/RPC diagnostics.
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    let serial = 0;
    const failAll = (error: Error) => { for (const p of pending.values()) p.reject(error); pending.clear(); };
    proc.on("error", () => failAll(new Error("Codex process failed")));
    proc.on("exit", () => failAll(new Error("Codex process failed")));
    proc.stdin.on("error", () => failAll(new Error("Codex process failed")));
    const send = (value: unknown) => proc.stdin.write(JSON.stringify(value) + "\n");
    createInterface({ input: proc.stdout }).on("line", (line) => {
      try {
        const message = JSON.parse(line);
        if (message.method && message.id !== undefined) { send({ id: message.id, error: { code: -32601, message: "Request denied" } }); return; }
        if (message.method) return;
        const p = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) p?.reject(new Error("Codex RPC failed"));
        else p?.resolve(message.result);
      } catch { failAll(new Error("Invalid Codex protocol")); }
    });
    const call = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
      const id = ++serial; pending.set(id, { resolve, reject }); send({ id, method, params });
    });
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Codex model list timed out")), timeoutMs); });
    return await Promise.race([timeout, (async () => {
      await call("initialize", { clientInfo: { name: "purview", version: "1" }, capabilities: { experimentalApi: true } });
      send({ method: "initialized" });
      const models: CodexModel[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result = await call("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) });
        if (Array.isArray(result?.data)) models.push(...result.data);
        cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
        if (!cursor) break;
      }
      return models;
    })()]);
  } finally {
    clearTimeout(timer);
    if (child?.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ } }
    await closed;
    rmSync(place.neutral, { recursive: true, force: true });
  }
}

/** The list the manifest starts with, and keeps when Codex cannot be asked. */
const FALLBACK = { models: manifest.models, efforts: manifest.efforts, defaults: manifest.defaults };
const KEEP_MS = 60 * 60_000;
const RETRY_MS = 60_000;
let fetched: { at: number; ok: boolean; promise: Promise<void> } | undefined;

/**
 * Brings the manifest's models from Codex itself. One answer is kept for an
 * hour; a failure (no login yet, an old Codex) keeps the fallback list and is
 * retried after a minute. Never throws.
 */
export function refreshCodexModels(stateDir: string = stateRoot(), timeoutMs = 15_000): Promise<void> {
  if (fetched && Date.now() - fetched.at < (fetched.ok ? KEEP_MS : RETRY_MS)) return fetched.promise;
  const entry: { at: number; ok: boolean; promise: Promise<void> } = { at: Date.now(), ok: false, promise: Promise.resolve() };
  entry.promise = listModels(stateDir, timeoutMs).then(
    (listed) => {
      const next = manifestFromModels(listed);
      if (!next) throw new Error("Codex listed no usable models");
      Object.assign(manifest, next);
      entry.ok = true;
      log.info("codex", "models", { models: next.models.map((m) => m.id).join(", ") });
    },
  ).catch((e: unknown) => { log.warn("codex", "model list failed", { reason: e instanceof Error ? e.message : String(e) }); });
  fetched = entry;
  return entry.promise;
}

/** Tests: forget what Codex said and go back to the fallback list. */
export function resetCodexModels(): void {
  fetched = undefined;
  Object.assign(manifest, FALLBACK);
}

const STALL_MS = 6 * 60_000;
const STDERR_KEEP = 4096;

/**
 * Codex's stderr as the server log may hold it: the last lines, with anything
 * shaped like a credential (a bearer token, an API key, a JWT, a long opaque
 * string) masked.
 */
export function stderrTail(text: string): string {
  return text
    .replace(/(bearer\s+)\S+/gi, "$1***")
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, "$1-***")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)?/g, "***")
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, "***")
    .split("\n").slice(-20).join("\n").trim();
}

function run(request: AgentRunRequest) {
  const queue: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let stopped: string | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let rejectWait: ((error: Error) => void) | undefined;
  const emit = (event: AgentEvent) => { queue.push(event); wake?.(); };
  const stop = (reason: string) => {
    stopped ??= reason;
    if (child?.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ } }
    rejectWait?.(new Error(reason));
  };
  const timer = setTimeout(() => stop("Codex timed out"), request.timeoutMs ?? 30 * 60_000);
  // Codex waits on the model with nothing to show for it when a response is
  // dropped: seen as 15 to 30 minutes of silence on a one-line diff, while a
  // turn that is working sends something (a token count, a tool call) every
  // couple of minutes at most. A turn that quiet for this long is stopped,
  // and says so, rather than left to run out the whole timeout.
  const stallMs = request.stallMs ?? STALL_MS;
  let lastHeard = Date.now();
  let inTurn = false;
  let stalled = false;
  const heard = () => { lastHeard = Date.now(); };
  const watchdog = setInterval(() => {
    if (!inTurn || stopped || Date.now() - lastHeard < stallMs) return;
    stalled = true;
    stop(`Codex stopped answering: the model sent nothing for ${Math.max(1, Math.round(stallMs / 60_000))} minutes`);
  }, Math.min(15_000, Math.max(10, Math.floor(stallMs / 4))));
  // The last of what Codex wrote to stderr, for the server log when the run
  // fails (never for the app: it can carry account details; see stderrTail).
  let stderr = "";
  void (async () => {
    let binding: Awaited<ReturnType<typeof startReviewTools>> | undefined;
    let neutral: string | undefined;
    let session: AgentSession | undefined;
    let error: string | undefined;
    let closed: Promise<unknown> | undefined;
    try {
      const check = () => { if (stopped) throw new Error(stopped); };
      const resume = typeof request.session === "object" ? request.session : undefined;
      if (resume && !canResume(resume, request)) throw new Error("Incompatible Codex session");
      if (!["linux", "darwin"].includes(process.platform)) throw new Error("Requires native Codex on Linux or macOS");
      const place = prepare(request.review?.root ?? stateRoot(), check);
      neutral = place.neutral;
      const { binary, runtimeRoot, env } = place;
      if (request.task.kind !== "reanchor") binding = await startReviewTools(request, "codex",
        action => { heard(); emit({ type: "action", action }); }, operation => { heard(); emit({ type: "operation-result", operation }); });
      check();
      const config = lockedConfig({ model: request.model, effort: request.effort ?? "medium", neutral: place.neutral, runtimeRoot, binding });
      child = spawner(binary, ["--version"], { cwd: neutral, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      closed = new Promise(resolve => child!.once("close", resolve));
      let version = "";
      child.stdout.on("data", chunk => { version += String(chunk).slice(0, 256); });
      child.stderr.resume();
      await new Promise<void>((resolve, reject) => {
        rejectWait = reject;
        child!.once("error", () => reject(new Error("Codex version failed")));
        child!.once("close", code => code === 0 ? resolve() : reject(new Error("Codex version failed")));
      });
      if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* exited */ } }
      child = undefined;
      check();
      const acceptedVersion = acceptedCodexVersion(version);
      if (!acceptedVersion) throw new Error(`Requires native Codex ${MIN_VERSION} or newer`);
      log.info("codex", "spawn", { model: request.model, effort: request.effort, cwd: request.cwd });
      child = spawner(binary, ["app-server", "--listen", "stdio://", ...Object.entries(config).flatMap(([k, v]) => ["-c", `${k}=${toml(v)}`])], { cwd: neutral, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      closed = new Promise(resolve => child!.once("close", resolve));
      // Never surfaced to the app (native auth/RPC diagnostics); its tail goes
      // to the server log, masked, when the run fails.
      child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-STDERR_KEEP); });
      const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
      let serial = 0;
      const fail = () => { stop(stopped ?? "Codex process failed"); for (const p of pending.values()) p.reject(new Error("Codex process failed")); pending.clear(); };
      child.on("error", fail);
      child.on("exit", fail);
      const send = (value: unknown) => child!.stdin.write(JSON.stringify(value) + "\n");
      child.stdin.on("error", fail);
      const call = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
        check(); const id = ++serial; pending.set(id, { resolve, reject }); send({ id, method, params });
      });
      let usage: AgentUsage = {};
      let requests = 0;
      let lastTotal: string | undefined;
      let turnStartedAt: number | undefined;
      let finishTurn: ((value: any) => void) | undefined;
      const turnDone = new Promise<any>(resolve => { finishTurn = resolve; });
      rejectWait = error => { for (const p of pending.values()) p.reject(error); pending.clear(); finishTurn?.({ status: "failed" }); };
      createInterface({ input: child.stdout }).on("line", line => {
        heard();
        try {
          const message = JSON.parse(line);
          if (message.method && message.id !== undefined) { send({ id: message.id, error: { code: -32601, message: "Request denied" } }); stop("Codex requested unsupported permissions or interaction"); return; }
          if (!message.method) { const p = pending.get(message.id); pending.delete(message.id); message.error ? p?.reject(new Error("Codex RPC failed")) : p?.resolve(message.result); return; }
          const p = message.params;
          if (message.method === "item/agentMessage/delta" && request.task.kind === "chat") emit({ type: "output-delta", text: p.delta });
          if (message.method === "item/completed" && p.item.type === "agentMessage") emit({ type: "output", text: p.item.text });
          if (message.method === "thread/tokenUsage/updated") {
            // Codex sends one of these after each model request with the
            // thread's running total, so the number of distinct totals is the
            // number of model requests in the turn: Claude's `num_turns`.
            // A repeat of the same total (no new request) is not counted.
            const t = p.tokenUsage.total; const key = JSON.stringify(t);
            if (key !== lastTotal) { requests++; lastTotal = key; }
            usage = { inputTokens: t.inputTokens, outputTokens: t.outputTokens, cacheReadInputTokens: t.cachedInputTokens, turns: requests };
            emit({ type: "usage", usage });
          }
          if (message.method === "turn/completed") {
            // Codex times the turn itself; if it does not say, the span from
            // turn/start to here. Repeats the tokens: each usage event is whole.
            const own = p.turn?.durationMs;
            emit({ type: "usage", usage: { ...usage, durationMs: typeof own === "number" && Number.isFinite(own) ? own : Date.now() - (turnStartedAt ?? Date.now()) } });
            finishTurn?.(p.turn);
          }
        } catch { stop("Invalid Codex protocol"); }
      });
      await call("initialize", { clientInfo: { name: "purview", version: "1" }, capabilities: { experimentalApi: true } });
      send({ method: "initialized" });
      const { config: actual } = await call("config/read", { cwd: neutral, includeLayers: true });
      // Compare owned settings; arrays are exact, not a prefix allowlist.
      const equal = (a: any, b: any): boolean => Array.isArray(b) ? Array.isArray(a) && a.length === b.length && b.every((v, i) => equal(a[i], v))
        : b && typeof b === "object" ? !!a && Object.keys(b).every(k => equal(a[k], b[k])) : a === b;
      // 0.163.0 config/read's typed projection omits these two experimental
      // tool overrides. Keep sending the proven overrides, but don't demand
      // fields that this pinned protocol cannot report.
      const { tools: _tools, ...reportedConfig } = config;
      if (!equal(actual, reportedConfig) || JSON.stringify(Object.keys(actual.mcp_servers ?? {}).sort()) !== JSON.stringify(binding ? ["purview"] : [])) throw new Error("Unsafe effective Codex configuration");
      const filesystem = actual.permissions?.purview?.filesystem;
      const roots = Object.keys(filesystem ?? {}).filter(k => !(k === "glob_scan_max_depth" && filesystem[k] === null));
      if (actual.permissions.purview.extends != null || actual.permissions.purview.workspace_roots != null || JSON.stringify(roots.sort()) !== JSON.stringify(Object.keys(config.permissions.purview.filesystem).sort())) throw new Error("Unsafe effective Codex filesystem permissions");
      const mcp = actual.mcp_servers?.purview;
      if (mcp && ["command", "args", "env", "http_headers", "env_http_headers", "bearer_token_env_var"].some(k => mcp[k] != null)) throw new Error("Unsafe effective Codex MCP configuration");
      const { thread } = await call(resume ? "thread/resume" : "thread/start", { ...(resume ? { threadId: resume.id } : {}), cwd: neutral,
        permissions: "purview", approvalPolicy: "never", baseInstructions: instructions(request.instructions) });
      if (resume && thread.id !== resume.id) throw new Error("Codex resumed a different session");
      session = { harness: "codex", id: thread.id, cwd: request.cwd, fingerprint: fingerprint(request.instructions) };
      emit({ type: "session", session, resolvedModel: thread.model, harnessVersion: acceptedVersion });
      turnStartedAt = Date.now();
      heard(); inTurn = true;
      await call("turn/start", { threadId: thread.id, input: [{ type: "text", text: request.prompt }] });
      const turn = await turnDone;
      inTurn = false;
      if (turn.status !== "completed") throw new Error("Codex turn failed");
      check();
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      error = stopped ?? (/^(Requires native|Incompatible Codex|Codex login required|Unsafe ambient|Unsafe effective|Codex resumed)/.test(message) ? message : "Codex run failed. " + loginHint);
    } finally {
      clearTimeout(timer);
      clearInterval(watchdog);
      inTurn = false;
      // Revoke capability before any terminal event, even when startup failed.
      try { await binding?.close(); } catch { error ??= "Could not close Codex review tools"; }
      stop("Codex stopped");
      await closed;
      try { if (neutral) rmSync(neutral, { recursive: true, force: true }); } catch { error ??= "Could not clean up Codex working directory"; }
      if (error && error !== "cancelled" && stderr.trim()) log.warn("codex", "stderr", { error, tail: stderrTail(stderr) });
      emit({ type: "completed", ok: !error, error, session, ...(stalled ? { stalled: true } : {}) }); done = true; wake?.();
    }
  })();
  return { cancel: () => { if (!done) stop("cancelled"); }, events: (async function* (): AsyncGenerator<AgentEvent> {
    while (!done || queue.length) { if (queue.length) yield queue.shift()!; else await new Promise<void>(resolve => { wake = resolve; }); }
  })() };
}

export const codexHarness: AgentHarness = { manifest, probe, run, canResume, refreshModels: () => refreshCodexModels() };
