// ── Mock Data Fixtures (matches Go/GORM API with shelves model) ──────

import { expect } from "@playwright/test";

// Shelves for list 1 (Freezer)
const SHELVES = [
  { id: 1, name: "Shelf 1", listId: 1 },
];

// Lists
const LISTS = [
  { id: 1, name: "Freezer" },
];

let nextShelfId = 2;
let nextItemShelfId = 100;

// ITEMS use the shelves array model matching ItemShelf[]. lastShelfId is the
// backend's remembered placement shelf (present on real items; used to place
// out-of-stock items that have zero ItemShelf rows).
const ITEMS = [
  { id: 1, name: "Chicken Breast", barcodes: [{ barcode: "12345" }, { barcode: "12346" }], lastShelfId: 1 },
  { id: 2, name: "Frozen Peas", barcodes: [], lastShelfId: 1 },
  { id: 3, name: "Ice Cream", barcodes: [{ barcode: "67890" }], lastShelfId: 1 },
  { id: 4, name: "Salmon Fillet", barcodes: [{ barcode: "11111" }], lastShelfId: 1 },
];

// ItemShelf entries (linking items to shelves with counts). Out-of-stock
// items like Ice Cream have NO row: the real backend deletes ItemShelf rows
// at count 0, and GET /api/items?showOutOfStock=true returns them rowless.
const ITEM_SHELVES = [
  { id: 1, itemId: 1, shelfId: 1, count: 3 },
  { id: 2, itemId: 2, shelfId: 1, count: 5 },
  { id: 3, itemId: 4, shelfId: 1, count: 2 },
];

// Helper: attach shelves data to an item. Mirrors the Go model's
// `json:"shelves,omitempty"`: rowless items omit the shelves key entirely.
const withShelves = (item) => {
  const shelves = ITEM_SHELVES.filter((is) => is.itemId === item.id);
  const out = { ...item };
  if (shelves.length > 0) out.shelves = shelves.map((s) => ({ ...s }));
  else delete out.shelves;
  return out;
};

// Helper: total count across all shelves for an item
const totalCount = (itemId) =>
  ITEM_SHELVES.filter((s) => s.itemId === itemId).reduce((sum, s) => sum + s.count, 0);

/** Deep-clone the initial state. Used to reset the mock DB per test. */
export function cloneItems() {
  return ITEMS.map((i) => ({
    ...i,
    barcodes: i.barcodes.map((b) => ({ ...b })),
  }));
}

/** Standard authentication helper — assumes mock returns authenticated:true. */
export async function authenticate(page) {
  await page.goto("/");
  // Auth check returns authenticated:true by default, so app renders immediately
  // h1 only renders with single list; select renders with multiple
    await expect(page.locator("h1, select.list-select").first()).toBeVisible({ timeout: 10000 });
}

/** Helper: find an item by barcode string */
const findItemByBarcode = (db, bc) =>
  db.find((i) => i.barcodes && i.barcodes.some((b) => b.barcode === bc));

/** Helper: check if any item has a given barcode */
const hasBarcode = (db, bc) => !!findItemByBarcode(db, bc);

