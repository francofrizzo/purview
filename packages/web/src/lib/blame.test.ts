import { describe, expect, it } from "vitest";
import type { BlameCommit, BlameResponse } from "../api/types";
import {
  annotationText,
  blameLinks,
  blameTarget,
  commitForLine,
  prNumberFromSubject,
  relativeAge,
  unavailableText,
} from "./blame";

const commit = (over: Partial<BlameCommit> = {}): BlameCommit => ({
  sha: "a".repeat(40),
  author: "Ana",
  time: 0,
  summary: "Tweak keep (#12)",
  inPr: false,
  ...over,
});

describe("blameTarget", () => {
  it("blames removed lines on the old side and everything else on the new", () => {
    expect(blameTarget("del", 4, undefined)).toEqual({ side: "old", line: 4 });
    expect(blameTarget("add", undefined, 9)).toEqual({ side: "new", line: 9 });
    expect(blameTarget("context", 3, 5)).toEqual({ side: "new", line: 5 });
    expect(blameTarget("none", undefined, undefined)).toBeNull();
  });
});

describe("commitForLine", () => {
  it("reads line n from lines[n - 1], and nothing from an unavailable answer", () => {
    const res: BlameResponse = { available: true, sha: "x", side: "new", path: "f", lines: [0, null, 1], commits: [commit(), commit({ author: "Bob" })] };
    expect(commitForLine(res, 1)?.author).toBe("Ana");
    expect(commitForLine(res, 2)).toBeNull();
    expect(commitForLine(res, 3)?.author).toBe("Bob");
    expect(commitForLine(res, 9)).toBeNull();
    expect(commitForLine({ available: false, reason: "no_local_repo" }, 1)).toBeNull();
  });
});

describe("relativeAge", () => {
  const now = 1_000_000_000;
  it("says the age the way an editor does", () => {
    expect(relativeAge(now - 10, now)).toBe("just now");
    expect(relativeAge(now - 60, now)).toBe("1 minute ago");
    expect(relativeAge(now - 3 * 3600, now)).toBe("3 hours ago");
    expect(relativeAge(now - 2 * 86400, now)).toBe("2 days ago");
    expect(relativeAge(now - 20 * 86400, now)).toBe("2 weeks ago");
    expect(relativeAge(now - 95 * 86400, now)).toBe("3 months ago");
    expect(relativeAge(now - 800 * 86400, now)).toBe("2 years ago");
  });
});

describe("prNumberFromSubject", () => {
  it("reads squash and merge subjects, and nothing else", () => {
    expect(prNumberFromSubject("Tweak keep (#12)")).toBe(12);
    expect(prNumberFromSubject("Merge pull request #7 from acme/feature")).toBe(7);
    expect(prNumberFromSubject("Fix #12 in the middle")).toBeNull();
  });
});

describe("annotationText and blameLinks", () => {
  const repo = { host: "github.com", owner: "acme", repo: "widgets", number: 7 };
  it("names the PR's own commits as this PR", () => {
    const own = commit({ inPr: true, summary: "Rename and edit" });
    expect(annotationText(own)).toBe("this PR · Rename and edit");
    expect(blameLinks(repo, own)).toEqual({
      commit: `https://github.com/acme/widgets/commit/${own.sha}`,
      pr: { url: `https://github.com/acme/widgets/pull/7/commits/${own.sha}`, label: "#7 (this PR)" },
    });
  });
  it("names the author and age of a base commit, linking the PR its subject names", () => {
    const base = commit({ time: 0 });
    expect(annotationText(base, 2 * 86400)).toBe("Ana, 2 days ago · Tweak keep (#12)");
    expect(blameLinks(repo, base).pr).toEqual({ url: "https://github.com/acme/widgets/pull/12", label: "#12" });
    expect(blameLinks(repo, commit({ summary: "Initial" })).pr).toBeUndefined();
  });
  it("speaks for a missing clone, and stays quiet otherwise", () => {
    expect(unavailableText({ available: false, reason: "no_local_repo" })).toBe("no local repo");
    expect(unavailableText({ available: false, reason: "no_file" })).toBeNull();
    expect(unavailableText(undefined)).toBeNull();
  });
});
