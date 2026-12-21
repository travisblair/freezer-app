import { createEffect, createSignal, on, onCleanup, Show, For } from "solid-js";
import { api } from "../api";
import { bumpItemsVersion, flashStatus } from "../store";
import type { Item, Shelf, StatusFeedback, DuplicateOfferData } from "../types";
import { totalCount, createDebounce } from "../helpers";
import { LINK_SEARCH_DEBOUNCE_MS } from "../constants";
import StatusMessage from "./StatusMessage";
import DuplicateOffer from "./DuplicateOffer";

export default function ManualAddForm(props: { listId: number }) {
  const [open, setOpen] = createSignal(false);
  const [name, setName] = createSignal("");
  const [barcode, setBarcode] = createSignal("");
  const [quantity, setQuantity] = createSignal(1);
  const [shelfId, setShelfId] = createSignal(1);
  const [shelves, setShelves] = createSignal<Shelf[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [message, setMessage] = createSignal<StatusFeedback | null>(null);
  const [duplicateOffer, setDuplicateOffer] = createSignal<DuplicateOfferData | null>(null);

  // ── Restock mode (autocomplete over existing items) ──────────────────
  const [results, setResults] = createSignal<Item[]>([]);
  const [searchError, setSearchError] = createSignal(false);
  const [restockItem, setRestockItem] = createSignal<Item | null>(null);
  const [showDropdown, setShowDropdown] = createSignal(false);

  const searchDebounce = createDebounce(LINK_SEARCH_DEBOUNCE_MS);
  // Monotonic request id: a fetch launched by the debounce can still be in
  // flight when the query changes, the box is cleared, or an item is picked
  // — its response must never repopulate the list under a newer state.
  let searchSeq = 0;

  // Monotonic shelf-request id: a list switch while the previous shelf
  // fetch is still in flight must not land the old list's shelves.
  let shelvesSeq = 0;

  // Shelves are fetched on every open (not once on mount): the form starts
  // closed, and a mount-time snapshot went stale whenever shelves changed.
  async function loadShelves() {
    const listId = props.listId;
    const seq = ++shelvesSeq;
    try {
      const data = await api.getShelves(listId);
      if (seq !== shelvesSeq) return; // list changed while this was in flight
      setShelves(data);
      // A selection pointing at a shelf outside this list must not be
      // submitted — fall back to the first shelf of the fresh set.
      if (!data.some((s) => s.id === shelfId())) setShelfId(data[0]?.id ?? 1);
    } catch {
      if (seq === shelvesSeq) flashStatus("Failed to load shelves");
    }
  }

  // The active list can change via the header selector while this form is
  // open. Reload so the shelf picker (and the shelfId we submit) follows
  // the current list instead of writing to the old list's shelf.
  // eslint-disable-next-line freezer-local/no-createeffect-in-components -- listId is an external input to the open form; reloading shelves on change is the only reactive side effect needed here
  createEffect(
    on(
      () => props.listId,
      () => {
        if (open()) void loadShelves();
      },
      { defer: true },
    ),
  );

  function handleToggle() {
    if (open()) {
      setOpen(false);
      return;
    }
    setOpen(true);
    void loadShelves();
  }

  async function runSearch(query: string, seq: number) {
    try {
      const items = await api.searchItems(query);
      if (seq !== searchSeq) return; // superseded, cleared, or picked
      setSearchError(false);
      setResults(items);
    } catch {
      if (seq !== searchSeq) return;
      // A failed search must not masquerade as zero results: "No items
      // found" would push the user to submit and create a duplicate of an
      // item that may already exist.
      setSearchError(true);
      setResults([]);
    }
  }

  function retrySearch() {
    const q = name().trim();
    if (!q) return;
    searchDebounce.cancel();
    void runSearch(q, ++searchSeq);
  }

  function handleNameInput(e: Event) {
    const val = (e.target as HTMLInputElement).value;
    setName(val);
    if (restockItem()) return; // never search while restock mode is active
    searchDebounce.cancel();
    setSearchError(false);
    if (!val.trim()) {
      searchSeq++; // invalidate any in-flight fetch
      setResults([]);
      setShowDropdown(false);
      return;
    }
    setShowDropdown(true);
    const seq = ++searchSeq;
    searchDebounce.schedule(() => {
      void runSearch(val.trim(), seq);
    });
  }

  function handleNameKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") setShowDropdown(false); // close, keep the query
  }

  function handleNameFocusOut(e: FocusEvent) {
    // Focus moving to an element still inside the wrapper (e.g. the chip's
    // × button) must not count as a click-outside.
    const next = e.relatedTarget as Node | null;
    if (next && (e.currentTarget as HTMLElement).contains(next)) return;
    setShowDropdown(false);
  }

  function selectForRestock(item: Item) {
    searchDebounce.cancel();
    searchSeq++; // invalidate any in-flight fetch
    setRestockItem(item);
    setShowDropdown(false);
    setMessage(null);
  }

  function exitRestock() {
    setRestockItem(null);
    if (name().trim()) setShowDropdown(true); // re-open with the prior query
  }

  onCleanup(() => searchDebounce.cancel());

  async function handleSubmit(e: Event) {
    e.preventDefault();
    // Busy guard: Enter key-repeat / double-tap while a create or restock
    // is in flight previously created duplicate items or restocked twice.
    if (loading()) return;
    const selected = restockItem();

    if (selected) {
      setLoading(true);
      setMessage(null);

      try {
        const updated = await api.restock(selected.id, quantity(), shelfId());
        bumpItemsVersion();
        setMessage({ type: "success", text: `Restocked "${updated.name}"` });
        setName("");
        setBarcode("");
        setQuantity(1);
        setShelfId(shelves()[0]?.id ?? 1);
        setResults([]);
        setRestockItem(null); // success auto-exits restock mode
      } catch (err: unknown) {
        const apiErr = err as { error?: string };
        // Stay in restock mode: keep the selection so the user can retry.
        setMessage({ type: "error", text: apiErr.error || "Failed to restock" });
      }
      setLoading(false);
      return;
    }

    const n = name().trim();
    if (!n) return;

    setLoading(true);
    setMessage(null);

    try {
      const created = await api.create(barcode().trim() || null, n, quantity(), shelfId());
      bumpItemsVersion();
      setMessage({ type: "success", text: `Added "${created.name}"` });
      setName("");
      setBarcode("");
      setQuantity(1);
      setShelfId(shelves()[0]?.id ?? 1);
      setResults([]);
    } catch (err: unknown) {
      const apiErr = err as { status?: number; item?: Item; error?: string };
      if (apiErr.status === 409 && apiErr.item) {
        setDuplicateOffer({ barcode: barcode().trim(), existing: apiErr.item });
      } else {
        setMessage({ type: "error", text: apiErr.error || "Failed to add item" });
      }
    }
    setLoading(false);
  }

  async function handleDuplicateResolve(resolveMode: string) {
    // DuplicateOffer's buttons sit outside the form; guard here too so a
    // double-click cannot fire a second resolve after the offer clears.
    if (loading()) return;
    const offer = duplicateOffer();
    setDuplicateOffer(null);
    setLoading(true);
    try {
      await api.scan(offer!.barcode, resolveMode, quantity(), shelfId());
      bumpItemsVersion();
      setMessage({ type: "success", text: `Updated "${offer!.existing.name}"` });
      setName("");
      setBarcode("");
      setQuantity(1);
    } catch (err: unknown) {
      const apiErr = err as { error?: string };
      setMessage({ type: "error", text: apiErr.error || "Failed" });
    }
    setLoading(false);
  }

  return (
    <div>
      <button type="button" class="outline" onClick={handleToggle}>
        {open() ? "Close" : "Manually add"}
      </button>

      <Show when={open()}>
        <h3 class="mb-h">Manual Add</h3>

        <StatusMessage message={message()} />

        {duplicateOffer() && (
          <DuplicateOffer
            barcode={duplicateOffer()!.barcode}
            existing={duplicateOffer()!.existing}
            showModeToggle={true}
            onResolve={handleDuplicateResolve}
            onDismiss={() => setDuplicateOffer(null)}
          />
        )}

        <form onSubmit={handleSubmit} class="manual-add-form">
          <div class="manual-add-name" onFocusOut={handleNameFocusOut}>
            <label class="no-mb" style={{"flex-basis":"100%"}}>
              Name *
              <Show
                when={restockItem()}
                fallback={
                  <input
                    type="text"
                    value={name()}
                    onInput={handleNameInput}
                    onKeyDown={handleNameKeyDown}
                    placeholder="e.g. Chicken Breast"
                    maxlength="100"
                    required
                    class="no-mb"
                  />
                }
              >
                <div class="restock-chip">
                  <span class="restock-chip-name">{restockItem()!.name}</span>
                  <button
                    type="button"
                    class="remove-btn"
                    aria-label="Exit restock"
                    onClick={exitRestock}
                  >
                    ×
                  </button>
                </div>
              </Show>
            </label>
            <Show when={showDropdown() && !restockItem() && name().trim()}>
              <div class="link-barcode-results manual-add-dropdown">
                <Show
                  when={!searchError()}
                  fallback={
                    <div class="search-error">
                      <p class="center-text">
                        Search failed. Check your connection and try again.
                      </p>
                      <button type="button" class="secondary" onClick={retrySearch}>
                        Retry
                      </button>
                    </div>
                  }
                >
                  <Show
                    when={results().length > 0}
                    fallback={<p class="center-text">No items found for "{name()}"</p>}
                  >
                    <For each={results()}>{(item) => (
                      <button
                        type="button"
                        class="link-barcode-item"
                        onMouseDown={(e) => {
                          e.preventDefault(); // keep input focus so blur can't race the pick
                          selectForRestock(item);
                        }}
                      >
                        {item.name}{" "}
                        <small>
                          ({totalCount(item) > 0 ? `${totalCount(item)} in stock` : "out of stock"})
                        </small>
                      </button>
                    )}</For>
                  </Show>
                </Show>
              </div>
            </Show>
          </div>
          <label class="no-mb" style={{"display":"flex","flex-direction":"column","align-items":"flex-start","gap":"0","max-width":"120px"}}>
            Shelf
            <select
              value={String(shelfId())}
              onChange={(e) => setShelfId(Number((e.target as HTMLSelectElement).value))}
              class="no-mb"
            >
              <For each={shelves()}>{(s) => (
                <option value={String(s.id)}>{s.name}</option>
              )}</For>
            </select>
          </label>
          <div style={{"display":"flex","gap":"0.5rem","flex":"1"}}>
            <label class="no-mb" style={{"display":"flex","flex-direction":"column","align-items":"flex-start","gap":"0","flex":"1"}}>
              Qty
              <input
                type="number"
                min="1"
                max="9999"
                value={quantity()}
                onInput={(e) => setQuantity(parseInt((e.target as HTMLInputElement).value, 10) || 1)}
                class="no-mb"
                style={{"width":"100%"}}
              />
            </label>
            <Show when={!restockItem()}>
              <label class="no-mb" style={{"display":"flex","flex-direction":"column","align-items":"flex-start","gap":"0","flex":"1"}}>
                Barcode
                <input
                  type="text"
                  value={barcode()}
                  onInput={(e) => setBarcode((e.target as HTMLInputElement).value)}
                  placeholder="Optional"
                  class="no-mb"
                />
              </label>
            </Show>
          </div>
          <button type="submit" disabled={loading()} aria-busy={loading()}>
            {restockItem() ? "Restock" : "Add Item"}
          </button>
        </form>
      </Show>
    </div>
  );
}
