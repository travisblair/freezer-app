import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import ManualAddForm from "./ManualAddForm";
import type { Item, Shelf } from "../types";
import { LINK_SEARCH_DEBOUNCE_MS } from "../constants";

vi.mock("../api", () => ({
  api: {
    getShelves: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    scan: vi.fn().mockResolvedValue(undefined),
    searchItems: vi.fn().mockResolvedValue([]),
    restock: vi.fn(),
  },
}));

import { api } from "../api";

const bacon = (): Item => ({ id: 5, name: "Bacon", shelves: [] });

/** Flush the microtask queue the way the LinkBarcode stale-guard test does. */
async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** Click the closed form's toggle so the form content (and shelves) mount. */
function openForm() {
  fireEvent.click(screen.getByRole("button", { name: "Manually add" }));
}

describe("ManualAddForm toggle", () => {
  beforeEach(() => {
    vi.mocked(api.getShelves).mockClear();
    vi.mocked(api.getShelves).mockResolvedValue([{ id: 1, name: "Shelf 1" } as Shelf]);
    vi.mocked(api.create).mockReset();
  });

  it("renders only the toggle button while closed", () => {
    render(() => <ManualAddForm listId={1} />);

    const toggle = screen.getByRole("button", { name: "Manually add" });
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.className).toContain("outline");
    expect(screen.queryByText("Manual Add")).toBeNull();
    expect(screen.queryByPlaceholderText("e.g. Chicken Breast")).toBeNull();
    expect(document.querySelector(".manual-add-form")).toBeNull();
    expect(api.getShelves).not.toHaveBeenCalled(); // nothing loaded while closed
  });

  it("reveals the form on click and hides it again on Close", () => {
    render(() => <ManualAddForm listId={1} />);

    openForm();
    expect(screen.getByText("Manual Add")).toBeTruthy();
    expect(screen.getByPlaceholderText("e.g. Chicken Breast")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Item" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Manual Add")).toBeNull();
    expect(document.querySelector(".manual-add-form")).toBeNull();
    expect(screen.getByRole("button", { name: "Manually add" })).toBeTruthy();
  });

  it("refetches shelves on every open", async () => {
    render(() => <ManualAddForm listId={1} />);

    openForm();
    await flush();
    expect(api.getShelves).toHaveBeenCalledTimes(1);
    expect(api.getShelves).toHaveBeenCalledWith(1);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    openForm();
    await flush();
    expect(api.getShelves).toHaveBeenCalledTimes(2);
  });

  it("keeps the form open after a successful add", async () => {
    vi.mocked(api.create).mockResolvedValue({ id: 9, name: "Pizza Rolls" } as Item);
    render(() => <ManualAddForm listId={1} />);
    openForm();
    await flush(); // shelves load

    fireEvent.input(screen.getByPlaceholderText("e.g. Chicken Breast"), {
      target: { value: "Pizza Rolls" },
    });
    fireEvent.submit(screen.getByPlaceholderText("e.g. Chicken Breast").closest("form")!);
    await flush();

    expect(screen.getByText('Added "Pizza Rolls"')).toBeTruthy();
    // Multi-add flow: success must not collapse the form.
    expect(screen.getByText("Manual Add")).toBeTruthy();
    expect(screen.getByPlaceholderText("e.g. Chicken Breast")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add Item" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manually add" })).toBeNull();
  });
});

describe("ManualAddForm 409 handling", () => {
  it("shows an error instead of crashing when the 409 carries no item", async () => {
    // The backend's UNIQUE-constraint race fallback returns 409 with
    // {"error":"barcode already exists"} and NO item. The old code
    // rendered DuplicateOffer with existing=undefined and threw a
    // TypeError mid-render.
    vi.mocked(api.create).mockRejectedValue(
      Object.assign(new Error("barcode already exists"), {
        status: 409,
        error: "barcode already exists",
      }),
    );

    render(() => <ManualAddForm listId={1} />);
    openForm();
    const nameInput = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(nameInput, { target: { value: "Milk" } });

    const form = nameInput.closest("form")!;
    fireEvent.submit(form);

    await vi.waitFor(() => {
      expect(screen.getByText("barcode already exists")).toBeTruthy();
    });
    // No DuplicateOffer render (the crash path).
    expect(document.querySelector(".duplicate-offer")).toBeNull();
  });
});

