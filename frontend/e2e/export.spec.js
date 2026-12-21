import fs from "node:fs";
import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";

/**
 * Drive the real export UI: open the table actions kebab, click Export CSV,
 * and wait for the browser download that useItemActions.handleExport triggers.
 */
async function exportCsvViaUi(page) {
  await page.getByRole("button", { name: "Table actions" }).click();
  const downloadPromise = page.waitForEvent("download");
  await page.locator(".table-kebab .kebab-item").filter({ hasText: "Export CSV" }).click();
  const download = await downloadPromise;
  const path = await download.path();
  const csv = fs.readFileSync(path, "utf-8");
  return { download, csv };
}

test.describe("CSV Export", () => {
  test("export CSV is reachable from the table actions menu", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const { download, csv } = await exportCsvViaUi(page);

    expect(download.suggestedFilename()).toBe("freezer-inventory.csv");
    expect(csv).toContain("id,name,count,barcodes");
    expect(csv).toContain("Chicken Breast");
  });

  test("export CSV includes header and data rows from the fixture", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const { csv } = await exportCsvViaUi(page);
    const lines = csv.trim().split("\n");

    expect(lines[0]).toBe("id,name,count,barcodes");
    // Chicken Breast: 3 on shelf 1, two barcodes joined with "|".
    expect(lines).toContain('1,Chicken Breast,3,12345|12346');
    // Frozen Peas: barcode-less row still exported with 5 on shelf 1.
    expect(lines).toContain("2,Frozen Peas,5,");
    // Ice Cream is out of stock (zero ItemShelf rows) so its count is 0.
    expect(lines).toContain("3,Ice Cream,0,67890");
  });
});
