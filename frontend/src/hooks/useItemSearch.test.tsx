import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "@solidjs/testing-library";
import { useItemSearch } from "./useItemSearch";
import type { ItemSearchControls } from "./useItemSearch";
import { api } from "../api";
import { items, setItems, statusMessage, setStatusMessage } from "../store";
import type { Item, Shelf, List } from "../types";

// Mock api module — silence network calls
vi.mock("../api", () => ({
  api: {
    getItems: vi.fn().mockResolvedValue([]),
    getShelves: vi.fn().mockResolvedValue([]),
    allShelves: vi.fn().mockResolvedValue([]),
    getLists: vi.fn().mockResolvedValue([]),
    reorderShelves: vi.fn().mockResolvedValue([]),
  },
}));

// Test wrapper — renders nothing, exposes the hook controls
function TestHarness(props: { onHook: (c: ItemSearchControls) => void }) {
  const controls = useItemSearch();
  // eslint-disable-next-line solid/reactivity -- test harness hands the hook controls back once; there is no reactive read to track
  props.onHook(controls);
  return <div data-testid="harness" />;
}

describe("useItemSearch", () => {
  beforeEach(() => {
    setItems([]);
    setStatusMessage(null);
    vi.mocked(api.getItems).mockReset().mockResolvedValue([]);
    vi.mocked(api.getShelves).mockReset().mockResolvedValue([]);
    vi.mocked(api.allShelves).mockReset().mockResolvedValue([]);
    vi.mocked(api.getLists).mockReset().mockResolvedValue([]);
    vi.mocked(api.reorderShelves).mockReset().mockResolvedValue([]);
  });

  describe("clearSearch", () => {
    it("is a function returned in hook controls", async () => {
      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);

      await vi.waitFor(() => {
        expect(hook).not.toBeNull();
      });

      expect(typeof hook!.clearSearch).toBe("function");
    });

    it("can be called without throwing", async () => {
      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);

      await vi.waitFor(() => {
        expect(hook).not.toBeNull();
      });

      expect(() => hook!.clearSearch()).not.toThrow();
    });
  });

  describe("handleSearchInput", () => {
    it("is a function in controls", async () => {
      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);

      await vi.waitFor(() => {
        expect(hook).not.toBeNull();
      });

      expect(typeof hook!.handleSearchInput).toBe("function");
    });
  });

  describe("loading", () => {
    it("settles to false after initial data load", async () => {
      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);

      await vi.waitFor(() => {
        expect(hook).not.toBeNull();
      });

      // The createEffect triggers loadItems() which sets loading=true briefly.
      // Wait for it to settle back to false after the API mock resolves.
      await vi.waitFor(() => {
        expect(hook!.loading()).toBe(false);
      });
    });
  });

  describe("silent background loads", () => {
    it("shows loading only on the first load; later loads update items silently", async () => {
      const getItemsMock = vi.mocked(api.getItems);
      getItemsMock.mockReset();

      let resolveFirst!: (v: Item[]) => void;
      const firstReq = new Promise<Item[]>((res) => { resolveFirst = res; });
      let resolveSecond!: (v: Item[]) => void;
      const secondReq = new Promise<Item[]>((res) => { resolveSecond = res; });
      getItemsMock
        .mockImplementationOnce(() => firstReq)
        .mockImplementationOnce(() => secondReq);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      // The mount effect is the one non-silent load: it owns the spinner.
      await vi.waitFor(() => expect(hook!.loading()).toBe(true));

      resolveFirst([]);
      await vi.waitFor(() => expect(hook!.loading()).toBe(false));

      // A later explicit load is silent: loading never flips back to true
      // while the response still updates the items list.
      const p = hook!.loadItems();
      expect(hook!.loading()).toBe(false);

      resolveSecond([{ id: 2, name: "Later" } as Item]);
      await p;
      await vi.waitFor(() => expect(items()).toEqual([{ id: 2, name: "Later" }]));
      expect(hook!.loading()).toBe(false);
    });
  });

  describe("stale responses", () => {
    it("ignores an older response that lands after a newer one", async () => {
      let resolveOld!: (v: Item[]) => void;
      let resolveNew!: (v: Item[]) => void;
      const oldReq = new Promise<Item[]>((res) => { resolveOld = res; });
      const newReq = new Promise<Item[]>((res) => { resolveNew = res; });

      const getItemsMock = vi.mocked(api.getItems);
      getItemsMock.mockReset();
      getItemsMock
        .mockImplementationOnce(() => oldReq)
        .mockImplementationOnce(() => newReq);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      // The mount effect fired load #1 (oldReq in flight). Fire load #2.
      const p2 = hook!.loadItems();

      // NEW resolves first, then OLD — the stale response must not win.
      resolveNew([{ id: 2, name: "New" } as Item]);
      await vi.waitFor(() => expect(items()).toEqual([{ id: 2, name: "New" }]));

      resolveOld([{ id: 1, name: "Old" } as Item]);
      await p2;
      // Flush microtasks: the stale continuation (old code) lands one tick
      // after p2 resolves — without these flushes the test passed against
      // the old code and pinned nothing.
      await Promise.resolve();
      await Promise.resolve();
      expect(items()).toEqual([{ id: 2, name: "New" }]);
      // The newest request also owns the loading flag.
      expect(hook!.loading()).toBe(false);
    });
  });

  describe("invalidateLoads", () => {
    it("discards a load response that was already in flight", async () => {
      setItems([]);
      let resolveFirst!: (v: Item[]) => void;
      const firstReq = new Promise<Item[]>((res) => { resolveFirst = res; });
      const getItemsMock = vi.mocked(api.getItems);
      getItemsMock.mockReset();
      getItemsMock.mockImplementationOnce(() => firstReq);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      // The mount load is in flight. A count tap invalidates it; its late
      // response must NOT overwrite the (optimistic) store.
      hook!.invalidateLoads();
      resolveFirst([{ id: 9, name: "Stale" } as Item]);
      await new Promise((r) => setTimeout(r, 0));
      expect(items()).toEqual([]);
      // The invalidated mount load owned the spinner; its stale exit must
      // release it instead of leaving "Loading..." stuck true.
      expect(hook!.loading()).toBe(false);
    });
  });

  describe("stale shelves/lists responses", () => {
    it("drops an older shelves response that lands after a newer load", async () => {
      let resolveOld!: (v: Shelf[]) => void;
      let resolveNew!: (v: Shelf[]) => void;
      const oldReq = new Promise<Shelf[]>((res) => { resolveOld = res; });
      const newReq = new Promise<Shelf[]>((res) => { resolveNew = res; });
      vi.mocked(api.getShelves)
        .mockImplementationOnce(() => oldReq)
        .mockImplementationOnce(() => newReq);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      // Mount load (#1) is waiting on oldReq; start load #2.
      const p2 = hook!.loadItems();
      resolveNew([{ id: 3, name: "New Shelf", listId: 1 }]);
      await p2;
      await vi.waitFor(() => expect(hook!.shelves().map(s => s.id)).toEqual([3]));

      resolveOld([{ id: 2, name: "Old Shelf", listId: 1 }]);
      await new Promise((r) => setTimeout(r, 0));
      await Promise.resolve();
      expect(hook!.shelves().map(s => s.id)).toEqual([3]);
    });

    it("drops older lists and allShelves responses from a superseded load", async () => {
      let resolveOldLists!: (v: List[]) => void;
      let resolveNewLists!: (v: List[]) => void;
      const oldLists = new Promise<List[]>((res) => { resolveOldLists = res; });
      const newLists = new Promise<List[]>((res) => { resolveNewLists = res; });
      vi.mocked(api.getLists)
        .mockImplementationOnce(() => oldLists)
        .mockImplementationOnce(() => newLists);

      let resolveOldAll!: (v: Shelf[]) => void;
      let resolveNewAll!: (v: Shelf[]) => void;
      const oldAll = new Promise<Shelf[]>((res) => { resolveOldAll = res; });
      const newAll = new Promise<Shelf[]>((res) => { resolveNewAll = res; });
      vi.mocked(api.allShelves)
        .mockImplementationOnce(() => oldAll)
        .mockImplementationOnce(() => newAll);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      const p2 = hook!.loadItems();
      resolveNewLists([{ id: 1, name: "New List" }]);
      resolveNewAll([{ id: 9, name: "New Shelf", listId: 1 }]);
      await p2;
      await vi.waitFor(() => {
        expect(hook!.lists().map(l => l.name)).toEqual(["New List"]);
        expect(hook!.allShelves().map(s => s.id)).toEqual([9]);
      });

      resolveOldLists([{ id: 1, name: "Old List" }]);
      resolveOldAll([{ id: 8, name: "Old Shelf", listId: 1 }]);
      await new Promise((r) => setTimeout(r, 0));
      await Promise.resolve();
      expect(hook!.lists().map(l => l.name)).toEqual(["New List"]);
      expect(hook!.allShelves().map(s => s.id)).toEqual([9]);
    });
  });

  describe("shelf/list fetch failures", () => {
    it("surfaces a shelves fetch failure instead of staying silent", async () => {
      vi.mocked(api.getShelves).mockRejectedValueOnce(new Error("500"));
      vi.mocked(api.getItems).mockResolvedValue([{ id: 1, name: "Milk" } as Item]);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to load shelves"));
      // Items still load even when only the shelf fetch failed.
      await vi.waitFor(() => expect(items()).toEqual([{ id: 1, name: "Milk" }]));
    });

    it("surfaces a lists fetch failure", async () => {
      vi.mocked(api.getLists).mockRejectedValueOnce(new Error("500"));

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to load lists"));
    });

    it("surfaces an allShelves fetch failure", async () => {
      vi.mocked(api.allShelves).mockRejectedValueOnce(new Error("500"));

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to load all shelves"));
    });
  });

  describe("reorderShelf", () => {
    const shelfFixture: Shelf[] = [
      { id: 1, name: "Shelf 1", listId: 1 },
      { id: 2, name: "Door Shelf", listId: 1 },
      { id: 3, name: "Top Shelf", listId: 1 },
    ];

    it("moves the shelf locally and posts the exact new id order", async () => {
      vi.mocked(api.getShelves).mockResolvedValue(shelfFixture.map(s => ({ ...s })));
      const reorder = vi.mocked(api.reorderShelves);
      reorder.mockReset();
      reorder.mockResolvedValue([]);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());
      await vi.waitFor(() => expect(hook!.shelves().map(s => s.id)).toEqual([1, 2, 3]));

      hook!.reorderShelf(0, 1);

      // Display order flips immediately — no server round-trip needed.
      expect(hook!.shelves().map(s => s.id)).toEqual([2, 1, 3]);

      await vi.waitFor(() => expect(reorder).toHaveBeenCalledTimes(1));
      expect(reorder).toHaveBeenCalledWith(1, [2, 1, 3]);
    });

    it("flashes an error and reloads shelves when the POST fails", async () => {
      const getShelves = vi.mocked(api.getShelves);
      getShelves.mockResolvedValue(shelfFixture.map(s => ({ ...s })));
      const reorder = vi.mocked(api.reorderShelves);
      reorder.mockReset();
      reorder.mockRejectedValueOnce(new Error("boom"));
      setStatusMessage(null);

      let hook: ItemSearchControls | null = null;
      render(() => <TestHarness onHook={(c) => { hook = c; }} />);
      await vi.waitFor(() => expect(hook).not.toBeNull());
      await vi.waitFor(() => expect(hook!.shelves().map(s => s.id)).toEqual([1, 2, 3]));
      const callsBefore = getShelves.mock.calls.length;

      hook!.reorderShelf(2, 0);
      expect(hook!.shelves().map(s => s.id)).toEqual([3, 1, 2]);

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to reorder shelves"));
      // Reconciliation: a fresh getShelves restores the server's order.
      await vi.waitFor(() => expect(getShelves.mock.calls.length).toBe(callsBefore + 1));
      await vi.waitFor(() => expect(hook!.shelves().map(s => s.id)).toEqual([1, 2, 3]));
    });
  });
});
