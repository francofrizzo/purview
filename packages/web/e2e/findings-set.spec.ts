import { test, expect, type Page } from "@playwright/test";
import { UNITS, hunkHeader, openPr, openUnit } from "./helpers";

/**
 * The `findingKinds` experiment's PR-wide findings: the Overview's Findings
 * section, a comment from a finding, a unit's findings open in its brief, and
 * `.` / `,` stepping through the marked lines.
 */

async function withExperiments(page: Page, ids: string) {
  await page.addInitScript((ids) => localStorage.setItem("reviewer.mockExperiments", ids), ids);
}

async function openOverview(page: Page) {
  await openPr(page);
  await page.getByTestId("sidebar-tab-overview").click();
  await expect(page.getByTestId("overview-behavior")).toBeVisible();
}

const BUG = "refundCharge() still keys off the raw orderId";
const OTHER = "The nightly run reads failed ledger rows as charges";

test("with finding kinds on, the Overview lists every finding by kind in Architecture's place", async ({ page }) => {
  await withExperiments(page, "architecture,findingKinds");
  await openOverview(page);
  const section = page.getByTestId("overview-findings");
  await expect(section).toBeVisible();
  await expect(page.getByTestId("overview-architecture")).toHaveCount(0);
  await expect(page.getByTestId("overview-jump-findings")).toHaveText("Findings");
  await expect(page.getByTestId("overview-jump-architecture")).toHaveCount(0);
  // After behavior changes, where Architecture was.
  const order = await page.locator("[data-section]").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")));
  expect(order.indexOf("findings")).toBe(order.indexOf("behavior") + 1);

  // Bugs, then deviations, then the warning with no kind; empty groups are left out.
  const groups = section.getByTestId("findings-group");
  expect(await groups.evaluateAll((els) => els.map((e) => e.getAttribute("data-group")))).toEqual(["bug", "deviation", "other"]);
  await expect(groups.getByTestId("findings-group-count")).toHaveText(["1", "1", "1"]);
  await expect(groups.first()).toContainText("Possible bugs");
  await expect(groups.last()).toContainText("Other warnings");

  const bug = section.locator('[data-testid="overview-finding"][data-kind="bug"]');
  await expect(bug).toContainText(BUG);
  await expect(bug.getByTestId("finding-unit")).toContainText(UNITS.charge);
  // The deviation as Architecture showed it: the rule beside the code, its note.
  const deviation = section.locator('[data-testid="overview-finding"][data-kind="deviation"]');
  await expect(deviation.getByTestId("architecture-rule")).toContainText("docs/architecture.md · Persistence");
  await expect(deviation.getByTestId("architecture-code")).toContainText("FROM charge_ledger");
  await expect(deviation.getByTestId("architecture-why")).toContainText("no paged read");
  await expect(deviation.getByTestId("finding-unit")).toContainText(UNITS.reconcile);

  // What the docs miss closes the section, with the sources and the rules checked.
  const docs = section.getByTestId("findings-docs");
  await expect(docs).toContainText("Worth documenting");
  await expect(docs.getByTestId("architecture-sources")).toHaveText("2 sources");
  await expect(docs.getByTestId("findings-docs-checked")).toHaveText("checked 4 rules");
  await expect(docs.getByTestId("architecture-decision")).toContainText("Jobs read the gateway in batches");

  // A place opens in the diff; the unit opens the unit.
  await bug.getByRole("button", { name: "src/billing/ledger.ts:17" }).click();
  await expect(hunkHeader(page, "a1b2c3d4e5f60005")).toHaveAttribute("data-focused", "true");
  await page.getByTestId("sidebar-tab-overview").click();
  await section.locator('[data-testid="overview-finding"][data-kind="other"]').getByTestId("finding-unit").getByRole("button").click();
  await expect(page.getByTestId("unit-header")).toContainText(UNITS.reconcile.slice(0, 30));
});

