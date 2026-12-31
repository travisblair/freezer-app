import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";
import { installCameraMock, simulateScan } from "./fixtures/camera-mock.js";

/** Expand the scanner and start the (faked) camera. */
async function startScannerWithCamera(page) {
  await page.getByRole("button", { name: "Start Scanner" }).click();
  await page.getByRole("button", { name: "Start Camera" }).click();
}

/** Drive a decoded barcode through the real scanner pipeline. */
async function scanBarcode(page, barcode) {
  await startScannerWithCamera(page);
  await simulateScan(page, barcode);
}

/** Scan an unknown barcode and wait for the real prompt. */
async function scanUnknown(page, barcode) {
  await scanBarcode(page, barcode);
  await expect(page.locator(".barcode-prompt")).toBeVisible();
}

/**
 * Drive the scanner create-new form until the API's 409 DuplicateOffer is
 * shown (mirrors a create race: the barcode looked unknown at lookup time
 * but POST /api/item/create rejects with the existing item).
 */
async function triggerDuplicateOffer(page, barcode) {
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
          shelves: [{ id: 1, itemId: 1, shelfId: 1, count: 3 }],
          lastShelfId: 1,
        },
      }),
    });
  });
  await scanUnknown(page, barcode);
  await page.getByRole("button", { name: "Create new item" }).click();
  await page.locator(".scan-prompt-form input[type='text']").fill("Dup Attempt");
  await page.locator(".scan-prompt-form").getByRole("button", { name: "Add" }).click();
}

test.describe("Scanner — UI Controls", () => {
  test("shows 'Start Scanner' button collapsed by default", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const startBtn = page.getByRole("button", { name: "Start Scanner" });
    await expect(startBtn).toBeVisible();

    await expect(page.getByRole("button", { name: "Start Camera" })).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Stop Camera" })).not.toBeVisible();
  });

  test.fixme("expands scanner section on 'Start Scanner' click", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();

    await expect(page.getByRole("button", { name: "Stop Scanner" })).toBeVisible();
    await expect(page.getByRole("button", { name: "+ Add" })).toBeVisible();
    await expect(page.getByRole("button", { name: "− Remove" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Start Camera" })).toBeVisible();
    await expect(page.locator(".scanner-controls input[type='number']")).toBeVisible();
  });

  test("collapses scanner on 'Stop Scanner' click", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();
    await expect(page.getByRole("button", { name: "Start Camera" })).toBeVisible();

    await page.getByRole("button", { name: "Stop Scanner" }).click();

    await expect(page.getByRole("button", { name: "Start Camera" })).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Start Scanner" })).toBeVisible();
  });

  test.fixme("add button is active by default", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();

    const addBtn = page.getByRole("button", { name: "+ Add" });
    const removeBtn = page.getByRole("button", { name: "− Remove" });
    await expect(addBtn).not.toHaveClass(/outline/);
    await expect(removeBtn).toHaveClass(/outline/);
  });

  test("quantity input defaults to 1", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();

    const qtyInput = page.locator(".scanner-controls input[type='number']");
    await expect(qtyInput).toHaveValue("1");
  });
});

test.describe("Scanner — Camera Error Handling", () => {
  test("shows camera permission error when getUserMedia fails", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.context().grantPermissions([]);

    await page.getByRole("button", { name: "Start Scanner" }).click();
    await page.getByRole("button", { name: "Start Camera" }).click();

    const errorMsg = page.locator(".article-warning");
    await expect(errorMsg).toBeVisible({ timeout: 5000 });
    await expect(errorMsg).toContainText(/Camera access denied or unavailable/i);
  });
});

