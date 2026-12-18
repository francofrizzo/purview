import { test, expect, type Page } from "@playwright/test";
import { UNITS, lineRow, openPr } from "./helpers";

/** The `architecture` experiment: deviations among the Overview's findings, and the docs it read, only while it is on. */

async function openOverview(page: Page, opts: { on?: boolean; empty?: boolean } = {}) {
  await page.addInitScript(({ on, empty }) => {
    if (on) localStorage.setItem("reviewer.mockExperiments", "architecture");
    if (empty) localStorage.setItem("reviewer.mockArchitecture", "empty");
  }, { on: opts.on ?? true, empty: opts.empty ?? false });
  await openPr(page);
  await page.getByTestId("sidebar-tab-overview").click();
  await expect(page.getByTestId("overview-findings")).toBeVisible();
}

const deviationRow = (page: Page) => page.getByTestId("overview-findings").locator('[data-testid="overview-finding"][data-kind="deviation"]');

test("off, the analysis's architecture shows nowhere; turned on in Settings, its deviations join the findings", async ({ page }) => {
  await openOverview(page, { on: false });
  await expect(deviationRow(page)).toHaveCount(0);
  await expect(page.getByTestId("findings-docs")).toHaveCount(0);

  // In-app: a reload would reset the mock's config.
  await page.evaluate(() => {
    history.pushState({}, "", "/settings");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await page.getByTestId("experiment-architecture").click();
  await expect(page.getByTestId("experiment-architecture")).toBeChecked();
  await page.goBack();
  await page.getByTestId("sidebar-tab-overview").click();
  await expect(deviationRow(page)).toHaveCount(1);
  await expect(page.getByTestId("findings-docs")).toBeVisible();
  // The findings come after behavior changes.
  const order = await page.locator("[data-section]").evaluateAll((els) => els.map((e) => e.getAttribute("data-section")));
  expect(order.indexOf("findings")).toBe(order.indexOf("behavior") + 1);
});

test("a deviation quotes the rule beside the code and opens its unit at the line", async ({ page }) => {
  await openOverview(page);
  const row = deviationRow(page);
  await expect(row.getByTestId("architecture-rule")).toContainText("everything else goes through");
  await expect(row.getByTestId("architecture-code")).toContainText("src/billing/reconcile.ts:114");
  await row.getByTestId("finding-deviation-open").click();
  await expect(page.getByTestId("unit-header")).toContainText(UNITS.reconcile.slice(0, 30));
  await expect(lineRow(page, 114)).toBeInViewport();
});

test("the docs it read sit under the findings; a doc the PR changes opens in Files", async ({ page }) => {
  await openOverview(page);
  const docs = page.getByTestId("findings-docs");
  // A count; the paths on hover.
  await expect(docs.getByTestId("architecture-sources")).toHaveText("2 sources");
  await docs.getByTestId("architecture-sources").hover();
  const sources = page.getByTestId("architecture-sources-panel").getByTestId("architecture-source");
  await expect(sources).toHaveText(["docs/architecture.md", "docs/billing.md"]);
  // Not in the PR: a path, not a button.
  await expect(sources.first()).toHaveAttribute("data-tip", /does not change it/);
  await expect(docs.getByTestId("findings-docs-checked")).toHaveText("checked 4 rules");
  await expect(docs.getByTestId("findings-docs-checked")).toHaveAttribute("data-tip", /Charges go through the gateway adapter\./);

  await sources.getByText("docs/billing.md").click();
  await expect(page.getByTestId("overview")).toHaveCount(0);
  await expect(page.locator('[data-testid^="hunk-header-a1b2c3d4e5f60009"]')).toBeVisible();
});

test("a decision the docs miss offers the line to add to them, and copies it", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openOverview(page);
  const docs = page.getByTestId("findings-docs");
  await expect(docs).toContainText("Worth documenting");
  const decision = docs.getByTestId("architecture-decision");
  await expect(decision).toHaveCount(1);
  await expect(decision).toContainText("Jobs read the gateway in batches");
  const line = decision.getByTestId("architecture-docline");
  await expect(line).toContainText("docs/architecture.md · Gateway");
  await line.getByTestId("architecture-docline-copy").getByRole("button").click();
  await expect(line.getByTestId("architecture-docline-copy")).toContainText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "Jobs may read the gateway in batches (`chargesByKeys`); request paths call it one charge at a time.",
  );
  await decision.getByRole("button", { name: /Jobs read the gateway/ }).click();
  await expect(page.getByTestId("unit-header")).toContainText(UNITS.reconcile.slice(0, 30));
});

test("a PR that follows its docs says so, with the docs it read", async ({ page }) => {
  await openOverview(page, { empty: true });
  const docs = page.getByTestId("findings-docs");
  await expect(docs.getByTestId("findings-docs-none")).toHaveText("Follows the documented architecture.");
  await expect(deviationRow(page)).toHaveCount(0);
  await expect(docs.getByTestId("architecture-decision")).toHaveCount(0);
  await expect(docs.getByTestId("architecture-sources")).toHaveText("2 sources");
  await expect(docs.getByTestId("findings-docs-checked")).toHaveText("checked 4 rules");
});

test("the repo's architecture docs are a repo setting only while the experiment is on", async ({ page }) => {
  await page.goto("/repo/github.com/acme/billing/settings");
  await expect(page.getByTestId("settings-nav-rubric")).toBeVisible();
  await expect(page.getByTestId("architecture-docs")).toHaveCount(0);

  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "architecture"));
  await page.goto("/repo/github.com/acme/billing/settings");
  await expect(page.getByTestId("settings-nav-architecture")).toBeVisible();
  await page.getByTestId("architecture-docs").fill("docs/architecture.md\n\n docs/adr/ ");
  await page.getByTestId("architecture-docs-save").click();
  await expect(page.getByTestId("architecture-docs-save")).toBeDisabled();
  await expect(page.getByTestId("architecture-docs")).toHaveValue("docs/architecture.md\ndocs/adr/");
});

test("a repo's committed architecture docs show in its settings, and a local list replaces them", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("reviewer.mockExperiments", "architecture"));
  await page.goto("/repo/git.acme.dev/infra/terraform-modules/settings");
  const committed = page.getByTestId("committed-architecture-docs");
  await expect(committed).toContainText("docs/architecture.md, docs/adr/");
  await expect(committed).toContainText("A list saved below replaces it.");
  await page.getByTestId("architecture-docs").fill("docs/rules.md");
  await expect(committed).toContainText("The list below replaces it.");
});

test("a deviation copies as a task for an agent", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openOverview(page);
  const row = deviationRow(page);
  await row.hover();
  await row.getByTestId("finding-copy").click();
  await expect(row.getByTestId("finding-copy")).toHaveAttribute("data-copied", "1");
  const one = await page.evaluate(() => navigator.clipboard.readText());
  expect(one).toContain("### Reconciler queries the ledger table itself");
  expect(one).toContain("`src/billing/reconcile.ts:114` may break this rule from `docs/architecture.md` (Persistence):");
  expect(one).toContain("FROM charge_ledger");
  expect(one).not.toContain("Worth documenting");
});
