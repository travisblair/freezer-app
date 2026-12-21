import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { Item, Shelf } from "../types";
import {
  DragDropProvider, DragDropSensors, SortableProvider,
  createSortable, maybeTransformStyle,
} from "@thisbeyond/solid-dnd";
import type { DragEvent as DndDragEvent } from "@thisbeyond/solid-dnd";
import { createPerKeyDebouncer } from "../helpers";
import { api } from "../api";
import {
  items, setItems, searchQuery, showOutOfStock, setShowOutOfStock,
  selectedIds, selectedSet, toggleSelect, clearSelection,
  currentListId, flashStatus,
} from "../store";
import { useItemSearch } from "../hooks/useItemSearch";
import { useItemActions } from "../hooks/useItemActions";
import ConfirmModal from "./ConfirmModal";
import EditModal from "./EditModal";
import MoveModal from "./MoveModal";
import BulkMoveModal from "./BulkMoveModal";
import type { BulkMoveItemData } from "./BulkMoveModal";

type ShelfMap = Map<number, Map<number, number>>;

type ShelfRow = { item: Item; count: number };

/** itemId -> (shelfId -> count), built from the store on each call. */
function smap(fallbackShelfId: number): ShelfMap {
  const m: ShelfMap = new Map();
  for (const item of items()) {
    const im = new Map<number, number>();
    if (item.shelves) for (const s of item.shelves) im.set(s.shelfId, s.count);
    // Real out-of-stock items have zero ItemShelf rows (the backend deletes
    // count-0 rows), so they arrive with an empty shelves array. When the
    // user opted into out-of-stock items, place them on their remembered
    // shelf (or the list's first shelf) at count 0 so the shelf section
    // still renders them — muted, with Restore reachable. They stay hidden
    // when the toggle is off.
    if (im.size === 0 && showOutOfStock()) {
      im.set(item.lastShelfId || fallbackShelfId, 0);
    }
    m.set(item.id, im);
  }
  return m;
}