describe("ManualAddForm restock autocomplete", () => {
  beforeEach(() => {
    vi.mocked(api.searchItems).mockReset();
    vi.mocked(api.restock).mockReset();
    vi.mocked(api.create).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Render the form, open it, and pick `item` out of the debounced results. */
  async function renderAndSelect(query: string, item: Item) {
    vi.useFakeTimers();
    vi.mocked(api.searchItems).mockResolvedValue([item]);
    render(() => <ManualAddForm listId={1} />);
    openForm();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: query } });
    await vi.advanceTimersByTimeAsync(LINK_SEARCH_DEBOUNCE_MS);
    await flush();
    fireEvent.mouseDown(screen.getByRole("button", { name: new RegExp(item.name) }));
  }

  it("shows debounced results with stock counts after a single search request", async () => {
    vi.useFakeTimers();
    vi.mocked(api.searchItems).mockResolvedValue([
      { id: 1, name: "Chicken Breast", shelves: [{ id: 1, itemId: 1, shelfId: 1, count: 3 }] } as Item,
      bacon(),
    ]);

    render(() => <ManualAddForm listId={1} />);
    openForm();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "c" } });
    fireEvent.input(input, { target: { value: "ch" } });
    fireEvent.input(input, { target: { value: "chick" } });
    expect(api.searchItems).not.toHaveBeenCalled(); // debounce not elapsed yet

    await vi.advanceTimersByTimeAsync(LINK_SEARCH_DEBOUNCE_MS);
    await flush();

    expect(api.searchItems).toHaveBeenCalledTimes(1);
    expect(api.searchItems).toHaveBeenCalledWith("chick");
    expect(screen.getByText(/Chicken Breast/)).toBeTruthy();
    expect(screen.getByText("(3 in stock)")).toBeTruthy();
    expect(screen.getByText("(out of stock)")).toBeTruthy();
  });

  it("shows the no-results message and hides the dropdown when the query is cleared", async () => {
    vi.useFakeTimers();
    vi.mocked(api.searchItems).mockResolvedValue([]);

    render(() => <ManualAddForm listId={1} />);
    openForm();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "zzz" } });
    await vi.advanceTimersByTimeAsync(LINK_SEARCH_DEBOUNCE_MS);
    await flush();

    expect(screen.getByText('No items found for "zzz"')).toBeTruthy();

    fireEvent.input(input, { target: { value: "" } });
    expect(screen.queryByText('No items found for "zzz"')).toBeNull();
    expect(document.querySelector(".manual-add-dropdown")).toBeNull();
  });

  it("selecting a result enters restock mode: chip, Restock button, barcode hidden", async () => {
    await renderAndSelect("bacon", bacon());

    expect(screen.queryByPlaceholderText("e.g. Chicken Breast")).toBeNull();
    expect(document.querySelector(".restock-chip")!.textContent).toContain("Bacon");
    expect(screen.getByRole("button", { name: "Restock" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add Item" })).toBeNull();
    expect(screen.queryByPlaceholderText("Optional")).toBeNull(); // barcode field hidden
  });

  it("cancels a pending debounce and issues no searches while restock mode is active", async () => {
    vi.useFakeTimers();
    vi.mocked(api.searchItems).mockResolvedValue([bacon()]);

    render(() => <ManualAddForm listId={1} />);
    openForm();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "ba" } });
    await vi.advanceTimersByTimeAsync(LINK_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(api.searchItems).toHaveBeenCalledTimes(1);

    // Re-typing schedules a fresh debounce; picking from the still-visible
    // old results must cancel it rather than search under the chip.
    fireEvent.input(input, { target: { value: "baco" } });
    fireEvent.mouseDown(screen.getByRole("button", { name: /Bacon/ }));

    await vi.advanceTimersByTimeAsync(2000);
    expect(api.searchItems).toHaveBeenCalledTimes(1);
  });

  it("submits a restock with itemId/quantity/shelfId and resets on success", async () => {
    vi.mocked(api.getShelves).mockResolvedValue([
      { id: 1, name: "Shelf 1" } as Shelf,
      { id: 2, name: "Shelf 2" } as Shelf,
    ]);
    await renderAndSelect("bacon", bacon());
    vi.mocked(api.restock).mockResolvedValue({ id: 5, name: "Bacon" } as Item);

    fireEvent.input(screen.getByRole("spinbutton"), { target: { value: "4" } });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "2" } });
    fireEvent.submit(screen.getByRole("button", { name: "Restock" }).closest("form")!);
    await flush();

    expect(api.restock).toHaveBeenCalledWith(5, 4, 2);
    expect(screen.getByText('Restocked "Bacon"')).toBeTruthy();
    // Success auto-exits restock mode and resets the form.
    expect(screen.queryByText("Bacon")).toBeNull(); // chip gone
    expect((screen.getByPlaceholderText("e.g. Chicken Breast") as HTMLInputElement).value).toBe("");
    expect(screen.getByPlaceholderText("Optional")).toBeTruthy(); // barcode field back
    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("1");
    // Shelf resets to the first shelf.
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("1");
    // Multi-add flow: a successful restock keeps the form open too.
    expect(screen.getByText("Manual Add")).toBeTruthy();
  });

  it("keeps the selection and stays in restock mode when restock fails", async () => {
    await renderAndSelect("bacon", bacon());
    vi.mocked(api.restock).mockRejectedValue(
      Object.assign(new Error("shelf does not exist"), {
        status: 400,
        error: "shelf does not exist",
      }),
    );

    fireEvent.submit(screen.getByRole("button", { name: "Restock" }).closest("form")!);
    await flush();

    expect(screen.getByText("shelf does not exist")).toBeTruthy();
    expect(screen.queryByText("Bacon")).not.toBeNull(); // chip preserved for retry
    expect(screen.getByRole("button", { name: "Restock" })).toBeTruthy();
    expect(screen.queryByPlaceholderText("e.g. Chicken Breast")).toBeNull();
    expect(screen.getByRole("button", { name: "Exit restock" })).toBeTruthy(); // × still available
  });

  it("exiting restock mode restores the typed query and reopens the dropdown", async () => {
    await renderAndSelect("bacon", bacon());

    fireEvent.click(screen.getByRole("button", { name: "Exit restock" }));

    expect(document.querySelector(".restock-chip")).toBeNull();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast") as HTMLInputElement;
    expect(input.value).toBe("bacon");
    expect(screen.getByRole("button", { name: "Add Item" })).toBeTruthy();
    expect(screen.getByText(/Bacon/)).toBeTruthy(); // dropdown re-opened with prior results
  });

  it("leaves the create path unchanged when no item is selected, and resets the shelf", async () => {
    vi.useFakeTimers();
    vi.mocked(api.getShelves).mockResolvedValue([
      { id: 1, name: "Shelf 1" } as Shelf,
      { id: 2, name: "Shelf 2" } as Shelf,
    ]);
    vi.mocked(api.create).mockResolvedValue({ id: 9, name: "Pizza Rolls" } as Item);

    render(() => <ManualAddForm listId={1} />);
    openForm();
    await flush(); // shelves load
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "Pizza Rolls" } });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "2" } });
    fireEvent.submit(input.closest("form")!);
    await flush();

    expect(api.create).toHaveBeenCalledWith(null, "Pizza Rolls", 1, 2);
    expect(api.restock).not.toHaveBeenCalled();
    expect(screen.getByText('Added "Pizza Rolls"')).toBeTruthy();
    // Shelf resets to the first shelf after success.
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("1");
  });

  it("a slow search response cannot repopulate results after the query is cleared", async () => {
    vi.useFakeTimers();
    let resolveFetch!: (v: Item[]) => void;
    const pending = new Promise<Item[]>((res) => {
      resolveFetch = res;
    });
    vi.mocked(api.searchItems).mockReturnValue(pending);

    render(() => <ManualAddForm listId={1} />);
    openForm();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "milk" } });
    vi.advanceTimersByTime(LINK_SEARCH_DEBOUNCE_MS); // debounce fires -> fetch starts (pending)

    fireEvent.input(input, { target: { value: "" } }); // clear mid-flight
    resolveFetch([{ id: 1, name: "Milk" } as Item]);

    // Flush microtasks BEFORE asserting: the stale repopulation would land
    // one tick after the resolution.
    await flush();
    expect(screen.queryByText(/Milk/)).toBeNull();
  });
});

