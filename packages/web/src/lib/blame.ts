import type { BlameCommit, BlameResponse } from "../api/types";

/**
 * Line history on hover: which side and line a hovered diff row stands for,
 * and how its blame reads. A removed line is blamed at the merge base, every
 * other row (added, context, expanded context) at the head.
 */
export function blameTarget(
  type: string | undefined,
  oldLine: number | undefined,
  newLine: number | undefined,
): { side: "new" | "old"; line: number } | null {
  if (type === "del") return oldLine ? { side: "old", line: oldLine } : null;
  if (type === "add" || type === "context") return newLine ? { side: "new", line: newLine } : null;
  return null;
}

/** The commit line `line` (1-based) is blamed on, if the answer names one. */
export function commitForLine(res: BlameResponse | undefined, line: number): BlameCommit | null {
  if (!res?.available) return null;
  const i = res.lines[line - 1];
  return i === null || i === undefined ? null : (res.commits[i] ?? null);
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/** "3 days ago", "2 years ago": the words an editor's blame uses. */
export function relativeAge(time: number, now: number = Date.now() / 1000): string {
  const age = Math.max(0, now - time);
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;
  if (age < MINUTE) return "just now";
  if (age < HOUR) return say(Math.floor(age / MINUTE), "minute");
  if (age < DAY) return say(Math.floor(age / HOUR), "hour");
  if (age < 2 * 7 * DAY) return say(Math.floor(age / DAY), "day");
  if (age < 2 * MONTH) return say(Math.floor(age / (7 * DAY)), "week");
  if (age < YEAR) return say(Math.floor(age / MONTH), "month");
  return say(Math.floor(age / YEAR), "year");
}

/**
 * The PR a base commit came in with, read from its subject: GitHub's squash
 * ("Title (#123)") and merge ("Merge pull request #123 from …") forms. A
 * guess from the text; null when the subject names none.
 */
export function prNumberFromSubject(summary: string): number | null {
  const m = /\(#(\d+)\)\s*$/.exec(summary) ?? /^Merge pull request #(\d+)\b/.exec(summary);
  return m ? Number(m[1]) : null;
}

/** What the annotation at the end of a line says. */
export function annotationText(commit: BlameCommit, now?: number): string {
  if (commit.inPr) return `this PR · ${commit.summary}`;
  return `${commit.author}, ${relativeAge(commit.time, now)} · ${commit.summary}`;
}

export interface BlameLinks {
  commit: string;
  /** the PR the commit belongs to: this one's commit page, or the one its subject names */
  pr?: { url: string; label: string };
}

/** Links on the hosting site, for the PR at `host/owner/repo#number`. */
export function blameLinks(
  repo: { host: string; owner: string; repo: string; number: number },
  commit: BlameCommit,
): BlameLinks {
  const base = `https://${repo.host}/${repo.owner}/${repo.repo}`;
  if (commit.inPr) {
    return {
      commit: `${base}/commit/${commit.sha}`,
      pr: { url: `${base}/pull/${repo.number}/commits/${commit.sha}`, label: `#${repo.number} (this PR)` },
    };
  }
  const n = prNumberFromSubject(commit.summary);
  return {
    commit: `${base}/commit/${commit.sha}`,
    ...(n ? { pr: { url: `${base}/pull/${n}`, label: `#${n}` } } : {}),
  };
}

/** The annotation for a file blame cannot answer; null when it says nothing. */
export function unavailableText(res: BlameResponse | undefined): string | null {
  if (!res || res.available) return null;
  if (res.reason === "no_local_repo") return "no local repo";
  if (res.reason === "commit_missing") return "commit not in your local repo";
  return null;
}
