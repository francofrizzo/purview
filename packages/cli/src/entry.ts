import { runNotesCommand } from "../../server/src/notes-command.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSkillCommand } from "../../server/src/skill-command.js";
import { DEFAULT_PORT } from "../../server/src/app.js";
import { main } from "../../server/src/main.js";
import { runPurviewCli } from "../../core/src/client/program.js";

/**
 * Bundled entry point for the published `@francofrizzo/purview` package.
 * esbuild inlines this straight from TypeScript source (see
 * scripts/build.mjs) into a single `dist/server.js`, alongside a copy of
 * `packages/web/dist` at `../web-dist`. `createApp`'s own `webDist` fallback
 * guesses `../../web/dist` relative to its own file, which only holds inside
 * the monorepo — once bundled and shipped without the monorepo around it,
 * that guess resolves to nothing, so this entry computes the real,
 * packaged location itself from its own `import.meta.url` and passes it
 * through explicitly.
 *
 * What runs:
 *  - `purview`, `purview --lan`, `purview --onboard`: the server;
 *  - `purview skill install|prompt`: a local copy, no server needed;
 *  - `purview notes <pr>`: the notes pickup;
 *  - anything else (`purview pr list`, `purview help`, `purview skill status`…):
 *    the commands that go through the running server (core's client/).
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.join(here, "..", "web-dist");
const args = process.argv.slice(2);
const port = Number(process.env.PURVIEW_PORT ?? DEFAULT_PORT);

/** Starting the server: no arguments, or only the flags `main` reads. */
function startsServer(argv: string[]): boolean {
  return argv.every((a) => a === "--lan" || a === "--onboard");
}

if (startsServer(args)) {
  void main({ webDist });
} else if (args[0] === "skill" && args[1] !== "status") {
  try {
    process.exitCode = runSkillCommand(args.slice(1), { port });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (args[0] === "notes") {
  process.exitCode = await runNotesCommand(args.slice(1), { port });
} else {
  process.exitCode = await runPurviewCli(args);
}
