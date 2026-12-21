import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";
import { clickKebabItem } from "./fixtures/kebab-helpers.js";

function itemRow(page, name) {
  return page.getByRole("row", { name: new RegExp(name) });
}

test.describe("Move Modal", () => {
  test("opens move modal via kebab with target shelf and quantity", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const row = itemRow(page, "Chicken Breast");
    await clickKebabItem(row, "Move");

    const dialog = page.locator(".modal-overlay");
    await expect(dialog.getByText("Move Chicken Breast")).toBeVisible();
    await expect(dialog.getByLabel("To shelf")).toBeVisible();
    await expect(dialog.getByLabel("Quantity")).toHaveValue("3");
  });

  test("cancel closes move modal", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const row = itemRow(page, "Chicken Breast");
    await clickKebabItem(row, "Move");

    const dialog = page.locator(".modal-overlay");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(page.getByText("Move Chicken Breast")).not.toBeVisible();
  });

  test("saves move and closes modal", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    // A second shelf is required for a real move: the backend 400s
    // same-shelf moves, and the mock mirrors that strictness now.
    await page.getByPlaceholder("New shelf name...").fill("Target Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();

    const row = itemRow(page, "Chicken Breast");
    await clickKebabItem(row, "Move");

    const dialog = page.locator(".modal-overlay");
    await dialog.getByRole("button", { name: "Save" }).click();

    await expect(page.getByText("Move Chicken Breast")).not.toBeVisible();
  });

  test("Save disables while in flight and a double-click sends one request", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("New shelf name...").fill("Target Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Target Shelf" })).toBeVisible();

    // Hold the move response so the in-flight state is observable.
    let moveRequests = 0;
    let releaseMove;
    const held = new Promise((resolve) => { releaseMove = resolve; });
    await page.route("**/api/item-shelf/move", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      moveRequests++;
      await held;
      await route.fallback();
    });

    const row = itemRow(page, "Chicken Breast");
    await clickKebabItem(row, "Move");
    const dialog = page.locator(".modal-overlay");
    const save = dialog.getByRole("button", { name: "Save" });
    await expect(save).toBeEnabled();

    // Two clicks in the same tick: the disabled button + busy guard must
    // collapse them into exactly one move request (double-moving stock was
    // the bug).
    await save.evaluate((btn) => { btn.click(); btn.click(); });
    await expect(save).toBeDisabled();
    await expect(save).toHaveAttribute("aria-busy", "true");
    await expect.poll(() => moveRequests).toBeGreaterThan(0);
    await page.waitForTimeout(150);
    expect(moveRequests).toBe(1);

    releaseMove();
    await expect(page.locator(".modal-overlay")).toHaveCount(0);
    const target = page.locator(".shelf-section").filter({ hasText: "Target Shelf" });
    await expect(target.getByRole("row", { name: /Chicken Breast/ }).locator(".count-input")).toHaveValue("3");
  });
});
