import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import BulkMoveModal from "./BulkMoveModal";
import type { BulkMoveItemData } from "./BulkMoveModal";
import type { Shelf, List } from "../types";

// Mock api module
vi.mock("../api", () => ({
  api: {
    moveItem: vi.fn().mockResolvedValue(undefined),
  },
}));

// Mock store
vi.mock("../store", () => ({
  bumpItemsVersion: vi.fn(),
  flashStatus: vi.fn(),
}));

import { api } from "../api";
import { bumpItemsVersion, flashStatus } from "../store";

const mockShelves: Shelf[] = [
  { id: 1, name: "Shelf 1", listId: 1 },
  { id: 2, name: "Shelf 2", listId: 1 },
  { id: 3, name: "Pantry Shelf", listId: 2 },
];

const mockLists: List[] = [
  { id: 1, name: "Freezer" },
  { id: 2, name: "Pantry" },
];

const mockItems: BulkMoveItemData[] = [
  { itemId: 1, name: "Chicken Breast", sourceShelfId: 1, sourceShelfName: "Shelf 1", count: 3 },
  { itemId: 2, name: "Frozen Peas", sourceShelfId: 1, sourceShelfName: "Shelf 1", count: 5 },
];

const defaultProps = {
  items: mockItems,
  allShelves: mockShelves,
  lists: mockLists,
  onDone: vi.fn(),
  onCancel: vi.fn(),
};

