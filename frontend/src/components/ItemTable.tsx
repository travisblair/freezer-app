import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { Item, Shelf } from "../types";
import {
  DragDropProvider, DragDropSensors, SortableProvider,
  createSortable, maybeTransformStyle,
} from "@thisbeyond/solid-dnd";
import type { DragEvent as DndDragEvent } from "@thisbeyond/solid-dnd";
import { totalCount, createPerKeyDebouncer } from "../helpers";
import { api } from "../api";
import {
  items, setItems, searchQuery, showOutOfStock, setShowOutOfStock,
  selectedIds, selectedSet, toggleSelect, selectAll, clearSelection,
  currentListId, setCurrentListId, setLists, flashStatus,
} from "../store";
import { useItemSearch } from "../hooks/useItemSearch";
import { useItemActions } from "../hooks/useItemActions";
import ConfirmModal from "./ConfirmModal";
import EditModal from "./EditModal";
import MoveModal from "./MoveModal";
import BulkMoveModal from "./BulkMoveModal";
import type { BulkMoveItemData } from "./BulkMoveModal";

type ShelfMap = Map<number, Map<number, number>>;

export default function ItemTable() {
  const { loading, shelves, lists, allShelves, handleSearchInput, clearSearch, loadItems, reorderShelf } = useItemSearch();
  const a = useItemActions();

  const [selShelf, setSelShelf] = createSignal<number | null>(null);
  const [collapsed, setCollapsed] = createSignal<Set<number>>(new Set());

  // Stale-filter guard: deleting the filtered shelf, or switching to a
  // list that has no shelf with that id, used to leave vs() empty and the
  // whole inventory blank with no hint. Reset the filter when its shelf
  // vanishes.
  createEffect(() => {
    const sel = selShelf();
    if (sel !== null && !shelves().some((s) => s.id === sel)) {
      setSelShelf(null);
    }
  });
  const [newName, setNewName] = createSignal("");
  const [renameId, setRenameId] = createSignal<number | null>(null);
  const [moveState, setMoveState] = createSignal<{ item: Item; shelfId: number; count: number } | null>(null);
  const [bulkMoveItems, setBulkMoveItems] = createSignal<BulkMoveItemData[] | null>(null);
  const [renameVal, setRenameVal] = createSignal("");

  // Per-row kebab state — a simple number tracking which rowKey is open
  const [openKebab, setOpenKebab] = createSignal(0);

  function toggleKebab(rowKey: number) {
    setOpenKebab(prev => prev === rowKey ? 0 : rowKey);
  }

  function smap(): ShelfMap {
    const m: ShelfMap = new Map();
    for (const item of items()) {
      const im = new Map<number, number>();
      if (item.shelves) for (const s of item.shelves) im.set(s.shelfId, s.count);
      m.set(item.id, im);
    }
    return m;
  }

  /** Compute bulk move data from selected items + current shelf filter */
  function getBulkMoveData(): BulkMoveItemData[] {
    const sids = new Set(selectedIds());
    const sm = smap();
    const result: BulkMoveItemData[] = [];
    const filterShelf = selShelf();
    for (const item of items()) {
      if (!sids.has(item.id)) continue;
      const im = sm.get(item.id);
      if (!im || im.size === 0) continue;
      let sourceShelfId: number;
      if (filterShelf !== null && im.has(filterShelf)) {
        sourceShelfId = filterShelf;
      } else {
        // Pick shelf with most stock
        let best = 0;
        let bestId = 0;
        for (const [sid, cnt] of im) {
          if (cnt > best) { best = cnt; bestId = sid; }
        }
        sourceShelfId = bestId || [...im.keys()][0];
      }
      const shelfName = shelves().find(s => s.id === sourceShelfId)?.name || `Shelf ${sourceShelfId}`;
      const count = im.get(sourceShelfId) ?? 0;
      result.push({ itemId: item.id, name: item.name, sourceShelfId, sourceShelfName: shelfName, count });
    }
    return result;
  }

  function toggle(id: number) {
    setCollapsed(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s; });
  }

  function getItems(shelfId: number | null, sm: ShelfMap): { item: Item; count: number }[] {
    const r: { item: Item; count: number }[] = [];
    for (const item of items()) {
      const im = sm.get(item.id);
      if (!im) continue;
      if (shelfId === null) {
        let t = 0; for (const c of im.values()) t += c;
        if (showOutOfStock() || t > 0) r.push({ item, count: t });
      } else {
        const c = im.get(shelfId);
        if (c !== undefined && (showOutOfStock() || c > 0)) r.push({ item, count: c });
      }
    }
    return r;
  }

  async function reload() { try { await loadItems(); } catch (_) { flashStatus("Failed to reload items"); } }
  async function createShelf(e: Event) {
    e.preventDefault(); const n = newName().trim();
    if (!n) return;
    try { await api.createShelf(n, currentListId()); setNewName(""); await reload(); } catch (_) { flashStatus("Failed to create shelf"); }
  }
  async function renameShelf(id: number) {
    const n = renameVal().trim();
    if (!n) return;
    try { await api.updateShelf(id, n); setRenameId(null); await reload(); } catch (_) { flashStatus("Failed to rename shelf"); }
  }
  async function delShelf(id: number) {
    if (id === 1) return;
    try { await api.deleteShelf(id); await reload(); } catch (_) { flashStatus("Failed to delete shelf"); }
  }

  const vs = () => selShelf() === null ? shelves() : shelves().filter(s => s.id === selShelf());

  // Sortables are created ONCE per shelf id, not per render: createSortable
  // registers onMount/onCleanup with the current owner (Solid's onMount is
  // an immediately-firing effect), so calling it inside the render map on
  // every re-render would pile new registrations onto ItemTable on each
  // count edit. The cache keeps one stable instance per shelf for the
  // component's lifetime; a shelf added later is lazily created on the
  // render where it first appears (its onMount fires immediately).
  const sortables = new Map<number, ReturnType<typeof createSortable>>();
  function sortableFor(id: number) {
    let s = sortables.get(id);
    if (!s) {
      s = createSortable(id);
      sortables.set(id, s);
    }
    return s;
  }

  // Shelf drag end: solid-dnd reports the dragged and dropped item ids.
  // The array order IS the display order, so map both ids back to indexes.
  function handleShelfDragEnd({ draggable, droppable }: DndDragEvent) {
    if (!droppable) return;
    const from = shelves().findIndex(s => s.id === draggable.id);
    const to = shelves().findIndex(s => s.id === droppable.id);
    if (from < 0 || to < 0) return;
    reorderShelf(from, to);
  }

  // Per-shelf debounce: rapid edits on DIFFERENT rows each fire; only
  // same-row edits coalesce. The old single shared timer silently dropped
  // every pending edit except the last one (counts reverting after reload).
  // `rowId` is the ItemShelf row id (data-shelf-id), not the shelf id.
  const countDebouncer = createPerKeyDebouncer((rowId: number, value: number) => {
    api.setShelfCount(rowId, value)
      .then(() => loadItems())
      .catch(() => {
        flashStatus("Failed to update count");
        // Reconcile the optimistic patch with the server — the row may no
        // longer exist (e.g. a 1→0 delete followed by a + inside the
        // debounce window), so a silent reload restores the truth.
        loadItems();
      });
  }, 400);
  onCleanup(() => countDebouncer.cancelAll());

  function updateCount(rowId: number, value: number) {
    // Optimistic patch: update the store immediately so the count cell and
    // totals never lag the input while the PATCH is debounced in flight.
    // A zero value is kept in place — the silent reload reconciles with
    // the server, which deletes zero-count rows.
    setItems(prev => prev.map(item =>
      item.shelves?.some(s => s.id === rowId)
        ? { ...item, shelves: item.shelves.map(s => s.id === rowId ? { ...s, count: value } : s) }
        : item
    ));
    countDebouncer.schedule(rowId, value);
  }

  return (
    <div>
      <div class="grid mb-1">
        <div>
          <div style="position:relative;display:inline-block;width:100%">
            <input type="search" placeholder="Search by name..." value={searchQuery()} onInput={handleSearchInput} class="no-mb" />
            <Show when={searchQuery()}>
              <button
                type="button"
                class="outline search-clear-btn"
                onClick={clearSearch}
                aria-label="Clear search"
              >
                ✕
              </button>
            </Show>
          </div>
        </div>
        <div class="table-controls">
          <label>
            <span>
              <input type="checkbox" checked={showOutOfStock()} onChange={e => { setShowOutOfStock((e.target as HTMLInputElement).checked); clearSelection(); }} />
            </span>
            <span>Show out of stock</span>
          </label>
          <select value={selShelf() === null ? "" : String(selShelf())} onChange={e => {
            const v = (e.target as HTMLSelectElement).value;
            setSelShelf(v === "" ? null : Number(v));
            clearSelection();
          }}>
            <option value="">All Shelves</option>
            {shelves().map((s: Shelf) => <option value={String(s.id)}>{s.name}</option>)}
          </select>
        </div>
      </div>

      <Show when={selectedIds().length > 0}>
        <div class="bulk-actions">
          <span>{selectedIds().length} selected</span>
          <button type="button" class="secondary" onClick={() => a.setConfirmDelete({ type: "bulk" })}>Delete Selected</button>
          <button type="button" class="secondary" onClick={() => setBulkMoveItems(getBulkMoveData())}>Move Selected</button>
          <button type="button" class="outline" onClick={clearSelection}>Clear</button>
        </div>
      </Show>

      <Show when={loading()}>
        <div class="center-text"><span aria-busy="true">Loading...</span></div>
      </Show>
      <Show when={!loading() && items().length === 0 && shelves().length > 0}>
        <p class="center-text">No items found.</p>
      </Show>

      <Show when={shelves().length > 0}>
        <DragDropProvider onDragEnd={handleShelfDragEnd}>
          <DragDropSensors>
            <SortableProvider ids={vs().map((s) => s.id)}>
              {vs().map((shelf: Shelf) => {
                const sortable = sortableFor(shelf.id);
                const si = getItems(shelf.id, smap());
                const isCollapsed = collapsed().has(shelf.id);
                const visible = si.filter(x => showOutOfStock() || x.count > 0);
                const hidden = isCollapsed;

                return (
                  <div class="shelf-section" ref={sortable.ref} style={maybeTransformStyle(sortable.transform)}>
                    <div class="shelf-header" onMouseDown={() => toggle(shelf.id)}>
                      <span class="shelf-toggle">{hidden ? "\u25b6" : "\u25bc"}</span>
                      <span class="shelf-name">
                        {renameId() === shelf.id ? (
                          <span>
                            <form onSubmit={e2 => { e2.preventDefault(); renameShelf(shelf.id); }} onClick={e2 => e2.stopPropagation()} style="display:inline">
                              <input type="text" value={renameVal()} onInput={e2 => setRenameVal((e2.target as HTMLInputElement).value)} onMouseDown={e2 => e2.stopPropagation()} style="width:100px;display:inline;margin:0" autofocus />
                            </form>
                            <button type="button" class="outline small-action" onMouseDown={e2 => e2.stopPropagation()} onClick={e2 => { e2.stopPropagation(); setRenameId(null); }} style="margin-left:4px">✕</button>
                          </span>
                        ) : shelf.name}
                      </span>
                      <span class="shelf-count">({visible.length} items)</span>
                      <div class="shelf-actions">
                        <button type="button" class="outline small-action" onMouseDown={e2 => { e2.stopPropagation(); setRenameId(shelf.id); setRenameVal(shelf.name); }}>✏️</button>
                        {shelf.id !== 1 && <button type="button" class="outline small-action" onMouseDown={e2 => { e2.stopPropagation(); delShelf(shelf.id); }}>🗑️</button>}
                        {/* Drag grip: reordering is only offered on the unfiltered
                            list. The header's onMouseDown toggles collapse, so the
                            grip stops mousedown propagation. */}
                        <Show when={selShelf() === null}>
                          <button
                            type="button"
                            class="outline small-action shelf-grip"
                            title="Drag to reorder"
                            aria-label={`Reorder ${shelf.name}`}
                            disabled={renameId() === shelf.id}
                            onMouseDown={e2 => e2.stopPropagation()}
                            {...sortable.dragActivators}
                          >⠿</button>
                        </Show>
                      </div>
                    </div>
                    <Show when={!hidden}>
                      <Show when={visible.length > 0}
                        fallback={<p class="center-text">No items available</p>}>
                      <table class="shelf-table">
                        <tbody>
                          <For each={si}>
                            {({ item, count }) => {
                            const oos = count === 0;
                            const rowKey = item.id * 10000 + shelf.id;
                            return (
                              <tr class={oos ? "deleted-row" : ""}>
                                <td class="cell-sm"><input type="checkbox" checked={selectedSet().has(item.id)} onChange={() => toggleSelect(item.id)} /></td>
                                <td>{item.name}{oos && <span class="deleted-tag">(out of stock)</span>}</td>
                                <td class="cell-sm count-cell">
                                  <div class="count-editor" data-shelf-id={(() => {
                                    const is = item.shelves?.find(s => s.shelfId === shelf.id);
                                    return is?.id ?? 0;
                                  })()}>
                                    <button type="button" class="count-btn count-minus" onClick={e => {
                                      const div = (e.target as HTMLElement).closest(".count-editor")!;
                                      const input = div.querySelector("input")!;
                                      const sid = Number(div.getAttribute("data-shelf-id"));
                                      const v = Math.max(0, (parseInt(input.value, 10) || 0) - 1);
                                      input.value = String(v);
                                      updateCount(sid, v);
                                    }}>{count === 1 ? "🗑" : "−"}</button>
                                    <input
                                      type="number"
                                      min="0" max="9999"
                                      value={count}
                                      class="count-input"
                                      onChange={e => {
                                        const input = e.target as HTMLInputElement;
                                        const div = input.closest(".count-editor")!;
                                        const sid = Number(div.getAttribute("data-shelf-id"));
                                        const v = Math.max(0, Math.min(9999, parseInt(input.value, 10) || 0));
                                        input.value = String(v);
                                        updateCount(sid, v);
                                      }}
                                    />
                                    <button type="button" class="count-btn count-plus" onClick={e => {
                                      const div = (e.target as HTMLElement).closest(".count-editor")!;
                                      const input = div.querySelector("input")!;
                                      const sid = Number(div.getAttribute("data-shelf-id"));
                                      const v = Math.min(9999, (parseInt(input.value, 10) || 0) + 1);
                                      input.value = String(v);
                                      updateCount(sid, v);
                                    }}>+</button>
                                  </div>
                                </td>
                                <td class="cell-sm" style="position:relative">
                                  <button type="button" class="outline kebab-btn" onClick={e2 => { e2.stopPropagation(); toggleKebab(rowKey); }}>⋮</button>
                                  <Show when={openKebab() === rowKey}>
                                    <div class="kebab-menu">
                                      <div class="kebab-item" onMouseDown={() => { setTimeout(() => { setOpenKebab(0); a.setEditingItem(item); }, 0); }}>Edit</div>
                                      <div class="kebab-item" onMouseDown={() => { setTimeout(() => { setOpenKebab(0); setMoveState({ item, shelfId: shelf.id, count }); }, 0); }}>Move</div>
                                      <Show when={!oos}><div class="kebab-item danger" onMouseDown={() => { setTimeout(() => { setOpenKebab(0); a.handleHardDelete(item); }, 0); }}>Delete</div></Show>
                                      <Show when={oos}><div class="kebab-item" onMouseDown={() => { setTimeout(() => { setOpenKebab(0); a.handleRestore(item); }, 0); }}>Restore</div></Show>
                                    </div>
                                  </Show>
                                </td>
                              </tr>
                            );
                          }}</For>
                        </tbody>
                      </table>
                      </Show>
                    </Show>
                  </div>
                );
              })}
            </SortableProvider>
          </DragDropSensors>
        </DragDropProvider>
      </Show>

      <form onSubmit={createShelf} class="create-shelf-form">
        <input type="text" placeholder="New shelf name..." value={newName()} onInput={e => setNewName((e.target as HTMLInputElement).value)} maxlength="100" />
        <button type="submit" class="outline" disabled={!newName().trim()}>+ Add Shelf</button>
      </form>

      <Show when={a.confirmDelete()}>
        <ConfirmModal
          variant={a.confirmDelete()!.type === "hard" ? "danger" : undefined}
          message={
            a.confirmDelete()!.type === "hard" ? `Permanently delete "${a.confirmDelete()!.name}"?`
            : a.confirmDelete()!.type === "single" ? `Delete "${a.confirmDelete()!.name}"?`
            : `Delete ${selectedIds().length} selected items?`
          }
          onConfirm={a.confirmDeleteAction}
          onCancel={() => a.setConfirmDelete(null)}
        />
      </Show>
      <Show when={a.editingItem()}>
        <EditModal item={a.editingItem()!} onSaved={() => a.setEditingItem(null)} onCancel={() => a.setEditingItem(null)} />
      </Show>

      <Show when={moveState()}>
        <MoveModal
          item={moveState()!.item}
          shelfId={moveState()!.shelfId}
          count={moveState()!.count}
          allShelves={allShelves}
          lists={lists}
          onDone={() => {
            setMoveState(null);
            clearSelection();
            loadItems();
          }}
          onCancel={() => setMoveState(null)}
        />
      </Show>

      <Show when={bulkMoveItems()}>
        <BulkMoveModal
          items={bulkMoveItems()!}
          allShelves={allShelves()}
          lists={lists()}
          onDone={() => {
            setBulkMoveItems(null);
            clearSelection();
            loadItems();
          }}
          onCancel={() => setBulkMoveItems(null)}
        />
      </Show>
    </div>
  );
}