test("the Findings section copies the ticked findings, or all of them, as one task list", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await withExperiments(page, "architecture,findingKinds");
  await openOverview(page);
  const section = page.getByTestId("overview-findings");
  const copy = section.getByTestId("findings-copy");
  await expect(copy).toHaveText("Copy all (3)");
  await copy.click();
  const all = await page.evaluate(() => navigator.clipboard.readText());
  expect(all).toMatch(/^Findings from a review of acme\/billing#482/);
  expect(all).toContain("## Task 1");
  expect(all).toContain("## Task 3");
  expect(all).not.toContain("## Task 4");
  expect(all.indexOf(BUG)).toBeLessThan(all.indexOf("Reconciler queries the ledger table itself"));
  expect(all.indexOf("Reconciler queries the ledger table itself")).toBeLessThan(all.indexOf(OTHER));
  expect(all).toContain("### Possible bug: ");

  await section.locator('[data-testid="overview-finding"][data-kind="other"]').getByTestId("finding-check").check();
  await expect(copy).toHaveText("Copy 1");
  await copy.click();
  await expect(copy).toHaveAttribute("data-copied", "1");
  const one = await page.evaluate(() => navigator.clipboard.readText());
  expect(one).toContain(OTHER);
  expect(one).not.toContain(BUG);
  expect(one).not.toContain("## Task 2");

  const select = section.getByTestId("findings-select-all");
  await expect(select).toHaveText("Select all");
  await select.click();
  await expect(section.getByTestId("finding-check")).toHaveCount(3);
  for (const box of await section.getByTestId("finding-check").all()) await expect(box).toBeChecked();
  await expect(copy).toHaveText("Copy 3");
  await expect(select).toHaveText("Select none");
  await select.click();
  await expect(copy).toHaveText("Copy all (3)");
});

test("an analysis with no warnings says so in the Findings section", async ({ page }) => {
  await withExperiments(page, "architecture,findingKinds");
  await page.addInitScript(() => {
    localStorage.setItem("reviewer.mockArchitecture", "empty");
    localStorage.setItem("reviewer.mockFindings", "none");
  });
  await openOverview(page);
  const section = page.getByTestId("overview-findings");
  await expect(section.getByTestId("findings-none")).toHaveText("No warnings in this analysis.");
  await expect(section.getByTestId("findings-copy")).toHaveCount(0);
  await expect(section.getByTestId("findings-docs")).toHaveCount(0);
});

test("with finding kinds off, the Overview keeps its Architecture section and has no Findings", async ({ page }) => {
  await withExperiments(page, "architecture");
  await openOverview(page);
  await expect(page.getByTestId("overview-architecture")).toBeVisible();
  await expect(page.getByTestId("overview-jump-architecture")).toBeVisible();
  await expect(page.getByTestId("overview-findings")).toHaveCount(0);
  await expect(page.getByTestId("overview-jump-findings")).toHaveCount(0);
  // And no comment on a finding, open list or step keys.
  await page.getByTestId("sidebar-tab-units").click();
  await openUnit(page, UNITS.charge);
  await expect(page.getByTestId("unit-findings")).toHaveCount(0);
  await page.getByTestId("findings-toggle").click();
  await expect(page.getByTestId("finding-comment")).toHaveCount(0);
  await page.keyboard.press(".");
  await expect(page.getByTestId("line-flags")).toHaveCount(0);
});

test("Comment on a finding opens a draft on its first diff line, holding its text", async ({ page }) => {
  await withExperiments(page, "architecture,findingKinds");
  await openOverview(page);
  const bug = page.getByTestId("overview-findings").locator('[data-testid="overview-finding"][data-kind="bug"]');
  await bug.hover();
  // refund.ts:64 is outside the PR: the draft goes on ledger.ts:17.
  await expect(bug.getByTestId("finding-comment")).toHaveAttribute("data-tip", /ledger\.ts:17/);
  await bug.getByTestId("finding-comment").click();
  const box = page.getByTestId("composer-textarea");
  await expect(box).toBeVisible();
  const body = await box.inputValue();
  expect(body).toContain(BUG);
  expect(body).not.toContain("Possible bug");
  // In the diff, in the hunk that holds ledger.ts:17.
  await expect(hunkHeader(page, "a1b2c3d4e5f60005")).toHaveAttribute("data-focused", "true");
  await expect(page.getByTestId("comment-composer")).toBeInViewport();
});

