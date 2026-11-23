import { test, expect } from "@playwright/test";
import { openComments, openPr } from "./helpers";

test("with the Amp integration on, the notes for agents name the Amp thread they go to", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "ampIntegration"));
  await openPr(page);
  await openComments(page);
  const line = page.getByTestId("drawer-section-agent").getByTestId("amp-thread");
  await expect(line).toContainText("Notes go to");
  await expect(line.getByRole("img", { name: "Amp" })).toBeVisible();
  await expect(line).toHaveAttribute("data-thread", "T-0a1b2c3d-1111-4222-8333-444455556666");
  await expect(line.getByRole("link")).toHaveAttribute("href", "https://ampcode.com/threads/T-0a1b2c3d-1111-4222-8333-444455556666");
});

test("a note waiting for an agent goes to the thread with send now, and shows it went to Amp", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "ampIntegration"));
  await openPr(page);
  await openComments(page);
  // A GitHub draft moved to the notes for agents waits to be picked up.
  await page.getByTestId("move-draft-1").click();
  const agent = page.getByTestId("drawer-section-agent");
  await agent.getByTestId("amp-send-now").click();
  await expect(agent.getByTestId("amp-thread")).toContainText(/sent 1 note just now/);
  await expect(agent.getByTestId("comment-card-draft-1")).toContainText("Picked up by Amp");
});

test("with the Amp integration on, the top bar says the PR is linked to an Amp thread and opens it", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "ampIntegration"));
  await openPr(page);
  const chip = page.getByTestId("topbar-amp");
  await expect(chip).toHaveAttribute("data-state", "linked");
  await chip.hover();
  const panel = page.getByTestId("topbar-amp-panel");
  await expect(panel).toContainText("named in a commit");
  await expect(panel).toContainText("notes go as you save them");
  await expect(page.getByTestId("topbar-amp-link")).toHaveAttribute("href", "https://ampcode.com/threads/T-0a1b2c3d-1111-4222-8333-444455556666");
});

test("with the Amp integration off, nothing says Amp", async ({ page }) => {
  await openPr(page);
  await openComments(page);
  await expect(page.getByTestId("drawer-section-agent")).toBeVisible();
  await expect(page.getByTestId("amp-thread")).toHaveCount(0);
  await expect(page.getByTestId("topbar-amp")).toHaveCount(0);
});
