import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@solidjs/testing-library";
import ItemTable from "./ItemTable";
import { api } from "../api";
import { items, setItems } from "../store";
import type { Item, Shelf, List } from "../types";

// Mock api module — the table must never hit the network in tests.
vi.mock("../api", () => ({
  api: {
    getItems: vi.fn(),
    getShelves: vi.fn(),
    allShelves: vi.fn(),
    getLists: vi.fn(),
    setShelfCount: vi.fn(),
  },
}));

const shelf: Shelf = { id: 1, name: "Shelf 1", listId: 1 };
const list: List = { id: 1, name: "Freezer" };

function itemWithCount(count: number): Item {
  return {
    id: 1,
    name: "Chicken Breast",
    shelves: [{ id: 11, itemId: 1, shelfId: 1, count }],
  };
}

beforeEach(() => {
  setItems([]);
  vi.mocked(api.getItems).mockReset();
  vi.mocked(api.getItems).mockResolvedValue([itemWithCount(2)]);
  vi.mocked(api.getShelves).mockResolvedValue([shelf]);
  vi.mocked(api.allShelves).mockResolvedValue([shelf]);
  vi.mocked(api.getLists).mockResolvedValue([list]);
  vi.mocked(api.setShelfCount).mockReset();
  vi.mocked(api.setShelfCount).mockResolvedValue({ id: 11, count: 3 });
});

async function renderTable() {
  render(() => <ItemTable />);
  await vi.waitFor(() => expect(screen.getByText("Chicken Breast")).toBeTruthy());
  return screen.getByText("Chicken Breast").closest("tr")!;
}

describe("ItemTable count editing", () => {
  it("patches the count optimistically and sends exactly one PATCH", async () => {
    const row = await renderTable();
    const plus = row.querySelector(".count-plus") as HTMLButtonElement;

    plus.click();

    // Synchronous check, before any await: the store already reflects the
    // new count, so the cell never lags behind the input.
    expect(items()[0].shelves![0].count).toBe(3);
    // ...but the network call is still debounced.
    expect(api.setShelfCount).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(api.setShelfCount).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(api.setShelfCount).toHaveBeenCalledWith(11, 3);

    // The PATCH is followed by one silent reconcile reload — never a second
    // PATCH (the reload itself must not re-trigger a count write).
    await vi.waitFor(() => expect(api.getItems).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(api.setShelfCount).toHaveBeenCalledTimes(1);
  });

  it("keeps a zeroed shelf row in the store for the server reconcile", async () => {
    vi.mocked(api.getItems).mockResolvedValueOnce([itemWithCount(1)]);
    const row = await renderTable();
    const minus = row.querySelector(".count-minus") as HTMLButtonElement;

    minus.click();

    // Zero must NOT delete the local ItemShelf entry — the silent reload
    // reconciles with the server, which deletes zero rows itself.
    const entry = items()[0].shelves![0];
    expect(entry.id).toBe(11);
    expect(entry.count).toBe(0);
  });
});
