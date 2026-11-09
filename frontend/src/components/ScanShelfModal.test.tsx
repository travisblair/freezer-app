import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@solidjs/testing-library";
import ScanShelfModal from "./ScanShelfModal";
import type { Item, Shelf } from "../types";

const shelves: Shelf[] = [
  { id: 3, name: "Freezer Top", listId: 1 },
  { id: 5, name: "Door", listId: 1 },
];

const item: Item = {
  id: 1,
  name: "Eggs",
  shelves: [
    { id: 1, itemId: 1, shelfId: 5, count: 4 },
    { id: 2, itemId: 1, shelfId: 3, count: 2 },
  ],
};

interface Overrides {
  mode?: "increment" | "decrement";
  onConfirm?: (shelfId: number, qty: number) => void | Promise<void>;
}

function renderModal(overrides: Overrides = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(() => (
    <ScanShelfModal
      item={item}
      shelves={shelves}
      defaultShelfId={3}
      defaultQty={2}
      mode={overrides.mode ?? "increment"}
      onConfirm={overrides.onConfirm ?? onConfirm}
      onCancel={onCancel}
    />
  ));
  return { onConfirm, onCancel };
}

describe("ScanShelfModal", () => {
  it("titles the modal with the item name and lists per-shelf stock", () => {
    renderModal();
    expect(screen.getByText("Eggs")).toBeTruthy();
    expect(
      screen.getByText("Currently: Door (4) · Freezer Top (2)"),
    ).toBeTruthy();
  });

  it("defaults to the resolved shelf and quantity", () => {
    renderModal();
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("3");
    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("2");
  });

  it("confirms with the picked shelf and quantity in add mode", () => {
    const { onConfirm } = renderModal();
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "5" } });
    const qty = screen.getByRole("spinbutton") as HTMLInputElement;
    fireEvent.input(qty, { target: { value: "4" } });

    screen.getByRole("button", { name: "+ Add" }).click();

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(5, 4);
  });

  it("labels the confirm button for remove mode", () => {
    renderModal({ mode: "decrement" });
    expect(screen.getByRole("button", { name: "− Remove" })).toBeTruthy();
  });

  it("clamps quantity to 1..9999", () => {
    renderModal();
    const qty = screen.getByRole("spinbutton") as HTMLInputElement;
    fireEvent.input(qty, { target: { value: "0" } });
    expect(qty.value).toBe("1");
    fireEvent.input(qty, { target: { value: "10000" } });
    expect(qty.value).toBe("9999");
  });

  it("marks the confirm button aria-busy while the confirm is in flight", async () => {
    let resolveConfirm!: () => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    renderModal({ onConfirm });

    const btn = screen.getByRole("button", { name: "+ Add" });
    btn.click();
    await waitFor(() => expect(btn.getAttribute("aria-busy")).toBe("true"));

    resolveConfirm();
    await waitFor(() => expect(btn.getAttribute("aria-busy")).toBe("false"));
  });

  it("calls onCancel from the Cancel button", () => {
    const { onCancel } = renderModal();
    screen.getByRole("button", { name: "Cancel" }).click();
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
