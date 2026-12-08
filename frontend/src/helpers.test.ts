import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { totalCount, getFirstShelfId, resolveScanShelf, createDebounce, createPerKeyDebouncer } from "./helpers";
import type { Item, Shelf } from "./types";

describe("totalCount", () => {
  it("returns 0 when shelves is undefined", () => {
    const item: Item = { id: 1, name: "Test" };
    expect(totalCount(item)).toBe(0);
  });

  it("returns 0 when shelves is empty", () => {
    const item: Item = { id: 1, name: "Test", shelves: [] };
    expect(totalCount(item)).toBe(0);
  });

  it("sums counts across all shelves", () => {
    const item: Item = {
      id: 1,
      name: "Eggs",
      shelves: [
        { id: 1, itemId: 1, shelfId: 1, count: 3 },
        { id: 2, itemId: 1, shelfId: 2, count: 2 },
      ],
    };
    expect(totalCount(item)).toBe(5);
  });

  it("returns 0 when all counts are zero", () => {
    const item: Item = {
      id: 1,
      name: "Gone",
      shelves: [
        { id: 1, itemId: 1, shelfId: 1, count: 0 },
      ],
    };
    expect(totalCount(item)).toBe(0);
  });
});

describe("getFirstShelfId", () => {
  it("returns 1 when shelves is undefined", () => {
    expect(getFirstShelfId({})).toBe(1);
  });

  it("returns 1 when shelves is empty array", () => {
    expect(getFirstShelfId({ shelves: [] })).toBe(1);
  });

  it("returns the first shelf's shelfId", () => {
    expect(getFirstShelfId({
      shelves: [{ shelfId: 3, id: 1, itemId: 1, count: 2 }],
    })).toBe(3);
  });

  it("returns first shelfId with multiple shelves", () => {
    expect(getFirstShelfId({
      shelves: [
        { shelfId: 5, id: 1, itemId: 1, count: 2 },
        { shelfId: 2, id: 2, itemId: 1, count: 1 },
      ],
    })).toBe(5);
  });
});

describe("resolveScanShelf", () => {
  it("uses the first shelf when the item is in stock", () => {
    const item: Item = {
      id: 1,
      name: "Eggs",
      shelves: [
        { id: 1, itemId: 1, shelfId: 3, count: 2 },
        { id: 2, itemId: 1, shelfId: 5, count: 1 },
      ],
    };
    expect(resolveScanShelf(item)).toBe(3);
  });

  it("uses the remembered shelf when the item is out of stock", () => {
    const item: Item = { id: 2, name: "Bacon", lastShelfId: 2 };
    expect(resolveScanShelf(item)).toBe(2);
  });

  it("falls back to shelf 1 when out of stock with no memory", () => {
    const item: Item = { id: 3, name: "Bread" };
    expect(resolveScanShelf(item)).toBe(1);
  });

  it("falls back to shelf 1 when the remembered shelf is falsy", () => {
    const item: Item = { id: 4, name: "Butter", lastShelfId: 0 };
    expect(resolveScanShelf(item)).toBe(1);
  });

  it("picks the item shelf that appears earliest in the provided shelf order", () => {
    const order: Shelf[] = [
      { id: 3, name: "Top", listId: 1 },
      { id: 7, name: "Middle", listId: 1 },
      { id: 5, name: "Bottom", listId: 1 },
    ];
    // Item rows are NOT in display order: 5 (index 2) before 3 (index 0).
    const item: Item = {
      id: 5,
      name: "Eggs",
      shelves: [
        { id: 1, itemId: 5, shelfId: 5, count: 1 },
        { id: 2, itemId: 5, shelfId: 3, count: 2 },
      ],
    };
    expect(resolveScanShelf(item, order)).toBe(3);
  });

  it("ignores item shelves that are absent from the order", () => {
    const order: Shelf[] = [
      { id: 3, name: "Top", listId: 1 },
      { id: 8, name: "Door", listId: 1 },
    ];
    const item: Item = {
      id: 6,
      name: "Bacon",
      shelves: [
        { id: 1, itemId: 6, shelfId: 99, count: 1 }, // deleted shelf
        { id: 2, itemId: 6, shelfId: 8, count: 4 },
      ],
    };
    expect(resolveScanShelf(item, order)).toBe(8);
  });

  it("first occurrence wins for duplicate ids in the shelf order", () => {
    const order: Shelf[] = [
      { id: 4, name: "Top", listId: 1 },
      { id: 4, name: "Top duplicate", listId: 1 },
      { id: 2, name: "Bottom", listId: 1 },
    ];
    const item: Item = {
      id: 7,
      name: "Bread",
      shelves: [
        { id: 1, itemId: 7, shelfId: 2, count: 1 },
        { id: 2, itemId: 7, shelfId: 4, count: 1 },
      ],
    };
    expect(resolveScanShelf(item, order)).toBe(4);
  });

  it("keeps the legacy fallback when the shelf order is empty", () => {
    const item: Item = {
      id: 8,
      name: "Milk",
      shelves: [
        { id: 1, itemId: 8, shelfId: 6, count: 1 },
        { id: 2, itemId: 8, shelfId: 2, count: 1 },
      ],
    };
    expect(resolveScanShelf(item, [])).toBe(6);
  });

  it("keeps the remembered shelf when out of stock even with a shelf order", () => {
    const order: Shelf[] = [{ id: 3, name: "Top", listId: 1 }];
    const item: Item = { id: 9, name: "Peas", lastShelfId: 3 };
    expect(resolveScanShelf(item, order)).toBe(3);
  });
});

