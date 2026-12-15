/**
 * The porcelain parser on its own, free of imports: the agent's blame tool
 * (agent/review-tools) and the blame route both read it, and the route's
 * module pulls in config the tool's side cannot import back.
 */

export interface BlameCommit {
  author: string;
  /** author time, unix seconds */
  time: number;
  summary: string;
}

/**
 * `git blame --porcelain` output: each blamed line as (final line, commit),
 * and each commit's author, time and subject once. A commit's headers come
 * only after its first line's header, so later lines carry just the sha.
 */
export function parseBlamePorcelain(output: string): { commits: Map<string, BlameCommit>; rows: { line: number; sha: string }[] } {
  const commits = new Map<string, BlameCommit>();
  const rows: { line: number; sha: string }[] = [];
  let sha = "";
  let line = 0;
  for (const text of output.split("\n")) {
    const header = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(text);
    if (header) {
      sha = header[1];
      line = Number(header[2]);
      if (!commits.has(sha)) commits.set(sha, { author: "", time: 0, summary: "" });
      continue;
    }
    const commit = commits.get(sha);
    if (!commit) continue;
    if (text.startsWith("author ")) commit.author = text.slice(7);
    else if (text.startsWith("author-time ")) commit.time = Number(text.slice(12));
    else if (text.startsWith("summary ")) commit.summary = text.slice(8);
    else if (text.startsWith("\t")) rows.push({ line, sha });
  }
  return { commits, rows };
}