test.describe("Scanner — Mode & Quantity Controls", () => {
  test.fixme("can switch between add and remove modes", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();

    await page.getByRole("button", { name: "− Remove" }).click();
    await expect(page.getByRole("button", { name: "− Remove" })).not.toHaveClass(/outline/);
    await expect(page.getByRole("button", { name: "+ Add" })).toHaveClass(/outline/);

    await page.getByRole("button", { name: "+ Add" }).click();
    await expect(page.getByRole("button", { name: "+ Add" })).not.toHaveClass(/outline/);
    await expect(page.getByRole("button", { name: "− Remove" })).toHaveClass(/outline/);
  });

  test("can change the quantity value", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();

    const qtyInput = page.locator(".scanner-controls input[type='number']");
    await qtyInput.fill("5");
    await expect(qtyInput).toHaveValue("5");
  });
});

test.describe("Scanner — Scan Flow via API Simulation", () => {
  test("clicking Start Camera shows scanner viewport div", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();
    await page.getByRole("button", { name: "Start Camera" }).click();

    await expect(page.locator("#reader")).toBeAttached();
  });
});

test.describe("Scanner — Unknown Barcode Prompt", () => {
  test("unknown barcode shows prompt with Create New, Link to existing, and Ignore buttons", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await scanUnknown(page, "NEW-CODE-99");

    const prompt = page.locator(".barcode-prompt");
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText("New barcode:");
    await expect(prompt.locator("strong")).toHaveText("NEW-CODE-99");
    await expect(prompt.getByRole("button", { name: "Create new item" })).toBeVisible();
    await expect(prompt.getByRole("button", { name: "Link to existing" })).toBeVisible();
    await expect(prompt.getByRole("button", { name: "Ignore" })).toBeVisible();
  });

  test("ignoring unknown barcode hides the prompt", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await scanUnknown(page, "CODE-X");

    await page.locator(".barcode-prompt").getByRole("button", { name: "Ignore" }).click();

    // Dismissed by the real handler (no DOM surgery in the test).
    await expect(page.locator(".barcode-prompt")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop Scanner" })).toBeVisible();
  });

  test("Create new item shows ScanPromptForm and creates the item on submit", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await scanUnknown(page, "CODE-X");
    await page.getByRole("button", { name: "Create new item" }).click();

    const form = page.locator(".scan-prompt-form");
    await expect(form).toBeVisible();
    await expect(form.locator(".scan-prompt-label")).toContainText("CODE-X");
    await expect(form.getByPlaceholder("e.g. Chicken Breast")).toBeVisible();
    await expect(form.getByRole("button", { name: "Add" })).toBeVisible();
    await expect(form.getByRole("button", { name: "Cancel" })).toBeVisible();

    await form.getByPlaceholder("e.g. Chicken Breast").fill("Scanner Item");
    await form.getByRole("button", { name: "Add" }).click();

    // Success collapses the scanner and refreshes the real table.
    await expect(page.getByRole("button", { name: "Start Scanner" })).toBeVisible();
    const row = page.getByRole("row", { name: /Scanner Item/ });
    await expect(row).toBeVisible();
    await expect(row.locator(".count-input")).toHaveValue("1");
  });
});

test.describe("Scanner — Feedback Display", () => {
  test("shows error feedback (✘) after a failed scan lookup", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    // Registered after setupApiMocks so this override wins for the lookup.
    await page.route("**/api/item/barcode/BOOM-1", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "boom" }),
      }),
    );
    await installCameraMock(page);
    await authenticate(page);

    await scanBarcode(page, "BOOM-1");

    const feedback = page.locator(".scanner-feedback-error");
    await expect(feedback).toBeVisible();
    await expect(feedback).toContainText("✘");
    await expect(page.locator(".barcode-prompt")).toHaveCount(0);
  });

  test("successful scan flow collapses the scanner and refreshes the table", async ({ page }) => {
    // Every success path calls setExpanded(false), which unmounts the
    // feedback badge in the same tick it is set — so the observable outcome
    // of success is the collapsed scanner + refreshed inventory (the error
    // badge above pins the real feedback rendering).
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await scanBarcode(page, "12345"); // Chicken Breast

    const dialog = page.locator(".modal-dialog");
    await expect(dialog.getByText("Chicken Breast")).toBeVisible();
    await expect(dialog).toContainText("Currently: Shelf 1 (3)");
    await dialog.getByRole("button", { name: "+ Add" }).click();

    await expect(page.locator(".modal-overlay")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Start Scanner" })).toBeVisible();
    const row = page.getByRole("row", { name: /Chicken Breast/ });
    await expect(row.locator(".count-input")).toHaveValue("4");
  });
});

