import { createSignal, onCleanup, For } from "solid-js";
import { api } from "../api";
import type { Item } from "../types";
import { totalCount, createDebounce } from "../helpers";
import BaseModal from "./BaseModal";
import { LINK_SEARCH_DEBOUNCE_MS } from "../constants";

interface Props {
  barcode: string;
  onConfirm: (itemId: number) => void;
  onCancel: () => void;
}

export default function LinkBarcode(props: Props) {
  const [query, setQuery] = createSignal("");
  const [results, setResults] = createSignal<Item[]>([]);
  const [searchError, setSearchError] = createSignal(false);
  const [selectedId, setSelectedId] = createSignal<number | null>(null);
  const [linking, setLinking] = createSignal(false);

  const searchDebounce = createDebounce(LINK_SEARCH_DEBOUNCE_MS);
  // Monotonic request id: a fetch launched by the debounce can still be
  // in flight when the user clears the box or types a new query — its
  // response used to repopulate results under an empty/older search.
  let searchSeq = 0;

  async function runSearch(val: string, seq: number) {
    try {
      const items = await api.searchItems(val);
      if (seq !== searchSeq) return; // superseded or cleared
      setSearchError(false);
      setResults(items);
    } catch {
      if (seq !== searchSeq) return;
      // A failed search must not read as "No items found": the user would
      // conclude the existing item is absent and link the barcode to the
      // wrong item (or give up and create a duplicate).
      setSearchError(true);
      setResults([]);
    }
  }

  function retrySearch() {
    const q = query().trim();
    if (!q) return;
    searchDebounce.cancel();
    void runSearch(q, ++searchSeq);
  }

  function handleSearchInput(e: Event) {
    const target = e.target as HTMLInputElement;
    const val = target.value;
    setQuery(val);
    // Results are about to be replaced (or cleared): the previous
    // selection would stay enabled while its row is no longer visible,
    // letting "Link & Add" link the barcode to a hidden item.
    setSelectedId(null);
    searchDebounce.cancel();
    setSearchError(false);
    if (!val.trim()) {
      searchSeq++; // invalidate any in-flight fetch
      setResults([]);
      return;
    }
    const seq = ++searchSeq;
    searchDebounce.schedule(() => {
      void runSearch(val.trim(), seq);
    });
  }

  async function handleConfirm() {
    const id = selectedId();
    if (!id) return;
    setLinking(true);
    try {
      await props.onConfirm(id);
    } finally {
      setLinking(false);
    }
  }

  onCleanup(() => searchDebounce.cancel());

  const footer = (
    <>
      <button type="button" class="secondary" onClick={() => props.onCancel()}>
        Cancel
      </button>
      <button
        type="button"
        disabled={!selectedId()}
        aria-busy={linking()}
        onClick={handleConfirm}
      >
        Link & Add
      </button>
    </>
  );

  return (
    <BaseModal
      title="Add to existing item"
      onClose={props.onCancel}
      footer={footer}
    >
      <p class="mb-h">
        Scanning barcode: <code>{props.barcode}</code>
      </p>

      <input
        type="search"
        placeholder="Type a name to find the item..."
        value={query()}
        onInput={handleSearchInput}
        autofocus
        class="link-barcode-search"
      />

      {searchError() && (
        <div class="search-error">
          <p class="center-text">
            Search failed. Check your connection and try again.
          </p>
          <button type="button" class="secondary" onClick={retrySearch}>
            Retry
          </button>
        </div>
      )}

      {!searchError() && results().length > 0 && (
        <div class="link-barcode-results">
          <For each={results()}>{(item) => (
            <label
              class={`link-barcode-item${selectedId() === item.id ? " selected" : ""}`}
              onClick={() => setSelectedId(item.id)}
            >
              <input
                type="radio"
                name="link-item"
                checked={selectedId() === item.id}
                onChange={() => setSelectedId(item.id)}
              />
              {item.name}
              <small>({totalCount(item)} in stock)</small>
            </label>
          )}</For>
        </div>
      )}

      {query().trim() && !searchError() && results().length === 0 && (
        <p class="center-text">No items found for "{query()}"</p>
      )}
    </BaseModal>
  );
}