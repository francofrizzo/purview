import type { Finding } from "../api/types";

/**
 * A unit's warning as markdown for a coding agent: what the analysis found,
 * the places it read, the change it sits in, and what to do about it.
 */
export function findingForAgent(f: Finding, unitTitle: string, kind?: string): string {
  return [
    "A possible problem a review of this PR found by reading the code. Check it: fix it if it holds, or explain why it does not.",
    `### ${kind ? `${kind}: ` : ""}${f.text}`,
    `Where: ${f.evidence.join(", ")}`,
    `In the change: ${unitTitle}`,
  ].join("\n\n") + "\n";
}

/**
 * Several findings (each its row's agent text) as one task list: a line
 * naming the PR, then each as a numbered task, to work through in order.
 */
export function findingsForAgent(pr: string, tasks: string[]): string {
  const head = `Findings from a review of ${pr}. Work through them in order, one task each: for each, fix it if it holds, or explain why it does not.`;
  return [head, ...tasks.map((t, i) => `## Task ${i + 1}\n\n${t.trim()}`)].join("\n\n") + "\n";
}
