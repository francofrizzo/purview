import { test, expect } from "@playwright/test";
import { openPr, openUnit, UNITS } from "./helpers";

test.describe("line history on hover", () => {
  test("B turns it on, a hovered line shows who changed it, the card opens, B turns it off", async ({ page }) => {
    await openPr(page);
    const row = page.locator('.diff-line[data-type="add"]').first();
    await row.hover();
    // Off by default: hovering shows nothing.
    await expect(page.getByTestId("line-blame")).toHaveCount(0);

    await page.keyboard.press("Shift+B");
    await page.getByTestId("view-options").click();
    await expect(page.getByTestId("toggle-blame")).toBeChecked();
    await page.keyboard.press("Escape");

    const heightBefore = (await row.boundingBox())!.height;
    await row.hover({ position: { x: 200, y: 5 } });
    const annotation = page.getByTestId("line-blame");
    await expect(annotation).toBeVisible();
    await expect(annotation).toHaveAttribute("aria-label", /^Line history: (this PR · |.+, .+ ago · )/);
    // Drawn over the row, not in it: the row keeps its height.
    expect((await row.boundingBox())!.height).toBe(heightBefore);
    const rowBox = (await row.boundingBox())!;
    const annBox = (await annotation.boundingBox())!;
    expect(annBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
    expect(annBox.y + annBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height + 1);

    // A removed line is blamed too (at the merge base).
    await openUnit(page, UNITS.wiring);
    const del = page.locator('.diff-line[data-type="del"]').first();
    await del.hover({ position: { x: 200, y: 5 } });
    await expect(annotation).toBeVisible();
    await expect(annotation).not.toHaveAttribute("aria-label", /this PR/);

    await annotation.hover();
    const card = page.getByTestId("line-blame-card");
    await expect(card).toBeVisible();
    await expect(card).toContainText(/ago/);
    await expect(card.getByTestId("line-blame-sha")).toBeVisible();
    await expect(card.locator('a[href*="/commit/"]')).toHaveCount(1);

    await page.mouse.move(5, 5);
    await expect(card).toHaveCount(0);
    await page.keyboard.press("Shift+B");
    await row.hover({ position: { x: 200, y: 5 } });
    await expect(annotation).toHaveCount(0);
  });
});
