import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "@solidjs/testing-library";
import {
  useAppTimers,
  BOOT_RETRY_DELAY_MS,
  NOTIFICATION_POLL_MS,
} from "./useAppTimers";
import type { AppTimers } from "./useAppTimers";

function Harness(props: { onHook: (t: AppTimers) => void }) {
  const timers = useAppTimers();
  // eslint-disable-next-line solid/reactivity -- test harness hands the hook controls back once; there is no reactive read to track
  props.onHook(timers);
  return <div data-testid="timers" />;
}

function renderTimers() {
  let timers: AppTimers | null = null;
  const view = render(() => <Harness onHook={(t) => { timers = t; }} />);
  if (!timers) throw new Error("useAppTimers harness did not run");
  return { timers: timers as AppTimers, unmount: view.unmount };
}

describe("useAppTimers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pins the app shell's retry backoff and poll cadence", () => {
    expect(BOOT_RETRY_DELAY_MS).toBe(2000);
    expect(NOTIFICATION_POLL_MS).toBe(60000);
  });

  it("delay resolves only after the requested time passes", async () => {
    vi.useFakeTimers();
    const { timers } = renderTimers();

    let resolved = false;
    const p = timers.delay(BOOT_RETRY_DELAY_MS).then(() => { resolved = true; });

    await vi.advanceTimersByTimeAsync(BOOT_RETRY_DELAY_MS - 1);
    expect(resolved).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(resolved).toBe(true);
  });

  it("cancels a pending delay on unmount without resolving it", async () => {
    // The boot retry loop awaits delay(); after unmount it must not wake up
    // and fire another authCheck against a disposed component.
    vi.useFakeTimers();
    const { timers, unmount } = renderTimers();

    let resolved = false;
    void timers.delay(BOOT_RETRY_DELAY_MS).then(() => { resolved = true; });
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(BOOT_RETRY_DELAY_MS * 2);
    expect(resolved).toBe(false);
  });

  it("polls at the interval, replaces an earlier poll, and stops on unmount", async () => {
    vi.useFakeTimers();
    const { timers, unmount } = renderTimers();
    const first = vi.fn();
    const second = vi.fn();

    timers.startPolling(first, NOTIFICATION_POLL_MS);
    await vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_MS);
    expect(first).toHaveBeenCalledTimes(1);

    // A second start must replace the first interval, not stack on it.
    timers.startPolling(second, NOTIFICATION_POLL_MS);
    await vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_MS);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_MS * 3);
    expect(second).toHaveBeenCalledTimes(4);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_MS * 3);
    expect(second).toHaveBeenCalledTimes(4);
  });

  it("stopPolling halts ticking without disposing the hook", async () => {
    vi.useFakeTimers();
    const { timers } = renderTimers();
    const tick = vi.fn();

    timers.startPolling(tick, NOTIFICATION_POLL_MS);
    await vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_MS);
    expect(tick).toHaveBeenCalledTimes(1);

    timers.stopPolling();
    await vi.advanceTimersByTimeAsync(NOTIFICATION_POLL_MS * 3);
    expect(tick).toHaveBeenCalledTimes(1);
  });
});