/** Rows for one shelf, honoring the out-of-stock toggle. */
function getItems(shelfId: number | null, sm: ShelfMap): ShelfRow[] {
  const r: ShelfRow[] = [];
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

/** Whether an out-of-stock row has a Restore path: a shelf row to bump or a
 *  barcode to scan back in. Without either, the kebab entry is hidden. */
function canRestore(item: Item): boolean {
  return (item.shelves?.length ?? 0) > 0 || (item.barcodes?.length ?? 0) > 0;
}

interface ShelfSectionProps {
  shelf: Shelf;
  rows: ShelfRow[];
  visible: ShelfRow[];
  collapsed: boolean;
  reorderEnabled: boolean;
  renaming: boolean;
  renameValue: string;
  openKebab: number;
  onToggle: () => void;
  onRenameValue: (v: string) => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onSubmitRename: () => void;
  onDeleteShelf: () => void;
  onToggleKebab: (key: number) => void;
  onEdit: (item: Item) => void;
  onMove: (item: Item, shelfId: number, count: number) => void;
  onHardDelete: (item: Item) => void;
  onRestore: (item: Item) => void;
  onUpdateCount: (rowId: number, value: number) => void;
}

/**
 * One shelf accordion. This MUST be its own component: createSortable
 * registers onMount/onCleanup with the current owner, and a component
 * boundary is the only scope that lives exactly as long as the element.
 * Calling createSortable from a render map (or an inline component
 * redefined per parent render) bound those hooks to an ephemeral scope —
 * the lib removed every draggable right after registering it, and drags
 * never reordered (caught by the e2e drag spec).
 */
function ShelfSection(props: ShelfSectionProps) {
  // eslint-disable-next-line solid/reactivity -- shelf id is invariant for the life of this row, and createSortable needs a plain value, not an accessor
  const sortable = createSortable(props.shelf.id);
  const hidden = () => props.collapsed;

  return (
    <div class="shelf-section" ref={sortable.ref} style={maybeTransformStyle(sortable.transform)}>
      <div class="shelf-header" onMouseDown={() => props.onToggle()}>
        <span class="shelf-toggle">{hidden() ? "\u25b6" : "\u25bc"}</span>
        <span class="shelf-name">
          {props.renaming ? (
            <span>
              <form onSubmit={e2 => { e2.preventDefault(); props.onSubmitRename(); }} onClick={e2 => e2.stopPropagation()} style={{"display":"inline"}}>
                <input type="text" value={props.renameValue} onInput={e2 => props.onRenameValue((e2.target as HTMLInputElement).value)} onMouseDown={e2 => e2.stopPropagation()} style={{"width":"100px","display":"inline","margin":"0"}} autofocus />
              </form>
              <button type="button" class="outline small-action" onMouseDown={e2 => e2.stopPropagation()} onClick={e2 => { e2.stopPropagation(); props.onCancelRename(); }} style={{"margin-left":"4px"}}>✕</button>
            </span>
          ) : props.shelf.name}
        </span>
        <span class="shelf-count">({props.visible.length} items)</span>
        <div class="shelf-actions">
          <button type="button" class="outline small-action" onMouseDown={e2 => { e2.stopPropagation(); props.onStartRename(); }}>✏️</button>
          {props.shelf.id !== 1 && <button type="button" class="outline small-action" onMouseDown={e2 => { e2.stopPropagation(); props.onDeleteShelf(); }}>🗑️</button>}
          {/* Drag grip: reordering is only offered on the unfiltered
              list. The header's onMouseDown toggles collapse, so the
              grip stops mousedown propagation. */}
          <Show when={props.reorderEnabled}>
            <button
              type="button"
              class="outline small-action shelf-grip"
              title="Drag to reorder"
              aria-label={`Reorder ${props.shelf.name}`}
              disabled={props.renaming}
              onMouseDown={e2 => e2.stopPropagation()}
              {...sortable.dragActivators}
            >⠿</button>
          </Show>
        </div>
      </div>
      <Show when={!hidden()}>
        <Show when={props.visible.length > 0}
          fallback={<p class="center-text">No items available</p>}>
        <table class="shelf-table">
          <tbody>
            <For each={props.rows}>
              {({ item, count }) => {
              const oos = count === 0;
              const rowKey = item.id * 10000 + props.shelf.id;
              // A rowless out-of-stock placement has no ItemShelf row to
              // PATCH: its count editor is disabled (Restore is the path).
              const countRowId = item.shelves?.find(s => s.shelfId === props.shelf.id)?.id ?? 0;
              return (
                <tr class={oos ? "deleted-row" : ""}>
                  <td class="cell-sm"><input type="checkbox" checked={selectedSet().has(item.id)} onChange={() => toggleSelect(item.id)} /></td>
                  <td>{item.name}{oos && <span class="deleted-tag">(out of stock)</span>}</td>
                  <td class="cell-sm count-cell">
                    <div class="count-editor" data-shelf-id={countRowId}>
                      <button type="button" class="count-btn count-minus" disabled={countRowId === 0} onClick={e => {
                        const div = (e.target as HTMLElement).closest(".count-editor")!;
                        const input = div.querySelector("input")!;
                        const sid = Number(div.getAttribute("data-shelf-id"));
                        const v = Math.max(0, (parseInt(input.value, 10) || 0) - 1);
                        input.value = String(v);
                        props.onUpdateCount(sid, v);
                      }}>{count === 1 ? "🗑" : "−"}</button>
                      <input
                        type="number"
                        min="0" max="9999"
                        value={count}
                        class="count-input"
                        disabled={countRowId === 0}
                        onChange={e => {
                          const input = e.target as HTMLInputElement;
                          const div = input.closest(".count-editor")!;
                          const sid = Number(div.getAttribute("data-shelf-id"));
                          const v = Math.max(0, Math.min(9999, parseInt(input.value, 10) || 0));
                          input.value = String(v);
                          props.onUpdateCount(sid, v);
                        }}
                      />
                      <button type="button" class="count-btn count-plus" disabled={countRowId === 0} onClick={e => {
                        const div = (e.target as HTMLElement).closest(".count-editor")!;
                        const input = div.querySelector("input")!;
                        const sid = Number(div.getAttribute("data-shelf-id"));
                        const v = Math.min(9999, (parseInt(input.value, 10) || 0) + 1);
                        input.value = String(v);
                        props.onUpdateCount(sid, v);
                      }}>+</button>
                    </div>
                  </td>
                  <td class="cell-sm" style={{"position":"relative"}}>
                    <button type="button" class="outline kebab-btn" onClick={e2 => { e2.stopPropagation(); props.onToggleKebab(rowKey); }}>⋮</button>
                    <Show when={props.openKebab === rowKey}>
                      <div class="kebab-menu">
                        {/* eslint-disable-next-line no-restricted-globals -- defer past mousedown so the menu closes before the click fires */}
                        <div class="kebab-item" onMouseDown={() => { setTimeout(() => props.onEdit(item), 0); }}>Edit</div>
                        {/* eslint-disable-next-line no-restricted-globals -- defer past mousedown so the menu closes before the click fires */}
                        <div class="kebab-item" onMouseDown={() => { setTimeout(() => props.onMove(item, props.shelf.id, count), 0); }}>Move</div>
                        {/* eslint-disable-next-line no-restricted-globals -- defer past mousedown so the menu closes before the click fires */}
                        <Show when={!oos}><div class="kebab-item danger" onMouseDown={() => { setTimeout(() => props.onHardDelete(item), 0); }}>Delete</div></Show>
                        {/* Restore only renders when a restore path exists;
                            rowless/barcode-less out-of-stock items would
                            otherwise show an entry that does nothing. */}
                        {/* eslint-disable-next-line no-restricted-globals -- defer past mousedown so the menu closes before the click fires */}
                        <Show when={oos && canRestore(item)}><div class="kebab-item" onMouseDown={() => { setTimeout(() => props.onRestore(item), 0); }}>Restore</div></Show>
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
}

export default function ItemTable() {
  const { loading, shelves, lists, allShelves, handleSearchInput, clearSearch, loadItems, invalidateLoads, reorderShelf } = useItemSearch();
  const a = useItemActions();

  const [selShelf, setSelShelf] = createSignal<number | null>(null);
  const [collapsed, setCollapsed] = createSignal<Set<number>>(new Set());

  // Stale-filter guard: deleting the filtered shelf, or switching to a
  // list that has no shelf with that id, used to leave vs() empty and the
  // whole inventory blank with no hint. Reset the filter when its shelf
  // vanishes.
  // eslint-disable-next-line freezer-local/no-createeffect-in-components -- parent decision: keep this stale-filter reset here; it only nulls selShelf when the selected shelf vanishes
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
  // Table-level kebab (CSV export). Separate from the per-row menu so a
  // global action is not duplicated on every item row.
  const [tableKebabOpen, setTableKebabOpen] = createSignal(false);

  function toggleKebab(rowKey: number) {
    setOpenKebab(prev => prev === rowKey ? 0 : rowKey);
  }

  /** Compute bulk move data from selected items + current shelf filter */
  function getBulkMoveData(): BulkMoveItemData[] {
    const sids = new Set(selectedIds());
    const sm = smap(shelves()[0]?.id ?? 1);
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
    setCollapsed(prev => { const s = new Set(prev); if (s.has(id)) s.delete(id); else s.add(id); return s; });
  }

  async function reload() { try { await loadItems(); } catch { flashStatus("Failed to reload items"); } }
  async function createShelf(e: Event) {
    e.preventDefault(); const n = newName().trim();
    if (!n) return;
    try { await api.createShelf(n, currentListId()); setNewName(""); await reload(); } catch { flashStatus("Failed to create shelf"); }
  }
  async function renameShelf(id: number) {
    const n = renameVal().trim();
    if (!n) return;
    try { await api.updateShelf(id, n); setRenameId(null); await reload(); } catch { flashStatus("Failed to rename shelf"); }
  }
  async function delShelf(id: number) {
    if (id === 1) return;
    try { await api.deleteShelf(id); await reload(); } catch { flashStatus("Failed to delete shelf"); }
  }

  const vs = () => selShelf() === null ? shelves() : shelves().filter(s => s.id === selShelf());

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
  //
  // Each dispatched PATCH owns an AbortController keyed by row. A newer tap
  // on the same row aborts the superseded PATCH's RESPONSE (see updateCount):
  // the old reply must not trigger a reconcile reload that lands a stale
  // count over the newer optimistic one. Aborting does NOT un-send the
  // request — if the superseded PATCH already reached the server, the server
  // applies it; last write still wins, so the surviving tap's value is the
  // one that persists.
  const countControllers = new Map<number, AbortController>();

  // Pending debounced or in-flight count writes, keyed by rowId, each with
  // the token of its latest scheduled edit. A reconcile GET waits until
  // this map is empty: a PATCH for row A resolving used to launch
  // loadItems() while row B's debounced PATCH was still unsent, so the GET
  // read B's old server count and overwrote B's newer optimistic value
  // (cross-row clobber). Waiting for every pending write to settle makes
  // the reconcile read observe all of them.
  const pendingWrites = new Map<number, number>();
  let writeToken = 0;
  let reconcileQueued = false;

  function maybeReconcile() {
    if (reconcileQueued && pendingWrites.size === 0) {
      reconcileQueued = false;
      loadItems();
    }
  }

  function requestReconcile() {
    reconcileQueued = true;
    maybeReconcile();
  }

  const countDebouncer = createPerKeyDebouncer((rowId: number, value: number) => {
    const token = pendingWrites.get(rowId);
    const ctrl = new AbortController();
    countControllers.set(rowId, ctrl);
    api.setShelfCount(rowId, value, ctrl.signal)
      .then(() => {
        if (token !== undefined && pendingWrites.get(rowId) === token) {
          pendingWrites.delete(rowId);
        }
        requestReconcile();
      })
      .catch((err) => {
        // A superseded tap aborted this PATCH: stay silent — no error flash
        // and no reload. The abort may surface either as a real AbortError
        // or as an api-layer rejection, so the controller signal is the
        // source of truth (request() also preserves the AbortError now).
        if (ctrl.signal.aborted || (err as Error).name === "AbortError") return;
        if (token !== undefined && pendingWrites.get(rowId) === token) {
          pendingWrites.delete(rowId);
        }
        flashStatus("Failed to update count");
        // Reconcile the optimistic patch with the server — the row may no
        // longer exist (e.g. a 1→0 delete followed by a + inside the
        // debounce window), so a silent reload restores the truth.
        requestReconcile();
      });
  }, 400);
  onCleanup(() => {
    countDebouncer.cancelAll();
    for (const ctrl of countControllers.values()) ctrl.abort();
    countControllers.clear();
    pendingWrites.clear();
  });

  function updateCount(rowId: number, value: number) {
    // Rowless out-of-stock placements have no ItemShelf row (rowId 0) to
    // PATCH; Restore is their only write path.
    if (rowId === 0) return;
    // Supersede anything already in flight for this row BEFORE applying the
    // new optimistic value: abort the old PATCH's response so its reload
    // cannot overwrite this tap, and invalidate in-flight loads so a reload
    // that started earlier cannot land a stale count (the bounce).
    countControllers.get(rowId)?.abort();
    invalidateLoads();
    pendingWrites.set(rowId, ++writeToken);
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
          <div style={{"position":"relative","display":"inline-block","width":"100%"}}>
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
            <For each={shelves()}>{(s: Shelf) => <option value={String(s.id)}>{s.name}</option>}</For>
          </select>
          <div class="table-kebab" style={{"position":"relative"}}>
            <button type="button" class="outline kebab-btn" aria-label="Table actions" onClick={() => setTableKebabOpen(prev => !prev)}>⋮</button>
            <Show when={tableKebabOpen()}>
              <div class="kebab-menu">
                {/* eslint-disable-next-line no-restricted-globals -- defer past mousedown so the menu closes before the click fires */}
                <div class="kebab-item" onMouseDown={() => { setTimeout(() => { setTableKebabOpen(false); void a.handleExport(); }, 0); }}>Export CSV</div>
              </div>
            </Show>
          </div>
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
              {/* Deliberately .map(), not <For>: For skips child re-runs on items
                  updates in jsdom, and solid-dnd's lifecycle ownership needs a
                  stable component identity per shelf (regression fixed in ee8cc65). */}
              {/* eslint-disable-next-line solid/prefer-for -- see comment above; <For> here regressed solid-dnd shelf-drag lifecycle (ee8cc65) */}
              {vs().map((shelf: Shelf) => {
                const sm = smap(shelves()[0]?.id ?? 1);
                const si = getItems(shelf.id, sm);
                const visible = si.filter(x => showOutOfStock() || x.count > 0);
                return (
                  <ShelfSection
                    shelf={shelf}
                    rows={si}
                    visible={visible}
                    collapsed={collapsed().has(shelf.id)}
                    reorderEnabled={selShelf() === null}
                    renaming={renameId() === shelf.id}
                    renameValue={renameVal()}
                    openKebab={openKebab()}
                    onToggle={() => toggle(shelf.id)}
                    onRenameValue={setRenameVal}
                    onStartRename={() => { setRenameId(shelf.id); setRenameVal(shelf.name); }}
                    onCancelRename={() => setRenameId(null)}
                    onSubmitRename={() => renameShelf(shelf.id)}
                    onDeleteShelf={() => delShelf(shelf.id)}
                    onToggleKebab={toggleKebab}
                    onEdit={(item) => { setOpenKebab(0); a.setEditingItem(item); }}
                    onMove={(item, shelfId, count) => { setOpenKebab(0); setMoveState({ item, shelfId, count }); }}
                    onHardDelete={(item) => { setOpenKebab(0); a.handleHardDelete(item); }}
                    onRestore={(item) => { setOpenKebab(0); a.handleRestore(item); }}
                    onUpdateCount={updateCount}
                  />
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
