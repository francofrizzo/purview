import { processDeps, type CliDeps } from "./context.js";
import { runPurviewCli } from "./program.js";

/**
 * `reviewer-state` for one more release: each old command runs as its
 * `purview` command (same arguments and flags) after one line on stderr
 * saying so. Its stdout is what the old command printed — the reads come
 * from the server's `?format=text`, rendered as the old CLI did.
 */

interface Mapping {
  /** the purview words that replace the old command */
  to: string[];
  /** flags appended so the old behavior holds (an init never started an analysis) */
  extra?: string[];
}

export const LEGACY_COMMANDS: Record<string, Mapping> = {
  list: { to: ["pr", "list"], extra: ["--all"] },
  init: { to: ["pr", "add"], extra: ["--no-analyze"] },
  report: { to: ["pr", "show"] },
  refresh: { to: ["pr", "refresh"], extra: ["--no-analyze"] },
  "discard-revision": { to: ["pr", "discard-revision"] },
  "remove-repo": { to: ["repo", "rm"] },
  tag: { to: ["pr", "tag"] },
  threads: { to: ["thread", "list"] },
  ci: { to: ["pr", "ci"] },
  triage: { to: ["code", "triage"] },
  show: { to: ["code", "show"] },
  changes: { to: ["code", "changes"] },
  "base-file": { to: ["code", "file"], extra: ["--base"] },
  history: { to: ["code", "history"] },
  description: { to: ["pr", "description"] },
  "set-analysis": { to: ["analysis", "write"] },
  "set-shape": { to: ["analysis", "shape"] },
  "set-unit": { to: ["unit", "set"] },
  "set-units": { to: ["unit", "set"] },
  "set-revision-summary": { to: ["analysis", "revision-summary"] },
  units: { to: ["unit", "list"] },
  view: { to: ["view"] },
  sync: { to: ["pr", "sync"] },
  comment: { to: ["comment"] },
};

const COMMENT_SUBCOMMANDS = new Set(["list", "add", "edit", "delete"]);

export interface Translation {
  /** the purview arguments to run */
  args: string[];
  /** `reviewer-state <cmd> is now \`purview …\``, for stderr */
  notice: string;
}

/** The purview invocation for an old one; undefined when it is not an old command. */
export function translateLegacy(args: string[]): Translation | undefined {
  const [cmd, ...rest] = args;
  const mapping = cmd === undefined ? undefined : LEGACY_COMMANDS[cmd];
  if (!mapping) return undefined;
  let oldName = cmd;
  let to = mapping.to;
  if (cmd === "comment" && rest[0] !== undefined && COMMENT_SUBCOMMANDS.has(rest[0])) {
    oldName = `comment ${rest[0]}`;
    to = ["comment", rest[0]];
    rest.shift();
  }
  return {
    args: [...to, ...rest, ...(mapping.extra ?? [])],
    notice: `reviewer-state ${oldName} is now \`purview ${[...to, ...(mapping.extra ?? [])].join(" ")}\``,
  };
}

export const LEGACY_HELP = `Usage: reviewer-state <command> [args]

reviewer-state is now \`purview\`, and goes through the running Purview server.
These names still work for this release; each prints its new name on stderr:

${Object.entries(LEGACY_COMMANDS)
  .map(([from, m]) => `  ${from.padEnd(22)} purview ${[...m.to, ...(m.extra ?? [])].join(" ")}`)
  .join("\n")}

\`purview help\` lists every command.
`;

export async function runReviewerState(args: string[], deps: CliDeps = processDeps()): Promise<number> {
  if (args.length === 0 || ["--help", "-h", "help"].includes(args[0])) {
    deps.stdout(LEGACY_HELP);
    return 0;
  }
  if (args[0] === "--version" || args[0] === "-V") {
    deps.stdout("0.1.0\n");
    return 0;
  }
  const t = translateLegacy(args);
  if (!t) {
    deps.stderr(`error: unknown command '${args[0]}' (reviewer-state --help lists the old names; \`purview help\` the new ones)\n`);
    return 1;
  }
  deps.stderr(t.notice + "\n");
  return runPurviewCli(t.args, deps, { legacy: true });
}