test.describe("Scanner — Duplicate Offer (409)", () => {
  test("duplicate offer shows when creating item with existing barcode in scanner context", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await triggerDuplicateOffer(page, "DUP-999");

    const offer = page.locator(".duplicate-offer");
    await expect(offer).toBeVisible();
    await expect(offer).toContainText("DUP-999");
    await expect(offer).toContainText('already exists as "');
    await expect(offer.locator("em")).toHaveText("Chicken Breast");
    await expect(offer.locator("select")).toBeVisible();
    await expect(offer.getByRole("button", { name: 'Update "Chicken Breast"' })).toBeVisible();
    await expect(offer.getByRole("button", { name: "Cancel" })).toBeVisible();
  });

  test("duplicate offer can be dismissed", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await triggerDuplicateOffer(page, "DUP-888");
    await expect(page.locator(".duplicate-offer")).toBeVisible();

    await page.locator(".duplicate-offer").getByRole("button", { name: "Cancel" }).click();

    await expect(page.locator(".duplicate-offer")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Stop Scanner" })).toBeVisible();
  });
});

test.describe("Scanner — Shelf Select", () => {
  test("shelf select is hidden until a barcode is scanned", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    await page.getByRole("button", { name: "Start Scanner" }).click();

    // No prompt yet — shelf select should NOT be visible in scanner area
    await expect(page.locator(".mt-h select")).not.toBeAttached();

    await page.getByRole("button", { name: "Start Camera" }).click();
    await simulateScan(page, "NEW-999");

    // Real unknown-barcode prompt brings up the shelf pick.
    await expect(page.locator(".barcode-prompt")).toBeVisible();
    const shelfSelect = page.locator(".mt-h label:has-text('Shelf') select");
    await expect(shelfSelect).toBeVisible();
    await expect(shelfSelect).toHaveValue("1");
  });

  test("shelf select appears in create-new form", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    // Create a second shelf
    await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();

    await scanUnknown(page, "NEW-999");
    await page.getByRole("button", { name: "Create new item" }).click();

    const formSelect = page.locator(".scan-prompt-form select");
    await expect(formSelect).toBeVisible();
    await expect(formSelect.locator("option")).toContainText(["Shelf 1", "Door Shelf"]);

    // Can select a different shelf
    await formSelect.selectOption({ label: "Door Shelf" });
    await expect(formSelect).toHaveValue("2");
  });

  test("scan flow creates the item on the selected shelf", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await installCameraMock(page);
    await authenticate(page);

    // Create a target shelf
    await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();

    let createBody = null;
    page.on("request", (req) => {
      if (req.method() === "POST" && new URL(req.url()).pathname === "/api/item/create") {
        createBody = req.postDataJSON();
      }
    });

    await scanUnknown(page, "NEW-999");
    await page.getByRole("button", { name: "Create new item" }).click();
    const form = page.locator(".scan-prompt-form");
    await form.locator("select").selectOption({ label: "Door Shelf" });
    await form.getByPlaceholder("e.g. Chicken Breast").fill("Test Item");
    await form.getByRole("button", { name: "Add" }).click();

    await expect.poll(() => createBody).toEqual({
      barcode: "NEW-999",
      name: "Test Item",
      quantity: 1,
      shelfId: 2,
    });
    // The created item renders under the chosen shelf after reload.
    const doorSection = page.locator(".shelf-section").filter({ hasText: "Door Shelf" });
    const row = doorSection.getByRole("row", { name: /Test Item/ });
    await expect(row).toBeVisible();
    await expect(row.locator(".count-input")).toHaveValue("1");
  });
});
