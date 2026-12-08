import { createEffect, createSignal, For } from "solid-js";
import type { Item, Shelf } from "../types";
import BaseModal from "./BaseModal";
import { MAX_QUANTITY } from "../constants";

interface Props {
  item: Item;
  shelves: Shelf[];
  defaultShelfId: number;
  defaultQty: number;
  mode: "increment" | "decrement";
  onConfirm: (shelfId: number, qty: number) => void | Promise<void>;
  onCancel: () => void;
}

/**
 * Shelf + quantity picker shown after scanning a known barcode. Replaces the
 * old silent auto-dump: the user confirms WHERE and HOW MANY before the scan
 * is sent. Works for both add (+) and remove (−) modes.
 */
export default function ScanShelfModal(props: Props) {
  const [shelfId, setShelfId] = createSignal(props.defaultShelfId);
  const [qty, setQty] = createSignal(props.defaultQty);
  const [busy, setBusy] = createSignal(false);
  /** True once the user picks a shelf — late shelf-order loads must not
   *  stomp a deliberate choice. */
  const [touched, setTouched] = createSignal(false);

  // The scanner loads shelves in parallel with the camera. If a scan lands
  // before that fetch resolves, the default shelf starts from the legacy
  // fallback and must be updated once the position-ordered list arrives.
  // eslint-disable-next-line freezer-local/no-createeffect-in-components -- parent decision: keep this late-default sync here; it only copies props.defaultShelfId until the user picks a shelf
  createEffect(() => {
    const d = props.defaultShelfId;
    if (!touched()) setShelfId(d);
  });

  /** The item's current counts, labelled with shelf names when known. */
  const stockLines = () => {
    const nameById = new Map(props.shelves.map((s) => [s.id, s.name]));
    return (props.item.shelves ?? []).map((s) => ({
      shelfId: s.shelfId,
      name: nameById.get(s.shelfId) || `Shelf ${s.shelfId}`,
      count: s.count,
    }));
  };

  /** Fallback option so an empty/failed shelf load still shows the target. */
  const shelfOptions = () =>
    props.shelves.length > 0
      ? props.shelves
      : [{ id: props.defaultShelfId, name: `Shelf ${props.defaultShelfId}`, listId: 0 }];

  function clampQty(raw: number): number {
    if (!Number.isFinite(raw)) return 1;
    return Math.max(1, Math.min(Math.trunc(raw), MAX_QUANTITY));
  }

  async function confirm() {
    if (busy()) return;
    setBusy(true);
    try {
      await props.onConfirm(shelfId(), qty());
    } catch (err) {
      // The caller keeps the modal open on failure (e.g. 409 over-decrement)
      // so the user can retry; log the unexpected throw for diagnosis.
      if (import.meta.env.DEV) console.error("Scan shelf confirm failed", err);
    } finally {
      setBusy(false);
    }
  }

  const footer = (
    <>
      <button type="button" class="secondary" onClick={() => props.onCancel()} disabled={busy()}>
        Cancel
      </button>
      <button
        type="button"
        onClick={confirm}
        disabled={busy()}
        aria-busy={busy() ? "true" : "false"}
      >
        {props.mode === "increment" ? "+ Add" : "− Remove"}
      </button>
    </>
  );

  return (
    <BaseModal title={props.item.name} onClose={props.onCancel} footer={footer}>
      <small class="scan-shelf-stock-hint">
        {stockLines().length === 0
          ? "Not currently in stock — pick the shelf to place it on."
          : `Currently: ${stockLines()
              .map((l) => `${l.name} (${l.count})`)
              .join(" · ")}`}
      </small>

      <label>
        Shelf
        <select
          value={String(shelfId())}
          onChange={(e) => {
            const next = Number((e.target as HTMLSelectElement).value);
            if (Number.isFinite(next)) {
              setTouched(true);
              setShelfId(next);
            }
          }}
        >
          <For each={shelfOptions()}>{(s) => (
            <option value={String(s.id)}>{s.name}</option>
          )}</For>
        </select>
      </label>

      <label>
        Qty
        <input
          type="number"
          min="1"
          max="9999"
          value={qty()}
          onInput={(e) => {
            const raw = parseInt((e.target as HTMLInputElement).value, 10);
            setQty(clampQty(raw));
          }}
        />
      </label>
    </BaseModal>
  );
}
