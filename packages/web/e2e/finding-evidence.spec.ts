import { test, expect } from "@playwright/test";
import { UNITS, hunkHeader, openPr, openUnit } from "./helpers";

test("a finding's evidence opens the places the diff shows and leaves the rest as text", async ({ page }) => {
  await openPr(page);
  await openUnit(page, UNITS.charge);
  await page.getByTestId("findings-toggle").click();
  const findings = page.getByTestId("unit-findings");
  // The fixture's warning cites refund.ts (not in the PR) and ledger.ts:17,
  // inside hunk 0005.
  const evidence = findings.getByTestId("finding-evidence").first();
  await expect(evidence.getByRole("button", { name: /refund\.ts/ })).toHaveCount(0);
  // The file and the line show; the folders are on hover.
  await expect(evidence).toContainText("ledger.ts 17");
  await expect(evidence).not.toContainText("src/billing/");
  // Places only: the analysis's words and globs are left out; past two, "+N places".
  await expect(evidence.locator("[data-place]")).toHaveText(["refund.ts 64", "ledger.ts 17"]);
  await expect(evidence).not.toContainText("covers a replay");
  await evidence.getByTestId("finding-evidence-more").click();
  await expect(evidence.locator("[data-place]")).toHaveText(["refund.ts 64", "ledger.ts 17", "capture.ts 30"]);
  await expect(evidence.getByTestId("finding-evidence-more")).toHaveCount(0);
  await evidence.getByRole("button", { name: "src/billing/ledger.ts:17" }).click();
  const header = hunkHeader(page, "a1b2c3d4e5f60005");
  await expect(header).toHaveAttribute("data-focused", "true");
  await expect(header).toBeInViewport();
});

test("findings show warnings only: a unit whose findings are all notes shows none", async ({ page }) => {
  await openPr(page);
  await openUnit(page, UNITS.charge);
  await page.getByTestId("findings-toggle").click();
  // Its own warning (its note left out), then the reconciliation's, which cites its ledger.ts:17.
  await expect(page.getByTestId("unit-findings").locator("li")).toHaveCount(2);
  await openUnit(page, UNITS.retry);
  await expect(page.getByTestId("unit-brief")).toBeVisible();
  await expect(page.getByTestId("findings-toggle")).toHaveCount(0);
});

test("a warning marks the line it cites in the gutter; the mark opens its warnings, each with its unit", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openPr(page);
  await openUnit(page, UNITS.charge);
  const header = hunkHeader(page, "a1b2c3d4e5f60005");
  await header.scrollIntoViewIfNeeded();
  const mark = page.getByTestId("line-warning");
  await expect(mark).toHaveCount(1);
  // Hovering opens it and leaving closes it; a click keeps it open.
  const panel = page.getByTestId("line-flags");
  await mark.hover();
  await expect(panel).toBeVisible();
  await page.mouse.move(5, 400);
  await expect(panel).toHaveCount(0);
  await mark.click();
  await page.mouse.move(5, 400);
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId("unit-finding")).toHaveCount(2);
  const own = panel.getByTestId("unit-finding").first();
  await expect(own).toContainText("refundCharge() still keys off the raw orderId");
  await expect(own.getByTestId("finding-unit")).toContainText(UNITS.charge);
  await own.getByTestId("finding-copy").click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("refundCharge()");
  // Cited from the popover, the finding rides on the chat's next message.
  await own.getByTestId("quote-button").click();
  await expect(page.getByTestId("chat-panel")).toContainText("refundCharge() still keys");
  // The other unit's warning opens its unit. (The chat opening beside the
  // diff may have moved the mark, closing the panel.)
  if (!(await panel.isVisible())) await mark.click();
  await panel.getByTestId("unit-finding").nth(1).getByTestId("finding-unit").getByRole("button").click();
  await expect(page.getByTestId("unit-brief")).toContainText("A Reconciler pages through charge_ledger");
});

test("another unit's warning that cites this unit's code lists among its findings, naming its unit", async ({ page }) => {
  await openPr(page);
  await openUnit(page, UNITS.charge);
  await page.getByTestId("findings-toggle").click();
  const cited = page.getByTestId("unit-findings").locator('[data-from="ledger-reconciliation"]');
  await expect(cited).toContainText("The nightly run reads failed ledger rows");
  await expect(cited.getByTestId("finding-unit")).toContainText(UNITS.reconcile);
});

test("a finding copies as a task for an agent", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openPr(page);
  await openUnit(page, UNITS.charge);
  await page.getByTestId("findings-toggle").click();
  const finding = page.getByTestId("unit-finding").first();
  await finding.hover();
  await finding.getByTestId("finding-copy").click();
  await expect(finding.getByTestId("finding-copy")).toHaveAttribute("data-copied", "1");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("Check it: fix it if it holds");
  expect(text).toContain("Where: ");
  expect(text).toContain("src/billing/ledger.ts:17");
});

test("with finding kinds on, a warning says its kind, and a unit's architecture deviation opens its Overview row", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "architecture,findingKinds"));
  await openPr(page);
  await openUnit(page, UNITS.charge);
  await page.getByTestId("findings-toggle").click();
  const finding = page.getByTestId("unit-finding").first();
  await expect(finding).toHaveAttribute("data-kind", "bug");
  await expect(finding).toContainText("Possible bug");
  // ledger.ts:17 is where this bug is; the reconciliation's warning only
  // read it (its site is reconcile.ts:27), so the mark is the bug's alone.
  await hunkHeader(page, "a1b2c3d4e5f60005").scrollIntoViewIfNeeded();
  const mark = page.getByTestId("line-warning");
  await expect(mark).toHaveAttribute("data-kind", "bug");
  await mark.click();
  await expect(page.getByTestId("line-flags").getByTestId("unit-finding")).toHaveCount(1);
  await expect(page.getByTestId("line-flags").getByTestId("unit-finding").first()).toHaveAttribute("data-kind", "bug");
  await page.keyboard.press("Escape");

  await openUnit(page, UNITS.reconcile);
  const toggle = page.getByTestId("findings-toggle");
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  const deviation = page.getByTestId("unit-deviation");
  await expect(deviation).toContainText("Reconciler queries the ledger table itself");
  await expect(deviation).toContainText("docs/architecture.md");
  await deviation.getByTestId("unit-deviation-open").click();
  const row = page.getByTestId("overview-findings").locator('[data-testid="overview-finding"][data-kind="deviation"]');
  await expect(row).toHaveAttribute("data-focused", "true");
  await expect(row).toBeInViewport();
});

test("with finding kinds off, a warning shows no kind and a unit no deviation", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "architecture"));
  await openPr(page);
  await openUnit(page, UNITS.charge);
  await page.getByTestId("findings-toggle").click();
  await expect(page.getByTestId("unit-finding").first()).not.toHaveAttribute("data-kind", /.+/);
  await expect(page.getByTestId("unit-finding").first()).not.toContainText("Possible bug");
  await expect(page.getByTestId("unit-deviation")).toHaveCount(0);
  await expect(page.locator('[data-testid="line-warning"][data-kind]')).toHaveCount(0);
});
