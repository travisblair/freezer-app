import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@solidjs/testing-library";
import App from "./App";
import {
  needsAuth,
  setNeedsAuth,
  lists,
  setLists,
  currentListId,
  setCurrentListId,
  selectedIds,
  selectAll,
  clearSelection,
  statusMessage,
  setStatusMessage,
} from "./store";
import type { AuditLog } from "./types";

vi.mock("./api", () => ({
  api: {
    authCheck: vi.fn(),
    authenticate: vi.fn(),
    getLists: vi.fn(),
    createList: vi.fn(),
    updateList: vi.fn(),
    deleteList: vi.fn(),
    getNotifications: vi.fn(),
    logout: vi.fn(),
  },
}));

// The heavy children own their own suites; App tests focus on the shell's
// list CRUD, notification read-state, and logout wiring.
vi.mock("./components/Scanner", () => ({ default: () => null }));
vi.mock("./components/ManualAddForm", () => ({ default: () => null }));
vi.mock("./components/ItemTable", () => ({ default: () => null }));

import { api } from "./api";

function deferred<T>() {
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

function jsonRes(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const fetchMock = vi.fn();

function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url.endsWith("/api/notifications/last_read")) {
    if (init?.method === "PUT") return Promise.resolve(jsonRes(undefined, 204));
    return Promise.resolve(jsonRes({ lastRead: null }));
  }
  return Promise.resolve(jsonRes({ error: "not found" }, 404));
}

function log(over: Partial<AuditLog> = {}): AuditLog {
  return {
    id: 1,
    user_id: 1,
    user_name: "Travis",
    action: "scan",
    entity_type: "item",
    entity_id: 5,
    entity_name: "Bacon",
    details: JSON.stringify({ shelf: "Shelf 1", mode: "increment", quantity: 1 }),
    created_at: "2026-12-21T10:00:00Z",
    ...over,
  };
}

async function boot() {
  const view = render(() => <App />);
  await vi.waitFor(() => expect(needsAuth()).toBe(false));
  return view;
}

function openCreateModal(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "Add new list" }));
  fireEvent.input(screen.getByRole("textbox"), { target: { value: name } });
}

function lastReadPuts() {
  return fetchMock.mock.calls.filter(
    ([url, init]) =>
      String(url).endsWith("/api/notifications/last_read") &&
      (init as RequestInit | undefined)?.method === "PUT"
  );
}