describe("createDebounce", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs the scheduled call only after the delay", () => {
    const calls: string[] = [];
    const d = createDebounce(300);

    d.schedule(() => calls.push("first"));
    vi.advanceTimersByTime(299);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["first"]);
  });

  it("replaces a pending call — only the latest closure runs", () => {
    const calls: string[] = [];
    const d = createDebounce(300);

    d.schedule(() => calls.push("stale"));
    vi.advanceTimersByTime(100);
    d.schedule(() => calls.push("fresh"));
    vi.advanceTimersByTime(300);

    expect(calls).toEqual(["fresh"]);
  });

  it("cancel drops the pending call", () => {
    const calls: string[] = [];
    const d = createDebounce(300);

    d.schedule(() => calls.push("dropped"));
    d.cancel();
    vi.advanceTimersByTime(300);

    expect(calls).toEqual([]);
  });

  it("accepts a new call after one has fired", () => {
    const calls: string[] = [];
    const d = createDebounce(300);

    d.schedule(() => calls.push("first"));
    vi.advanceTimersByTime(300);
    d.schedule(() => calls.push("second"));
    vi.advanceTimersByTime(300);

    expect(calls).toEqual(["first", "second"]);
  });
});

describe("createPerKeyDebouncer", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fires each key's call independently (cross-key edits are not dropped)", () => {
    const calls: [number, number][] = [];
    const d = createPerKeyDebouncer((key: number, value: number) => calls.push([key, value]), 400);

    d.schedule(1, 5);
    d.schedule(2, 7); // different key within the window — must NOT cancel key 1

    vi.advanceTimersByTime(400);
    expect(calls).toEqual([[1, 5], [2, 7]]);
  });

  it("coalesces same-key edits to the latest value", () => {
    const calls: [number, number][] = [];
    const d = createPerKeyDebouncer((key: number, value: number) => calls.push([key, value]), 400);

    d.schedule(1, 5);
    vi.advanceTimersByTime(100);
    d.schedule(1, 6);
    vi.advanceTimersByTime(400);

    expect(calls).toEqual([[1, 6]]);
  });

  it("cancelAll clears pending timers", () => {
    const calls: [number, number][] = [];
    const d = createPerKeyDebouncer((key: number, value: number) => calls.push([key, value]), 400);

    d.schedule(1, 5);
    d.cancelAll();
    vi.advanceTimersByTime(400);

    expect(calls).toEqual([]);
  });
});
