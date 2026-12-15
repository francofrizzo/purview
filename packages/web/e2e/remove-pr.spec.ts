import { expect, test } from "@playwright/test";
import { PR_PATH, openPr } from "./helpers";

const KEY = "github.com/acme/billing/482";

test("remove from Purview asks first, says what goes, and takes the PR off the list", async ({ page }) => {
  await openPr(page);
  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-remove-pr").click();
  const dialog = page.getByTestId("remove-pr-confirm-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("remove-pr-losses")).toContainText(/draft comment/);
  await expect(dialog.getByTestId("remove-pr-losses")).toContainText("cannot be undone");
  await expect(dialog.getByTestId("remove-pr-archive-instead")).toBeVisible();

  // Cancel leaves everything as it was.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${PR_PATH}`));

  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-remove-pr").click();
  await page.getByTestId("remove-pr-confirm").click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByTestId("whats-new-close").click().catch(() => {});
  await expect(page.getByTestId("pr-row-github.com/acme/billing/491")).toBeVisible();
  await expect(page.getByTestId(`pr-row-${KEY}`)).toHaveCount(0);
});

test("archive instead, from the remove confirm, archives and goes home", async ({ page }) => {
  await openPr(page);
  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-remove-pr").click();
  await page.getByTestId("remove-pr-archive-instead").click();
  await expect(page).toHaveURL(/\/$/);
  await page.goBack();
  await expect(page.getByTestId("topbar-archived")).toBeVisible();
});

test("remove from Purview waits while an analysis runs", async ({ page }) => {
  await openPr(page);
  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-analyze-again").click();
  await expect(page.locator("nav").getByTestId("analysis-banner")).toContainText("Analyzing");
  await page.getByTestId("topbar-overflow").click();
  const item = page.getByTestId("menu-remove-pr");
  await expect(item).toBeDisabled();
  await expect(item).toHaveAttribute("data-tip", /analysis is running/);
});
