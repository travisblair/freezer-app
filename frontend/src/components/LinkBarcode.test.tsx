import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import LinkBarcode from "./LinkBarcode";
import type { Item } from "../types";

vi.mock("../api", () => ({
  api: {
    searchItems: vi.fn(),
  },
}));

import { api } from "../api";

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("LinkBarcode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(api.searchItems).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not repopulate results when the query is cleared mid-flight", async () => {
    // A fetch launched by the debounce can still be in flight when the
    // user clears the box; its response used to repopulate the list under
    // an empty search.
    let resolveFetch!: (v: Item[]) => void;
    const pending = new Promise<Item[]>((res) => {
      resolveFetch = res;
    });
    vi.mocked(api.searchItems).mockReturnValue(pending);

    render(() => (
      <LinkBarcode barcode="X" onConfirm={() => {}} onCancel={() => {}} />
    ));

    const input = screen.getByPlaceholderText("Type a name to find the item...");
    fireEvent.input(input, { target: { value: "milk" } });
    vi.advanceTimersByTime(500); // debounce fires -> fetch starts (pending)

    fireEvent.input(input, { target: { value: "" } }); // clear mid-flight
    resolveFetch([{ id: 1, name: "Milk" } as Item]);

    // Flush microtasks BEFORE asserting: the old code's repopulation lands
    // one tick after the resolution, and vi.waitFor's first check runs
    // synchronously — without these flushes the test passed against the
    // old code and pinned nothing.
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByText(/Milk/)).toBeNull();
  });

  it("clears the selection when the query changes or is cleared", async () => {
    vi.mocked(api.searchItems).mockResolvedValue([
      { id: 1, name: "Milk", shelves: [] } as Item,
    ]);
    const onConfirm = vi.fn();
    render(() => <LinkBarcode barcode="X" onConfirm={onConfirm} onCancel={() => {}} />);
    const input = screen.getByPlaceholderText("Type a name to find the item...");
    const linkBtn = screen.getByRole("button", { name: "Link & Add" }) as HTMLButtonElement;

    fireEvent.input(input, { target: { value: "milk" } });
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    fireEvent.click(screen.getByRole("radio")); // select Milk
    expect(linkBtn.disabled).toBe(false);

    // Query change replaces the results: selection must drop immediately so
    // the hidden Milk cannot be linked to the scanned barcode.
    vi.mocked(api.searchItems).mockResolvedValue([
      { id: 2, name: "Chicken", shelves: [] } as Item,
    ]);
    fireEvent.input(input, { target: { value: "chicken" } });
    expect(linkBtn.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(screen.getByText("Chicken")).toBeTruthy();
    expect(screen.queryByText("Milk")).toBeNull();
    expect(linkBtn.disabled).toBe(true);
    fireEvent.click(linkBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    // Clear path: re-select the visible item, then empty the box.
    fireEvent.click(screen.getByRole("radio"));
    expect(linkBtn.disabled).toBe(false);
    fireEvent.input(input, { target: { value: "" } });
    expect(linkBtn.disabled).toBe(true);
    fireEvent.click(linkBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("shows an error line with retry instead of 'No items found', and retries on click", async () => {
    vi.mocked(api.searchItems).mockRejectedValueOnce(new Error("network down"));
    render(() => <LinkBarcode barcode="X" onConfirm={() => {}} onCancel={() => {}} />);
    const input = screen.getByPlaceholderText("Type a name to find the item...");

    fireEvent.input(input, { target: { value: "milk" } });
    await vi.advanceTimersByTimeAsync(500);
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
    expect(screen.getByText("Milk")).toBeTruthy();
    expect(screen.queryByText('No items found for "milk"')).toBeNull();
  });
});
