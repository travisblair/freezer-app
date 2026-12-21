import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";
import { clickKebabItem } from "./fixtures/kebab-helpers.js";

test.describe("Shelf Management", () => {
  test("creates a new shelf", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();

    await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();
    await expect(page.getByPlaceholder("New shelf name...")).toHaveValue("");
  });

  test("renames a shelf via pencil button", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    // Shelf 1 should be visible and expanded
    const shelf1 = page.locator(".shelf-section").first();
    await expect(shelf1.locator(".shelf-header")).toContainText("Shelf 1");

    // Click the pencil button in the shelf actions area
    await shelf1.locator(".shelf-actions button").first().click();

    // Rename input should appear. Verifies the accordion toggle doesn't steal
    // focus (regression test for onMouseDown stopPropagation fix).
    const input = shelf1.locator("input[type='text']");
    await expect(input).toBeVisible();

    // Click into the input — should NOT toggle the accordion
    await input.click();
    await input.fill("Main Shelf");
    await input.press("Enter");

    // Rename should commit and show new name
    await expect(shelf1.locator(".shelf-header")).toContainText("Main Shelf");
    await expect(shelf1.locator(".shelf-header")).not.toContainText("Shelf 1");
  });

  test("deletes a shelf via trash button", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    // Create a second shelf so we can delete it
    await page.getByPlaceholder("New shelf name...").fill("Temp Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Temp Shelf" })).toBeVisible();

    // Delete it
    const tempHeader = page.locator(".shelf-header").filter({ hasText: "Temp Shelf" });
    // The trash button is the second button (after pencil)
    const buttons = tempHeader.locator("button");
    await buttons.nth(1).click();

    await expect(page.locator(".shelf-header").filter({ hasText: "Temp Shelf" })).not.toBeAttached();
  });

  test("deleting a shelf merges its item counts into Shelf 1 once", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("New shelf name...").fill("Temp Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Temp Shelf" })).toBeVisible();

    // Move 1 of Chicken Breast's 3 units onto Temp Shelf (Shelf 1 = 2, Temp = 1).
    const row = page.getByRole("row", { name: /Chicken Breast/ });
    await clickKebabItem(row, "Move");
    const dialog = page.locator(".modal-overlay");
    await dialog.getByLabel("To shelf").selectOption({ label: "Temp Shelf" });
    await dialog.getByLabel("Quantity").fill("1");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".modal-overlay")).toHaveCount(0);

    const tempSection = page.locator(".shelf-section").filter({ hasText: "Temp Shelf" });
    await expect(tempSection.getByRole("row", { name: /Chicken Breast/ }).locator(".count-input")).toHaveValue("1");
    const shelf1 = page.locator(".shelf-section").filter({ hasText: "Shelf 1" });
    await expect(shelf1.getByRole("row", { name: /Chicken Breast/ }).locator(".count-input")).toHaveValue("2");

    // Delete Temp Shelf → counts merge back: 2 + 1 = 3 (the old fixture
    // double-added the moved row and produced 4).
    const tempHeader = page.locator(".shelf-header").filter({ hasText: "Temp Shelf" });
    await tempHeader.locator("button").nth(1).click();
    await expect(page.locator(".shelf-header").filter({ hasText: "Temp Shelf" })).toHaveCount(0);
    await expect(shelf1.getByRole("row", { name: /Chicken Breast/ }).locator(".count-input")).toHaveValue("3");
    await expect(page.getByRole("row", { name: /Chicken Breast/ })).toHaveCount(1);
  });

  test("cannot delete Shelf 1", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    // Shelf 1 should have no trash button. The drag grip is not a
    // destructive action, so exclude it from the count.
    const shelf1Header = page.locator(".shelf-header").filter({ hasText: "Shelf 1" });
    await expect(shelf1Header).toBeVisible();
    const buttons = shelf1Header.locator("button:not(.shelf-grip)");
    const count = await buttons.count();
    // Only pencil button (no trash) for shelf 1
    expect(count).toBe(1);
  });

  test("reorders shelves by dragging a grip", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    // The fixture seeds a single shelf; add a second one to reorder against.
    await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();
    const sections = page.locator(".shelf-section");
    await expect(sections).toHaveCount(2);

    // Server truth before the drag — the mock echoes these objects back in
    // whatever order the client posts.
    const shelvesBefore = await page.evaluate(() =>
      fetch("/api/shelves?listId=1").then((r) => r.json()),
    );

    let reorderBody = null;
    // Spy only: capture the wire body then fall through to the fixture's
    // POST /api/shelves/reorder route (registered by setupApiMocks). This
    // pins that the shared fixture itself handles reorder rather than the
    // old spec-local workaround that hid the missing mock.
    // Anchored (negative lookbehind + $): a double-prefixed
    // /api/api/shelves/reorder must NOT be swallowed mid-string by this
    // mock — it must fall through so the spec fails loudly instead.
    await page.route(/(?<!\/api)\/api\/shelves\/reorder$/, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      reorderBody = route.request().postDataJSON();
      await route.fallback();
    });

    // Initial display order is the API order: Shelf 1, then Door Shelf.
    await expect(sections.first().locator(".shelf-header")).toContainText("Shelf 1");
    await expect(sections.nth(1).locator(".shelf-header")).toContainText("Door Shelf");

    const grip = sections.first().locator(".shelf-grip");
    await grip.scrollIntoViewIfNeeded();
    const gripBox = await grip.boundingBox();
    const targetBox = await sections.nth(1).boundingBox();
    const start = { x: gripBox.x + gripBox.width / 2, y: gripBox.y + gripBox.height / 2 };
    const end = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height - 4 };

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    // First move clears the sensor's 10px activation threshold, then land on
    // the second shelf — stepped so pointermove drives collision updates.
    await page.mouse.move(start.x, start.y + 20, { steps: 4 });
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.mouse.up();

    // (a) rendered order swapped
    await expect(sections.first().locator(".shelf-header")).toContainText("Door Shelf");
    await expect(sections.nth(1).locator(".shelf-header")).toContainText("Shelf 1");

    // (b) the persisted order is the exact permutation the backend expects
    await expect.poll(() => reorderBody).not.toBeNull();
    expect(reorderBody.listId).toBe(1);
    expect(reorderBody.shelfIds).toEqual([shelvesBefore[1].id, shelvesBefore[0].id]);

    // (c) the shared fixture persisted the new order (GET reflects it)
    await expect.poll(() =>
      page.evaluate(() =>
        fetch("/api/shelves?listId=1")
          .then((r) => r.json())
          .then((list) => list.map((s) => s.name)),
      ),
    ).toEqual(["Door Shelf", "Shelf 1"]);
  });

  test.fixme("shelf filter dropdown works", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    // Create a second shelf with an item
    await page.getByPlaceholder("New shelf name...").fill("Door Shelf");
    await page.getByRole("button", { name: "+ Add Shelf" }).click();

    // Switch to "All Shelves" first
    const dropdown = page.locator(".table-controls select");
    await dropdown.selectOption("");

    // Verify both shelves visible
    await expect(page.locator(".shelf-header").filter({ hasText: "Shelf 1" })).toBeVisible();
    await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();

    // Filter to Door Shelf
    await dropdown.selectOption({ label: "Door Shelf" });

    // Should show Door Shelf but not Shelf 1
    await expect(page.locator(".shelf-header").filter({ hasText: "Door Shelf" })).toBeVisible();
    // Shelf 1 section header shouldn't be visible when filtered
    await expect.poll(() => page.locator(".shelf-section").count()).toBe(1);
  });
});
