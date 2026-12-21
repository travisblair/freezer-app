import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";
import { clickKebabItem } from "./fixtures/kebab-helpers.js";
import { installCameraMock, simulateScan } from "./fixtures/camera-mock.js";

/**
 * Create a second shelf and move all of Chicken Breast's stock (3) there,
 * leaving the item's only ItemShelf row on "Door Shelf" (id 2).
 */
async function moveChickenToDoorShelf(page) {
  await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
  await page.getByRole("button", { name: "+ Add Shelf" }).click();
  await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();

  const row = page.getByRole("row", { name: /Chicken Breast/ });
  await clickKebabItem(row, "Move");
  const dialog = page.locator(".modal-overlay");
  await dialog.getByLabel("To shelf").selectOption({ label: "Door Shelf" });
  await dialog.getByLabel("Quantity").fill("3");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".modal-overlay")).toHaveCount(0);

  const doorSection = page.locator(".shelf-section").filter({ hasText: "Door Shelf" });
  const doorRow = doorSection.getByRole("row", { name: /Chicken Breast/ });
  await expect(doorRow.locator(".count-input")).toHaveValue("3");
  const shelf1Section = page.locator(".shelf-section").filter({ hasText: "Shelf 1" });
  await expect(shelf1Section.getByRole("row", { name: /Chicken Breast/ })).toHaveCount(0);
}

test.describe("Shelf Preservation — Scan/Link", () => {
  test("duplicate barcode offers increment on existing item's shelf, not shelf 1", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);
    await moveChickenToDoorShelf(page);

    // 409 from create carries the existing item living only on Door Shelf
    // (shelf 2). DuplicateOffer must resolve the scan onto shelf 2.
    await page.route("**/api/item/create", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Barcode exists",
          item: {
            id: 1,
            name: "Chicken Breast",
            barcodes: [{ barcode: "12345" }],
            shelves: [{ id: 99, itemId: 1, shelfId: 2, count: 3 }],
            lastShelfId: 2,
          },
        }),
      });
    });

    let scanBody = null;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/item/scan") {
        scanBody = req.postDataJSON();
      }
    });

    await page.getByRole("button", { name: "Start Scanner" }).click();
    await page.getByRole("button", { name: "Start Camera" }).click();
    await simulateScan(page, "DUP-NEW-1");

    await expect(page.locator(".barcode-prompt")).toBeVisible();
    await page.getByRole("button", { name: "Create new item" }).click();
    await page.locator(".scan-prompt-form input[type='text']").fill("Test Dup");
    await page.locator(".scan-prompt-form").getByRole("button", { name: "Add" }).click();

    const offer = page.locator(".duplicate-offer");
    await expect(offer).toBeVisible();
    await expect(offer.locator("em")).toHaveText("Chicken Breast");
    await offer.getByRole("button", { name: 'Update "Chicken Breast"' }).click();

    await expect.poll(() => scanBody).not.toBeNull();
    expect(scanBody.barcode).toBe("DUP-NEW-1");
    expect(scanBody.mode).toBe("increment");
    expect(scanBody.quantity).toBe(1);
    expect(scanBody.shelfId).toBe(2);
  });

  test("linking an unknown barcode scans onto the existing item's shelf", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);
    await moveChickenToDoorShelf(page);

    let scanBody = null;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/item/scan") {
        scanBody = req.postDataJSON();
      }
    });

    // Unknown barcode → prompt → Link to existing → pick Chicken Breast.
    await page.getByRole("button", { name: "Start Scanner" }).click();
    await page.getByRole("button", { name: "Start Camera" }).click();
    await simulateScan(page, "LINK-NEW-1");
    await expect(page.locator(".barcode-prompt")).toBeVisible();
    await page.getByRole("button", { name: "Link to existing" }).click();

    const dialog = page.locator(".modal-dialog");
    await expect(dialog.getByText("Scanning barcode:")).toContainText("LINK-NEW-1");
    await dialog.getByPlaceholder("Type a name to find the item...").fill("Chicken");
    const result = dialog.locator(".link-barcode-item").filter({ hasText: "Chicken Breast" });
    await expect(result).toBeVisible();
    await result.click();
    await dialog.getByRole("button", { name: "Link & Add" }).click();

    await expect.poll(() => scanBody).not.toBeNull();
    expect(scanBody.barcode).toBe("LINK-NEW-1");
    expect(scanBody.mode).toBe("increment");
    expect(scanBody.quantity).toBe(1);
    expect(scanBody.shelfId).toBe(2);

    // Real outcome: the scan increments the existing stock on Door Shelf.
    const doorSection = page.locator(".shelf-section").filter({ hasText: "Door Shelf" });
    const doorRow = doorSection.getByRole("row", { name: /Chicken Breast/ });
    await expect(doorRow.locator(".count-input")).toHaveValue("4");
  });
});
