import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import ItemTable from "./ItemTable";
import { api } from "../api";
import { items, setItems, statusMessage, setStatusMessage, setShowOutOfStock } from "../store";
import type { Item, Shelf, List } from "../types";

// Mock api module — the table must never hit the network in tests.
vi.mock("../api", () => ({
  api: {
    getItems: vi.fn(),
    getShelves: vi.fn(),
    allShelves: vi.fn(),
    getLists: vi.fn(),
    setShelfCount: vi.fn(),
    exportCsv: vi.fn(),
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

/** Find the rendered shelf accordion by its displayed shelf name. */
function shelfSection(name: string): HTMLElement {
  const sections = Array.from(document.querySelectorAll<HTMLElement>(".shelf-section"));
  const found = sections.find(s => s.querySelector(".shelf-name")?.textContent?.trim() === name);
  if (!found) throw new Error(`shelf section not found: ${name}`);
  return found;
}

beforeEach(() => {
  setItems([]);
  setStatusMessage(null);
  setShowOutOfStock(false);
  vi.mocked(api.getItems).mockReset();
  vi.mocked(api.getItems).mockResolvedValue([itemWithCount(2)]);
  vi.mocked(api.getShelves).mockReset();
  vi.mocked(api.getShelves).mockResolvedValue([shelf]);
  vi.mocked(api.allShelves).mockReset();
  vi.mocked(api.allShelves).mockResolvedValue([shelf]);
  vi.mocked(api.getLists).mockReset();
  vi.mocked(api.getLists).mockResolvedValue([list]);
  vi.mocked(api.setShelfCount).mockReset();
  vi.mocked(api.setShelfCount).mockResolvedValue({ id: 11, count: 3 });
  vi.mocked(api.exportCsv).mockReset();
  vi.mocked(api.exportCsv).mockResolvedValue(new Blob(["id,name,count,barcodes\n"], { type: "text/csv" }));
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

  it("keeps another row's newer optimistic count when one row's PATCH reconciles", async () => {
    const shelf2: Shelf = { id: 2, name: "Shelf 2", listId: 1 };
    vi.mocked(api.getShelves).mockReset().mockResolvedValue([{ ...shelf }, shelf2]);
    vi.mocked(api.allShelves).mockReset().mockResolvedValue([{ ...shelf }, shelf2]);

    let serverA = 2;
    let serverB = 5;
    vi.mocked(api.getItems).mockReset().mockImplementation(async () => [{
      id: 1,
      name: "Chicken Breast",
      shelves: [
        { id: 11, itemId: 1, shelfId: 1, count: serverA },
        { id: 12, itemId: 1, shelfId: 2, count: serverB },
      ],
    }]);

    let resolveA!: () => void;
    const setCount = vi.mocked(api.setShelfCount);
    setCount.mockReset();
    setCount.mockImplementation((rowId, value) => {
      if (rowId === 11) {
        return new Promise((res) => {
          resolveA = () => {
            serverA = value;
            res({ id: 11, count: value });
          };
        });
      }
      serverB = value;
      return Promise.resolve({ id: 12, count: value });
    });

    render(() => <ItemTable />);
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".shelf-section").length).toBe(2);
      expect(shelfSection("Shelf 1").querySelector("tbody tr")).toBeTruthy();
      expect(shelfSection("Shelf 2").querySelector("tbody tr")).toBeTruthy();
    });
    const rowFor = (name: string) => shelfSection(name).querySelector("tbody tr")!;

    // Tap shelf 1 (2 -> 1); its PATCH stays in flight.
    (rowFor("Shelf 1").querySelector(".count-minus") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(setCount).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(setCount).toHaveBeenNthCalledWith(1, 11, 1, expect.any(AbortSignal));

    // Tap shelf 2 (5 -> 6) while shelf 1's PATCH is still in flight.
    (rowFor("Shelf 2").querySelector(".count-plus") as HTMLButtonElement).click();
    expect(items()[0].shelves!.find(s => s.shelfId === 2)!.count).toBe(6);

    resolveA();
    // Flush microtasks: old code reconciled immediately on A's success and
    // read B=5 from the mock server (B's debounced PATCH had not been sent),
    // overwriting 6. The fix must wait until B's pending write settles.
    await Promise.resolve();
    await Promise.resolve();
    expect(api.getItems).toHaveBeenCalledTimes(1);
    expect(items()[0].shelves!.find(s => s.shelfId === 2)!.count).toBe(6);

    await vi.waitFor(() => expect(setCount).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(setCount).toHaveBeenNthCalledWith(2, 12, 6, expect.any(AbortSignal));
    await vi.waitFor(() => expect(api.getItems).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await vi.waitFor(() => {
      expect(items()[0].shelves!.find(s => s.shelfId === 1)!.count).toBe(1);
      expect(items()[0].shelves!.find(s => s.shelfId === 2)!.count).toBe(6);
    });
  });
});

describe("ItemTable out-of-stock rendering with zero shelf rows", () => {
  it("renders a rowless out-of-stock item under lastShelfId when showOutOfStock is on, and hides it when off", async () => {
    setShowOutOfStock(true);
    const shelf2: Shelf = { id: 2, name: "Shelf 2", listId: 1 };
    vi.mocked(api.getShelves).mockReset().mockResolvedValue([{ ...shelf }, shelf2]);
    vi.mocked(api.allShelves).mockReset().mockResolvedValue([{ ...shelf }, shelf2]);
    vi.mocked(api.getItems).mockReset().mockResolvedValue([
      { id: 42, name: "Ghost Peas", shelves: [], lastShelfId: 2, barcodes: [{ barcode: "GHOST-1" }] },
    ]);

    render(() => <ItemTable />);
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".shelf-section").length).toBe(2);
      expect(shelfSection("Shelf 2").textContent).toContain("Ghost Peas");
    });

    const row = Array.from(shelfSection("Shelf 2").querySelectorAll("tbody tr"))
      .find(r => r.textContent?.includes("Ghost Peas"))!;
    expect(row.className).toContain("deleted-row");
    expect(row.textContent).toContain("(out of stock)");
    expect(shelfSection("Shelf 1").textContent).not.toContain("Ghost Peas");
    // Restore is reachable because the item has a barcode restore path.
    row.querySelector<HTMLButtonElement>(".kebab-btn")!.click();
    await vi.waitFor(() => expect(row.textContent).toContain("Restore"));

    // Turning the toggle off hides the rowless item even while it is still
    // in the store (the real backend also stops returning it).
    setShowOutOfStock(false);
    await vi.waitFor(() => expect(shelfSection("Shelf 2").textContent).not.toContain("Ghost Peas"));
  });

  it("falls back to the list's first shelf without lastShelfId and hides Restore when no restore path exists", async () => {
    setShowOutOfStock(true);
    const top: Shelf = { id: 7, name: "Top Shelf", listId: 1 };
    const lower: Shelf = { id: 1, name: "Shelf 1", listId: 1 };
    vi.mocked(api.getShelves).mockReset().mockResolvedValue([top, lower]);
    vi.mocked(api.allShelves).mockReset().mockResolvedValue([top, lower]);
    vi.mocked(api.getItems).mockReset().mockResolvedValue([
      { id: 50, name: "No Home Item", shelves: [], lastShelfId: 0, barcodes: [] },
    ]);

    render(() => <ItemTable />);
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".shelf-section").length).toBe(2);
      expect(shelfSection("Top Shelf").textContent).toContain("No Home Item");
    });
    expect(shelfSection("Shelf 1").textContent).not.toContain("No Home Item");

    const row = Array.from(shelfSection("Top Shelf").querySelectorAll("tbody tr"))
      .find(r => r.textContent?.includes("No Home Item"))!;
    row.querySelector<HTMLButtonElement>(".kebab-btn")!.click();
    await vi.waitFor(() => expect(row.querySelector(".kebab-menu")).toBeTruthy());
    expect(row.querySelector(".kebab-menu")!.textContent).toContain("Edit");
    expect(row.querySelector(".kebab-menu")!.textContent).not.toContain("Restore");
  });
});

describe("ItemTable export", () => {
  it("exports CSV from the table kebab", async () => {
    const createObjectURL = vi.fn(() => "blob:mock");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true, writable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true, writable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    await renderTable();
    fireEvent.click(screen.getByLabelText("Table actions"));
    await vi.waitFor(() => expect(screen.getByText("Export CSV")).toBeTruthy());
    fireEvent.mouseDown(screen.getByText("Export CSV"));

    await vi.waitFor(() => expect(api.exportCsv).toHaveBeenCalledTimes(1));
    expect(createObjectURL).toHaveBeenCalled();
    await vi.waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock"));
    clickSpy.mockRestore();
  });
});
