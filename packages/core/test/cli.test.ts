import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keyToString, prDir, prCheckoutPath, type PrKey } from "../src/paths.js";
import {
  appendEvent,
  loadState,
  readFilesJson,
  updateMeta,
  writeMeta,
  writeMigrationReport,
  writeRevision,
} from "../src/store.js";
import { computeHunkId } from "../src/hunk-id.js";
import { migrate, toRevisionFiles } from "../src/migration.js";
import type { FileDiff, Hunk } from "../src/schemas.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const key: PrKey = {
  host: "github.com",
  owner: "acme",
  repo: "widgets",
  number: 42,
};

function mkHunk(file: string, added: string[], removed: string[]): Hunk {
  return {
    id: computeHunkId(file, added, removed),
    file,
    oldStart: 1,
    oldLines: removed.length,
    newStart: 1,
    newLines: added.length,
    header: "",
    addedLines: added,
    removedLines: removed,
    text: [...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)].join(
      "\n",
    ),
  };
}

let tmp: string;

/** Seed a minimal, fully-initialized PR state (no `gh` calls involved). */
function seed(added: string[] = ["  return a + b;"]): { hunk: Hunk } {
  writeMeta(key, {
    host: key.host,
    owner: key.owner,
    repo: key.repo,
    number: key.number,
    url: "https://github.com/acme/widgets/pull/42",
    title: "Add widgets",
    createdAt: new Date().toISOString(),
  });
  appendEvent(key, {
    type: "pr-initialized",
    host: key.host,
    owner: key.owner,
    repo: key.repo,
    number: key.number,
    url: "https://github.com/acme/widgets/pull/42",
    title: "Add widgets",
  });

  const hunk = mkHunk("src/a.ts", added, ["  return a;"]);
  const files: FileDiff[] = [
    { path: "src/a.ts", status: "modified", binary: false, hunks: [hunk] },
  ];
  writeRevision(key, 1, "diff", files, {
    baseSha: "base1",
    headSha: "head1",
    mergeBase: "mb1",
  });
  appendEvent(key, {
    type: "revision-added",
    revision: 1,
    baseSha: "base1",
    headSha: "head1",
    mergeBase: "mb1",
    baseOnly: false,
    files: toRevisionFiles(files),
  });
  appendEvent(key, {
    type: "analysis-set",
    revision: 1,
    summary: "s",
    unassigned: [],
    units: [
      {
        id: "core",
        title: "Core",
        summary: "s",
        kind: "core-logic",
        attention: "must-read",
        attentionWhy: "why",
        riskFlags: [],
        hunks: [hunk.id],
        order: 0,
      },
    ],
  });
  return { hunk };
}

/** Add revision 2 whose only hunk replaces revision 1's, migrated for real. */
function seedRev2(added: string[]): { hunk: Hunk } {
  const hunk = mkHunk("src/a.ts", added, ["  return a;"]);
  const files: FileDiff[] = [{ path: "src/a.ts", status: "modified", binary: false, hunks: [hunk] }];
  writeRevision(key, 2, "diff", files, { baseSha: "base2", headSha: "head2", mergeBase: "mb2" });
  const report = migrate({
    revision: 2,
    previousRevision: 1,
    previousFiles: readFilesJson(key, 1).files,
    nextFiles: files,
  });
  writeMigrationReport(key, report);
  appendEvent(key, {
    type: "revision-added",
    revision: 2,
    baseSha: "base2",
    headSha: "head2",
    mergeBase: "mb2",
    baseOnly: false,
    files: toRevisionFiles(files),
    migration: report,
  });
  return { hunk };
}

function eventCount(): number {
  const file = path.join(
    tmp,
    key.host,
    key.owner,
    key.repo,
    String(key.number),
    "events.jsonl",
  );
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0).length;
}

function run(
  args: string[],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("node", [cliPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, REVIEWER_STATE_DIR: tmp, ...env },
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { status: e.status, stdout: e.stdout, stderr: e.stderr };
  }
}

beforeAll(() => {
  expect(
    fs.existsSync(cliPath),
    `dist/cli.js missing — run \`pnpm -r build\` first`,
  ).toBe(true);
});

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-cli-test-"));
  process.env.REVIEWER_STATE_DIR = tmp;
});
afterAll(() => {
  delete process.env.REVIEWER_STATE_DIR;
});

