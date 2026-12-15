#!/usr/bin/env node
// Fast post-build sanity check for the esbuild bundles in dist/ (run after
// `pnpm build`; wired as this package's `test` script).
//
// 1. Any bundle that contains esbuild's `__require(...)` shim (CJS deps calling
//    require() inside an ESM bundle) must also define a real `require`, or the
//    shim throws "Dynamic require of X is not supported" at runtime -- possibly
//    only on a lazy code path, so this is checked statically for every bundle.
// 2. dist/reviewer-state.js and the purview commands must actually start: run their help.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const bundles = ["server.js", "reviewer-state.js", "purview-cli.js"];
let failed = false;

function fail(msg) {
  console.error(`[cli check] FAIL: ${msg}`);
  failed = true;
}

for (const name of bundles) {
  const file = path.join(distDir, name);
  if (!fs.existsSync(file)) {
    fail(`${name} missing -- run \`pnpm build\` first`);
    continue;
  }
  const src = fs.readFileSync(file, "utf8");
  if (src.includes("__require(") && !/^const require = /m.test(src)) {
    fail(`${name} uses esbuild's __require shim but defines no \`require\` (see build.mjs banner)`);
  }
}

for (const file of ["skill/RUBRIC.md", "skill/WRITING.md", "agent-skill/SKILL.md"]) {
  if (!fs.existsSync(path.join(distDir, file))) fail(`${file} missing`);
}
if (!fs.existsSync(path.join(distDir, "agent-skill", "references"))) fail("agent-skill/references missing");

if (!failed) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "purview-cli-check-"));
  try {
    const out = execFileSync(process.execPath, [path.join(distDir, "reviewer-state.js"), "--help"], {
      encoding: "utf8",
      env: { ...process.env, PURVIEW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!out.includes("Usage: reviewer-state")) fail(`reviewer-state.js --help printed unexpected output:\n${out}`);
    const server = path.join(distDir, "server.js");
    const env = { ...process.env, PURVIEW_STATE_DIR: stateDir, PURVIEW_PORT: "4880" };
    const prompt = execFileSync(process.execPath, [server, "skill", "prompt"], { encoding: "utf8", env });
    if (!prompt.includes("http://localhost:4880/api/skill/manifest.json")) fail("skill prompt missing configured port");
    const notesHelp = execFileSync(process.execPath, [server, "notes", "--help"], { encoding: "utf8", env });
    if (!notesHelp.includes("Usage: purview notes <pr>")) fail("notes command missing from bundle");
    const help = execFileSync(process.execPath, [server, "help"], { encoding: "utf8", env });
    if (!help.includes("Usage: purview <command>") || !help.includes("analysis")) fail(`purview help printed unexpected output:\n${help}`);
    const cliHelp = execFileSync(process.execPath, [path.join(distDir, "purview-cli.js"), "pr", "--help"], { encoding: "utf8", env });
    if (!cliHelp.includes("Usage: purview pr")) fail(`purview-cli.js pr --help printed unexpected output:\n${cliHelp}`);
    // No server on that port: the friendly line, exit 1.
    try {
      execFileSync(process.execPath, [server, "pr", "list"], { encoding: "utf8", env: { ...env, PURVIEW_PORT: "4881" }, stdio: ["ignore", "pipe", "pipe"] });
      fail("purview pr list without a server exited 0");
    } catch (err) {
      if (!String(err.stderr).includes("Purview isn't running on port 4881")) fail(`purview pr list without a server said:\n${err.stderr}`);
    }
    execFileSync(process.execPath, [server, "skill", "install", "--dir", stateDir], { env });
    const shipped = path.join(distDir, "agent-skill");
    for (const file of fs.readdirSync(shipped, { recursive: true })) {
      if (!fs.statSync(path.join(shipped, file)).isFile()) continue;
      const source = fs.readFileSync(path.join(shipped, file));
      const installed = fs.readFileSync(path.join(stateDir, "purview", file));
      // Installation intentionally adds the skill revision to its frontmatter.
      if (file === "SKILL.md") {
        const text = installed.toString("utf8");
        if (!/^---\n[\s\S]*?\nrevision: [a-f0-9]{12}\n---/.test(text)) fail("installed skill missing revision stamp");
        if (text.replace(/^revision: [a-f0-9]{12}\n/m, "") !== source.toString("utf8")) fail(`installed skill differs: ${file}`);
      } else if (!source.equals(installed)) {
        fail(`installed skill differs: ${file}`);
      }
    }
  } catch (err) {
    fail(`bundle smoke check exited non-zero:\n${err.stderr || err.message}`);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

if (failed) process.exit(1);
console.log(`[cli check] ok: ${bundles.join(", ")}`);
