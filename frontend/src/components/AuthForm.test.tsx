import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import AuthForm from "./AuthForm";
import { needsAuth, setNeedsAuth } from "../store";

vi.mock("../api", () => ({
  api: {
    authenticate: vi.fn(),
  },
}));

import { api } from "../api";

function deferred<T = { ok: boolean }>() {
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

function fillAndSubmit(email = "test@test.com", password = "test") {
  fireEvent.input(screen.getByPlaceholderText("you@example.com"), { target: { value: email } });
  fireEvent.input(screen.getByPlaceholderText("Enter password..."), { target: { value: password } });
  const button = screen.getByRole("button", { name: "Sign In" }) as HTMLButtonElement;
  fireEvent.click(button);
  return button;
}

describe("AuthForm busy guard (F23)", () => {
  beforeEach(() => {
    vi.mocked(api.authenticate).mockReset();
    setNeedsAuth(true);
  });

  it("a double-click while submitting sends exactly one auth request", async () => {
    const req = deferred();
    vi.mocked(api.authenticate).mockReturnValue(req.promise);
    render(() => <AuthForm />);

    const button = fillAndSubmit();
    fireEvent.click(button);
    await flush();

    expect(api.authenticate).toHaveBeenCalledTimes(1);
    expect(api.authenticate).toHaveBeenCalledWith("test@test.com", "test");
    // Disabled + busy until the response settles; gate stays locked meanwhile.
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(needsAuth()).toBe(true);

    req.resolve({ ok: true });
    await flush();

    expect(needsAuth()).toBe(false);
    expect(api.authenticate).toHaveBeenCalledTimes(1);
  });

  it("maps 429 to a rate-limit message and re-enables the button", async () => {
    vi.mocked(api.authenticate).mockRejectedValueOnce(
      Object.assign(new Error("Too many attempts. Try again later."), { status: 429 }),
    );
    render(() => <AuthForm />);

    const button = fillAndSubmit();
    await flush();

    expect(screen.getByText("Too many attempts. Try again later.")).toBeTruthy();
    expect(screen.queryByText("Connection failed")).toBeNull();
    expect(button.disabled).toBe(false);

    // Retry after a settled failure is allowed.
    vi.mocked(api.authenticate).mockResolvedValueOnce({ ok: true });
    fireEvent.click(button);
    await flush();
    expect(api.authenticate).toHaveBeenCalledTimes(2);
    expect(needsAuth()).toBe(false);
  });

  it("maps 401 to invalid credentials", async () => {
    vi.mocked(api.authenticate).mockRejectedValueOnce(
      Object.assign(new Error("Unauthorized"), { status: 401 }),
    );
    render(() => <AuthForm />);

    fillAndSubmit("wrong@test.com", "wrong");
    await flush();

    expect(screen.getByText("Invalid email or password")).toBeTruthy();
  });

  it("maps 5xx to a server-error message instead of Connection failed", async () => {
    vi.mocked(api.authenticate).mockRejectedValueOnce(
      Object.assign(new Error("internal server error"), { status: 500 }),
    );
    render(() => <AuthForm />);

    fillAndSubmit();
    await flush();

    expect(screen.getByText("Server error. Try again later.")).toBeTruthy();
    expect(screen.queryByText("Connection failed")).toBeNull();
  });

  it("maps a network failure (no status) to Connection failed", async () => {
    vi.mocked(api.authenticate).mockRejectedValueOnce(new Error("Network error"));
    render(() => <AuthForm />);

    fillAndSubmit();
    await flush();

    expect(screen.getByText("Connection failed")).toBeTruthy();
  });
});
