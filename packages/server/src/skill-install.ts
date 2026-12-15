import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { skillRevision, stampedRevision } from "./agent-skill.js";
import { HttpError } from "./http-error.js";
import { loopbackOnly } from "./security.js";
import { installSkillCopy } from "./skill-command.js";
import { agentSkillDir } from "./skill-paths.js";

/**
 * The places `purview skill install` puts the skill in the home directory,
 * as Settings lists them. Ids only, never paths: the app can name a target,
 * not choose where a copy is written.
 */
export const SKILL_TARGETS = [
  { id: "claude", label: "Claude Code", folder: ".claude" },
  { id: "codex", label: "Codex", folder: ".codex" },
  { id: "agents", label: "Other agents (~/.agents)", folder: ".agents" },
] as const;
export type SkillTargetId = (typeof SKILL_TARGETS)[number]["id"];

export interface SkillTarget {
  id: SkillTargetId;
  label: string;
  /** the skill's folder, `<home>/<folder>/skills/purview` */
  dir: string;
  /** whether `<home>/<folder>` is there (the agent is set up on this machine) */
  exists: boolean;
  /** a SKILL.md is in `dir`, stamped or not */
  installed: boolean;
  /** the revision its SKILL.md carries; null when not installed or unstamped */
  installedRevision: string | null;
  /** installed at the revision this server serves */
  current: boolean;
}

const isDir = (p: string) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};

export function skillTargets(home: string, source: string): SkillTarget[] {
  const revision = skillRevision(source);
  return SKILL_TARGETS.map(({ id, label, folder }) => {
    const dir = path.join(home, folder, "skills", "purview");
    let skillMd: string | null = null;
    try { skillMd = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8"); } catch { /* not installed */ }
    const installedRevision = skillMd === null ? null : stampedRevision(skillMd);
    return {
      id,
      label,
      dir,
      exists: isDir(path.join(home, folder)),
      installed: skillMd !== null,
      installedRevision,
      current: installedRevision === revision,
    };
  });
}

/**
 * `GET /targets` and `POST /install`, mounted under /api/skill ahead of the
 * read-only skill files. Installing writes into the reader's home, so it is
 * served to this machine only and never to the CLI (which every agent,
 * the chat's included, reaches the API through): the header it always
 * sends refuses the request. The same copy as `purview skill install`.
 */
export function skillInstallRoutes(opts: { port: number; home?: string; source?: string }): Hono {
  const app = new Hono();
  const home = () => opts.home ?? os.homedir();
  const source = () => fs.realpathSync(opts.source ?? agentSkillDir());
  app.get("/targets", (c) => c.json({ revision: skillRevision(source()), targets: skillTargets(home(), source()) }));
  app.post("/install", loopbackOnly({ port: opts.port }), async (c) => {
    // x-purview-actor: see ACTOR_HEADER in app.ts.
    if (c.req.header("x-purview-actor") !== undefined) {
      throw new HttpError(403, "forbidden_actor", "Installing the skill is for the reader, from Settings.");
    }
    const body = (await c.req.json().catch(() => null)) as { targets?: unknown } | null;
    const ids = SKILL_TARGETS.map((t) => t.id) as readonly string[];
    const wanted = body?.targets;
    if (!Array.isArray(wanted) || wanted.length === 0 || !wanted.every((t) => typeof t === "string" && ids.includes(t))) {
      throw new HttpError(400, "invalid_targets", `targets must be a non-empty list of ${ids.join(", ")}`);
    }
    const src = source();
    const revision = skillRevision(src);
    for (const target of SKILL_TARGETS.filter((t) => wanted.includes(t.id))) {
      installSkillCopy(src, path.join(home(), target.folder, "skills", "purview"), revision);
    }
    return c.json({ revision, targets: skillTargets(home(), src) });
  });
  return app;
}
