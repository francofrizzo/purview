import { actorHeaders, DEFAULT_SERVER_PORT, serverBaseUrl } from "../comment-client.js";

/**
 * The `purview` CLI's one way to the running server. Every command except
 * starting the server and installing the skill goes through here, so the
 * server stays the only writer of Purview's state and the CLI and the app
 * can never disagree about it.
 */

/** Exit with `message` on stderr, as is (no `error:` prefix: the text is the answer). */
export class CliExit extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

/** The server answered with an error; `message` is its own words plus the status. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** the server's sentence alone, without the status */
    readonly bare: string = message,
  ) {
    super(message);
  }
}

export interface ApiResponse {
  status: number;
  headers: Headers;
  text: string;
  /** the body parsed as JSON, when it is JSON */
  json: unknown;
  contentType: string;
}

export type Query = Record<string, string | number | boolean | undefined | null | string[]>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
}

/** The port the CLI talks to, for the "isn't running" line. */
export function serverPort(env: NodeJS.ProcessEnv): number {
  const base = serverBaseUrl(env);
  try {
    const url = new URL(base);
    return Number(url.port || (url.protocol === "https:" ? 443 : 80));
  } catch {
    return DEFAULT_SERVER_PORT;
  }
}

export function notRunningMessage(env: NodeJS.ProcessEnv): string {
  return `Purview isn't running on port ${serverPort(env)}; start it with \`purview\``;
}

/** `?a=1&b=x,y`, leaving out undefined, null and false. */
export function queryString(query: Query | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === false) continue;
    if (Array.isArray(v)) {
      if (v.length > 0) params.set(k, v.join(","));
      continue;
    }
    params.set(k, v === true ? "1" : String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

function connectionRefused(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: string; cause?: unknown; errors?: unknown[]; message?: string };
  return (
    e.code === "ECONNREFUSED" ||
    e.code === "ECONNRESET" ||
    e.code === "EHOSTUNREACH" ||
    e.code === "ENOTFOUND" ||
    connectionRefused(e.cause) ||
    (e.errors ?? []).some(connectionRefused)
  );
}

export class Api {
  readonly base: string;

  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly fetchImpl: typeof fetch,
  ) {
    this.base = serverBaseUrl(env);
  }

  /** The raw response, before any status check. Throws CliExit when the server is down. */
  async send(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const url = `${this.base}${path}${queryString(opts.query)}`;
    try {
      return await this.fetchImpl(url, {
        method,
        headers: {
          ...actorHeaders(this.env),
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch (err) {
      if (connectionRefused(err)) throw new CliExit(notRunningMessage(this.env));
      throw new Error(`Could not reach Purview at ${this.base}: ${(err as Error).message}`);
    }
  }

  /** One request; a non-2xx answer throws ApiError with the server's own message. */
  async request(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse> {
    const res = await this.send(method, path, opts);
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    let json: unknown;
    if (contentType.includes("json") || /^\s*[[{]/.test(text)) {
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
    }
    // A route this server does not have falls through to the web app's page:
    // a server older than this CLI. Say so rather than print the page.
    if (contentType.startsWith("text/html")) {
      throw new ApiError(
        `The Purview running at ${this.base} has no ${method} ${path}; it is probably older than this CLI. Restart it.`,
        404,
        "unknown_route",
      );
    }
    if (!res.ok) {
      const e = (json ?? {}) as { error?: string; detail?: unknown };
      // A validation error's detail is the schema's issues: name each field.
      const issues = Array.isArray(e.detail)
        ? (e.detail as { path?: unknown[]; message?: string }[])
            .map((i) => `${(i.path ?? []).join(".") || "body"}: ${i.message ?? "invalid"}`)
            .join("; ")
        : undefined;
      const detail = typeof e.detail === "string" ? e.detail : issues ? `${e.error ?? "invalid"}: ${issues}` : undefined;
      const message = detail ?? e.error ?? (text.trim() || `HTTP ${res.status}`);
      throw new ApiError(`${message} (HTTP ${res.status})`, res.status, e.error, message);
    }
    return { status: res.status, headers: res.headers, text, json, contentType };
  }

  async json<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await this.request(method, path, opts);
    return (res.json ?? {}) as T;
  }
}

/**
 * Server-sent events from a streamed response, one `{event, data}` at a time
 * (`data` parsed as JSON when it is JSON).
 */
export async function* readSse(res: Response): AsyncGenerator<{ event: string; data: unknown }> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (block: string) => {
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0) return undefined;
    const raw = data.join("\n");
    try {
      return { event, data: JSON.parse(raw) as unknown };
    } catch {
      return { event, data: raw as unknown };
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    buffer = buffer.replace(/\r\n/g, "\n");
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const ev = parse(block);
      if (ev) yield ev;
    }
    if (done) break;
  }
  const tail = parse(buffer);
  if (tail) yield tail;
}
