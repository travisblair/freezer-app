import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";
import { clickKebabItem } from "./fixtures/kebab-helpers.js";

function shelfSection(page, name) {
  return page.locator(".shelf-section").filter({ hasText: name });
}

test.describe("Out-of-stock — rowless placement (H2)", () => {
  test("rowless items render under lastShelfId (fallback first shelf) with OOS styling only when Show out of stock is on", async ({ page }) => {
    const items = cloneItems();
    items.push(
      { id: 10, name: "Cellar Peas", barcodes: [{ barcode: "55555" }], lastShelfId: 2 },
      { id: 11, name: "No Memory", barcodes: [] },
    );
    await setupApiMocks(page, items);
    await authenticate(page);

    // Second shelf so lastShelfId=2 is visibly distinct from the first shelf.
    await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();

    // With the toggle off, rowless out-of-stock items are absent (the
    // fixture's GET filters them just like the backend).
    await expect(page.getByRole("row", { name: /Cellar Peas/ })).toHaveCount(0);
    await expect(page.getByRole("row", { name: /No Memory/ })).toHaveCount(0);

    await page.getByLabel("Show out of stock").check();

    const door = shelfSection(page, "Door Shelf");
    const cellarRow = door.getByRole("row", { name: /Cellar Peas/ });
    await expect(cellarRow).toBeVisible();
    await expect(cellarRow).toHaveClass(/deleted-row/);
    await expect(cellarRow).toContainText("(out of stock)");
    // Rowless placement has no ItemShelf row to PATCH.
    await expect(cellarRow.locator(".count-input")).toBeDisabled();
    await expect(cellarRow.locator(".count-editor")).toHaveAttribute("data-shelf-id", "0");

    // No lastShelfId → falls back to the first shelf.
    const shelf1 = shelfSection(page, "Shelf 1");
    const noMemoryRow = shelf1.getByRole("row", { name: /No Memory/ });
    await expect(noMemoryRow).toBeVisible();
    await expect(noMemoryRow).toHaveClass(/deleted-row/);
    await expect(noMemoryRow).toContainText("(out of stock)");

    // Restore is reachable: rowless item with a barcode restores onto its
    // remembered shelf (fixture scan lands it on Door Shelf with count 1).
    await clickKebabItem(cellarRow, "Restore");
    const restored = door.getByRole("row", { name: /Cellar Peas/ });
    await expect(restored.locator(".count-input")).toHaveValue("1");
    await expect(restored).not.toHaveClass(/deleted-row/);

    // Toggling off hides rowless out-of-stock items again; the restored one
    // stays because it now has stock.
    await page.getByLabel("Show out of stock").uncheck();
    await expect(page.getByRole("row", { name: /No Memory/ })).toHaveCount(0);
    await expect(page.getByRole("row", { name: /Cellar Peas/ })).toBeVisible();
  });

  test("decrementing an item to zero keeps it visible under its shelf with Show out of stock on", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);
    await page.getByLabel("Show out of stock").check();

    const row = page.getByRole("row", { name: /Chicken Breast/ });
    const input = row.locator(".count-input");
    await expect(input).toHaveValue("3");

    const patchDone = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && /\/api\/item-shelf\/\d+$/.test(new URL(res.url()).pathname),
    );
    const reloadDone = page.waitForResponse((res) => {
      const url = new URL(res.url());
      return (
        res.request().method() === "GET" &&
        url.pathname === "/api/items" &&
        url.searchParams.get("showOutOfStock") === "true"
      );
    });
    await input.fill("0");
    await input.blur();
    await patchDone;
    await reloadDone;

    // The backend (and fixture) deleted the ItemShelf row; the item is now
    // rowless but still rendered under its placement shelf.
    const shelf1 = shelfSection(page, "Shelf 1");
    const oosRow = shelf1.getByRole("row", { name: /Chicken Breast/ });
    await expect(oosRow).toBeVisible();
    await expect(oosRow).toContainText("(out of stock)");
    await expect(oosRow).toHaveClass(/deleted-row/);
    await expect(oosRow.locator(".count-editor")).toHaveAttribute("data-shelf-id", "0");
  });
});
