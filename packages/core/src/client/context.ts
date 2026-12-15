import fs from "node:fs";
import { Api, type ApiResponse, type Query } from "./api.js";
import { prPath, resolvePrArg } from "./args.js";

/** Everything a command touches outside itself, so tests can stand it in. */
export interface CliDeps {
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** a file's text; `-` reads stdin */
  readFile: (file: string) => string;
  writeFile: (file: string, text: string) => void;
  sleep: (ms: number) => Promise<void>;
}

export function processDeps(): CliDeps {
  return {
    env: process.env,
    fetch: globalThis.fetch,
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    readFile: (file) => fs.readFileSync(file === "-" ? 0 : file, "utf8"),
    writeFile: (file, text) => fs.writeFileSync(file, text, "utf8"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * Header a `?format=text` answer carries when some ids or selectors named
 * nothing (URI-encoded, comma-separated): the command prints its line for
 * them on stderr after the text and exits 1, as `show` and `units` did when
 * they read the state themselves.
 */
export const UNKNOWN_HEADER = "x-purview-unknown";

/** How this CLI was invoked, for the server's text that names it (`?cli=`). */
export function selfCliCommand(env: NodeJS.ProcessEnv): string {
  return env.PURVIEW_CLI_SELF || `${process.execPath} ${process.argv[1]}`;
}

export class Ctx {
  readonly api: Api;
  exitCode = 0;

  constructor(
    readonly deps: CliDeps,
    /** running as reviewer-state: the text names the old commands */
    readonly legacy = false,
  ) {
    this.api = new Api(deps.env, deps.fetch);
  }

  /**
   * `?cli=` for text that names the CLI (triage's `bodies:` line, the hint in
   * changes): the server appends `show <key>`, so purview passes `<self> code`.
   */
  cliParam(): string {
    const self = selfCliCommand(this.deps.env);
    return this.legacy ? self : `${self} code`;
  }

  out(text: string): void {
    this.deps.stdout(text);
  }

  line(text = ""): void {
    this.deps.stdout(text + "\n");
  }

  err(text: string): void {
    this.deps.stderr(text.endsWith("\n") ? text : text + "\n");
  }

  json(value: unknown): void {
    this.line(JSON.stringify(value, null, 2));
  }

  readJson(file: string): unknown {
    const text = this.deps.readFile(file);
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`${file === "-" ? "stdin" : file} is not JSON: ${(err as Error).message}`);
    }
  }

  /**
   * Print a text answer as is; ids it did not know go to stderr through
   * `unknownLine` and the command exits 1.
   */
  printText(res: ApiResponse, unknownLine?: (unknown: string[]) => string): void {
    this.out(res.text);
    const header = res.headers.get(UNKNOWN_HEADER);
    if (header) {
      const unknown = header.split(",").filter(Boolean).map((v) => decodeURIComponent(v));
      this.err(unknownLine ? unknownLine(unknown) : `error: unknown: ${unknown.join(", ")}`);
      this.exitCode = 1;
    }
  }

  /** GET a read the server renders as text (`?format=text`) and print it. */
  async text(path: string, query: Query = {}, unknownLine?: (unknown: string[]) => string): Promise<void> {
    this.printText(await this.api.request("GET", path, { query: { ...query, format: "text" } }), unknownLine);
  }

  /** A write that answers JSON with `text` (what the CLI prints): print that. */
  printWrite(json: Record<string, unknown>, fallback: () => void): void {
    if (typeof json.text === "string") this.out(json.text);
    else fallback();
  }

  /**
   * Print the server's text when it answered with text, else `fallback` of
   * its JSON — for writes whose summary the server may or may not render.
   */
  printTextOr(res: ApiResponse, fallback: (json: Record<string, unknown>) => void): void {
    if (res.contentType.startsWith("text/plain")) this.printText(res);
    else fallback((res.json ?? {}) as Record<string, unknown>);
  }

  /** The PR's current revision, for the commands whose route names one. */
  async currentRevision(pr: string): Promise<number> {
    const key = resolvePrArg(pr);
    const { prs } = await this.api.json<{ prs: { key: string; currentRevision: number }[] }>("GET", "/api/prs");
    const found = prs.find((p) => p.key === key);
    if (!found) throw new Error(`${key} is not tracked in Purview (\`purview pr add <url>\` adds it)`);
    return found.currentRevision;
  }

  prPath(pr: string, rest = ""): string {
    return prPath(pr, rest);
  }
}