describe("App", () => {
  beforeEach(() => {
    vi.mocked(api.authCheck).mockReset().mockResolvedValue({ authenticated: true });
    vi.mocked(api.authenticate).mockReset();
    vi.mocked(api.getLists).mockReset().mockResolvedValue([]);
    vi.mocked(api.createList).mockReset();
    vi.mocked(api.updateList).mockReset();
    vi.mocked(api.deleteList).mockReset().mockResolvedValue({ deleted: true });
    vi.mocked(api.getNotifications).mockReset().mockResolvedValue([]);
    vi.mocked(api.logout).mockReset().mockResolvedValue({ ok: true });
    fetchMock.mockReset();
    fetchMock.mockImplementation(defaultFetch);
    vi.stubGlobal("fetch", fetchMock);

    setNeedsAuth(true);
    setLists([]);
    setCurrentListId(1);
    clearSelection();
    setStatusMessage(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("list CRUD failure handling (F15, F16)", () => {
    it("creating a list selects it and clears selection even when the list refresh fails", async () => {
      vi.mocked(api.createList).mockResolvedValue({ id: 2, name: "Pantry" });
      vi.mocked(api.getLists).mockRejectedValue(new Error("500"));
      selectAll([7]);

      await boot();
      openCreateModal("Pantry");
      fireEvent.click(screen.getByRole("button", { name: "Create" }));

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to refresh lists"));

      expect(api.createList).toHaveBeenCalledWith("Pantry");
      expect(currentListId()).toBe(2);
      // F16: old list's selection must not survive onto the new empty list.
      expect(selectedIds()).toEqual([]);
      // F15: the committed create is not reported as failed, and the new
      // list stays visible in the header.
      expect(screen.queryByText("Failed to create list")).toBeNull();
      expect(lists()).toEqual([{ id: 2, name: "Pantry" }]);
      expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Pantry");
    });

    it("creating a list reports create failure and leaves the selection alone", async () => {
      vi.mocked(api.createList).mockRejectedValue(new Error("500"));
      selectAll([7]);

      await boot();
      openCreateModal("Pantry");
      fireEvent.click(screen.getByRole("button", { name: "Create" }));

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to create list"));
      expect(currentListId()).toBe(1);
      expect(selectedIds()).toEqual([7]);
      expect(api.getLists).not.toHaveBeenCalled();
    });

    it("a double-click on Create sends exactly one POST and clears selection", async () => {
      const req = deferred<{ id: number; name: string }>();
      vi.mocked(api.createList).mockReturnValue(req.promise);
      vi.mocked(api.getLists).mockResolvedValue([
        { id: 1, name: "Freezer" },
        { id: 2, name: "Pantry" },
      ]);
      selectAll([3, 4]);

      await boot();
      openCreateModal("Pantry");
      const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
      fireEvent.click(create);
      fireEvent.click(create);
      await flush();

      expect(api.createList).toHaveBeenCalledTimes(1);
      expect(create.disabled).toBe(true);

      req.resolve({ id: 2, name: "Pantry" });
      await vi.waitFor(() => expect(currentListId()).toBe(2));
      expect(selectedIds()).toEqual([]);
      expect(screen.queryByRole("textbox")).toBeNull(); // modal closed
      expect(lists()).toEqual([
        { id: 1, name: "Freezer" },
        { id: 2, name: "Pantry" },
      ]);
    });

    it("renaming still succeeds visually when the list refresh fails", async () => {
      setLists([{ id: 1, name: "Freezer" }]);
      vi.mocked(api.updateList).mockResolvedValue({ id: 1, name: "Deep Freeze" });
      vi.mocked(api.getLists).mockRejectedValue(new Error("500"));

      await boot();
      fireEvent.click(screen.getByTitle("Rename list"));
      fireEvent.input(screen.getByRole("textbox"), { target: { value: "Deep Freeze" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to refresh lists"));
      expect(api.updateList).toHaveBeenCalledWith(1, "Deep Freeze");
      expect(screen.queryByText("Failed to rename list")).toBeNull();
      expect(lists()).toEqual([{ id: 1, name: "Deep Freeze" }]);
      expect(screen.queryByRole("textbox")).toBeNull(); // modal closed
    });

    it("renaming reports rename failure and keeps the modal open", async () => {
      setLists([{ id: 1, name: "Freezer" }]);
      vi.mocked(api.updateList).mockRejectedValue(new Error("500"));

      await boot();
      fireEvent.click(screen.getByTitle("Rename list"));
      fireEvent.input(screen.getByRole("textbox"), { target: { value: "Deep Freeze" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to rename list"));
      expect(api.getLists).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox")).toBeTruthy(); // still open for retry
      expect(lists()).toEqual([{ id: 1, name: "Freezer" }]);
    });

    it("deleting a list still switches to list 1 when the list refresh fails", async () => {
      setLists([
        { id: 1, name: "Freezer" },
        { id: 2, name: "Pantry" },
      ]);
      setCurrentListId(2);
      selectAll([9]);
      vi.mocked(api.deleteList).mockResolvedValue({ deleted: true });
      vi.mocked(api.getLists).mockRejectedValue(new Error("500"));

      await boot();
      fireEvent.click(screen.getByTitle("Delete list"));
      fireEvent.click(screen.getByRole("button", { name: "Delete Forever" }));

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to refresh lists"));
      expect(api.deleteList).toHaveBeenCalledWith(2);
      expect(currentListId()).toBe(1);
      expect(selectedIds()).toEqual([]);
      expect(screen.queryByText("Failed to delete list")).toBeNull();
      expect(lists()).toEqual([{ id: 1, name: "Freezer" }]);
    });

    it("deleting a list reports delete failure and stays on the list", async () => {
      setLists([
        { id: 1, name: "Freezer" },
        { id: 2, name: "Pantry" },
      ]);
      setCurrentListId(2);
      vi.mocked(api.deleteList).mockRejectedValue(new Error("500"));

      await boot();
      fireEvent.click(screen.getByTitle("Delete list"));
      fireEvent.click(screen.getByRole("button", { name: "Delete Forever" }));

      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to delete list"));
      expect(currentListId()).toBe(2);
      expect(api.getLists).not.toHaveBeenCalled();
      expect(lists()).toHaveLength(2);
    });
  });

  describe("logout (F30)", () => {
    it("the header Log out control calls api.logout and re-locks the auth gate", async () => {
      await boot();
      fireEvent.click(screen.getByRole("button", { name: "Log out" }));

      await vi.waitFor(() => expect(needsAuth()).toBe(true));
      expect(api.logout).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Sign in to continue.")).toBeTruthy();
    });

    it("still re-locks the gate when the logout request fails", async () => {
      vi.mocked(api.logout).mockRejectedValue(new Error("Network error"));
      await boot();
      fireEvent.click(screen.getByRole("button", { name: "Log out" }));

      await vi.waitFor(() => expect(needsAuth()).toBe(true));
      expect(api.logout).toHaveBeenCalledTimes(1);
    });
  });

  describe("notifications server-side read state (F13, F14)", () => {
    it("loads the watermark server-side, badges from the feed, and writes last_read on close without localStorage", async () => {
      const newest = log({ id: 1, created_at: "2026-12-21T10:00:00.123456Z" });
      const older = log({
        id: 2,
        created_at: "2026-12-21T09:00:00Z",
        entity_name: "Milk",
        details: JSON.stringify({ shelf: "Shelf 1", mode: "increment", quantity: 2 }),
      });
      fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/notifications/last_read")) {
          if (init?.method === "PUT") return Promise.resolve(jsonRes(undefined, 204));
          return Promise.resolve(jsonRes({ lastRead: "2026-12-20T00:00:00Z" }));
        }
        return Promise.resolve(jsonRes({ error: "not found" }, 404));
      });
      vi.mocked(api.getNotifications).mockResolvedValue([newest, older]);
      // Old code touched localStorage on open/close; make storage throw to
      // prove the new path never depends on it.
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("storage blocked");
      });
      const getItem = vi.spyOn(Storage.prototype, "getItem");

      await boot();
      await vi.waitFor(() => {
        expect(document.querySelector(".notif-badge")?.textContent).toBe("2");
      });
      expect(api.getNotifications).toHaveBeenCalledWith("2026-12-20T00:00:00Z");

      fireEvent.click(screen.getByTitle("Notifications"));
      await vi.waitFor(() => expect(screen.getByText("Recent Activity")).toBeTruthy());
      expect(screen.getByText("scanned +1 Bacon in Shelf 1")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await vi.waitFor(() => expect(lastReadPuts()).toHaveLength(1));
      const [, putInit] = lastReadPuts()[0];
      expect(JSON.parse(String((putInit as RequestInit).body))).toEqual({
        lastRead: "2026-12-21T10:00:00.123456Z",
      });

      await vi.waitFor(() => expect(screen.queryByText("Recent Activity")).toBeNull());
      expect(document.querySelector(".notif-badge")).toBeNull();
      expect(setItem.mock.calls.some(([key]) => key === "notif_last_read")).toBe(false);
      expect(getItem.mock.calls.some(([key]) => key === "notif_last_read")).toBe(false);
    });

    it("a failed fetch keeps the modal closed, surfaces an error, and never writes last_read", async () => {
      vi.mocked(api.getNotifications).mockRejectedValue(new Error("500"));

      await boot();
      await vi.waitFor(() => expect(api.getNotifications).toHaveBeenCalledTimes(1));
      // Background poll failures stay silent (no toast from the initial poll).
      expect(statusMessage()).toBeNull();

      fireEvent.click(screen.getByTitle("Notifications"));
      await vi.waitFor(() => expect(statusMessage()?.text).toBe("Failed to load notifications"));

      expect(screen.queryByText("Recent Activity")).toBeNull();
      expect(lastReadPuts()).toHaveLength(0);
    });

    it("a late poll response after close is dropped and does not restore the badge", async () => {
      const bootPoll = deferred<AuditLog[]>();
      const openPoll = deferred<AuditLog[]>();
      vi.mocked(api.getNotifications)
        .mockReturnValueOnce(bootPoll.promise)
        .mockReturnValueOnce(openPoll.promise);

      await boot();
      await vi.waitFor(() => expect(api.getNotifications).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByTitle("Notifications"));
      await vi.waitFor(() => expect(api.getNotifications).toHaveBeenCalledTimes(2));

      openPoll.resolve([log({ id: 1, created_at: "2026-12-21T10:00:00Z" })]);
      await vi.waitFor(() => expect(screen.getByText("Recent Activity")).toBeTruthy());
      expect(document.querySelector(".notif-badge")?.textContent).toBe("1");

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await vi.waitFor(() => expect(document.querySelector(".notif-badge")).toBeNull());
      await vi.waitFor(() => expect(lastReadPuts()).toHaveLength(1));

      // The superseded boot poll finally resolves with three rows.
      bootPoll.resolve([
        log({ id: 3, created_at: "2026-12-21T11:00:00Z" }),
        log({ id: 2, created_at: "2026-12-21T10:30:00Z" }),
        log({ id: 1, created_at: "2026-12-21T10:00:00Z" }),
      ]);
      await flush();
      await flush();

      expect(api.getNotifications).toHaveBeenCalledTimes(2);
      expect(document.querySelector(".notif-badge")).toBeNull();
    });
  });
});
