import { describe, it, expect, vi } from "vitest";
import { render } from "@solidjs/testing-library";
import { useItemActions } from "./useItemActions";
import type { ItemActionsControls } from "./useItemActions";
import { selectAll, selectedIds } from "../store";
import { api } from "../api";
import type { Item } from "../types";

vi.mock("../api", () => ({
  api: {
    bulkDelete: vi.fn().mockResolvedValue(undefined),
    hardDelete: vi.fn().mockResolvedValue(undefined),
    setShelfCount: vi.fn().mockResolvedValue(undefined),
    scan: vi.fn().mockResolvedValue(undefined),
    exportCsv: vi.fn().mockResolvedValue(new Blob()),
  },
}));

function TestHarness(props: { onHook: (c: ItemActionsControls) => void }) {
  const controls = useItemActions();
  // eslint-disable-next-line solid/reactivity -- test harness hands the hook controls back once; there is no reactive read to track
  props.onHook(controls);
  return <div data-testid="ia" />;
}

describe("useItemActions", () => {
  it("hard-deleting one row keeps the rest of the selection", async () => {
    // The old code called clearSelection() on any single-row hard delete,
    // wiping an unrelated multi-row selection.
    let hook: ItemActionsControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    selectAll([5, 7]);
    hook!.setConfirmDelete({ type: "hard", id: 7, name: "Gone" });
    await hook!.confirmDeleteAction();

    expect(selectedIds()).toEqual([5]);
  });
});

describe("useItemActions restore", () => {
  it("scans an out-of-stock item back to its remembered shelf", async () => {
    let hook: ItemActionsControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const item: Item = {
      id: 9,
      name: "Bacon",
      barcodes: [{ barcode: "BACON-1" }],
      shelves: [],
      lastShelfId: 2,
    };
    await hook!.handleRestore(item);

    expect(api.scan).toHaveBeenCalledWith("BACON-1", "increment", 1, 2);
  });

  it("scans to shelf 1 when the item has no remembered shelf", async () => {
    let hook: ItemActionsControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const item: Item = {
      id: 10,
      name: "Bread",
      barcodes: [{ barcode: "BREAD-1" }],
      shelves: [],
    };
    await hook!.handleRestore(item);

    expect(api.scan).toHaveBeenCalledWith("BREAD-1", "increment", 1, 1);
  });
});