describe("ManualAddForm submit guard", () => {
  beforeEach(() => {
    vi.mocked(api.getShelves).mockReset();
    vi.mocked(api.getShelves).mockResolvedValue([{ id: 1, name: "Shelf 1" } as Shelf]);
    vi.mocked(api.create).mockReset();
    vi.mocked(api.restock).mockReset();
  });

  it("ignores a second submit while the first create is in flight", async () => {
    let resolveCreate!: (v: Item) => void;
    vi.mocked(api.create).mockReturnValue(
      new Promise<Item>((res) => {
        resolveCreate = res;
      }),
    );

    render(() => <ManualAddForm listId={1} />);
    openForm();
    await flush(); // shelves load
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "Milk" } });
    const form = input.closest("form")!;
    const submitBtn = screen.getByRole("button", { name: "Add Item" }) as HTMLButtonElement;

    // Double-click / Enter-repeat before the first request resolves.
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith(null, "Milk", 1, 1);
    expect(submitBtn.disabled).toBe(true);

    resolveCreate({ id: 9, name: "Milk" } as Item);
    await flush();

    expect(submitBtn.disabled).toBe(false);
    fireEvent.input(input, { target: { value: "Eggs" } });
    fireEvent.submit(form);
    expect(api.create).toHaveBeenCalledTimes(2);
  });
});

