import "@picocss/pico";
import "./app.css";
import { createEffect, createSignal, on, onCleanup, onMount, Show, For } from "solid-js";
import { offline, needsAuth, setNeedsAuth, currentListId, setCurrentListId, currentListName, lists, setLists, clearSelection, statusMessage, flashStatus } from "./store";
import { api } from "./api";
import { useAppTimers, BOOT_RETRY_DELAY_MS, NOTIFICATION_POLL_MS } from "./hooks/useAppTimers";
import OfflineBanner from "./components/OfflineBanner";
import AuthForm from "./components/AuthForm";
import Scanner from "./components/Scanner";
import ManualAddForm from "./components/ManualAddForm";
import ItemTable from "./components/ItemTable";
import PromptModal from "./components/PromptModal";
import ConfirmModal from "./components/ConfirmModal";
import StatusMessage from "./components/StatusMessage";
import NotificationsBell from "./components/NotificationsBell";
import NotificationsModal, { getNotificationLastRead, putNotificationLastRead } from "./components/NotificationsModal";
import type { AuditLog, List } from "./types";

export default function App() {
  const timers = useAppTimers();

  const onAuthRequired = () => setNeedsAuth(true);
  window.addEventListener("freezer:auth-required", onAuthRequired);

  onMount(async () => {
    // Bounded boot retry: the old message promised a retry that never
    // existed. Two retries with backoff, then an honest failure status.
    // The check goes through the transport layer, so its failures also
    // feed the offline tracker.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        // request() throws on any non-OK status, so a reachable 5xx with
        // a JSON body can no longer parse as "not authenticated" and end
        // the loop — it is retryable like a network failure.
        const data = await api.authCheck();
        if (data.authenticated) {
          setNeedsAuth(false);
        }
        return;
      } catch {
        if (attempt < 3) {
          await timers.delay(BOOT_RETRY_DELAY_MS);
        } else {
          flashStatus("Connection failed — check your connection and reload");
        }
      }
    }
  });

  onCleanup(() => {
    window.removeEventListener("freezer:auth-required", onAuthRequired);
  });

  // List rename modal state
  const [renameOpen, setRenameOpen] = createSignal(false);
  const [newListOpen, setNewListOpen] = createSignal(false);
  const [deleteListId, setDeleteListId] = createSignal<number | null>(null);
  const [deletingList, setDeletingList] = createSignal(false);
  // Defense-in-depth against a double createListNamed call; PromptModal also
  // disables/guards its submit button while onSave is pending (F9).
  let creatingList = false;

  // Notification state
  const [notifOpen, setNotifOpen] = createSignal(false);
  const [unreadCount, setUnreadCount] = createSignal(0);
  const [notificationLogs, setNotificationLogs] = createSignal<AuditLog[]>([]);
  // Monotonic fetch guard: a response whose seq is no longer current
  // (superseded by a newer fetch or by closing the modal) is dropped so it
  // cannot resurrect an already-read badge (F14).
  let notifSeq = 0;
  // True only while the modal's logs came from a successful fetch; closing
  // without one must not advance the server watermark (F14).
  let notifLoaded = false;

  function openRename() {
    setRenameOpen(true);
  }

  // Refresh the header's list copy after a committed mutation. Kept out of
  // the mutation catch so a read failure is reported honestly instead of
  // claiming the (already applied) mutation failed (F15).
  async function refreshLists(): Promise<boolean> {
    try {
      setLists(await api.getLists());
      return true;
    } catch {
      flashStatus("Failed to refresh lists");
      return false;
    }
  }

  async function doDeleteList() {
    const id = deleteListId();
    if (!id || deletingList()) return;
    // Dismiss immediately: the confirm button used to stay live through
    // the awaits, and a double-click fired DELETE twice (the second 404'd
    // and flashed a misleading failure).
    setDeleteListId(null);
    setDeletingList(true);
    try {
      await api.deleteList(id);
    } catch {
      flashStatus("Failed to delete list");
      setDeletingList(false);
      return;
    }
    // The DELETE committed: leave the deleted list even if the follow-up
    // refresh fails.
    setCurrentListId(1);
    clearSelection(); // stale cross-list selection would act on dead ids
    if (!(await refreshLists())) {
      setLists((prev) => prev.filter((l) => l.id !== id));
    }
    setDeletingList(false);
  }

  // Kept out of JSX: solid/reactivity forbids async functions in a tracked
  // scope, and the await-continuation here owns its own state writes.
  async function saveListName(name: string) {
    try {
      await api.updateList(currentListId(), name);
    } catch {
      flashStatus("Failed to rename list");
      return;
    }
    setRenameOpen(false);
    if (!(await refreshLists())) {
      // Keep the header consistent with the committed rename.
      setLists((prev) => prev.map((l) => (l.id === currentListId() ? { ...l, name } : l)));
    }
  }

  async function createListNamed(name: string) {
    if (creatingList) return;
    creatingList = true;
    try {
      let created: List;
      try {
        created = await api.createList(name);
      } catch {
        flashStatus("Failed to create list");
        return;
      }
      // The POST committed. Select the new list and drop the old list's
      // selection immediately: a failed refresh must not orphan the list
      // (F15), and stale bulk selection must not act on invisible items
      // of the old list (F16).
      setCurrentListId(created.id);
      clearSelection();
      setNewListOpen(false);
      if (!(await refreshLists())) {
        // Keep the just-created list visible in the header even though the
        // list refresh failed; the next load reconciles with the server.
        setLists((prev) =>
          prev.some((l) => l.id === created.id) ? prev : [...prev, { id: created.id, name: created.name }]
        );
      }
    } finally {
      creatingList = false;
    }
  }

  async function doLogout() {
    try {
      await api.logout();
    } catch {
      // Offline or already-expired session: still re-lock locally so the
      // user can switch accounts instead of being trapped in the old view.
    }
    // Drop any in-flight notification fetch and the previous user's badge.
    notifSeq++;
    setUnreadCount(0);
    setNeedsAuth(true);
  }

  // ── Notifications ──────────────────────────────────────────────────

  async function fetchNotifications(): Promise<"ok" | "failed" | "stale"> {
    if (needsAuth()) return "stale";
    const seq = ++notifSeq;
    try {
      // Server-side per-user watermark (no localStorage): read it first,
      // then fetch the audit rows newer than it (F13).
      const lastRead = await getNotificationLastRead();
      const logs = await api.getNotifications(lastRead.lastRead ?? undefined);
      if (seq !== notifSeq) return "stale";
      setNotificationLogs(logs);
      setUnreadCount(logs.length);
      return "ok";
    } catch {
      if (seq !== notifSeq) return "stale";
      // Non-critical background feed: keep the last known state. The open
      // path reports the failure and refuses to mark the feed read (F14).
      return "failed";
    }
  }

  async function openNotifications() {
    // Opening awaits the fetch so the modal never shows stale/empty logs
    // and a failed fetch can never be marked read on close (F14).
    const result = await fetchNotifications();
    if (result === "stale") return;
    if (result === "failed") {
      flashStatus("Failed to load notifications");
      return;
    }
    notifLoaded = true;
    setNotifOpen(true);
  }

  async function closeNotifications() {
    const logs = notificationLogs();
    const loaded = notifLoaded;
    notifLoaded = false;
    // Invalidate in-flight polls before clearing so a late response cannot
    // put the badge back after the user read the feed (F14).
    notifSeq++;
    setNotifOpen(false);
    setUnreadCount(0);
    if (!loaded) return;
    // Advance the watermark to the newest entry actually shown, not "now":
    // events arriving while the modal is open stay unread. An empty feed
    // means there is nothing to mark.
    const newest = logs[0]?.created_at;
    if (!newest) return;
    try {
      await putNotificationLastRead(newest);
    } catch {
      // Best effort: a failed watermark write leaves the same entries
      // unread on the next poll — nothing is lost.
    }
  }

  // Fetch notifications whenever the gate CLEARS — covers both the boot
  // auth check AND the interactive login form, keyed on the transition so
  // it can't double-fire. The poll interval covers later refreshes.
  createEffect(on(needsAuth, (locked) => {
    if (!locked) fetchNotifications();
  }, { defer: true }));

  // Poll for new notifications every 60 seconds through the timers hook
  // (timers never live in a component body). The INITIAL fetch runs via
  // the gate-clear effect above — a direct call here raced needsAuth()
  // and self-skipped every load.
  onMount(() => {
    timers.startPolling(() => { void fetchNotifications(); }, NOTIFICATION_POLL_MS);
  });

  return (
    <main class="container app-container">
      <StatusMessage message={statusMessage()} />
      <Show when={offline()}>
        <OfflineBanner />
      </Show>

      <Show when={needsAuth()}>
        <AuthForm />
      </Show>

      <Show when={!needsAuth()}>
        <header class="mb-1h">
          <div class="list-header">
            <Show when={lists().length <= 1}
              fallback={
                <select class="list-select" onChange={e => {
                  setCurrentListId(Number(e.target.value));
                  clearSelection();
                }}>
                  <For each={lists()}>{l => <option value={String(l.id)} selected={l.id === currentListId()}>{l.name}</option>}</For>
                </select>
              }>
              <h1 class="no-mb">{currentListName()}</h1>
            </Show>
            <button type="button" class="outline list-edit-btn" onClick={openRename} title="Rename list">✏️</button>
            <NotificationsBell count={unreadCount()} onClick={openNotifications} />
            {currentListId() !== 1 && (
              <button type="button" class="outline list-edit-btn" onClick={() => setDeleteListId(currentListId())} title="Delete list">🗑️</button>
            )}
            <button type="button" class="outline list-edit-btn" onClick={() => { void doLogout(); }} title="Log out">Log out</button>
          </div>
          <button type="button" class="add-list-btn" onClick={() => setNewListOpen(true)}>Add new list</button>
        </header>

        <Show when={renameOpen()}>
          <PromptModal
            title="Edit list name"
            initialValue={currentListName()}
            onSave={saveListName}
            onCancel={() => setRenameOpen(false)}
          />
        </Show>

        <Show when={newListOpen()}>
          <PromptModal
            title="Add a new list"
            placeholder="List name"
            saveLabel="Create"
            onSave={createListNamed}
            onCancel={() => setNewListOpen(false)}
          />
        </Show>

        <Show when={deleteListId()}>
          <ConfirmModal
            variant="danger"
            message={`Permanently delete "${lists().find(l => l.id === deleteListId())?.name}" and all its items? This cannot be undone.`}
            onConfirm={doDeleteList}
            onCancel={() => setDeleteListId(null)}
          />
        </Show>

        <Show when={notifOpen()}>
          <NotificationsModal
            logs={notificationLogs()}
            onClose={() => { void closeNotifications(); }}
          />
        </Show>

        <section class="section-gap">
          <Scanner />
        </section>

        <section class="section-gap">
          <ManualAddForm listId={currentListId()} />
        </section>

        <section>
          <h3 class="mb-h">Inventory</h3>
          <ItemTable />
        </section>
      </Show>
    </main>
  );
}
