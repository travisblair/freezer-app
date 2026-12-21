import { createSignal, For, Show } from "solid-js";
import { api } from "../api";
import type { ApiError, Item, Shelf, List } from "../types";
import BaseModal from "./BaseModal";
import { bumpItemsVersion, flashStatus } from "../store";

interface Props {
  item: Item;
  shelfId: number;
  count: number;
  allShelves: () => Shelf[];
  lists: () => List[];
  onDone: () => void;
  onCancel: () => void;
}

/** Prefer the backend's JSON `error` field for user-facing feedback. */
function errorText(err: unknown, fallback: string): string {
  const apiErr = err as ApiError;
  return apiErr?.error || apiErr?.message || fallback;
}

export default function MoveModal(props: Props) {
  const otherShelves = () =>
    props.allShelves().filter((s) => s.id !== props.shelfId);
  const hasTarget = () => otherShelves().length > 0;

  const initTarget = () => otherShelves()[0]?.id ?? 1;
  const [moveTarget, setMoveTarget] = createSignal(initTarget());
  // eslint-disable-next-line solid/reactivity -- initial-value snapshot by design: the input owns the qty after mount
  const [moveQty, setMoveQty] = createSignal(props.count);
  const [moving, setMoving] = createSignal(false);

  // Clamp quantity to 1..count: values above the shelf's stock or below 1
  // used to reach the backend and fail with a 400/409 nobody saw.
  function clampQty(raw: number): number {
    const max = Math.max(1, props.count);
    if (!Number.isFinite(raw)) return 1;
    return Math.min(Math.max(1, Math.round(raw)), max);
  }

  const canMove = () => hasTarget() && props.count > 0;

  async function doMove() {
    // Busy guard: a double-click / double-Enter runs two concurrent moves that
    // each read the live count and move stock twice. The disabled button also
    // blocks UI clicks; this guard covers events landing in the same tick.
    if (moving() || !canMove()) return;
    setMoving(true);
    try {
      await api.moveItem(
        props.item.id,
        props.shelfId,
        moveTarget(),
        clampQty(moveQty())
      );
      bumpItemsVersion();
      // Close only after the request settled successfully — never
      // optimistically before the move is confirmed.
      props.onDone();
    } catch (err) {
      // Surface failures in production instead of silently staying open.
      flashStatus(errorText(err, "Move failed"));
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
        disabled={moving() || !canMove()}
        aria-busy={moving()}
      >
        Save
      </button>
    </>
  );

  return (
    <BaseModal
      title={`Move ${props.item.name}`}
      onClose={props.onCancel}
      footer={footer}
    >
      <Show when={!hasTarget()}>
        <p role="alert">No other shelf is available to move to.</p>
      </Show>
      <Show when={props.count <= 0}>
        <p role="alert">No stock on this shelf to move.</p>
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
            const allS = otherShelves();
            const listMap = new Map<
              number,
              { name: string; shelves: typeof allS }
            >();
            for (const s of allS) {
              const ln = props.lists().find((l) => l.id === s.listId);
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
      <label>
        Quantity
        <input
          type="number"
          min="1"
          max={Math.max(1, props.count)}
          value={moveQty()}
          onInput={(e) => {
            const input = e.target as HTMLInputElement;
            const clamped = clampQty(parseInt(input.value, 10) || 1);
            setMoveQty(clamped);
            // A same-value signal write doesn't re-render the input, so
            // reflect the clamp directly or the raw over-max text stays.
            input.value = String(clamped);
          }}
          style={{"width":"5rem"}}
        />
      </label>
    </BaseModal>
  );
}
