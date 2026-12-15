import { test, expect, type Page } from "@playwright/test";
import { openComments, openPr } from "./helpers";

const THREAD = "T-0a1b2c3d-1111-4222-8333-444455556666";

/** Settings' "send notes to the PR's Amp thread by default", and whether the amp CLI is here. */
async function ampMock(page: Page, { byDefault = true, cli = true }: { byDefault?: boolean; cli?: boolean } = {}) {
  await page.addInitScript(
    ([on, missing]) => {
      if (on) localStorage.setItem("reviewer.mockAmp", "on");
      if (missing) localStorage.setItem("reviewer.mockAmpCli", "missing");
    },
    [byDefault, !cli] as const,
  );
}

test("with sending on, the notes for agents name the Amp thread they go to", async ({ page }) => {
  await ampMock(page);
  await openPr(page);
  await openComments(page);
  const line = page.getByTestId("drawer-section-agent").getByTestId("amp-thread");
  await expect(line).toContainText("Notes go to");
  await expect(line).toHaveAttribute("data-state", "on");
  await expect(line.getByRole("img", { name: "Amp" })).toBeVisible();
  await expect(line).toHaveAttribute("data-thread", THREAD);
  await expect(line.getByRole("link")).toHaveAttribute("href", `https://ampcode.com/threads/${THREAD}`);
});

test("a note waiting for an agent goes to the thread with send now, and shows it went to Amp", async ({ page }) => {
  await ampMock(page);
  await openPr(page);
  await openComments(page);
  // A GitHub draft moved to the notes for agents waits to be picked up.
  await page.getByTestId("move-draft-1").click();
  const agent = page.getByTestId("drawer-section-agent");
  // The Amp line says what waits; the card leaves it to it.
  await expect(agent.getByTestId("amp-send-now")).toBeVisible();
  await expect(agent.getByTestId("comment-card-draft-1").getByTestId("comment-waiting-pickup")).toHaveCount(0);
  await agent.getByTestId("amp-send-now").click();
  await expect(agent.getByTestId("amp-thread")).toContainText(/sent 1 note just now/);
  await expect(agent.getByTestId("comment-card-draft-1")).toContainText("Picked up by Amp");
});

test("off by default: the chip is faint, the notes say sending is off, and turn on starts it", async ({ page }) => {
  await ampMock(page, { byDefault: false });
  await openPr(page);
  await expect(page.getByTestId("topbar-amp")).toHaveAttribute("data-state", "off");
  await openComments(page);
  const line = page.getByTestId("drawer-section-agent").getByTestId("amp-thread");
  await expect(line).toHaveAttribute("data-state", "off");
  await expect(line).toContainText("is off");
  await line.getByTestId("amp-turn-on").click();
  await expect(line).toHaveAttribute("data-state", "on");
  await expect(page.getByTestId("topbar-amp")).toHaveAttribute("data-state", "linked");
});

test("the top bar chip opens the thread and switches sending for the PR, or back to Settings' default", async ({ page }) => {
  await ampMock(page);
  await openPr(page);
  const chip = page.getByTestId("topbar-amp");
  await expect(chip).toHaveAttribute("data-state", "linked");
  await chip.hover();
  const panel = page.getByTestId("topbar-amp-panel");
  await expect(panel).toContainText("named in a commit");
  await expect(panel).toContainText("On as in Settings → Amp.");
  await expect(panel).toContainText("notes go as you save them");
  await expect(page.getByTestId("topbar-amp-link")).toHaveAttribute("href", `https://ampcode.com/threads/${THREAD}`);

  await page.getByTestId("topbar-amp-switch").click();
  await expect(chip).toHaveAttribute("data-state", "off");
  await expect(panel).toContainText("Set for this PR.");
  await page.getByTestId("topbar-amp-reset").click();
  await expect(chip).toHaveAttribute("data-state", "linked");
  await expect(page.getByTestId("topbar-amp-switch")).toBeChecked();
});

test("without the amp CLI, the chip is marked and its popover says how to install it", async ({ page }) => {
  await ampMock(page, { cli: false });
  await openPr(page);
  const chip = page.getByTestId("topbar-amp");
  await expect(chip).toHaveAttribute("data-state", "no-cli");
  await chip.hover();
  const install = page.getByTestId("topbar-amp-install");
  await expect(install).toContainText("not installed");
  await expect(install).toContainText("curl -fsSL https://ampcode.com/install.sh | bash");
  await expect(install.getByRole("button", { name: /^Copy curl/ })).toBeVisible();
  await openComments(page);
  await expect(page.getByTestId("amp-no-cli")).toBeVisible();
});

test("Settings → Amp turns sending on by default, off until then", async ({ page }) => {
  await page.goto("/settings");
  await page.getByTestId("settings-nav-amp").click();
  const box = page.getByTestId("global-amp-default");
  await expect(box).not.toBeChecked();
  await box.click();
  await expect(box).toBeChecked();
  await expect(page.locator("#settings-amp")).toContainText("curl -fsSL https://ampcode.com/install.sh | bash");
});
