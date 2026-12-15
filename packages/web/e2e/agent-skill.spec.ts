import { test, expect } from "@playwright/test";

test("Coding agents offers a selectable install prompt and copies it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/settings");
  await page.getByTestId("settings-nav-coding-agents").click();
  const section = page.locator("#settings-coding-agents");
  await expect(section.getByRole("heading", { name: "Coding agents" })).toBeVisible();
  const prompt = section.getByRole("textbox", { name: "Any other agent: paste this into it" });
  await expect(prompt).toHaveValue(/api\/skill\/manifest.json/);
  await expect(prompt).toHaveAttribute("readonly", "");
  const copy = section.getByRole("button", { name: "copy prompt", exact: true });
  await copy.click();
  await expect(copy).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await prompt.inputValue());
  await expect(section).toContainText("purview skill install");
});

test("Coding agents installs or updates the skill for each agent and says what each holds", async ({ page }) => {
  await page.goto("/settings");
  await page.getByTestId("settings-nav-coding-agents").click();
  await expect(page.getByTestId("skill-target-state-claude")).toHaveText("Installed, up to date");
  await expect(page.getByTestId("skill-install-claude")).toBeDisabled();
  await expect(page.getByTestId("skill-target-state-codex")).toHaveText("Installed, older revision");
  await expect(page.getByTestId("skill-target-state-agents")).toHaveText("No ~/.agents folder");

  await expect(page.getByTestId("skill-install-codex")).toHaveText("Update");
  await page.getByTestId("skill-install-codex").click();
  await expect(page.getByTestId("skill-target-state-codex")).toHaveText("Installed, up to date");
  await expect(page.getByTestId("skill-install-codex")).toBeDisabled();

  await expect(page.getByTestId("skill-install-agents")).toHaveText("Install");
  await page.getByTestId("skill-install-agents").click();
  await expect(page.getByTestId("skill-target-state-agents")).toHaveText("Installed, up to date");
});

test("Coding agents can also send GitHub drafts to agents, off until turned on", async ({ page }) => {
  await page.goto("/settings");
  await page.getByTestId("settings-nav-coding-agents").click();
  const box = page.getByTestId("global-agent-github-drafts");
  await expect(box).not.toBeChecked();
  await box.click();
  await expect(box).toBeChecked();
});
