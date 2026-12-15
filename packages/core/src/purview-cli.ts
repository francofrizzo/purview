#!/usr/bin/env node
import { runPurviewCli } from "./client/program.js";

/*
 * The `purview` commands that go through the running server, as a script of
 * their own: what the generated `purview` wrapper runs in a dev checkout and
 * for a coding session Purview hands off. The published `purview` bin
 * (packages/cli) adds starting the server and installing the skill.
 */
process.exitCode = await runPurviewCli(process.argv.slice(2));
