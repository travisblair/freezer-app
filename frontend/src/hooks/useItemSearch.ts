import { createEffect, createSignal, onCleanup } from "solid-js";
import { api } from "../api";
import type { Shelf, List } from "../types";
import {
  setItems,
  searchQuery, setSearchQuery,
  showOutOfStock,
  itemsVersion,
  currentListId,
  setLists,
  flashStatus,
} from "../store";
import { SEARCH_DEBOUNCE_MS } from "../constants";

export interface ItemSearchControls {
  loading: () => boolean;
  shelves: () => Shelf[];
  lists: () => List[];
  allShelves: () => Shelf[];
  handleSearchInput: (e: InputEvent) => void;
  clearSearch: () => void;
  loadItems: (opts?: { silent?: boolean }) => Promise<void>;
  /** Discard every in-flight load: their responses are dropped on arrival. */
  invalidateLoads: () => void;
  reorderShelf: (fromIndex: number, toIndex: number) => void;
}

export function useItemSearch(): ItemSearchControls {
  const [loading, setLoading] = createSignal(false);
  const [debouncedSearch, setDebouncedSearch] = createSignal("");
  const [shelves, setShelves] = createSignal<Shelf[]>([]);
  const [lists, setListsLocal] = createSignal<List[]>([]);
  const [allShelves, setAllShelves] = createSignal<Shelf[]>([]);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  // Monotonic request id for the stale-response guard: overlapping loads
  // (fast search keystrokes, itemsVersion bumps) used to let the LAST
  // response to ARRIVE win — a slow older request could clobber newer
  // results and flip loading off while a newer request was still in
  // flight. Every subordinate fetch (shelves/lists/allShelves) is guarded
  // by the same id so a superseded load cannot overwrite the current
  // list's shelves or lists either.
  let loadSeq = 0;
  // Seq of the non-silent load that currently owns the "Loading..."
  // spinner, or null. Tracks ownership so a stale non-silent load releases
  // the spinner it started (F21) without clearing a newer load's spinner.
  let spinnerOwner: number | null = null;

  function handleSearchInput(e: InputEvent) {
    const target = e.target as HTMLInputElement;
    setSearchQuery(target.value);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      setDebouncedSearch(searchQuery());
    }, SEARCH_DEBOUNCE_MS);
  }

  async function loadShelves(seq = loadSeq) {
    try {
      const data = await api.getShelves(currentListId());
      if (seq !== loadSeq) return; // superseded load — drop its shelves
      setShelves(data);
    } catch (err) {
      if (seq !== loadSeq) return;
      if (import.meta.env.DEV) console.error("Failed to load shelves", err);
      // Production users need to know the shelf list failed rather than
      // seeing stale/empty sections with no explanation.
      flashStatus("Failed to load shelves");
    }
  }

  // Drag-and-drop shelf ordering. The local signal is the display order
  // (GET /api/shelves returns position ASC), so move the shelf there
  // first for instant feedback, then persist the new id order. A failed
  // POST keeps no extra rollback bookkeeping: reload from the server,
  // which is the source of truth for the order.
  function reorderShelf(fromIndex: number, toIndex: number) {
    const list = shelves();
    if (
      fromIndex === toIndex ||
      fromIndex < 0 || toIndex < 0 ||
      fromIndex >= list.length || toIndex >= list.length
    ) return;
    const next = [...list];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    setShelves(next);
    api.reorderShelves(currentListId(), next.map((s) => s.id)).catch((err) => {
      if (import.meta.env.DEV) console.error("Failed to reorder shelves", err);
      flashStatus("Failed to reorder shelves");
      loadShelves();
    });
  }

  async function loadAllShelves(seq = loadSeq) {
    try {
      const data = await api.allShelves();
      if (seq !== loadSeq) return; // superseded load — drop its shelves
      setAllShelves(data);
    } catch (err) {
      if (seq !== loadSeq) return;
      if (import.meta.env.DEV) console.error("Failed to load all shelves", err);
      flashStatus("Failed to load all shelves");
    }
  }

  async function loadLists(seq = loadSeq) {
    try {
      const data = await api.getLists();
      if (seq !== loadSeq) return; // superseded load — drop its lists
      setListsLocal(data);
      setLists(data);
    } catch (err) {
      if (seq !== loadSeq) return;
      if (import.meta.env.DEV) console.error("Failed to load lists", err);
      flashStatus("Failed to load lists");
    }
  }

  function clearSearch() {
    setSearchQuery("");
    setDebouncedSearch("");
    if (debounceTimer) clearTimeout(debounceTimer);
  }

  // Reloads are silent by default: only the very first paint shows the
  // "Loading..." spinner. Background refreshes (count edits, search,
  // mutations) must not unmount/reflow the table — that was the count-edit
  // jump. Pass { silent: false } to opt back into the loading flag.
  async function loadItems(opts?: { silent?: boolean }) {
    const seq = ++loadSeq;
    const silent = opts?.silent !== false;
    if (!silent) {
      spinnerOwner = seq;
      setLoading(true);
    }
    try {
      const [itemData] = await Promise.all([
        api.getItems(showOutOfStock(), debouncedSearch()),
        Promise.all([loadShelves(seq), loadLists(seq), loadAllShelves(seq)]),
      ]);
      if (seq !== loadSeq) {
        releaseStaleSpinner(seq);
        return; // superseded by a newer request
      }
      setItems(itemData);
    } catch (err) {
      if (seq !== loadSeq) {
        releaseStaleSpinner(seq);
        return;
      }
      // A 500 here used to leave a stale/empty table with zero feedback
      // (the offline banner only catches network rejections). Surface it.
      if (import.meta.env.DEV) console.error("Failed to load items", err);
      flashStatus("Failed to load items");
    }
    if (seq === loadSeq) {
      // A silent load that superseded a still-pending spinner-owning load
      // clears that spinner when it settles — the stale owner returns on
      // its own stale path and may never reach here.
      if (spinnerOwner === seq || (silent && spinnerOwner !== null)) {
        spinnerOwner = null;
        setLoading(false);
      }
    }
  }

  function releaseStaleSpinner(seq: number) {
    // A superseded non-silent load owns the spinner until its response
    // arrives. Without clearing it here, invalidateLoads() (count tap)
    // during the mount load left loading() stuck true until another
    // load happened to settle (F21). Only the owner clears it — a newer
    // non-silent load may already own the spinner.
    if (spinnerOwner === seq) {
      spinnerOwner = null;
      setLoading(false);
    }
  }

  function invalidateLoads() {
    // Bumping the sequence is enough: the guard in loadItems drops every
    // response whose seq is no longer current, so a reload started by a
    // superseded PATCH can never overwrite a newer optimistic count (or a
    // newer server read) with stale data. No fetch abort is needed for reads.
    loadSeq++;
  }

  // Reload whenever filters change or itemsVersion is bumped. Only the
  // first run owns the loading spinner; later runs are silent refreshes.
  let firstLoad = true;
  createEffect(() => {
    showOutOfStock();
    debouncedSearch();
    itemsVersion();
    currentListId();
    if (firstLoad) {
      firstLoad = false;
      loadItems({ silent: false });
    } else {
      loadItems();
    }
  });

  onCleanup(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
  });

  return { loading, shelves, lists, allShelves, handleSearchInput, clearSearch, loadItems, invalidateLoads, reorderShelf };
}
