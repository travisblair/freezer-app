import { test, expect } from "@playwright/test";
import { setupApiMocks, cloneItems, authenticate } from "./fixtures/mock-data.js";
import { clickKebabItem } from "./fixtures/kebab-helpers.js";

function itemRow(page, name) {
  return page.getByRole("row", { name: new RegExp(name) });
}

test.describe("Item Table — List & Display", () => {
  test("shows non-deleted items by default", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await expect(page.getByText("Chicken Breast").first()).toBeVisible();
    await expect(page.getByText("Frozen Peas").first()).toBeVisible();
    await expect(page.getByText("Salmon Fillet").first()).toBeVisible();
    await expect(page.getByText("Ice Cream")).not.toBeVisible();
  });

  test("shows out-of-stock items when 'Show out of stock' is checked", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByLabel("Show out of stock").check();
    await expect(page.getByText("Ice Cream").first()).toBeVisible();
    await expect(page.getByText("(out of stock)")).toBeVisible();
  });

  test("shows empty state when no items", async ({ page }) => {
    await setupApiMocks(page, []);
    await authenticate(page);

    await expect(page.getByText("No items found.")).toBeVisible();
  });

  test("searches items by name (debounced)", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("Search by name...").fill("Chicken");
    await expect(page.getByText("Chicken Breast").first()).toBeVisible();
    await expect(page.getByText("Frozen Peas")).not.toBeVisible();
    await expect(page.getByText("Salmon Fillet")).not.toBeVisible();
  });

  test("search is case-insensitive", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("Search by name...").fill("salmon");
    await expect(page.getByText("Salmon Fillet").first()).toBeVisible();
    await expect(page.getByText("Chicken Breast").first()).not.toBeVisible();
  });

  test("search returns no results for unmatched query", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("Search by name...").fill("zzzzz_nothing");
    await expect(page.getByText("No items found.")).toBeVisible();
  });

  test("search respects showOutOfStock toggle", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByPlaceholder("Search by name...").fill("Ice");
    await expect(page.getByText("No items found.")).toBeVisible();

    await page.getByLabel("Show out of stock").check();
    await expect(page.getByText("Ice Cream").first()).toBeVisible();
  });

  test("sorts items alphabetically by name", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const nameCells = page.locator("tbody td:nth-child(2)");
    const names = await nameCells.allTextContents();
    const clean = names.map((n) => n.replace(/\s*\(out of stock\)\s*/, "").trim());
    const sorted = [...clean].sort((a, b) => a.localeCompare(b));
    expect(clean).toEqual(sorted);
  });
});

test.describe("Item Table — Row Actions via Kebab", () => {
  test("hard deletes an item via kebab Delete", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const row = itemRow(page, "Salmon Fillet");
    await clickKebabItem(row, "Delete");

    const dialog = page.locator(".modal-overlay");
    await expect(dialog.getByText("Delete Forever")).toBeVisible();
    await dialog.getByRole("button", { name: "Delete Forever" }).click();

    await expect(page.getByText("Salmon Fillet")).not.toBeVisible();
  });

  test("restores an out-of-stock item via kebab Restore", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByLabel("Show out of stock").check();
    await expect(page.getByText("Ice Cream").first()).toBeVisible();

    const row = itemRow(page, "Ice Cream");
    await clickKebabItem(row, "Restore");

    // After restore, item should still be visible (count > 0)
    await expect(page.getByText("Ice Cream").first()).toBeVisible();
  });

  test("out-of-stock rows show (out of stock) tag and Restore in kebab", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await page.getByLabel("Show out of stock").check();

    const row = itemRow(page, "Ice Cream");
    await expect(row.getByText("(out of stock)")).toBeVisible();

    // Open kebab and verify Restore is present, Delete is not
    await row.locator(".kebab-btn").click();
    const menu = row.locator(".kebab-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByText("Restore")).toBeVisible();
    await expect(menu.getByText("Delete")).not.toBeVisible();
  });

  test("active rows show Delete in kebab but not Restore", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const row = itemRow(page, "Chicken Breast");
    await row.locator(".kebab-btn").click();
    const menu = row.locator(".kebab-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByText("Delete")).toBeVisible();
    await expect(menu.getByText("Restore")).not.toBeVisible();
  });
});

test.describe("Item Table — Bulk Actions", () => {
  test("individual row checkbox toggles selection", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    const chickenCheckbox = itemRow(page, "Chicken Breast").locator("input[type='checkbox']");
    await chickenCheckbox.check();

    await expect(page.getByText("1 selected")).toBeVisible();

    await chickenCheckbox.uncheck();
    await expect(page.getByText(/selected/)).not.toBeVisible();
  });

  test("multiple row selections work", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await itemRow(page, "Chicken Breast").locator("input[type='checkbox']").check();
    await itemRow(page, "Frozen Peas").locator("input[type='checkbox']").check();

    await expect(page.getByText("2 selected")).toBeVisible();
  });

  test("bulk delete with selected items shows confirm modal", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await itemRow(page, "Chicken Breast").locator("input[type='checkbox']").check();
    await itemRow(page, "Frozen Peas").locator("input[type='checkbox']").check();

    await page.getByRole("button", { name: "Delete Selected" }).click();

    await expect(page.locator(".modal-overlay").getByText(/selected items/)).toBeVisible();
    await page.locator(".modal-overlay").getByRole("button", { name: "Confirm" }).click();

    await expect(page.getByText(/selected/)).not.toBeVisible();
  });

  test("clear selection removes bulk actions", async ({ page }) => {
    await setupApiMocks(page, cloneItems());
    await authenticate(page);

    await itemRow(page, "Chicken Breast").locator("input[type='checkbox']").check();
    await expect(page.getByRole("button", { name: "Delete Selected" })).toBeVisible();

    await page.getByRole("button", { name: "Clear" }).click();

    await expect(page.getByRole("button", { name: "Delete Selected" })).not.toBeVisible();
  });
});

