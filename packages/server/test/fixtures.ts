import { fileURLToPath } from "node:url";
import {
  appendEvent,
  appendEvents,
  parseDiff,
  toRevisionFiles,
  writeMeta,
  writeRevision,
  type PrKey,
} from "@reviewer/core";

/**
 * The skill directory's files (RUBRIC.md, WRITING.md) that every run's
 * instructions inline: copy them into a test's own skill dir.
 */
export const SKILL_SOURCE = fileURLToPath(new URL("../../../skills/pr-review", import.meta.url));

export const key: PrKey = {
  host: "github.com",
  owner: "acme",
  repo: "widgets",
  number: 7,
};

export const REV1_PATCH = `diff --git a/src/foo.ts b/src/foo.ts
index 1111111..2222222 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,3 +1,3 @@
 line1
-old2
+new2
 line3
@@ -10,3 +10,3 @@
 line10
-old11
+new11
 line12
`;

export const REV2_PATCH = `diff --git a/src/foo.ts b/src/foo.ts
index 1111111..3333333 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,3 +1,3 @@
 line1
-old2
+newer2
 line3
@@ -10,3 +10,3 @@
 line10
-old11
+new11
 line12
`;

/**
 * A wide first hunk, so that editing a single line still clears core's fuzzy
 * threshold (Jaccard is over the *set* of added+removed lines, so a two-line
 * hunk with one line edited scores only 0.33 and would be archived instead).
 */
const bigHunk = (line5: string, at = 20) => `diff --git a/src/foo.ts b/src/foo.ts
index 1111111..2222222 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,8 +1,8 @@
 line1
-old2
-old3
-old4
-old5
+new2
+new3
+new4
+${line5}
 line9
@@ -${at},3 +${at},3 @@
 line20
-old21
+new21
 line22
`;

/** revision 1: the reader views the wide hunk here. */
export const DOD_REV1 = bigHunk("new5");
/** revision 2: one line of that hunk changes -> fuzzy match, changedSinceViewed. */
export const DOD_REV2 = bigHunk("newer5");
/**
 * revision 3: REV2's hunks, the second one lower in the file — so every hunk
 * carries over *identically* here (the same diff outright would only
 * fast-forward revision 2). Diffing r3 against r2 would show nothing,
 * which is what makes this the regression case for baselining diff-of-diffs
 * on the revision the reader actually viewed.
 */
export const DOD_REV3 = bigHunk("newer5", 30);
/** REV1's hunks, the second one lower in the file: a new revision with nothing new in it. */
export const DOD_REV1_SHIFTED = bigHunk("new5", 30);

/**
 * Build a PR state dir directly through @reviewer/core's store functions
 * (writeMeta / appendEvents / writeRevision), the way the SPEC describes
 * revisions/state being assembled — no network, no `gh`.
 */
export function buildFixture(
  root: string,
  patch: string = REV1_PATCH,
  /** real commit shas, for tests that exercise the managed checkout */
  shas: { baseSha: string; headSha: string; mergeBase: string } = {
    baseSha: "base1",
    headSha: "head1",
    mergeBase: "mb1",
  },
): { key: PrKey; hunkIds: string[] } {
  const files = parseDiff(patch);
  const hunkIds = files.flatMap((f) => f.hunks.map((h) => h.id));

  writeMeta(
    key,
    {
      host: key.host,
      owner: key.owner,
      repo: key.repo,
      number: key.number,
      url: `https://github.com/${key.owner}/${key.repo}/pull/${key.number}`,
      title: "Add widgets",
      createdAt: new Date().toISOString(),
    },
    root,
  );
  appendEvent(
    key,
    {
      type: "pr-initialized",
      host: key.host,
      owner: key.owner,
      repo: key.repo,
      number: key.number,
      url: `https://github.com/${key.owner}/${key.repo}/pull/${key.number}`,
      title: "Add widgets",
    },
    root,
  );
  writeRevision(
    key,
    1,
    patch,
    files,
    shas,
    root,
  );
  appendEvents(
    key,
    [
      {
        type: "revision-added",
        revision: 1,
        ...shas,
        baseOnly: false,
        files: toRevisionFiles(files),
      },
      {
        type: "analysis-set",
        revision: 1,
        summary: "Adds widgets.",
        concepts: [{ term: "Widget", means: "A small thing the PR adds.", aka: ["WidgetBox"] }],
        units: [
          {
            id: "unit-1",
            title: "Widget logic",
            summary: "Core widget behavior.",
            kind: "core-logic",
            attention: "must-read",
            attentionWhy: "New behavior",
            riskFlags: [],
            hunks: hunkIds.map((id) => ({ id })),
            order: 1,
          },
        ],
        unassigned: [],
      },
    ],
    root,
  );

  return { key, hunkIds };
}