/** Deferred promise so tests can hold the in-flight move open. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("BulkMoveModal", () => {
  it("renders title with item count", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    expect(screen.getByText("Move 2 items")).toBeTruthy();
  });

  it("renders singular title for one item", () => {
    render(() => (
      <BulkMoveModal {...defaultProps} items={[mockItems[0]]} />
    ));
    expect(screen.getByText("Move 1 item")).toBeTruthy();
  });

  it("shows each item name and source shelf info", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    expect(screen.getByText("Chicken Breast")).toBeTruthy();
    expect(screen.getByText("Frozen Peas")).toBeTruthy();
    // Both items are from Shelf 1, so "From Shelf 1" appears twice
    const fromLabels = screen.getAllByText(/From Shelf 1/);
    expect(fromLabels).toHaveLength(2);
    expect(screen.getByText(/3 available/)).toBeTruthy();
    expect(screen.getByText(/5 available/)).toBeTruthy();
  });

  it("excludes source shelf from target options when all items share same source", () => {
    // Both items from Shelf 1 — Shelf 1 should not be a target
    render(() => <BulkMoveModal {...defaultProps} />);
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    const options = Array.from(select.options).map((o) => o.value);
    // Shelf 1 should NOT be in target options
    expect(options).not.toContain("1");
    // Shelf 2 and Pantry Shelf should be available
    expect(options).toContain("2");
    expect(options).toContain("3");
  });

  it("excludes EVERY source shelf from target options when items have different sources", () => {
    const mixedItems: BulkMoveItemData[] = [
      { itemId: 1, name: "Beef", sourceShelfId: 1, sourceShelfName: "Shelf 1", count: 2 },
      { itemId: 2, name: "Pork", sourceShelfId: 2, sourceShelfName: "Shelf 2", count: 4 },
    ];
    render(() => (
      <BulkMoveModal {...defaultProps} items={mixedItems} />
    ));
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    const options = Array.from(select.options).map((o) => o.value);
    // Both source shelves are excluded: picking either would fail mid-loop
    // with "source and target shelf must be different".
    expect(options).not.toContain("1");
    expect(options).not.toContain("2");
    expect(options).toContain("3");
  });

  it("groups target shelves by list", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    // optgroup labels are accessible as role="group" with name
    const freezerGroup = screen.getByRole("group", { name: "Freezer" });
    expect(freezerGroup).toBeTruthy();
    const pantryGroup = screen.getByRole("group", { name: "Pantry" });
    expect(pantryGroup).toBeTruthy();
  });

  it("shows quantity inputs defaulting to available count", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    const inputs = screen.getAllByRole("spinbutton") as HTMLInputElement[];
    expect(inputs).toHaveLength(2);
    // Chicken Breast defaults to 3, Frozen Peas to 5
    const values = inputs.map((i) => i.value);
    expect(values).toContain("3");
    expect(values).toContain("5");
  });

  it("clamps quantity input between 1 and available count", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    const inputs = screen.getAllByRole("spinbutton") as HTMLInputElement[];
    // Verify min/max attributes
    expect(inputs[0].min).toBe("1");
    expect(inputs[0].max).toBe(String(mockItems[0].count));
  });

  it("clamps typed quantity to the item's available count", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    const inputs = screen.getAllByRole("spinbutton") as HTMLInputElement[];
    fireEvent.input(inputs[0], { target: { value: "99" } });
    expect(inputs[0].value).toBe("3");
    fireEvent.input(inputs[0], { target: { value: "0" } });
    expect(inputs[0].value).toBe("1");
  });

  it("has Cancel and Move All buttons", () => {
    render(() => <BulkMoveModal {...defaultProps} />);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move All" })).toBeTruthy();
  });

  it("calls onCancel when Cancel is clicked", () => {
    const onCancel = vi.fn();
    render(() => <BulkMoveModal {...defaultProps} onCancel={onCancel} />);
    screen.getByRole("button", { name: "Cancel" }).click();
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("disables Move All with a reason when every shelf is a source", () => {
    render(() => (
      <BulkMoveModal
        {...defaultProps}
        allShelves={[mockShelves[0]]}
      />
    ));
    expect(
      screen.getByRole("button", { name: "Move All" }) as HTMLButtonElement
    ).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("No shelf");
  });
});

describe("BulkMoveModal submit guard + partial failure (H4 / F10)", () => {
  beforeEach(() => {
    vi.mocked(api.moveItem).mockReset();
    vi.mocked(bumpItemsVersion).mockClear();
    vi.mocked(flashStatus).mockClear();
  });

  it("two rapid Move All clicks send each move exactly once", async () => {
    const req = deferred<{ moved: number }>();
    vi.mocked(api.moveItem).mockReturnValue(req.promise);
    const onDone = vi.fn();
    render(() => <BulkMoveModal {...defaultProps} onDone={onDone} />);

    const btn = screen.getByRole("button", { name: "Move All" }) as HTMLButtonElement;
    fireEvent.click(btn);
    fireEvent.click(btn);
    await flush();

    // Guard held: only the first item's request started.
    expect(api.moveItem).toHaveBeenCalledTimes(1);
    expect(api.moveItem).toHaveBeenCalledWith(1, 1, 2, 3);
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(onDone).not.toHaveBeenCalled();

    req.resolve({ moved: 3 });
    await flush();
    await flush();

    // Each item moved exactly once (2 items total), not twice.
    expect(api.moveItem).toHaveBeenCalledTimes(2);
    expect(bumpItemsVersion).toHaveBeenCalledOnce();
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("stops at first failure, reports partial progress, and retry does not re-move completed items", async () => {
    vi.mocked(api.moveItem)
      .mockResolvedValueOnce({ moved: 3 })
      .mockRejectedValueOnce(
        Object.assign(new Error("Insufficient stock"), {
          status: 409,
          error: "Insufficient stock",
        })
      )
      .mockResolvedValueOnce({ moved: 5 });
    const onDone = vi.fn();
    render(() => <BulkMoveModal {...defaultProps} onDone={onDone} />);

    const btn = screen.getByRole("button", { name: "Move All" }) as HTMLButtonElement;
    fireEvent.click(btn);
    await flush();

    // First item moved, second failed, loop stopped there.
    expect(api.moveItem).toHaveBeenCalledTimes(2);
    expect(onDone).not.toHaveBeenCalled();
    // Table reconciles the one item that did move server-side.
    expect(bumpItemsVersion).toHaveBeenCalledOnce();
    // User sees partial progress + the real error, and can retry.
    const msg = vi.mocked(flashStatus).mock.calls[0][0];
    expect(msg).toContain("Moved 1 of 2");
    expect(msg).toContain("Insufficient stock");
    expect(btn.disabled).toBe(false);

    fireEvent.click(btn);
    await flush();

    // Retry moved ONLY the failed item (id 2), never item 1 again.
    expect(api.moveItem).toHaveBeenCalledTimes(3);
    expect(api.moveItem).toHaveBeenLastCalledWith(2, 1, 2, 5);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("re-enables Move All when the first request fails (nothing moved)", async () => {
    vi.mocked(api.moveItem).mockRejectedValueOnce(
      Object.assign(new Error("Item not found"), {
        status: 404,
        error: "Item not found",
      })
    );
    const onDone = vi.fn();
    render(() => <BulkMoveModal {...defaultProps} onDone={onDone} />);

    const btn = screen.getByRole("button", { name: "Move All" }) as HTMLButtonElement;
    fireEvent.click(btn);
    await flush();

    expect(api.moveItem).toHaveBeenCalledTimes(1);
    expect(flashStatus).toHaveBeenCalledWith("Item not found");
    expect(bumpItemsVersion).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(btn.disabled).toBe(false);
  });
});
