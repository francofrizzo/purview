import { expect, test } from "@playwright/test";
import { openPr } from "./helpers";

test("a PR with no analysis shows its state as a card at the top of the sidebar", async ({ page }) => {
  await page.goto("/pr/github.com/acme/billing/502");
  const card = page.locator("nav").getByTestId("analysis-banner");
  await expect(card).toContainText("Not analyzed yet");
  await expect(card).not.toHaveAttribute("data-compact", "true");
  await card.getByTestId("analysis-start").click();
  await expect(card).toContainText(/Analysis queued|Analyzing/);
  await expect(card.getByTestId("analysis-cancel")).toBeVisible();
});

test("re-analyzing a PR with units is one line above the units, with cancel", async ({ page }) => {
  await openPr(page);
  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-analyze-again").click();
  const line = page.locator("nav").getByTestId("analysis-banner");
  await expect(line).toHaveAttribute("data-compact", "true");
  await expect(line).toContainText("Analyzing");
  await line.getByTestId("analysis-cancel").click();
  await expect(line).toHaveCount(0);
});

test("an action's result is a toast that can be closed; a confirm is a dialog", async ({ page }) => {
  await openPr(page);
  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-sync").click();
  const toast = page.getByTestId("sync-notice");
  await expect(toast).toContainText("Synced to GitHub");
  await toast.getByRole("button", { name: "Dismiss" }).click();
  await expect(toast).toHaveCount(0);

  await page.getByTestId("topbar-overflow").click();
  await page.getByTestId("menu-share-analysis-to-pr").click();
  const dialog = page.getByTestId("share-analysis-confirm-dialog");
  await expect(dialog).toContainText("Share the analysis on this PR?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
});

test("the analysis card names the agent the analysis runs on", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("whats-new-close").click().catch(() => {});
  // The fixture repo pins Claude for analyses; switch it to Codex there.
  await page.getByTestId("repo-settings-github.com/acme/billing").click();
  await page.getByTestId("analysis-harness-select").selectOption("codex");
  await expect(page.getByTestId("analysis-harness-select")).toHaveValue("codex");
  // In-app from here on: a reload would reset the mock's config.
  await page.evaluate(() => {
    history.pushState({}, "", "/pr/github.com/acme/billing/502");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  const card = page.locator("nav").getByTestId("analysis-banner");
  await expect(card).toContainText("Run the analysis to have Codex read the diff");
  await card.getByTestId("analysis-start").click();
  await expect(card).toContainText("Codex is reading the diff");
});