describe("cli view", () => {
  it("marks a real hunk viewed", () => {
    const { hunk } = seed();
    const res = run(["view", keyToString(key), hunk.id]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("marked viewed");
    expect(eventCount()).toBe(4); // pr-initialized, revision-added, analysis-set, hunk-viewed
  });

  it("exits 1 and writes nothing for an unknown hunk id", () => {
    seed();
    const before = eventCount();
    const res = run(["view", keyToString(key), "deadbeefdeadbeef"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/deadbeefdeadbeef/);
    expect(res.stderr).toMatch(/not part of revision/);
    expect(eventCount()).toBe(before);
  });

  it("exits 1 and writes nothing for an unknown unit id", () => {
    seed();
    const before = eventCount();
    const res = run(["view", keyToString(key), "unit:no-such-unit"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/no-such-unit/);
    expect(eventCount()).toBe(before);
  });
});

describe("cli description", () => {
  it("prints the title, author and description", () => {
    seed();
    updateMeta(key, { title: "Retry charges", author: "dana", body: "Makes charges replay-safe." }, tmp);
    const res = run(["description", keyToString(key)]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("Retry charges — by dana\n\nMakes charges replay-safe.\n");
  });

  it("says when it is empty, or not fetched yet", () => {
    seed();
    expect(run(["description", keyToString(key)]).stdout).toContain("not fetched yet");
    updateMeta(key, { body: "" }, tmp);
    expect(run(["description", keyToString(key)]).stdout).toContain("(no description)");
  });
});

describe("cli triage", () => {
  it("renders the overview with the real invocation and key on the bodies: line", () => {
    const { hunk } = seed();
    const res = run(["triage", keyToString(key)]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("revision 1");
    expect(res.stdout).toContain(hunk.id);
    expect(res.stdout).toContain(`show ${keyToString(key)} <hunk-id|path|'glob'>...`);
    expect(res.stdout).toContain(cliPath);
  });
});

describe("cli show", () => {
  it("prints the matched hunk body and a trailing summary line", () => {
    const { hunk } = seed();
    const res = run(["show", keyToString(key), hunk.id]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`=== src/a.ts   ${hunk.id}`);
    expect(res.stdout).toContain("1   │-  return a;");
    expect(res.stdout).toContain("  1 │+  return a + b;");
    expect(res.stdout).toContain("-- 1 hunks, 1 files");
  });

  it("matches by a unique 6+ char id prefix and by exact file path", () => {
    const { hunk } = seed();
    const byPrefix = run(["show", keyToString(key), hunk.id.slice(0, 6)]);
    expect(byPrefix.stdout).toContain(hunk.id);
    const byPath = run(["show", keyToString(key), "src/a.ts"]);
    expect(byPath.stdout).toContain(hunk.id);
  });

  it("exits 1 and lists unknown selectors on stderr while still printing what matched", () => {
    const { hunk } = seed();
    const res = run(["show", keyToString(key), hunk.id, "no/such/file.ts"]);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(hunk.id);
    expect(res.stderr).toContain("no/such/file.ts");
  });

  it("--all prints every hunk of the revision", () => {
    const { hunk } = seed();
    const res = run(["show", keyToString(key), "--all"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(hunk.id);
  });

  it("writes a result too large to print inline to the scratch dir and prints its path", () => {
    const big = Array.from({ length: 800 }, (_, i) => `  const line${i} = "${"x".repeat(30)}";`);
    const { hunk } = seed(big);
    const res = run(["show", keyToString(key), hunk.id]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("-- 1 hunks, 1 files");
    expect(res.stdout).toContain("too large to print inline");
    expect(res.stdout).not.toContain("line799");
    const file = /Written to (\S+)/.exec(res.stdout)?.[1];
    expect(file).toBeTruthy();
    expect(path.dirname(file!)).toBe(path.join(tmp, key.host, key.owner, key.repo, String(key.number), "scratch"));
    const written = fs.readFileSync(file!, "utf8");
    expect(written).toContain(`=== src/a.ts   ${hunk.id}`);
    expect(written).toContain("line799");
    // Spilled output carries the source line numbers, not the scratch file's.
    expect(written).toContain(`800 │+  const line799 = `);
    expect(res.stdout).toContain("never the file's own line numbers");

    // --inline opts out.
    const inline = run(["show", keyToString(key), hunk.id, "--inline"]);
    expect(inline.stdout).toContain("line799");
  });

  it("spills at the limit the harness running it gives in PURVIEW_INLINE_LIMIT", () => {
    const { hunk } = seed(["  const small = 1;"]);
    expect(run(["show", keyToString(key), hunk.id]).stdout).not.toContain("too large to print inline");
    const tight = run(["show", keyToString(key), hunk.id], { PURVIEW_INLINE_LIMIT: "10" });
    expect(tight.stdout).toContain("too large to print inline");
    // Garbage is ignored rather than spilling everything.
    const bad = run(["show", keyToString(key), hunk.id], { PURVIEW_INLINE_LIMIT: "lots" });
    expect(bad.stdout).not.toContain("too large to print inline");
  });

  it("requires at least one selector without --all", () => {
    seed();
    const res = run(["show", keyToString(key)]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/at least one selector/);
  });
});

describe("cli changes", () => {
  it("says so when no unit changed (no migration yet, or an identical one)", () => {
    seed();
    const r1 = run(["changes", keyToString(key)]);
    expect(r1.status).toBe(0);
    expect(r1.stdout).toBe("No units changed in revision 1.\n");
    seedRev2(["  return a + b;"]);
    // r2 has no summary yet: the gap is named so the refresh run writes one, after
    // the units the revision did not rework, to reread.
    expect(run(["changes", keyToString(key)]).stdout).toBe(
      "No units changed in revision 2.\n\nOther units, written for an earlier revision. Reread them: patch only a field r2 made untrue, with no changelogEntry.\n- core — Core\n    summary: s\n    attentionWhy: why\n\nRevision 2 has no summary yet: after the patches, record one with `set-revision-summary` (one or two sentences on what r2 changed across the PR).\n",
    );
  });

  it("prints the changed unit's description and a compact before->after", () => {
    const { hunk: old } = seed();
    const { hunk } = seedRev2(["  return a + b + c;"]);
    const res = run(["changes", keyToString(key)]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Changed units in revision 2 (vs r1)");
    expect(res.stdout).toContain("## core — Core  [must-read/core-logic]");
    expect(res.stdout).toContain("summary: s");
    expect(res.stdout).toContain("attentionWhy: why");
    expect(res.stdout).toContain(`~ fuzzy score`);
    expect(res.stdout).toContain(`${hunk.id} <- ${old.id}  src/a.ts`);
    expect(res.stdout).toContain("    was│+  return a + b;");
    expect(res.stdout).toContain("    now│+  return a + b + c;");
    expect(res.stdout).toContain("-- 1 changed unit: 1 reworked hunks, 0 archived, 0 related hints");
    // --rev reads an earlier revision's migration
    expect(run(["changes", keyToString(key), "--rev", "1"]).stdout).toBe("No units changed in revision 1.\n");
  });

  it("caps a heavily reworked hunk's body with a pointer to `show`, and lists the unit's hunk ids", () => {
    const big = Array.from({ length: 800 }, (_, i) => `  const line${i} = "${"x".repeat(30)}";`);
    seed(big);
    const reworked = big.map((l, i) => (i % 16 === 0 ? l.replace("x", "y") : l));
    const { hunk } = seedRev2(reworked);
    const res = run(["changes", keyToString(key)]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("-- 1 changed unit");
    expect(res.stdout).toContain("reworked heavily");
    // capped: the body stops early and says how to get the rest
    expect(res.stdout).not.toContain("line799");
    expect(res.stdout).toMatch(new RegExp(`… \\d+ more lines — \`.* show ${keyToString(key)} ${hunk.id}\` for all`));
    // the unit's current hunks, by file, with a short id
    expect(res.stdout).toContain(`now holds 1 hunk:\n    src/a.ts +800 -1: ${hunk.id.slice(0, 8)}\n`);
  });

  it("spills a large result to scratch with a table of contents", () => {
    // Many small units, each reworked: too much for one inline print.
    seed();
    const units = Array.from({ length: 60 }, (_, i) => i);
    const files: FileDiff[] = units.map((i) => ({
      path: `src/f${i}.ts`,
      status: "modified",
      binary: false,
      hunks: [mkHunk(`src/f${i}.ts`, Array.from({ length: 12 }, (_, j) => `v${j} = ${i};`), ["old"])],
    }));
    writeRevision(key, 2, "diff", files, { baseSha: "b2", headSha: "h2", mergeBase: "m2" });
    appendEvent(key, {
      type: "revision-added",
      revision: 2,
      baseSha: "b2",
      headSha: "h2",
      mergeBase: "m2",
      baseOnly: false,
      files: toRevisionFiles(files),
    });
    appendEvent(key, {
      type: "analysis-set",
      revision: 2,
      summary: "s",
      unassigned: [],
      units: units.map((i) => ({
        id: `u${i}`,
        title: `Unit ${i}`,
        summary: "s",
        kind: "core-logic" as const,
        attention: "skim" as const,
        attentionWhy: "w",
        riskFlags: [],
        hunks: [files[i].hunks[0].id],
        order: i,
      })),
    });
    const files3: FileDiff[] = units.map((i) => ({
      path: `src/f${i}.ts`,
      status: "modified",
      binary: false,
      hunks: [
        mkHunk(
          `src/f${i}.ts`,
          Array.from({ length: 12 }, (_, j) => (j === 0 ? `v0 = ${i} + ${"z".repeat(300)};` : `v${j} = ${i};`)),
          ["old"],
        ),
      ],
    }));
    writeRevision(key, 3, "diff", files3, { baseSha: "b3", headSha: "h3", mergeBase: "m3" });
    const report = migrate({ revision: 3, previousRevision: 2, previousFiles: files, nextFiles: files3 });
    writeMigrationReport(key, report);
    appendEvent(key, {
      type: "revision-added",
      revision: 3,
      baseSha: "b3",
      headSha: "h3",
      mergeBase: "m3",
      baseOnly: false,
      files: toRevisionFiles(files3),
      migration: report,
    });
    const res = run(["changes", keyToString(key)]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("too large to print inline");
    const file = /Written to (\S+)/.exec(res.stdout)?.[1];
    expect(path.dirname(file!)).toBe(path.join(tmp, key.host, key.owner, key.repo, String(key.number), "scratch"));
    expect(path.basename(file!)).toMatch(/^changes-\d+\.txt$/);
    expect(res.stdout).toContain("Contents (line ranges in that file");
    // Each TOC entry's range points at that unit's block in the file.
    const written = fs.readFileSync(file!, "utf8").split("\n");
    const m = /L(\d+)-(\d+) \(\d+ lines\)  unit u7\n/.exec(res.stdout);
    expect(m).toBeTruthy();
    expect(written[Number(m![1]) - 1]).toMatch(/^## u7 — Unit 7/);
    expect(written[Number(m![2])]).toBe("");

    const inline = run(["changes", keyToString(key), "--inline"]);
    expect(inline.stdout).toContain("## u59 — Unit 59");
  });
});

describe("cli writes print what remains", () => {
  it("names changed units not patched yet this revision, until they are", () => {
    seed();
    seedRev2(["  return a + b + c;"]);
    // Another unit, created this revision: `core` (reworked) is still pending.
    const other = run([
      "set-unit", keyToString(key), "--id", "other",
      "--file", writeJson("other.json", unitJson("other", [])),
    ]);
    expect(other.status, other.stderr).toBe(0);
    expect(other.stdout).toContain("All hunks assigned");
    expect(other.stdout).toContain("Changed units not patched yet this revision (1): core");
    const core = run([
      "set-unit", keyToString(key), "--id", "core",
      "--file", writeJson("core.json", { summary: "now adds c too", changelogEntry: "adds c" }),
    ]);
    expect(core.status, core.stderr).toBe(0);
    expect(core.stdout).toContain("Every unit `changes` lists has been patched this revision.");
  });
});

describe("cli set-unit changelogEntry", () => {
  it("records the entry under the current revision and truncates an over-long one with a warning", () => {
    seed();
    seedRev2(["  return a + b + c;"]);
    const long = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
    const res = run([
      "set-unit", keyToString(key), "--id", "core",
      "--file", writeJson("log.json", { summary: "now adds c", changelogEntry: long }),
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(`warning: unit core changelogEntry truncated (${long.length}->1000 chars)`);
    const state = JSON.parse(run(["report", keyToString(key), "--json"]).stdout);
    const log = state.units[0].changelog;
    expect(log).toHaveLength(1);
    expect(log[0].revision).toBe(2);
    expect(log[0].text.length).toBeLessThanOrEqual(1000);
    expect(log[0].text.endsWith("…")).toBe(true);

    // A re-run for the same revision replaces the entry.
    run(["set-unit", keyToString(key), "--id", "core", "--file", writeJson("log2.json", { changelogEntry: "adds c" })]);
    const again = JSON.parse(run(["report", keyToString(key), "--json"]).stdout);
    expect(again.units[0].changelog).toEqual([{ revision: 2, text: "adds c" }]);
  });
});

describe("cli set-unit", () => {
  it("requires the full schema when creating a brand-new unit, even if `kind` is just missing", () => {
    seed();
    const before = eventCount();
    const file = path.join(tmp, "new-unit.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        title: "New unit",
        summary: "s",
        // kind intentionally omitted
        attention: "skim",
        attentionWhy: "why",
        riskFlags: [],
        hunks: [],
        order: 1,
      }),
    );
    const res = run([
      "set-unit",
      keyToString(key),
      "--id",
      "brand-new",
      "--file",
      file,
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/brand-new/);
    expect(res.stderr).toMatch(/kind/);
    // nothing should have been written
    expect(eventCount()).toBe(before);
  });

  it("creates a new unit when the full schema is provided", () => {
    seed();
    const file = path.join(tmp, "new-unit-full.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        title: "New unit",
        summary: "s",
        kind: "wiring",
        attention: "skim",
        attentionWhy: "why",
        riskFlags: [],
        hunks: [],
        order: 1,
      }),
    );
    const res = run([
      "set-unit",
      keyToString(key),
      "--id",
      "brand-new",
      "--file",
      file,
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("brand-new");
    expect(res.stdout).toContain("skim/wiring");
  });

  it("treats a payload for an existing unit as a partial patch — no defaults injected", () => {
    seed();
    const file = path.join(tmp, "patch.json");
    // Only `attention` provided; `kind` deliberately absent.
    fs.writeFileSync(file, JSON.stringify({ attention: "skip" }));
    const res = run([
      "set-unit",
      keyToString(key),
      "--id",
      "core",
      "--file",
      file,
    ]);
    expect(res.status).toBe(0);
    // kind is unchanged from the original "core-logic", not reset to "wiring"
    expect(res.stdout).toContain("skip/core-logic");
  });
});

function writeJson(name: string, value: unknown): string {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

const unitJson = (id: string, hunks: string[], extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  summary: "s",
  kind: "core-logic",
  attention: "must-read",
  attentionWhy: "why",
  riskFlags: [],
  hunks,
  order: 0,
  ...extra,
});

describe("cli hunk ownership", () => {
  it("set-analysis rejects a hunk listed in two units, naming the units", () => {
    const { hunk } = seed();
    const before = eventCount();
    const file = writeJson("dupe.json", {
      summary: "s",
      units: [unitJson("one", [hunk.id]), unitJson("two", [hunk.id])],
    });
    const res = run(["set-analysis", keyToString(key), "--file", file]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("more than one place");
    expect(res.stderr).toContain(`${hunk.id}: one, two`);
    expect(eventCount()).toBe(before);
  });

  it("set-analysis rejects a hunk both in a unit and unassigned", () => {
    const { hunk } = seed();
    const file = writeJson("dupe2.json", {
      summary: "s",
      units: [unitJson("one", [hunk.id])],
      unassigned: [hunk.id],
    });
    const res = run(["set-analysis", keyToString(key), "--file", file]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${hunk.id}: one, unassigned`);
  });

  it("set-unit rejects taking a hunk another unit owns, and allows a move in two patches", () => {
    const { hunk } = seed(); // unit "core" owns the hunk
    const before = eventCount();
    const take = run([
      "set-unit", keyToString(key), "--id", "other",
      "--file", writeJson("take.json", unitJson("other", [hunk.id])),
    ]);
    expect(take.status).toBe(1);
    expect(take.stderr).toContain(`${hunk.id}: core, other`);
    expect(eventCount()).toBe(before);

    // Re-sending a unit's own hunk list is not a clash with itself.
    const same = run(["set-unit", keyToString(key), "--id", "core", "--file", writeJson("same.json", { hunks: [hunk.id] })]);
    expect(same.status).toBe(0);

    const drop = run(["set-unit", keyToString(key), "--id", "core", "--file", writeJson("drop.json", { hunks: [] })]);
    expect(drop.status).toBe(0);
    const add = run(["set-unit", keyToString(key), "--id", "other", "--file", writeJson("add.json", unitJson("other", [hunk.id]))]);
    expect(add.status).toBe(0);
    expect(add.stdout).toContain("Unit other saved");
  });
});

describe("cli finding length", () => {
  const longText = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");

  it("set-analysis truncates an over-long finding and warns instead of rejecting", () => {
    const { hunk } = seed();
    const file = writeJson("long.json", {
      summary: "s",
      units: [
        unitJson("core", [hunk.id], {
          findings: [{ severity: "note", text: longText, evidence: ["src/a.ts:1"] }],
        }),
      ],
    });
    const res = run(["set-analysis", keyToString(key), "--file", file]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("warning: unit core finding 1 truncated (text");
    const state = JSON.parse(run(["report", keyToString(key), "--json"]).stdout);
    const text: string = state.units[0].findings[0].text;
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text.endsWith("…")).toBe(true);
  });

  it("set-unit truncates too", () => {
    seed();
    const file = writeJson("long-unit.json", {
      findings: [{ severity: "warning", text: longText, evidence: ["src/a.ts:1"] }],
    });
    const res = run(["set-unit", keyToString(key), "--id", "core", "--file", file]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("warning: unit core finding 1 truncated (text");
  });
});

describe("cli base-file", () => {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const g = (args: string[], cwd: string) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();

  /**
   * A git repo standing in for the managed checkout (base-file only needs the
   * objects, not a worktree), plus PR state whose merge base is its first
   * commit and whose files.json records modified/added/renamed files.
   */
  function seedWithCheckout(): { base: string; head: string } {
    const dir = prCheckoutPath(key, tmp);
    fs.mkdirSync(dir, { recursive: true });
    g(["init", "-q", "-b", "main"], dir);
    fs.writeFileSync(path.join(dir, "a.ts"), "base a\n");
    fs.writeFileSync(path.join(dir, "legacy.ts"), "legacy body\n");
    g(["add", "."], dir);
    g(["commit", "-q", "-m", "base"], dir);
    const base = g(["rev-parse", "HEAD"], dir);
    fs.writeFileSync(path.join(dir, "a.ts"), "head a\n");
    g(["mv", "legacy.ts", "modern.ts"], dir);
    fs.writeFileSync(path.join(dir, "added.ts"), "new file\n");
    g(["add", "."], dir);
    g(["commit", "-q", "-m", "head"], dir);
    const head = g(["rev-parse", "HEAD"], dir);

    writeMeta(key, {
      host: key.host,
      owner: key.owner,
      repo: key.repo,
      number: key.number,
      url: "https://github.com/acme/widgets/pull/42",
      createdAt: new Date().toISOString(),
      archived: false,
    });
    appendEvent(key, {
      type: "pr-initialized",
      host: key.host,
      owner: key.owner,
      repo: key.repo,
      number: key.number,
      url: "https://github.com/acme/widgets/pull/42",
    });
    const files: FileDiff[] = [
      { path: "a.ts", status: "modified", binary: false, hunks: [mkHunk("a.ts", ["head a"], ["base a"])] },
      { path: "added.ts", status: "added", binary: false, hunks: [mkHunk("added.ts", ["new file"], [])] },
      { path: "modern.ts", oldPath: "legacy.ts", status: "renamed", binary: false, hunks: [] },
    ];
    const shas = { baseSha: base, headSha: head, mergeBase: base };
    writeRevision(key, 1, "diff", files, shas);
    appendEvent(key, {
      type: "revision-added",
      revision: 1,
      ...shas,
      baseOnly: false,
      files: toRevisionFiles(files),
    });
    return { base, head };
  }

  it("prints a modified file as it was at the merge base", () => {
    seedWithCheckout();
    const res = run(["base-file", keyToString(key), "a.ts"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("base a\n");
  });

  it("maps a renamed file's new path to its old path, and accepts the old path too", () => {
    seedWithCheckout();
    const byNew = run(["base-file", keyToString(key), "modern.ts"]);
    expect(byNew.status).toBe(0);
    expect(byNew.stdout).toBe("legacy body\n");
    const byOld = run(["base-file", keyToString(key), "legacy.ts"]);
    expect(byOld.stdout).toBe("legacy body\n");
  });

  it("exits 1 for a file the PR added", () => {
    seedWithCheckout();
    const res = run(["base-file", keyToString(key), "added.ts"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("not present at base (added by this PR)");
    expect(res.stdout).toBe("");
  });

  it("explains a missing checkout", () => {
    seedWithCheckout();
    fs.rmSync(prCheckoutPath(key, tmp), { recursive: true, force: true });
    const res = run(["base-file", keyToString(key), "a.ts"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("No managed checkout");
  });
  it("history lists a file's commits, following its rename", () => {
    seedWithCheckout();
    const res = run(["history", keyToString(key), "modern.ts"]);
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^[0-9a-f]{7,} \d{4}-\d{2}-\d{2} Test {2}head$/);
    expect(lines[1]).toMatch(/Test {2}base$/);
    expect(run(["history", keyToString(key), "a.ts", "--limit", "1"]).stdout.trim().split("\n")).toHaveLength(1);
  });

  it("history --lines blames a range", () => {
    seedWithCheckout();
    const res = run(["history", keyToString(key), "a.ts", "--lines", "1"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/\(Test \d{4}-\d{2}-\d{2} +1\) head a/);
  });

  it("history rejects a malformed range and reports git's own error", () => {
    seedWithCheckout();
    const bad = run(["history", keyToString(key), "a.ts", "--lines", "9-3"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/--lines takes a line or a range/);
    const missing = run(["history", keyToString(key), "nope.ts", "--lines", "1"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/nope\.ts/);
  });
});

describe("cli discard-revision", () => {
  it("drops the latest revision and says where the PR is now", () => {
    seed();
    seedRev2(["  return a + b + c;"]);
    const res = run(["discard-revision", keyToString(key), "2"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Discarded revision 2; back at revision 1.");
    expect(res.stdout).toContain("the next refresh adds revision 3");
    expect(loadState(key).currentRevision).toBe(1);
  });

  it("requires the current revision's number, spelled out", () => {
    seed();
    seedRev2(["  return a + b + c;"]);
    const before = eventCount();
    const res = run(["discard-revision", keyToString(key), "1"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/r1 is not the current revision \(r2\)/);
    expect(run(["discard-revision", keyToString(key)]).status).toBe(1);
    expect(eventCount()).toBe(before);
  });

  it("refuses the only revision", () => {
    seed();
    const res = run(["discard-revision", keyToString(key), "1"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/only revision/);
  });
});


it("reads cached threads and CI without fetching, including missing and malformed caches", () => {
  seed();
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cliPath, ...args, keyToString(key)], { encoding: "utf8", env: process.env }));
  expect(run("threads")).toMatchObject({ error: "no_threads_cache", threads: [] });
  expect(run("ci")).toMatchObject({ error: "no_ci_cache", checks: [] });
  const file = path.join(prDir(key), "threads.json");
  fs.writeFileSync(file, "{bad");
  expect(run("threads")).toMatchObject({ error: "no_threads_cache" });
  fs.writeFileSync(file, JSON.stringify({ fetchedAt: "today", threads: [
    { id: "t", path: "a.ts", line: null, isResolved: false, isOutdated: false,
      comments: [{ author: { login: "reader", bot: true }, isMine: true, createdAt: "today", body: "x".repeat(601) }] },
    { id: "other", path: "b.ts", line: 1, isResolved: true, isOutdated: false, comments: [] },
  ] }));
  expect(run("threads")).toMatchObject({ fetchedAt: "today", reviews: [], threads: [
    { authorKinds: ["bot"], comments: [{ body: "x".repeat(600), truncated: true }] }, { id: "other" },
  ] });
  expect(run("threads", "--mine").threads).toHaveLength(1);
  expect(run("threads", "--unresolved").threads).toHaveLength(1);
  updateMeta(key, { ci: { state: "success", headSha: "h", checkedAt: "today", checks: [{ name: "Build", state: "success", url: null }] } });
  expect(run("ci")).toMatchObject({ state: "success", fetchedAt: "today", checks: [{ name: "Build", conclusion: null }] });
});
