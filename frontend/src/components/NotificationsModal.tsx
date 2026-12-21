import { For, Show } from "solid-js";
import type { AuditLog } from "../types";
import BaseModal from "./BaseModal";

interface Props {
  logs: AuditLog[];
  onClose: () => void;
}

/* ── Notification watermark transport ──────────────────────────────────
 * The read watermark is server-side and per-user (GET/PUT
 * /api/notifications/last_read), replacing the old localStorage key. These
 * two helpers belong in src/api.ts (the transport layer), but api.ts is
 * outside this work item's file ownership; they mirror its credentials and
 * 401 contract here until the shared transport module gains them. */
async function notifRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    // eslint-disable-next-line no-restricted-globals -- api.ts is outside this work item's owned files; move these helpers there when touching it
    res = await fetch(`/api${path}`, {
      ...options,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(options.headers as Record<string, string> | undefined),
      },
    });
  } catch {
    throw new Error("Network error");
  }
  if (res.status === 401) {
    const body = await res.json().catch(() => ({
      // Degradation plan: a non-JSON 401 still throws the 401 below; the
      // auth-required event fires only when the body marks Unauthorized.
    })) as { error?: string };
    if (body.error === "Unauthorized") {
      window.dispatchEvent(new CustomEvent("freezer:auth-required"));
    }
    throw Object.assign(new Error(body.error || "Unauthorized"), { status: 401 });
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({
      // Degradation plan: a non-JSON error body falls back to HTTP <status>.
    })) as { error?: string };
    throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status });
  }
  // PUT /last_read answers 204 No Content — there is no JSON body to parse.
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/** Session user's server-side watermark, or null when never marked read. */
export function getNotificationLastRead(): Promise<{ lastRead: string | null }> {
  return notifRequest<{ lastRead: string | null }>("/notifications/last_read");
}

/** Advance the session user's watermark to an RFC3339 timestamp. */
export function putNotificationLastRead(lastRead: string): Promise<void> {
  return notifRequest<void>("/notifications/last_read", {
    method: "PUT",
    body: JSON.stringify({ lastRead }),
  });
}

/** Maps action codes to human-readable descriptions. */
function formatAction(log: AuditLog): string {
  try {
    const details = JSON.parse(log.details || "{}");
    switch (log.action) {
      case "scan":
        return `scanned ${details.mode === "decrement" ? "−" : "+"}${details.quantity} ${log.entity_name || "item"} in ${details.shelf || "?"}`;
      case "restock":
        return `restocked +${details.quantity} ${log.entity_name || "item"} in ${details.shelf || "?"}`;
      case "create":
        return `added ${log.entity_name}`;
      case "update":
        return `renamed ${log.entity_name}`;
      case "delete":
        return `removed ${log.entity_name}`;
      case "bulk_delete":
        return `removed ${log.entity_name}`;
      case "hard_delete":
        return `permanently deleted ${log.entity_name}`;
      case "link_barcode":
        return `linked barcode to ${log.entity_name}`;
      case "move":
        return `moved ${log.entity_name} (${details.qty}) from ${details.from_shelf} → ${details.to_shelf}`;
      case "set_count":
        return `set count to ${details.count} for ${log.entity_name || "item"}`;
      case "shelf_create":
        return `created shelf "${log.entity_name}"`;
      case "shelf_update":
        return `renamed shelf "${log.entity_name}"`;
      case "shelf_delete":
        return `deleted shelf "${log.entity_name}"`;
      case "list_create":
        return `created list "${log.entity_name}"`;
      case "list_update":
        return `renamed list "${log.entity_name}"`;
      case "list_delete":
        return `deleted list "${log.entity_name}"`;
      default:
        return log.action;
    }
  } catch {
    return log.action;
  }
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export default function NotificationsModal(props: Props) {
  return (
    <BaseModal title="Recent Activity" onClose={props.onClose}>
      <div class="notif-list">
        <For each={props.logs}>
          {(log) => (
            <div class="notif-entry">
              <div class="notif-entry-header">
                <span class="notif-user">{log.user_name || "Unknown"}</span>
                <span class="notif-time">{relativeTime(log.created_at)}</span>
              </div>
              <div class="notif-detail">{formatAction(log)}</div>
            </div>
          )}
        </For>
        <Show when={props.logs.length === 0}>
          <p class="notif-empty">No activity yet</p>
        </Show>
      </div>
    </BaseModal>
  );
}