test.describe("Item Table — Count Updates", () => {
  test("count update never shows the loading banner and sends one PATCH", async ({ page }) => {
    await setupApiMocks(page, cloneItems());

    let patches = 0;
    let itemGets = 0;
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "PATCH" && /^\/api\/item-shelf\/\d+$/.test(path)) patches++;
      if (req.method() === "GET" && path === "/api/items") itemGets++;
    });

    await authenticate(page);

    const row = itemRow(page, "Chicken Breast");
    const countInput = row.locator(".count-input");
    await expect(countInput).toHaveValue("3");
    expect(patches).toBe(0);
    const getsAfterMount = itemGets;

    // Install the probe BEFORE the click so it covers the whole debounce +
    // PATCH + reconcile window. The old code flipped loading on for every
    // count edit, which unmounted this text into the DOM mid-interaction.
    await page.evaluate(() => {
      window.__loadingSeen = false;
      const check = () => {
        if (document.body.textContent.includes("Loading...")) window.__loadingSeen = true;
      };
      check();
      new MutationObserver(check).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });

    await row.locator(".count-plus").click();

    // Optimistic update: the count moves immediately, long before the
    // 400ms-debounced PATCH.
    await expect(countInput).toHaveValue("4");

    // Exactly one anchored PATCH to the ItemShelf row.
    await expect.poll(() => patches, { timeout: 5000 }).toBe(1);

    // Wait for the silent reconcile reload (mount GET + one reconcile GET),
    // then confirm the input settled on the server-confirmed count.
    await expect.poll(() => itemGets, { timeout: 5000 }).toBe(getsAfterMount + 1);
    await expect(countInput).toHaveValue("4");
    expect(patches).toBe(1);
    expect(await page.evaluate(() => window.__loadingSeen)).toBe(false);
  });

  test("rapid + taps settle on the final value without a stale-reload bounce", async ({ page }) => {
    await setupApiMocks(page, cloneItems());

    // Slow the items reads so the reconcile GET started by the FIRST PATCH is
    // still in flight when the second tap lands — the exact window where the
    // old code let that stale read overwrite the newer optimistic count.
    await page.route(/\/api\/items(\?.*)?$/, async (route) => {
      await new Promise((r) => setTimeout(r, 300));
      await route.fallback();
    });

    // Aborted PATCH requests still surface here; keep every body so the LAST
    // one can be checked against the final rendered value.
    const patchBodies = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "PATCH" && /^\/api\/item-shelf\/\d+$/.test(path)) {
        try { patchBodies.push(req.postDataJSON()); } catch { /* no JSON body */ }
      }
    });

    await authenticate(page);

    const row = itemRow(page, "Chicken Breast");
    const countInput = row.locator(".count-input");
    await expect(countInput).toHaveValue("3");

    // Sample the rendered count during the whole race: it must never dip
    // below the newest tap's value (that dip WAS the bounce).
    await page.evaluate(() => {
      window.__countHistory = [];
      window.__countFailSeen = false;
      window.__countTimer = setInterval(() => {
        const tr = [...document.querySelectorAll("tbody tr")]
          .find((r) => r.textContent.includes("Chicken Breast"));
        const input = tr && tr.querySelector(".count-input");
        if (input) window.__countHistory.push(Number(input.value));
        if (document.body.textContent.includes("Failed to update count")) {
          window.__countFailSeen = true;
        }
      }, 20);
    });

    await row.locator(".count-plus").click(); // 3 -> 4
    await expect(countInput).toHaveValue("4");
    // Wait until the first debounced PATCH is on the wire.
    await expect.poll(() => patchBodies.length, { timeout: 5000, intervals: [50] }).toBe(1);

    await row.locator(".count-plus").click(); // 4 -> 5, supersedes the first
    await expect(countInput).toHaveValue("5");
    await page.evaluate(() => { window.__mark = window.__countHistory.length; });

    await expect.poll(() => patchBodies.length, { timeout: 5000, intervals: [50] }).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(800); // let the reconcile reload(s) land

    const state = await page.evaluate(() => {
      clearInterval(window.__countTimer);
      return {
        after: window.__countHistory.slice(window.__mark ?? 0),
        failSeen: window.__countFailSeen ||
          document.body.textContent.includes("Failed to update count"),
      };
    });

    await expect(countInput).toHaveValue("5");
    expect(state.failSeen).toBe(false);
    expect(state.after.length).toBeGreaterThan(0);
    expect(Math.min(...state.after)).toBeGreaterThanOrEqual(5);
    // The surviving PATCH carries the final value; a superseded in-flight
    // PATCH may also appear here (aborted client-side), so only the last
    // body is asserted.
    expect(patchBodies[patchBodies.length - 1].count).toBe(5);
  });
});
