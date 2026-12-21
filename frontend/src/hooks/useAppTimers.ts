import { onCleanup } from "solid-js";

/** Delay between boot auth-check retries (three attempts total). */
export const BOOT_RETRY_DELAY_MS = 2000;
/** Background notification-feed poll interval. */
export const NOTIFICATION_POLL_MS = 60000;

export interface AppTimers {
  /** Resolves after `ms`; dropped (never resolved) if the owner disposes. */
  delay: (ms: number) => Promise<void>;
  /** Start (or replace) a repeating tick; cleared on owner cleanup. */
  startPolling: (fn: () => void, intervalMs: number) => void;
  stopPolling: () => void;
}

/**
 * The app shell's timers. Components render; timers live in hooks (enforced
 * by componentBannedGlobals in eslint.config.js), so App.tsx consumes this
 * instead of calling setTimeout/setInterval directly (F29).
 */
export function useAppTimers(): AppTimers {
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  const pendingDelays = new Set<ReturnType<typeof setTimeout>>();

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const id = setTimeout(() => {
        pendingDelays.delete(id);
        resolve();
      }, ms);
      pendingDelays.add(id);
    });
  }

  function stopPolling(): void {
    if (pollInterval !== null) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  }

  function startPolling(fn: () => void, intervalMs: number): void {
    // Replace rather than stack: a second start (e.g. a remount race) must
    // not leave the old interval ticking alongside the new one.
    stopPolling();
    pollInterval = setInterval(fn, intervalMs);
  }

  onCleanup(() => {
    // Unmount must not leave timers running. Pending delays are cleared
    // without resolving: an unmounted boot loop should not fire more
    // auth-check requests after its component is gone.
    for (const id of pendingDelays) clearTimeout(id);
    pendingDelays.clear();
    stopPolling();
  });

  return { delay, startPolling, stopPolling };
}
