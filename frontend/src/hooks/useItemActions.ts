import { createSignal } from "solid-js";
import { api } from "../api";
import { selectedIds, setSelectedIds, clearSelection, bumpItemsVersion, flashStatus } from "../store";
import type { Item, DeleteAction } from "../types";

export interface ItemActionsControls {
  confirmDelete: () => DeleteAction | null;
  setConfirmDelete: (action: DeleteAction | null) => void;
  editingItem: () => Item | null;
  setEditingItem: (item: Item | null) => void;
  handleHardDelete: (item: Item) => void;
  confirmDeleteAction: () => Promise<void>;
  handleRestore: (item: Item) => Promise<void>;
  handleExport: () => Promise<void>;
}

/**
 * Item mutation actions: single/bulk delete, restore, export.
 * Uses itemsVersion signal to trigger reload instead of a callback.
 */
export function useItemActions(): ItemActionsControls {
  const [confirmDelete, setConfirmDelete] = createSignal<DeleteAction | null>(null);
  const [editingItem, setEditingItem] = createSignal<Item | null>(null);

  function handleHardDelete(item: Item) {
    setConfirmDelete({ type: "hard", id: item.id, name: item.name });
  }

  async function confirmDeleteAction() {
    const cd = confirmDelete();
    if (!cd) return;
    setConfirmDelete(null);

    try {
      if (cd.type === "single" && cd.id != null) {
        await api.bulkDelete([cd.id]);
      } else if (cd.type === "bulk") {
        await api.bulkDelete(selectedIds());
        clearSelection();
      } else if (cd.type === "hard" && cd.id != null) {
        await api.hardDelete(cd.id);
        // A single-row hard delete must not wipe an unrelated multi-row
        // selection — drop only the deleted id.
        setSelectedIds(selectedIds().filter((selId) => selId !== cd.id));
      }
      bumpItemsVersion();
    } catch (err) {
      if (import.meta.env.DEV) console.error("Delete failed", err);
      // Production must see the failure: the modal already closed and the
      // row is still there, so silence looked like a successful delete.
      flashStatus("Failed to delete");
    }
  }

  async function handleRestore(item: Item) {
    try {
      if (item.shelves && item.shelves.length > 0) {
        // Restore the first shelf's count to 1
        await api.setShelfCount(item.shelves[0].id, 1);
      } else if (item.barcodes && item.barcodes.length > 0) {
        // Fallback: scan to restore — land on the item's remembered shelf
        // (where it lived before going out of stock), or shelf 1.
        await api.scan(item.barcodes[0].barcode, "increment", 1, item.lastShelfId ?? 1);
      } else {
        // Nothing to bump and no barcode to scan: return honestly instead
        // of bumping the version for a no-op reload.
        flashStatus("Cannot restore item");
        return;
      }
      bumpItemsVersion();
    } catch (err) {
      if (import.meta.env.DEV) console.error("Restore failed", err);
      flashStatus("Failed to restore");
    }
  }

  async function handleExport() {
    try {
      const blob = await api.exportCsv();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "freezer-inventory.csv";
      // Attach before clicking and delay the revoke: Safari only reads the
      // blob URL asynchronously, so an un-attached anchor + immediate
      // revoke could produce an empty or failed download.
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) {
      if (import.meta.env.DEV) console.error("Export failed", err);
      flashStatus("Failed to export CSV");
    }
  }

  return {
    confirmDelete,
    setConfirmDelete,
    editingItem,
    setEditingItem,
    handleHardDelete,
    confirmDeleteAction,
    handleRestore,
    handleExport,
  };
}