test("Comment is in the unit's list and the gutter popover; with no diff line among its places it is disabled", async ({ page }) => {
  await withExperiments(page, "architecture,findingKinds");
  await page.addInitScript(() => localStorage.setItem("reviewer.mockFindings", "unplaced"));
  await openPr(page);
  await openUnit(page, UNITS.reconcile);
  const untested = page.getByTestId("unit-findings").locator('[data-kind="untested"]');
  await expect(untested.getByTestId("finding-comment")).toHaveAttribute("aria-disabled", "true");
  await expect(untested.getByTestId("finding-comment")).toHaveAttribute("data-tip", "None of its places is a line in this diff");
  await untested.getByTestId("finding-comment").click({ force: true });
  await expect(page.getByTestId("composer-textarea")).toHaveCount(0);

  await openUnit(page, UNITS.charge);
  await hunkHeader(page, "a1b2c3d4e5f60005").scrollIntoViewIfNeeded();
  await page.getByTestId("line-warning").click();
  const panel = page.getByTestId("line-flags");
  await expect(panel.getByTestId("finding-comment")).toHaveCount(2);
  await panel.getByTestId("unit-finding").first().getByTestId("finding-comment").click();
  await expect(page.getByTestId("composer-textarea")).toHaveValue(new RegExp(BUG.replace(/[()]/g, "\\$&")));
});

test("with finding kinds on, a unit's findings are open in its brief at body size, and fold per unit", async ({ page }) => {
  await withExperiments(page, "architecture,findingKinds");
  await openPr(page);
  await openUnit(page, UNITS.charge);
  const list = page.getByTestId("unit-findings");
  await expect(list).toBeVisible();
  await expect(list).toHaveAttribute("data-size", "body");
  await expect(list.getByTestId("unit-finding").first()).toContainText("Possible bug");
  const toggle = page.getByTestId("findings-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(list).toHaveCount(0);
  // Another unit's stay open; coming back, this one stays folded.
  await openUnit(page, UNITS.reconcile);
  await expect(page.getByTestId("unit-findings")).toBeVisible();
  await openUnit(page, UNITS.charge);
  await expect(page.getByTestId("findings-toggle")).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByTestId("unit-findings")).toHaveCount(0);
  // Remembered in memory only: a reload opens it again.
  await page.reload();
  await expect(page.getByTestId("unit-header")).toBeVisible();
  await openUnit(page, UNITS.charge);
  await expect(page.getByTestId("unit-findings")).toBeVisible();
});

test(". and , step through the findings' lines in reading order, opening each line's popover", async ({ page }) => {
  await withExperiments(page, "architecture,findingKinds");
  await openOverview(page);
  // From the Overview: the first stop is the charge unit's bug, on ledger.ts:17.
  await page.keyboard.press(".");
  const panel = page.getByTestId("line-flags");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("unit-header")).toContainText(UNITS.charge.slice(0, 30));
  await expect(panel.getByTestId("unit-finding").first()).toContainText(BUG);
  // Onward: the reconciliation's warning on reconcile.ts:27, then its
  // deviation on :114; past the last, back to the first.
  await page.keyboard.press(".");
  await expect(panel).toContainText(OTHER);
  await expect(page.getByTestId("unit-header")).toContainText(UNITS.reconcile.slice(0, 30));
  await page.keyboard.press(".");
  await expect(panel).toContainText("Reconciler queries the ledger table itself");
  await page.keyboard.press(".");
  await expect(panel.getByTestId("unit-finding").first()).toContainText(BUG);
  // Back with ",": from the first, round to the last.
  await page.keyboard.press(",");
  await expect(panel).toContainText("Reconciler queries the ledger table itself");
  await page.keyboard.press(",");
  await expect(panel).toContainText(OTHER);
  await page.keyboard.press("Escape");

  await page.keyboard.press("?");
  await expect(page.getByTestId("shortcuts-popover")).toContainText("next / previous finding");
});
