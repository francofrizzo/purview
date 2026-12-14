import { test, expect } from "@playwright/test";
import { UNITS, openPr, openUnit } from "./helpers";

/** Files with no hunks (pure renames, binaries) sit in the guide: in their unit's files, or in "Not in any unit". */

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockBareFiles", "1"));
});

test("a renamed file with no line changes is listed among its unit's files", async ({ page }) => {
  await openPr(page);
  await openUnit(page, UNITS.wiring);
  await page.getByTestId("unit-files-toggle").click();
  const row = page.getByTestId("unit-files").locator('[data-bare="true"]');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("retryPolicy.ts");
  await expect(row).toContainText("no line changes");
  await expect(row).toHaveAttribute("data-tip", /Renamed from src\/billing\/retry\.ts/);
  await expect(row).toBeDisabled();
  // The diff draws it after the unit's hunks: its header, and what changed.
  await expect(page.getByTestId("file-header-src/billing/retryPolicy.ts")).toBeVisible();
  await expect(page.getByTestId("bare-file-src/billing/retryPolicy.ts")).toContainText("File renamed without changes, from src/billing/retry.ts");
});

test("a renamed file no unit holds is listed under Not in any unit", async ({ page }) => {
  await openPr(page);
  const group = page.getByTestId("unplaced-group");
  // The fixture's one unplaced hunk, and the file.
  await expect(group).toContainText("(2)");
  await group.getByRole("button").click();
  await expect(page.getByTestId("unplaced-file-rows")).toContainText("gateway.ts");
  await expect(page.getByTestId("bare-file-src/billing/legacy/gateway.ts")).toContainText("File renamed without changes");
});
