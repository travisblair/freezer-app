import { createSignal, For, Show } from "solid-js";
import { api } from "../api";
import type { ApiError, Shelf, List } from "../types";
import BaseModal from "./BaseModal";
import { bumpItemsVersion, flashStatus } from "../store";

export interface BulkMoveItemData {
  itemId: number;
  name: string;
  sourceShelfId: number;
  sourceShelfName: string;
  count: number;
}

interface Props {
  items: BulkMoveItemData[];
  allShelves: Shelf[];
  lists: List[];
  onDone: () => void;
  onCancel: () => void;
}

/** Prefer the backend's JSON `error` field for user-facing feedback. */
function errorText(err: unknown, fallback: string): string {
  const apiErr = err as ApiError;
  return apiErr?.error || apiErr?.message || fallback;
}

export default function BulkMoveModal(props: Props) {
  const targetShelves = () =>
    props.allShelves.filter(
      // Exclude ANY shelf that is a source for ANY selected item. Offering a
      // source as a target used to fail mid-loop ("source and target shelf
      // must be different") after earlier items had already moved.
      (s) => !props.items.some((i) => i.sourceShelfId === s.id)
    );
  const hasTarget = () => targetShelves().length > 0;

  const initTarget = () => targetShelves()[0]?.id ?? 1;
  const [moveTarget, setMoveTarget] = createSignal(initTarget());
  const [quantities, setQuantities] = createSignal<Record<number, number>>(
    // eslint-disable-next-line solid/reactivity -- one-time seed of the editable qty inputs; user edits own this state after mount
    Object.fromEntries(props.items.map((i) => [i.itemId, i.count]))
  );
  const [moving, setMoving] = createSignal(false);
  // Item ids already moved server-side in this modal session. After a partial
  // failure the modal stays open for retry; without this set a retry would
  // move the earlier items a second time (or 404 on their emptied source).
  const [movedIds, setMovedIds] = createSignal<Set<number>>(new Set());

  function setQty(itemId: number, val: number) {
    const item = props.items.find((i) => i.itemId === itemId);
    const max = item?.count ?? 1;
    // A 0-count (out-of-stock) row has no valid quantity; keep it at 0 so
    // doMove skips it instead of sending a doomed qty=1 move.
    if (max <= 0) {
      setQuantities((prev) => ({ ...prev, [itemId]: 0 }));
      return;
    }
    const safe = Number.isFinite(val) ? val : 1;
    setQuantities((prev) => ({
      ...prev,
      [itemId]: Math.max(1, Math.min(safe, max)),
    }));
  }

  async function doMove() {
    // Busy guard: two rapid submits overlap the loop below; each call reads
    // the live count, so every item would be moved twice. The disabled button
    // blocks UI clicks; this guard covers same-tick events too.
    if (moving() || !hasTarget()) return;
    setMoving(true);
    const pending = props.items.filter((i) => !movedIds().has(i.itemId));
    try {
      const target = moveTarget();
      for (const item of pending) {
        const qty = quantities()[item.itemId] ?? item.count;
        if (qty > 0) {
          await api.moveItem(item.itemId, item.sourceShelfId, target, qty);
          setMovedIds((prev) => new Set(prev).add(item.itemId));
        }
      }
      bumpItemsVersion();
      // Close only after every move settled successfully.
      props.onDone();
    } catch (err) {
      // Stop at the first failure (the loop throws), but earlier items DID
      // move server-side: bump so the table reconciles with the server and
      // report how far we got. movedIds keeps a retry from double-moving.
      const moved = movedIds().size;
      if (moved > 0) bumpItemsVersion();
      const detail = errorText(err, "Bulk move failed");
      flashStatus(
        moved > 0
          ? `Moved ${moved} of ${props.items.length} before failing: ${detail}`
          : detail
      );
    } finally {
      setMoving(false);
    }
  }

  const footer = (
    <>
      <button type="button" class="secondary" onClick={() => props.onCancel()}>
        Cancel
      </button>
      <button
        type="button"
        onClick={doMove}
        disabled={moving() || !hasTarget()}
        aria-busy={moving()}
      >
        Move All
      </button>
    </>
  );

  return (
    <BaseModal
      title={`Move ${props.items.length} item${props.items.length !== 1 ? "s" : ""}`}
      onClose={props.onCancel}
      footer={footer}
    >
      <Show when={!hasTarget()}>
        <p role="alert">No shelf is available as a destination.</p>
      </Show>
      <label>
        To shelf
        <select
          value={String(moveTarget())}
          onChange={(e) =>
            setMoveTarget(Number((e.target as HTMLSelectElement).value))
          }
        >
          {(() => {
            const allS = targetShelves();
            const listMap = new Map<
              number,
              { name: string; shelves: typeof allS }
            >();
            for (const s of allS) {
              const ln = props.lists.find((l) => l.id === s.listId);
              const key = s.listId;
              if (!listMap.has(key))
                listMap.set(key, { name: ln?.name || `List ${key}`, shelves: [] });
              listMap.get(key)!.shelves.push(s);
            }
            return [...listMap.entries()].map(([, g]) => (
              <optgroup label={g.name}>
                <For each={g.shelves}>{(s) => (
                  <option value={String(s.id)}>{s.name}</option>
                )}</For>
              </optgroup>
            ));
          })()}
        </select>
      </label>

      <div style={{"margin-top":"1rem"}}>
        <For each={props.items}>
          {(data) => (
            <div style={{"display":"flex","align-items":"center","gap":"8px","margin-bottom":"8px"}}>
              <span style={{"flex":"1"}}>
                <strong>{data.name}</strong>
                <br />
                <small>
                  From {data.sourceShelfName} ({data.count} available)
                </small>
              </span>
              <label style={{"margin":"0","display":"flex","align-items":"center","gap":"4px"}}>
                Qty
                <input
                  type="number"
                  min="1"
                  max={data.count}
                  value={quantities()[data.itemId] ?? data.count}
                  onInput={(e) =>
                    setQty(
                      data.itemId,
                      parseInt((e.target as HTMLInputElement).value, 10) || 1
                    )
                  }
                  style={{"width":"5rem"}}
                />
              </label>
            </div>
          )}
        </For>
      </div>
    </BaseModal>
  );
}
