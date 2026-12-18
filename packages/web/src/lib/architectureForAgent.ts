import type { ArchitectureDeviation } from "../api/types";

/**
 * An architecture deviation as markdown for a coding agent: the rule quoted,
 * where it is and the code, and what the agent should do about it.
 */

const ASK = "Check it against the code: change the code to follow the rule, or explain why the rule does not apply here.";

/** A fence longer than any backtick run in `text`. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

const quoted = (text: string) =>
  text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

function deviationBody(d: ArchitectureDeviation): string {
  const from = `\`${d.rule.source}\`${d.rule.heading ? ` (${d.rule.heading})` : ""}`;
  return [
    `### ${d.what}`,
    `\`${d.code.file}:${d.code.line}\` may break this rule from ${from}:`,
    quoted(d.rule.quote),
    fenced(d.code.excerpt),
    ...(d.why ? [d.why] : []),
  ].join("\n\n");
}

/** One deviation, for an agent to check and fix. */
export function deviationForAgent(d: ArchitectureDeviation): string {
  return [`A documented architecture rule this PR may break. ${ASK}`, deviationBody(d)].join("\n\n") + "\n";
}
