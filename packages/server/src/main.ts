import { log } from "./log.js";
import os from "node:os";
import { readChangelog } from "./changelog.js";
import { serve } from "@hono/node-server";
import { listRepos, listPrs, migrateStateDirOnStartup, stateRoot } from "@reviewer/core";
import { createApp, DEFAULT_PORT } from "./app.js";
import { autoAnalyzeEnvAllows, lanEnabled, lanToken, readConfig } from "./config.js";
import { LAN_WARNING, lanHostnames, lanQrTerminal, lanUrl } from "./lan.js";
import { maybeOnboard } from "./onboarding.js";
import { pruneCheckouts } from "./pr-checkout.js";
import { refreshInstalledSkills } from "./skill-command.js";
import { getHarness, registeredHarnessIds } from "./agent/registry.js";
import { startReviewWatch } from "./review-watch.js";
import { startAmpDelivery } from "./amp.js";

/**
 * Shared entry point, called both by the dev entry (`index.ts`, which serves
 * `../../web/dist` via app.ts's own fallback) and by the packaged CLI's
 * bundled entry, which passes `webDist` explicitly because the fallback's
 * `import.meta.url`-relative guess doesn't hold once this module is bundled
 * into `packages/cli/dist/server.js` and shipped without the monorepo around
 * it.
 */
export interface MainOptions {
  webDist?: string;
}

export async function main(opts: MainOptions = {}): Promise<void> {
  // The state directory was renamed `~/.reviewer` -> `~/.purview`. Do the
  // one-time move before anything reads or writes state.
  migrateStateDirOnStartup();
  const ROOT = stateRoot();
  const PORT = Number(process.env.PURVIEW_PORT ?? process.env.REVIEWER_PORT ?? DEFAULT_PORT);

  // First run on a terminal: check the environment and ask for cost consent
  // before anything can spend money. Skipped silently when config.json already
  // exists or stdout is not a TTY; `--onboard` forces a re-run.
  const force = process.argv.includes("--onboard");
  const onboarding = await maybeOnboard({ root: ROOT, port: PORT, force });
  if (onboarding?.aborted) process.exit(1);

  const config = onboarding?.config ?? readConfig(ROOT);

  // `--lan` (or PURVIEW_LAN=1), decided before anything binds: the token has to
  // exist before the first LAN request can arrive, and the interface scan is
  // done once here rather than per request.
  const lan = lanEnabled() ? { token: lanToken(ROOT), hosts: lanHostnames() } : undefined;

  const app = createApp({
    // The master switch is the env kill switch only: consent itself is
    // layered (repo.json -> committed .purview/config.json -> global
    // config.json), and is resolved per PR inside the app.
    autoAnalyze: autoAnalyzeEnvAllows(),
    port: PORT,
    devOrigins: config.devOrigins,
    webDist: opts.webDist,
    lan,
  });

  // Loopback unless this run was started with `--lan`. Binding 0.0.0.0 puts an API that
  // can spend money and write to GitHub on every interface the machine has,
  // which is why nothing reaches it from there without the token (security.ts).
  const hostname = lan ? "0.0.0.0" : "127.0.0.1";
  const server = serve({ fetch: app.fetch, port: PORT, hostname }, (info) => {
    log.info("server", `purview ${readChangelog()[0]?.version ?? "unknown"} · http://localhost:${info.port} · state ${ROOT.startsWith(os.homedir() + "/") ? "~" + ROOT.slice(os.homedir().length) : ROOT} · ${listRepos(ROOT).length} repos · ${listPrs(ROOT).length} PRs`);
    if (lan) void announceLan(lan.hosts, info.port, lan.token);
    // Skill copies `purview skill install` put in ~/.claude, ~/.codex or
    // ~/.agents follow the running Purview after an update. Never throws.
    // A server on its own state dir (a test or dev instance) is not the one
    // those agents talk to, so it leaves the home folder's copies alone.
    if (!process.env.PURVIEW_STATE_DIR && !process.env.REVIEWER_STATE_DIR) refreshInstalledSkills();
    // A harness that lists its own models (Codex) asks once now, so a saved
    // choice of one of them resolves before anyone opens Settings. Never throws.
    for (const id of registeredHarnessIds()) void getHarness(id).refreshModels?.();
    // Managed checkouts of PRs that were merged, closed, archived or dropped
    // while the server was down. After listen, and never awaited: removing a
    // large worktree takes a while and must not delay serving.
    void pruneCheckouts(ROOT).catch((err: unknown) =>
      log.warn("checkout", "prune failed", { reason: (err as Error).message }),
    );
  });

  // @hono/node-server's serve() hands back the underlying node:http server,
  // whose listen() reports bind failures asynchronously via "error" rather
  // than throwing — left unhandled, EADDRINUSE crashes with a raw stack that
  // gives no hint that it's just "something else is already on this port".
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      log.error("server",
        `Port ${PORT} is already in use — another Purview server is probably running.\n` +
          `Set PURVIEW_PORT to run this one on a different port.`,
      );
      process.exit(1);
    }
    throw err;
  });

  // The watcher always starts (each repo's own `watchReviews` opt-in still
  // gates whether it does anything); only whether an imported PR triggers an
  // analysis is decided by the env switch, read fresh on every tick so
  // flipping it takes effect without a restart. `PURVIEW_NO_WATCH` (see
  // review-watch.ts) disables polling entirely, e.g. for tests or a
  // guaranteed-no-background-gh-calls run.
  startReviewWatch(ROOT, { analyzeAllowed: autoAnalyzeEnvAllows });
  // Notes for agents go to the PR's Amp thread while that experiment is on.
  startAmpDelivery(ROOT);
}

/**
 * The startup banner for LAN access: the URL with the token in it, a QR code
 * to point a phone at, and the one sentence that says what handing that URL
 * over actually gives away. Best-effort — a QR that fails to render must not
 * take the server down with it.
 */
async function announceLan(hosts: string[], port: number, token: string): Promise<void> {
  const url = lanUrl(hosts, port, token);
  if (!url) {
    log.info("server", "--lan: this machine has no non-loopback address to serve on.");
    return;
  }
  log.info("server", `LAN · ${url}`);
  try {
    process.stdout.write(await lanQrTerminal(url));
  } catch {
    /* the URL above is the real payload; the QR is a convenience */
  }
  log.info("server", LAN_WARNING);
}
