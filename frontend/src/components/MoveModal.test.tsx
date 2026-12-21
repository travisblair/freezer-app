import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import MoveModal from "./MoveModal";
import type { Item, Shelf, List } from "../types";

vi.mock("../api", () => ({
  api: {
    moveItem: vi.fn(),
  },
}));

vi.mock("../store", () => ({
  bumpItemsVersion: vi.fn(),
  flashStatus: vi.fn(),
}));

import { api } from "../api";
import { bumpItemsVersion, flashStatus } from "../store";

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

const mockShelves: Shelf[] = [
  { id: 1, name: "Shelf 1", listId: 1 },
  { id: 2, name: "Shelf 2", listId: 1 },
];
const mockLists: List[] = [{ id: 1, name: "Freezer" }];
const mockItem: Item = { id: 42, name: "Chicken Breast" };

function renderModal(overrides: Partial<Parameters<typeof MoveModal>[0]> = {}) {
  const onDone = vi.fn();
  const onCancel = vi.fn();
  render(() => (
    <MoveModal
      item={mockItem}
      shelfId={1}
      count={5}
      allShelves={() => mockShelves}
      lists={() => mockLists}
      onDone={onDone}
      onCancel={onCancel}
      {...overrides}
    />
  ));
  return { onDone, onCancel };
}

describe("MoveModal submit guard (H4)", () => {
  beforeEach(() => {
    vi.mocked(api.moveItem).mockReset();
    vi.mocked(bumpItemsVersion).mockClear();
    vi.mocked(flashStatus).mockClear();
  });

  it("two rapid Save clicks send exactly one move request", async () => {
    const req = deferred<{ moved: number }>();
    vi.mocked(api.moveItem).mockReturnValue(req.promise);
    const { onDone } = renderModal();

    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    fireEvent.click(save);
    await flush();

    expect(api.moveItem).toHaveBeenCalledTimes(1);
    expect(api.moveItem).toHaveBeenCalledWith(42, 1, 2, 5);
    // Busy state is visible and Save is disabled while the request runs.
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(save.getAttribute("aria-busy")).toBe("true");

    // Modal must not close optimistically before the request settles.
    expect(onDone).not.toHaveBeenCalled();

    req.resolve({ moved: 5 });
    await flush();
    expect(onDone).toHaveBeenCalledOnce();
    expect(bumpItemsVersion).toHaveBeenCalledOnce();
  });

  it("a failed submit re-enables Save for retry and reports the error", async () => {
    vi.mocked(api.moveItem).mockRejectedValueOnce(
      Object.assign(new Error("Not enough stock"), {
        status: 409,
        error: "Not enough stock",
      })
    );
    const { onDone } = renderModal();

    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    fireEvent.click(save);
    await flush();

    expect(api.moveItem).toHaveBeenCalledTimes(1);
    expect(flashStatus).toHaveBeenCalledWith("Not enough stock");
    expect(onDone).not.toHaveBeenCalled();
    expect(save.disabled).toBe(false);

    vi.mocked(api.moveItem).mockResolvedValueOnce({ moved: 5 });
    fireEvent.click(save);
    await flush();

    expect(api.moveItem).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("MoveModal validation (F10)", () => {
  beforeEach(() => {
    vi.mocked(api.moveItem).mockReset();
    vi.mocked(api.moveItem).mockResolvedValue({ moved: 1 });
    vi.mocked(bumpItemsVersion).mockClear();
    vi.mocked(flashStatus).mockClear();
  });

  it("clamps quantity to 1..count on input and submit", async () => {
    renderModal();
    const input = screen.getByRole("spinbutton") as HTMLInputElement;
    expect(input.max).toBe("5");

    fireEvent.input(input, { target: { value: "99" } });
    expect(input.value).toBe("5");
    fireEvent.input(input, { target: { value: "-3" } });
    expect(input.value).toBe("1");
    fireEvent.input(input, { target: { value: "0" } });
    expect(input.value).toBe("1");

    fireEvent.input(input, { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await flush();
    expect(api.moveItem).toHaveBeenCalledWith(42, 1, 2, 5);
  });

  it("disables Save with a reason when no other shelf exists", () => {
    renderModal({ allShelves: () => [mockShelves[0]] });
    expect(
      screen.getByRole("button", { name: "Save" }) as HTMLButtonElement
    ).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("No other shelf");
  });

  it("disables Save with a reason when the source shelf has zero stock", () => {
    renderModal({ count: 0 });
    expect(
      screen.getByRole("button", { name: "Save" }) as HTMLButtonElement
    ).toHaveProperty("disabled", true);
    expect(screen.getByRole("alert").textContent).toContain("No stock");
  });
});