describe("ManualAddForm list switching", () => {
  beforeEach(() => {
    vi.mocked(api.getShelves).mockReset();
    vi.mocked(api.create).mockReset();
  });

  it("reloads shelves and re-points the shelf selection when listId changes while open", async () => {
    vi.mocked(api.getShelves).mockImplementation(async (listId?: number) =>
      listId === 1
        ? [{ id: 1, name: "Freezer Shelf", listId: 1 } as Shelf]
        : [{ id: 2, name: "Pantry Shelf", listId: 2 } as Shelf],
    );
    vi.mocked(api.create).mockResolvedValue({ id: 9, name: "Milk" } as Item);

    const [listId, setListId] = createSignal(1);
    render(() => <ManualAddForm listId={listId()} />);
    openForm();
    await vi.waitFor(() => {
      expect(api.getShelves).toHaveBeenCalledWith(1);
      expect(screen.getByRole("combobox").textContent).toContain("Freezer Shelf");
    });

    setListId(2);

    await vi.waitFor(() => {
      expect(api.getShelves).toHaveBeenCalledWith(2);
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("2");
    });
    expect(screen.getByRole("combobox").textContent).toContain("Pantry Shelf");
    expect(screen.getByRole("combobox").textContent).not.toContain("Freezer Shelf");

    // The submit must target the new list's shelf, not the old one.
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "Milk" } });
    fireEvent.submit(input.closest("form")!);
    await flush();
    expect(api.create).toHaveBeenCalledWith(null, "Milk", 1, 2);
  });

  it("ignores a stale shelves response from the previous list", async () => {
    let resolveFirst!: (v: Shelf[]) => void;
    vi.mocked(api.getShelves)
      .mockReturnValueOnce(
        new Promise<Shelf[]>((res) => {
          resolveFirst = res;
        }),
      )
      .mockResolvedValueOnce([{ id: 2, name: "Pantry Shelf", listId: 2 } as Shelf]);

    const [listId, setListId] = createSignal(1);
    render(() => <ManualAddForm listId={listId()} />);
    openForm(); // starts list 1 fetch (still pending)
    setListId(2); // triggers list 2 fetch (resolves first)

    await vi.waitFor(() => expect(api.getShelves).toHaveBeenCalledWith(2));
    await flush();
    expect(screen.getByRole("combobox").textContent).toContain("Pantry Shelf");

    resolveFirst([{ id: 1, name: "Freezer Shelf", listId: 1 } as Shelf]);
    await flush();

    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.textContent).toContain("Pantry Shelf");
    expect(select.textContent).not.toContain("Freezer Shelf");
    expect(select.value).toBe("2");
  });
});

describe("ManualAddForm search errors", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows an error line with retry instead of 'No items found', and retries on click", async () => {
    vi.useFakeTimers();
    vi.mocked(api.searchItems).mockReset();
    vi.mocked(api.searchItems).mockRejectedValueOnce(new Error("network down"));

    render(() => <ManualAddForm listId={1} />);
    openForm();
    const input = screen.getByPlaceholderText("e.g. Chicken Breast");
    fireEvent.input(input, { target: { value: "milk" } });
    await vi.advanceTimersByTimeAsync(LINK_SEARCH_DEBOUNCE_MS);
    await flush();

    expect(screen.getByText(/Search failed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText('No items found for "milk"')).toBeNull();

    vi.mocked(api.searchItems).mockResolvedValueOnce([
      { id: 1, name: "Milk", shelves: [] } as Item,
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await flush();

    expect(api.searchItems).toHaveBeenCalledTimes(2);
    expect(api.searchItems).toHaveBeenLastCalledWith("milk");
    expect(screen.queryByText(/Search failed/)).toBeNull();
    expect(screen.getByText(/Milk/)).toBeTruthy();
    expect(screen.queryByText('No items found for "milk"')).toBeNull();
  });
});
