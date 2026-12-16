import { test, expect } from "@playwright/test";

test("clean up archived PRs: the window picks what goes, undated ones stay, and Remove takes them off the list", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("whats-new-close").click().catch(() => {});
  const billing = page.locator("section", { hasText: "acme/billing" }).first();
  const terraform = page.locator("section", { hasText: "infra/terraform-modules" }).first();
  // Two archived just now (the sweep); #468 went 40 days ago, terraform #61 before dates were kept.
  await billing.getByTestId(/^repo-auto-archive-/).click();
  await expect(billing.getByTestId(/^archived-toggle-/)).toContainText("archived (3)");

  await page.getByTestId("home-overflow").click();
  await page.getByTestId("home-cleanup-archived").click();
  const dialog = page.getByTestId("cleanup-archived-confirm-dialog");
  await expect(dialog).toBeVisible();
  // A month by default: #468 only.
  await expect(dialog.getByTestId("cleanup-window-1m")).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("cleanup-archived-count")).toContainText(/Removes 1 PR archived before/);
  await expect(dialog.getByTestId("cleanup-archived-undated")).toContainText(
    "1 PR archived before Purview kept the date is left alone.",
  );
  const remove = dialog.getByTestId("cleanup-archived-confirm");
  await expect(remove).toHaveText("Remove 1");
  await expect(remove).toBeEnabled();

  // Three months back: nothing, and the action says why it is off.
  await dialog.getByTestId("cleanup-window-3m").click();
  await expect(dialog.getByTestId("cleanup-archived-count")).toContainText(/No PR was archived before/);
  await expect(remove).toBeDisabled();
  await expect(remove).toHaveAttribute("data-tip", /No PR was archived before/);

  // A week: still only #468; the two archived today are not old enough.
  await dialog.getByTestId("cleanup-window-1w").click();
  await expect(dialog.getByTestId("cleanup-archived-count")).toContainText(/Removes 1 PR archived before/);
  await remove.click();
  await expect(dialog).toHaveCount(0);
  await expect(billing.getByTestId(/^archived-toggle-/)).toContainText("archived (2)");
  await expect(terraform.getByTestId(/^archived-toggle-/)).toContainText("archived (1)");
});
