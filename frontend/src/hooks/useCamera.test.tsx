import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "@solidjs/testing-library";
import { useCamera } from "./useCamera";
import type { CameraControls } from "./useCamera";

const mocks = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  instances: [] as Array<{ active: boolean; trackStop: ReturnType<typeof vi.fn> }>,
}));

vi.mock("html5-qrcode", () => ({
  Html5Qrcode: class {
    active = false;
    trackStop = vi.fn();
    constructor() {
      mocks.instances.push(this);
    }
    async start(...args: unknown[]) {
      await mocks.start(...args);
      // The stream is live once start() resolves.
      this.active = true;
    }
    stop() {
      // Mirrors html5-qrcode: stop() throws synchronously when the scanner
      // is not SCANNING (start still pending or never completed).
      if (!this.active) {
        throw new Error("Cannot stop, scanner is not running or paused.");
      }
      mocks.stop();
      this.active = false;
      this.trackStop();
      return Promise.resolve();
    }
  },
}));

function TestHarness(props: { onHook: (c: CameraControls) => void }) {
  const controls = useCamera(null);
  // eslint-disable-next-line solid/reactivity -- test harness hands the hook controls back once; there is no reactive read to track
  props.onHook(controls);
  return <div data-testid="cam" />;
}

describe("useCamera", () => {
  beforeEach(() => {
    mocks.start.mockReset();
    mocks.start.mockResolvedValue(undefined);
    mocks.stop.mockReset();
    mocks.stop.mockResolvedValue(undefined);
    mocks.instances.length = 0;
  });

  it("ignores a second start while the first is still starting", async () => {
    // scanning() only flips true AFTER start() resolves, so without the
    // in-flight guard a double-click during the permission prompt used to
    // spawn a second (orphaned) Html5Qrcode instance.
    let resolveStart!: () => void;
    mocks.start.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveStart = res;
        }),
    );

    let hook: CameraControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const p1 = hook!.startCamera();
    const p2 = hook!.startCamera(); // must no-op while starting
    resolveStart();
    await Promise.all([p1, p2]);

    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(hook!.scanning()).toBe(true);
  });

  it("stops the stream when stopped mid-start once the pending start resolves", async () => {
    // Regression: stopping during the permission prompt used to null the
    // scanner after its synchronous NOT_STARTED stop() throw, then the
    // pending start returned on the generation guard without stopping the
    // now-live stream — camera stays on with no handle left to stop it.
    let resolveStart!: () => void;
    mocks.start.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveStart = res;
        }),
    );

    let hook: CameraControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const p = hook!.startCamera();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    const instance = mocks.instances.at(-1)!;

    await hook!.stopCamera(); // pending start: stop() throws synchronously, swallowed
    expect(instance.active).toBe(false);

    resolveStart();
    await p;

    expect(instance.active).toBe(false);
    expect(instance.trackStop).toHaveBeenCalledTimes(1);
  });

  it("cleanup swallows a synchronous stop() throw", async () => {
    // html5-qrcode's stop() throws synchronously when not SCANNING; a bare
    // promise .catch() in cleanup let that throw escape and abort the rest
    // of the hook's onCleanup.
    let hook: CameraControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    await hook!.startCamera();
    mocks.stop.mockImplementationOnce(() => {
      throw new Error("Cannot stop, scanner is not running or paused.");
    });

    expect(() => hook!.cleanup()).not.toThrow();
    expect(mocks.stop).toHaveBeenCalledTimes(1);
  });

  it("cleanup during a pending start does not throw and releases the late stream", async () => {
    let resolveStart!: () => void;
    mocks.start.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveStart = res;
        }),
    );

    let hook: CameraControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const p = hook!.startCamera();
    const instance = mocks.instances.at(-1)!;

    expect(() => hook!.cleanup()).not.toThrow();

    resolveStart();
    await p;

    expect(instance.trackStop).toHaveBeenCalledTimes(1);
  });
});
