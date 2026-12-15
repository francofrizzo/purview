#!/usr/bin/env node
import { runReviewerState } from "./client/legacy.js";

/*
 * `reviewer-state`, kept for one release as a shim: every old command runs as
 * its `purview` command through the running server (see client/legacy.ts).
 * The commands themselves live in client/, shared with `purview`.
 */
process.exitCode = await runReviewerState(process.argv.slice(2));
