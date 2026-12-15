import { Command, CommanderError } from "commander";
import { ApiError, CliExit } from "./api.js";

/** cli-output.ts's `plain` CommandError codes (lost on the wire, so named here). */
const PLAIN_ERRORS = new Set(["not_at_base", "invalid_lines", "invalid_limit", "git_failed"]);
import { registerAnalysis } from "./commands-analysis.js";
import { registerCode } from "./commands-code.js";
import { registerMisc } from "./commands-misc.js";
import { registerPr } from "./commands-pr.js";
import { registerReview } from "./commands-review.js";
import { Ctx, processDeps, type CliDeps } from "./context.js";

/**
 * The `purview` commands that go through the running server's HTTP API —
 * everything but starting the server and installing the skill, which the
 * published entry (packages/cli) handles before it gets here.
 */

export const LOCAL_COMMANDS_HELP = `
Also:
  purview                      start Purview (--lan serves your network, --onboard sets it up again)
  purview skill install        install the Purview skill for your coding agents; needs no server
  purview skill prompt         a prompt that installs it in any other agent; needs no server
  purview notes <pr>           pick up the notes for agents on a PR (--wait, --peek, --agent <name>)

Every other command talks to the Purview running on this machine (PURVIEW_PORT, default 4779).
A <pr> is its URL, owner/repo#123, or its Purview key (host/owner/repo/123).`;

/** The API groups, for the entry point that decides what reaches this program. */
export const API_COMMANDS = [
  "pr", "code", "analysis", "unit", "view", "comment", "review", "thread", "chat",
  "repo", "config", "agents", "version", "help",
] as const;

export function buildProgram(ctx: Ctx, name = "purview"): Command {
  const program = new Command();
  program
    .name(name)
    .description("Purview from the terminal: everything the app does, through the running server")
    .usage("<command> [options]")
    .helpCommand("help [command]", "help for a command")
    .exitOverride()
    .configureOutput({
      writeOut: (s) => ctx.out(s),
      writeErr: (s) => ctx.deps.stderr(s),
    })
    .addHelpText("after", LOCAL_COMMANDS_HELP);
  registerPr(program, ctx);
  registerCode(program, ctx);
  registerAnalysis(program, ctx);
  registerReview(program, ctx);
  registerMisc(program, ctx);
  return program;
}

/**
 * Run one invocation (`args` without node and the script) and answer its exit
 * code; output goes through `deps`, never straight to the process.
 */
export async function runPurviewCli(
  args: string[],
  deps: CliDeps = processDeps(),
  opts: { name?: string; legacy?: boolean } = {},
): Promise<number> {
  const name = opts.name ?? "purview";
  const ctx = new Ctx(deps, opts.legacy === true);
  const program = buildProgram(ctx, name);
  if (args.length === 0) {
    program.outputHelp();
    return 0;
  }
  try {
    await program.parseAsync(args, { from: "user" });
    return ctx.exitCode;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode;
    if (err instanceof CliExit) {
      ctx.err(err.message);
      return err.code;
    }
    // core's refusals the old CLI printed as the answer itself (cli-output's
    // CommandError with `plain`): the sentence, no `error:` and no status.
    if (err instanceof ApiError && err.code && PLAIN_ERRORS.has(err.code)) {
      ctx.err(err.bare);
      return 1;
    }
    ctx.err(`error: ${(err as Error).message}`);
    return 1;
  }
}
