import type { Item, Shelf } from "./types";

/** Total quantity across all shelves for an item. */
export function totalCount(item: Item): number {
  if (!item.shelves || item.shelves.length === 0) return 0;
  return item.shelves.reduce((sum, s) => sum + s.count, 0);
}

/** Return the first shelf ID for an item, falling back to 1. */
export function getFirstShelfId(item: { shelves?: Partial<import("./types").ItemShelf>[] }): number {
  if (item.shelves && item.shelves.length > 0) {
    return item.shelves[0].shelfId ?? 1;
  }
  return 1;
}

/** Which shelf a scan of this barcode should land on.
 *
 *  Without `shelfOrder`: in stock → first shelf (existing behavior); out of
 *  stock → the shelf the item was last seen on, falling back to 1. Never
 *  inherits a UI pick — callers re-arm their shelf selection before each scan.
 *
 *  With `shelfOrder` (the list's shelves in display order): pick the item's
 *  shelf that appears EARLIEST in that order (ties → smallest shelf id), so
 *  the scan modal defaults to the topmost shelf the item already lives on.
 *  If none of the item's shelves exist in the order (deleted shelf, empty
 *  list), fall back to the no-order behavior. */
export function resolveScanShelf(item: Item, shelfOrder?: Shelf[]): number {
  if (shelfOrder && shelfOrder.length > 0 && item.shelves && item.shelves.length > 0) {
    const positionById = new Map<number, number>();
    shelfOrder.forEach((s, i) => {
      // First occurrence wins; duplicate ids in a malformed order must not
      // shift later positions.
      if (!positionById.has(s.id)) positionById.set(s.id, i);
    });
    let best: { shelfId: number; index: number } | null = null;
    for (const s of item.shelves) {
      const index = positionById.get(s.shelfId);
      if (index === undefined) continue;
      if (!best || index < best.index || (index === best.index && s.shelfId < best.shelfId)) {
        best = { shelfId: s.shelfId, index };
      }
    }
    if (best) return best.shelfId;
  }
  if (item.shelves && item.shelves.length > 0) {
    return getFirstShelfId(item);
  }
  // || not ??: a 0/garbage pointer must also fall back (shelf ids are ≥1).
  return item.lastShelfId || 1;
}

export interface PerKeyDebouncer<K, A extends unknown[]> {
  /** Schedule fn(key, ...args); replaces any pending call for the SAME key. */
  schedule: (key: K, ...args: A) => void;
  /** Clear all pending timers (component unmount). */
  cancelAll: () => void;
}

export interface Debouncer {
  /** Replace any pending call with `fn`, to run after the delay. */
  schedule: (fn: () => void) => void;
  /** Drop the pending call, if any (input cleared, component unmount). */
  cancel: () => void;
}

/**
 * Single-timer debounce — the shape the search boxes hand-rolled (see
 * src/hooks/useItemSearch.ts): schedule() replaces whatever call was
 * pending, cancel() drops it. The LAST scheduled closure wins, so a caller
 * can capture a request id in it and stale-check the result when it lands.
 */
export function createDebounce(delayMs: number): Debouncer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(fn: () => void) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/**
 * Per-key debounce. Unlike a single shared timer, rapid edits across
 * DIFFERENT keys are independent — a single timer silently drops every
 * pending edit except the last one (the count-editor data-loss bug).
 * Same-key edits still coalesce (latest wins).
 */
export function createPerKeyDebouncer<K, A extends unknown[]>(
  fn: (key: K, ...args: A) => void,
  delayMs: number,
): PerKeyDebouncer<K, A> {
  const timers = new Map<K, ReturnType<typeof setTimeout>>();
  return {
    schedule(key: K, ...args: A) {
      const existing = timers.get(key);
      if (existing) clearTimeout(existing);
      timers.set(key, setTimeout(() => {
        timers.delete(key);
        fn(key, ...args);
      }, delayMs));
    },
    cancelAll() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
