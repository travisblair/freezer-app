import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import PromptModal from "./PromptModal";

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function setInput(value: string) {
  fireEvent.input(screen.getByRole("textbox"), { target: { value } });
}

describe("PromptModal submit guard (F9)", () => {
  it("a double-click while onSave is pending calls onSave exactly once", async () => {
    const req = deferred();
    const onSave = vi.fn(() => req.promise);
    render(() => <PromptModal title="Add a new list" saveLabel="Create" onSave={onSave} onCancel={() => {}} />);
    setInput("Pantry");

    const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    fireEvent.click(create);
    fireEvent.click(create);
    await flush();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("Pantry");
    // Busy state is visible and the button is disabled until onSave settles.
    expect(create.disabled).toBe(true);
    expect(create.getAttribute("aria-busy")).toBe("true");

    req.resolve();
    await flush();
    expect(create.disabled).toBe(false);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("re-enables Save for retry after onSave rejects", async () => {
    const onSave = vi.fn()
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce(undefined);
    render(() => <PromptModal title="Add a new list" saveLabel="Create" onSave={onSave} onCancel={() => {}} />);
    setInput("Pantry");

    const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    fireEvent.click(create);
    await flush();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(create.disabled).toBe(false);

    fireEvent.click(create);
    await flush();
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("does not submit empty or whitespace-only input", () => {
    const onSave = vi.fn();
    render(() => <PromptModal title="Edit" onSave={onSave} onCancel={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    setInput("   ");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).not.toHaveBeenCalled();
  });
});
