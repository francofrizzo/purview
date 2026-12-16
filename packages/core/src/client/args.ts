import { keyToString, parseKey, parseRepoKey, repoKeyToString } from "../paths.js";

/**
 * A PR as the reader would type it: a pull request URL, `owner/repo#123`,
 * `host/owner/repo#123`, or Purview's own key (`host/owner/repo/123`,
 * `owner/repo/123`). Answers the canonical key string the API takes.
 */
export function resolvePrArg(raw: string): string {
  const input = raw.trim();
  const hash = /^(?:([^/\s#]+)\/)?([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(input);
  if (hash) {
    const [, host, owner, repo, n] = hash;
    return keyToString({ host: host ?? "github.com", owner, repo, number: Number(n) });
  }
  let key;
  try {
    key = parseKey(input);
  } catch {
    throw new Error(`"${raw}" is not a PR: pass its URL, owner/repo#123, or a Purview key (host/owner/repo/123)`);
  }
  if (!Number.isInteger(key.number) || key.number < 1) {
    throw new Error(`"${raw}" is not a PR: pass its URL, owner/repo#123, or a Purview key (host/owner/repo/123)`);
  }
  return keyToString(key);
}

/** `/api/prs/<encoded key>` plus `rest`. */
export function prPath(raw: string, rest = ""): string {
  return `/api/prs/${encodeURIComponent(resolvePrArg(raw))}${rest}`;
}

/** A repo as `owner/repo`, `host/owner/repo`, or its GitHub URL. */
export function resolveRepoArg(raw: string): string {
  const input = raw.trim();
  const url = /^https?:\/\/([^/]+)\/([^/]+)\/([^/#?]+)/.exec(input);
  if (url) return repoKeyToString({ host: url[1], owner: url[2], repo: url[3].replace(/\.git$/, "") });
  return repoKeyToString(parseRepoKey(input));
}

export function repoPath(raw: string, rest = ""): string {
  return `/api/repos/${encodeURIComponent(resolveRepoArg(raw))}${rest}`;
}

/** A positive whole number from a flag or argument, or a clear error naming it. */
export function intArg(value: string, name: string, min = 1): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`Invalid ${name} "${value}"`);
  return n;
}

/** A `config set` value: JSON when it parses (true, 3, null, ["a"], {"x":1}), else the string itself. */
export function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** `{a: {b: value}}` from `a.b` — how `config set` addresses a nested field. */
export function nestedPatch(field: string, value: unknown): Record<string, unknown> {
  const parts = field.split(".").filter(Boolean);
  if (parts.length === 0) throw new Error("Name a field, e.g. `updateCheck` or `experiments.architecture`");
  let out: unknown = value;
  for (const p of [...parts].reverse()) out = { [p]: out };
  return out as Record<string, unknown>;
}

/** Read `a.b` out of an object; undefined when absent. */
export function getField(obj: unknown, field: string): unknown {
  let cur: unknown = obj;
  for (const p of field.split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/**
 * A cutoff from `30d`, `2w`, `3m` (calendar months) or `YYYY-MM-DD` (local
 * midnight): what `pr cleanup --archived-before` takes. `now` for tests.
 */
export function cutoffArg(value: string, now = new Date()): Date {
  const input = value.trim();
  const rel = /^(\d+)\s*([dwm])$/i.exec(input);
  if (rel) {
    const n = Number(rel[1]);
    const d = new Date(now);
    const unit = rel[2].toLowerCase();
    if (unit === "m") d.setMonth(d.getMonth() - n);
    else d.setDate(d.getDate() - n * (unit === "w" ? 7 : 1));
    return d;
  }
  const abs = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (abs) {
    const d = new Date(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3]));
    if (d.getMonth() === Number(abs[2]) - 1 && d.getDate() === Number(abs[3])) return d;
  }
  throw new Error(`Invalid --archived-before "${value}": use 30d, 2w, 3m or YYYY-MM-DD`);
}