function escapeCsv(val) {
  const s = val == null ? "" : String(val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * Set up standard API mock routes.
 * Default: authenticated. Override /api/auth/check to test unauthenticated flows.
 */
export async function setupApiMocks(page, initialItems = null) {
  const dbItems = initialItems ?? cloneItems();

  // Reset mutable state (LISTS included — list CRUD mutates it and leaked
  // across tests in the same worker otherwise, breaking single-list h1
  // assertions in later specs).
  SHELVES.length = 1;
  SHELVES[0] = { id: 1, name: "Shelf 1", listId: 1 };
  LISTS.length = 1;
  LISTS[0] = { id: 1, name: "Freezer" };
  nextShelfId = 2;
  nextItemShelfId = 100;
  ITEM_SHELVES.length = 0;
  ITEM_SHELVES.push(
    { id: 1, itemId: 1, shelfId: 1, count: 3 },
    { id: 2, itemId: 2, shelfId: 1, count: 5 },
    { id: 3, itemId: 4, shelfId: 1, count: 2 },
  );
  // Per-test server-side notification watermark state (GET returns null
  // until the frontend PUTs a timestamp).
  let notifLastRead = null;

  let nextId = Math.max(0, ...dbItems.map((i) => i.id)) + 1;

  // ── Auth ────────────────────────────────────────────────────────────
  await page.route("**/api/auth/check", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: true }),
    });
  });

  // Notifications poll at boot (after the auth gate clears). Without this
  // mock the request falls through the vite proxy to a real backend,
  // whose 401 {"error":"Unauthorized"} fires freezer:auth-required and
  // re-locks the gate mid-test (AuthForm takes over the page).
  await page.route("**/api/notifications**", (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    // GET/PUT /api/notifications/last_read — per-user server-side watermark
    // (wave-4 app slice). Handled here because the catch-all glob above also
    // matches the sub-path; without this branch the watermark GET would get
    // [] instead of {lastRead} and break the notification bell.
    if (url.pathname.endsWith("/notifications/last_read")) {
      if (method === "GET") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ lastRead: notifLastRead }),
        });
      }
      if (method === "PUT") {
        let body;
        try {
          body = route.request().postDataJSON();
        } catch {
          return route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ error: "invalid JSON" }),
          });
        }
        const raw = body && typeof body.lastRead === "string" ? body.lastRead.trim() : "";
        const isRfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(raw);
        if (!raw) {
          return route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ error: "lastRead is required" }),
          });
        }
        if (!isRfc3339 || Number.isNaN(Date.parse(raw))) {
          return route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ error: "lastRead must be an RFC3339 timestamp" }),
          });
        }
        notifLastRead = new Date(raw).toISOString();
        return route.fulfill({ status: 204, body: "" });
      }
      return route.fallback();
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    });
  });

  await page.route("**/api/auth", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    if (body.email === "test@test.com" && body.password === "test") {
      route.fulfill({
        status: 200,
        headers: {
          "set-cookie":
            "__Host-freezer_token=test-session; Path=/; HttpOnly; Max-Age=31536000; SameSite=Strict",
        },
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    } else {
      route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Unauthorized" }),
      });
    }
  });

  await page.route("**/api/auth/logout", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });

  // ── Items ───────────────────────────────────────────────────────────
  await page.route("**/api/items**", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    const showOutOfStock = url.searchParams.get("showOutOfStock") === "true";
    const search = (url.searchParams.get("search") || "").toLowerCase();

    let results = dbItems
      .map(withShelves)
      .filter((i) => showOutOfStock || totalCount(i.id) > 0);

    if (search) {
      results = results.filter((i) => i.name.toLowerCase().includes(search));
    }
    results.sort((a, b) => a.name.localeCompare(b.name));

    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(results),
    });
  });

  // GET /api/item/:barcode
  await page.route(/\/api\/item\/(?!bulk-delete|create|scan|link-barcode|hard)([A-Za-z0-9_%.-]+)$/, (route) => {
    const barcode = route.request().url().split("/").pop();
    const item = findItemByBarcode(dbItems, barcode);
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        item ? { found: true, item: withShelves(item) } : { found: false },
      ),
    });
  });

  // GET /api/search-items?q=
  await page.route("**/api/search-items**", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    const q = (url.searchParams.get("q") || "").toLowerCase();
    // The real endpoint answers [] for an empty query and INCLUDES
    // out-of-stock (zero-count) items — the client renders the counts from
    // the preloaded shelves.
    const results = q === ""
      ? []
      : dbItems
          .filter((i) => i.name.toLowerCase().includes(q))
          .slice(0, 10)
          .map(withShelves);
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(results),
    });
  });

  // POST /api/item/scan
  await page.route("**/api/item/scan", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { barcode, mode, quantity, shelfId } = route.request().postDataJSON();
    const item = findItemByBarcode(dbItems, barcode);

    if (!item) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ action: "create", barcode }),
      });
    }

    const targetShelfId = shelfId || 1;
    const delta = mode === "decrement" ? -quantity : quantity;

    let is = ITEM_SHELVES.find(
      (s) => s.itemId === item.id && s.shelfId === targetShelfId,
    );
    // Mirror the real API's strictness: over-decrement is a 409, not a
    // silent clamp (a clamping mock could never expose UI 409 handling).
    // Check BEFORE creating a row so a failed decrement leaves no ghost row.
    if (delta < 0 && (!is || is.count + delta < 0)) {
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: `insufficient count: requested ${-delta}, available ${is ? is.count : 0}`,
        }),
      });
    }
    if (!is) {
      is = {
        id: nextItemShelfId++,
        itemId: item.id,
        shelfId: targetShelfId,
        count: 0,
      };
      ITEM_SHELVES.push(is);
    }
    is.count = is.count + delta;
    // The backend deletes zero-count rows; leaving one creates an impossible
    // zero-row shape that masks out-of-stock rendering bugs.
    if (is.count === 0) {
      const idx = ITEM_SHELVES.indexOf(is);
      if (idx !== -1) ITEM_SHELVES.splice(idx, 1);
    }
    item.lastShelfId = targetShelfId;

    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ action: "updated", item: withShelves(item) }),
    });
  });

  // POST /api/item/restock
  await page.route("**/api/item/restock", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();

    // Mirror the real handler's strictness exactly: every field is required
    // and validated — nothing is coerced or defaulted when missing.
    if (typeof body.itemId !== "number" || !Number.isInteger(body.itemId) || body.itemId <= 0) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "itemId is required" }),
      });
    }
    if (
      typeof body.quantity !== "number" ||
      !Number.isInteger(body.quantity) ||
      body.quantity < 1 ||
      body.quantity > 9999
    ) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "quantity must be 1–9999" }),
      });
    }
    if (typeof body.shelfId !== "number" || !Number.isInteger(body.shelfId) || body.shelfId <= 0) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "shelfId is required" }),
      });
    }

    const item = dbItems.find((i) => i.id === body.itemId);
    if (!item) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "item not found" }),
      });
    }

    const shelf = SHELVES.find((s) => s.id === body.shelfId);
    if (!shelf) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "shelf does not exist" }),
      });
    }

    let is = ITEM_SHELVES.find(
      (s) => s.itemId === item.id && s.shelfId === body.shelfId,
    );
    if (!is) {
      is = {
        id: nextItemShelfId++,
        itemId: item.id,
        shelfId: body.shelfId,
        count: 0,
      };
      ITEM_SHELVES.push(is);
    }
    is.count += body.quantity;
    item.lastShelfId = body.shelfId;

    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(withShelves(item)),
    });
  });

  // POST /api/item/create
  await page.route("**/api/item/create", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();

    if (!body.name || body.name.trim() === "" || body.name.length > 100) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Invalid name" }),
      });
    }
    if (!body.quantity || body.quantity < 1 || body.quantity > 9999) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "Invalid quantity" }),
      });
    }
    if (body.barcode && (body.barcode.length < 1 || body.barcode.length > 255)) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "barcode must be 1–255 chars" }),
      });
    }

    if (body.barcode && hasBarcode(dbItems, body.barcode)) {
      const existing = findItemByBarcode(dbItems, body.barcode);
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Barcode exists",
          item: withShelves(existing),
        }),
      });
    }

    const barcodes = body.barcode ? [{ barcode: body.barcode.trim() }] : [];
    const shelfId = body.shelfId || 1;
    const item = { id: nextId++, name: body.name.trim(), barcodes, lastShelfId: shelfId };
    dbItems.push(item);

    const newIs = {
      id: nextItemShelfId++,
      itemId: item.id,
      shelfId,
      count: body.quantity,
    };
    ITEM_SHELVES.push(newIs);

    route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        ...item,
        shelves: [newIs],
      }),
    });
  });

  // POST /api/item/link-barcode
  await page.route("**/api/item/link-barcode", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { itemId, barcode } = route.request().postDataJSON();
    const item = dbItems.find((i) => i.id === itemId);

    if (!item) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "item not found" }),
      });
    }
    if (hasBarcode(dbItems, barcode)) {
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "Barcode already linked" }),
      });
    }

    item.barcodes.push({ barcode });
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(withShelves(item)),
    });
  });

  // PATCH /api/item/:id
  await page.route(/\/api\/item\/\d+$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const id = parseInt(route.request().url().split("/").pop(), 10);
    const body = route.request().postDataJSON();
    const item = dbItems.find((i) => i.id === id);

    if (!item) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Not found" }),
      });
    }

    if (body.name !== undefined) {
      const trimmed = body.name.trim();
      if (!trimmed || trimmed.length > 100) {
        return route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "name is required (≤ 100 chars)" }),
        });
      }
      item.name = trimmed;
    }

    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(withShelves(item)),
    });
  });

  // POST /api/items/bulk-delete
  await page.route("**/api/items/bulk-delete", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { ids } = route.request().postDataJSON();
    if (!ids || ids.length === 0) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "No ids provided" }),
      });
    }
    if (ids.length > 500) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "too many ids" }),
      });
    }
    // Backend zeroes counts then deletes zero-count rows; count DISTINCT
    // items that actually had stock. Leave no ghost zero rows behind.
    const deletedItems = new Set();
    for (let j = ITEM_SHELVES.length - 1; j >= 0; j--) {
      const is = ITEM_SHELVES[j];
      if (ids.includes(is.itemId)) {
        if (is.count > 0) deletedItems.add(is.itemId);
        ITEM_SHELVES.splice(j, 1);
      }
    }
    const deleted = deletedItems.size;
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ deleted }),
    });
  });

  // DELETE /api/item/:barcode
  await page.route(/\/api\/item\/([A-Za-z0-9_-]+)$/, async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const barcode = route.request().url().split("/").pop();
    const item = findItemByBarcode(dbItems, barcode);
    if (!item) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Not found" }),
      });
    }
    // Zero counts then delete the zero rows (same invariant as the backend).
    for (let j = ITEM_SHELVES.length - 1; j >= 0; j--) {
      if (ITEM_SHELVES[j].itemId === item.id) ITEM_SHELVES.splice(j, 1);
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ deleted: true }),
    });
  });

  // DELETE /api/item/hard/:id
  await page.route(/\/api\/item\/hard\/\d+$/, async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const id = parseInt(route.request().url().split("/").pop(), 10);
    const idx = dbItems.findIndex((i) => i.id === id);
    if (idx === -1) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Not found" }),
      });
    }
    dbItems.splice(idx, 1);
    // Remove ItemShelf rows
    for (let j = ITEM_SHELVES.length - 1; j >= 0; j--) {
      if (ITEM_SHELVES[j].itemId === id) ITEM_SHELVES.splice(j, 1);
    }
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ deleted: true, hard: true }),
    });
  });

  // ── Shelves ─────────────────────────────────────────────────────────
  // The glob **/api/shelves** also matches /api/shelves/reorder, so the
  // reorder contract is handled explicitly before the create-shelf branch
  // (otherwise reorder bodies have no `name` and fail with 400 Invalid name).
  await page.route("**/api/shelves**", (route) => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/shelves/reorder")) {
      if (method !== "POST") return route.fallback();
      return (async () => {
        let body;
        try {
          body = route.request().postDataJSON();
        } catch {
          body = null;
        }
        const invalid = () =>
          route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ error: "invalid shelf order" }),
          });
        if (!body || !body.listId || !Array.isArray(body.shelfIds) || body.shelfIds.length === 0) {
          return invalid();
        }
        // Mirror the backend: payload must be an exact permutation of the
        // list's shelves, and the response is the list re-fetched in the new
        // position order.
        const listShelves = SHELVES.filter((s) => s.listId === body.listId);
        if (
          body.shelfIds.length !== listShelves.length ||
          new Set(body.shelfIds).size !== body.shelfIds.length ||
          !body.shelfIds.every((id) => listShelves.some((s) => s.id === id))
        ) {
          return invalid();
        }
        const ordered = body.shelfIds.map((id) => listShelves.find((s) => s.id === id));
        // GET /api/shelves returns SHELVES in array order, so rebuild it
        // with this list's shelves in the requested order.
        const others = SHELVES.filter((s) => s.listId !== body.listId);
        SHELVES.length = 0;
        SHELVES.push(...others, ...ordered);
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(ordered),
        });
      })();
    }
    if (method === "GET") {
      const listId = url.searchParams.get("listId");
      let results = SHELVES;
      if (listId) results = SHELVES.filter((s) => s.listId === Number(listId));
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(results),
      });
    } else if (method === "POST") {
      const body = route.request().postDataJSON();
      if (!body.name || body.name.trim() === "" || body.name.length > 100) {
        return route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "Invalid name" }),
        });
      }
      const shelf = { id: nextShelfId++, name: body.name.trim(), listId: body.listId || 1 };
      SHELVES.push(shelf);
      route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(shelf),
      });
    } else {
      route.fallback();
    }
  });

  // PATCH/DELETE /api/shelf/:id
  await page.route(/\/api\/shelf\/\d+$/, async (route) => {
    const id = parseInt(route.request().url().split("/").pop(), 10);
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      const shelf = SHELVES.find((s) => s.id === id);
      if (!shelf) {
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "Not found" }),
        });
      }
      shelf.name = body.name;
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(shelf),
      });
    } else if (route.request().method() === "DELETE") {
      if (id === 1) {
        return route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "cannot delete the default shelf" }),
        });
      }
      // Merge this shelf's rows into Shelf 1 ONCE. Snapshot the rows and
      // remove each after merging (or re-home it) so the same counts can
      // never be added twice (the old two-pass loop double-added when the
      // item already had a Shelf 1 row). Mirrors backend shelves.go.
      const movingRows = ITEM_SHELVES.filter((is) => is.shelfId === id);
      for (const is of movingRows) {
        const existing = ITEM_SHELVES.find(
          (s) => s.itemId === is.itemId && s.shelfId === 1,
        );
        if (existing) {
          existing.count += is.count;
          ITEM_SHELVES.splice(ITEM_SHELVES.indexOf(is), 1);
        } else {
          is.shelfId = 1;
        }
        const item = dbItems.find((i) => i.id === is.itemId);
        if (item) item.lastShelfId = 1;
      }
      const idx = SHELVES.findIndex((s) => s.id === id);
      if (idx !== -1) SHELVES.splice(idx, 1);
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ deleted: true }),
      });
    } else {
      route.fallback();
    }
  });

  // ── ItemShelf ───────────────────────────────────────────────────────
  // PATCH /api/item-shelf/:id
  await page.route(/\/api\/item-shelf\/\d+$/, async (route) => {
    const id = parseInt(route.request().url().split("/").pop(), 10);
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      const is = ITEM_SHELVES.find((s) => s.id === id);
      if (!is) {
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "Not found" }),
        });
      }
      if (typeof body.count !== "number" || body.count < 0 || body.count > 9999) {
        return route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "count must be 0–9999" }),
        });
      }
      is.count = body.count;
      // Backend remembers the shelf on every set-count write (before the
      // row may be deleted at 0).
      const owner = dbItems.find((i) => i.id === is.itemId);
      if (owner) owner.lastShelfId = is.shelfId;
      if (body.count === 0) {
        // Real backend DELETES zero-count rows (no ghosts).
        const idx = ITEM_SHELVES.indexOf(is);
        ITEM_SHELVES.splice(idx, 1);
      }
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: is.id, count: is.count }),
      });
    } else {
      route.fallback();
    }
  });

  // POST /api/item-shelf/move
  await page.route("**/api/item-shelf/move", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { itemId, sourceShelfId, targetShelfId, quantity } =
      route.request().postDataJSON();
    const source = ITEM_SHELVES.find(
      (s) => s.itemId === itemId && s.shelfId === sourceShelfId,
    );
    if (!source) {
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "Not found" }),
      });
    }
    if (sourceShelfId === targetShelfId) {
      return route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "source and target shelf must differ" }),
      });
    }
    // Real API: over-quantity move is a 409, never a silent clamp.
    if (quantity > source.count) {
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: `insufficient count: requested ${quantity}, available ${source.count}`,
        }),
      });
    }
    const qty = quantity;
    source.count -= qty;
    // Backend deletes a source row emptied by the move.
    if (source.count === 0) {
      const idx = ITEM_SHELVES.indexOf(source);
      if (idx !== -1) ITEM_SHELVES.splice(idx, 1);
    }

    const target = ITEM_SHELVES.find(
      (s) => s.itemId === itemId && s.shelfId === targetShelfId,
    );
    if (target) {
      target.count += qty;
    } else {
      ITEM_SHELVES.push({
        id: nextItemShelfId++,
        itemId,
        shelfId: targetShelfId,
        count: qty,
      });
    }
    const movedItem = dbItems.find((i) => i.id === itemId);
    if (movedItem) movedItem.lastShelfId = targetShelfId;
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ moved: qty }),
    });
  });

  // ── Lists ───────────────────────────────────────────────────────────
  await page.route("**/api/lists", (route) => {
    if (route.request().method() === "GET") {
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(LISTS),
      });
    } else if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      if (!body.name || body.name.trim() === "" || body.name.length > 100) {
        return route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "Invalid name" }),
        });
      }
      const list = {
        id: Math.max(0, ...LISTS.map((l) => l.id)) + 1,
        name: body.name.trim(),
      };
      LISTS.push(list);
      route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify(list),
      });
    } else {
      route.fallback();
    }
  });

  await page.route(/\/api\/lists\/\d+$/, async (route) => {
    const id = parseInt(route.request().url().split("/").pop(), 10);
    if (route.request().method() === "PATCH") {
      const body = route.request().postDataJSON();
      const list = LISTS.find((l) => l.id === id);
      if (!list) {
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "Not found" }),
        });
      }
      list.name = body.name;
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(list),
      });
    } else if (route.request().method() === "DELETE") {
      const idx = LISTS.findIndex((l) => l.id === id);
      if (idx !== -1) LISTS.splice(idx, 1);
      // Delete shelves on this list
      for (let j = SHELVES.length - 1; j >= 0; j--) {
        if (SHELVES[j].listId === id) SHELVES.splice(j, 1);
      }
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ deleted: true }),
      });
    } else {
      route.fallback();
    }
  });

  // ── Export ──────────────────────────────────────────────────────────
  await page.route("**/api/export", (route) => {
    // Mirror csvSafe: the real exporter prefixes formula triggers to
    // defuse spreadsheet injection.
    const csvSafe = (v) => {
      const t = String(v).trim();
      return /^[=+\-@]/.test(t) ? "'" + t : t;
    };
    const rows = dbItems.map((i) => {
      const bcStrs = i.barcodes.map((b) => b.barcode);
      const count = totalCount(i.id);
      return `${i.id},${escapeCsv(csvSafe(i.name))},${count},${escapeCsv(csvSafe(bcStrs.join("|")))}`;
    });
    const csv = ["id,name,count,barcodes", ...rows].join("\n") + "\n";
    route.fulfill({ status: 200, contentType: "text/csv", body: csv });
  });

  // ── Health ──────────────────────────────────────────────────────────
  await page.route("**/api/health", (route) => {
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "ok" }),
    });
  });

  return dbItems;
}
