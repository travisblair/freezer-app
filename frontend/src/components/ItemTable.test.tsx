import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@solidjs/testing-library";
import ItemTable from "./ItemTable";
import { api } from "../api";
import { items, setItems, statusMessage, setStatusMessage } from "../store";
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
  setStatusMessage(null);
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
    expect(api.setShelfCount).toHaveBeenCalledWith(11, 3, expect.any(AbortSignal));

    // The PATCH is followed by one silent reconcile reload — never a second
    // PATCH (the reload itself must not re-trigger a count write).
    await vi.waitFor(() => expect(api.getItems).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(api.setShelfCount).toHaveBeenCalledTimes(1);
  });

  it("aborts the superseded PATCH on a rapid second tap and stays silent", async () => {
    let firstSignal: AbortSignal | undefined;
    const countMock = vi.mocked(api.setShelfCount);
    countMock.mockReset();
    // First PATCH: never resolves on its own — it rejects only when the
    // component aborts it, which is exactly what a superseded request looks
    // like to the caller.
    countMock.mockImplementationOnce((_rowId, _value, signal) => {
      firstSignal = signal;
      return new Promise<{ id: number; count: number }>((_resolve, reject) => {
        signal!.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    });
    countMock.mockResolvedValueOnce({ id: 11, count: 4 });
    countMock.mockResolvedValue({ id: 11, count: 4 });
    // Mock server: starts at 2, has accepted the surviving PATCH by the time
    // the reconcile reload runs.
    vi.mocked(api.getItems)
      .mockResolvedValueOnce([itemWithCount(2)])
      .mockResolvedValue([itemWithCount(4)]);

    await renderTable();
    const plus = () => screen.getByText("Chicken Breast").closest("tr")!
      .querySelector(".count-plus") as HTMLButtonElement;

    plus().click(); // 2 -> 3
    await vi.waitFor(() => expect(countMock).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(firstSignal!.aborted).toBe(false);

    plus().click(); // 3 -> 4 while PATCH(3) is still in flight
    expect(firstSignal!.aborted).toBe(true);
    expect(items()[0].shelves![0].count).toBe(4);

    await vi.waitFor(() => expect(countMock).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(countMock).toHaveBeenNthCalledWith(2, 11, 4, expect.any(AbortSignal));

    // The aborted PATCH rejected with AbortError: it must not flash an error
    // and must not trigger its own reconcile. Only the second PATCH's silent
    // reload runs (mount load + one reconcile).
    await vi.waitFor(() => expect(api.getItems).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await vi.waitFor(() => expect(statusMessage()).toBeNull());
    expect(statusMessage()?.text).not.toBe("Failed to update count");
    expect(items()[0].shelves![0].count).toBe(4);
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
