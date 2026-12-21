import { createSignal } from "solid-js";
import BaseModal from "./BaseModal";

interface Props {
  title: string;
  initialValue?: string;
  placeholder?: string;
  saveLabel?: string;
  onSave: (value: string) => void | Promise<void>;
  onCancel: () => void;
}

/** Reusable modal for single text input forms (rename, create, etc.) */
export default function PromptModal(props: Props) {
  const [value, setValue] = createSignal(props.initialValue || "");
  const [saving, setSaving] = createSignal(false);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    // Guard before the awaits: two clicks before onSave settles used to
    // fire two POST /api/lists and create duplicate lists (F9).
    if (saving()) return;
    const v = value().trim();
    if (!v) return;
    setSaving(true);
    try {
      await props.onSave(v);
    } catch {
      // onSave owns error reporting (App flashes a status); keep the modal
      // open and re-enable Save below so the user can retry.
    } finally {
      setSaving(false);
    }
  }

  const footer = (
    <>
      <button type="button" class="secondary" onClick={() => props.onCancel()}>Cancel</button>
      <button type="submit" form="prompt-form" disabled={saving()} aria-busy={saving()}>
        {props.saveLabel || "Save"}
      </button>
    </>
  );

  return (
    <BaseModal title={props.title} onClose={props.onCancel} footer={footer}>
      <form id="prompt-form" onSubmit={handleSubmit}>
        <input
          type="text"
          value={value()}
          onInput={e => setValue(e.target.value)}
          placeholder={props.placeholder}
          maxlength="100"
          autofocus
        />
      </form>
    </BaseModal>
  );
}
