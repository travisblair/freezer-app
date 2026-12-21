import { createSignal } from "solid-js";
import { Html5Qrcode } from "html5-qrcode";

export interface CameraControls {
  scanning: () => boolean;
  starting: () => boolean;
  cameraError: () => string;
  startCamera: () => Promise<void>;
  stopCamera: () => Promise<void>;
  cleanup: () => void;
}

/**
 * Camera lifecycle management.
 * Handles starting/stopping the camera and exposing camera error state.
 */
export function useCamera(onScan: ((decodedText: string) => void) | null): CameraControls {
  const [scanning, setScanning] = createSignal(false);
  const [starting, setStarting] = createSignal(false);
  const [cameraError, setCameraError] = createSignal("");

  let scanner: Html5Qrcode | null = null;
  // Generation counter: a stop()/cleanup() during an in-flight start() bumps
  // it, so the superseded start can't flip scanning() true. The pending start
  // keeps its own instance handle so it can still stop the stream that comes
  // up when its start() promise resolves.
  let startGen = 0;

  async function startCamera() {
    // In-flight guard: scanning() only flips true AFTER start() resolves,
    // so a double-click during the permission prompt used to spawn a
    // second Html5Qrcode instance and orphan the first (un-stoppable).
    if (scanning() || starting()) return;
    const gen = ++startGen;
    setStarting(true);
    setCameraError("");
    // Local handle: stopCamera()/cleanup() null the shared scanner while a
    // start is pending (its stop() throws synchronously in NOT_STARTED), but
    // this generation still owns the stream that start() is bringing up.
    const instance = new Html5Qrcode("reader");
    scanner = instance;
    try {
      await instance.start(
        { facingMode: "environment" },
        {
          fps: 15,
          qrbox: (viewfinderWidth: number, viewfinderHeight: number) => {
            const size = Math.floor(Math.min(viewfinderWidth, viewfinderHeight) * 0.7);
            return { width: size, height: size };
          },
        },
        (decodedText: string) => {
          if (onScan) onScan(decodedText);
        },
        () => {},
      );
      if (gen !== startGen) {
        // Superseded by stopCamera()/cleanup() mid-start. html5-qrcode's
        // stop() throws synchronously while the start transition is still
        // NOT_STARTED, so the stop path couldn't release the stream then.
        // Now that start() settled the stream is live: stop it best-effort
        // or the camera indicator stays on with no remaining handle.
        if (scanner === instance) scanner = null;
        try {
          await instance.stop();
        } catch {
          // Best-effort: the scanner is abandoned and the component may be
          // unmounting, so a stop() failure has nowhere to surface.
        }
        return;
      }
      setScanning(true);
    } catch (err) {
      if (gen !== startGen) return; // superseded start failed; stale error
      if (scanner === instance) scanner = null;
      setCameraError(
        "Camera access denied or unavailable. Please grant camera permission or use manual entry.",
      );
      if (import.meta.env.DEV) console.error(err);
    } finally {
      if (gen === startGen) setStarting(false);
    }
  }

  async function stopCamera() {
    startGen++; // invalidate any in-flight start
    const s = scanner;
    scanner = null;
    if (s) {
      try { await s.stop(); } catch { /* ignore */ }
    }
    setScanning(false);
    setStarting(false);
  }

  function cleanup() {
    startGen++;
    const s = scanner;
    scanner = null;
    if (!s) return;
    try {
      // html5-qrcode's stop() throws synchronously when the scanner is not
      // SCANNING (pending or failed start), so a promise .catch() alone does
      // not guard unmount — and a throw here would break the caller's
      // remaining onCleanup work.
      const p = s.stop();
      Promise.resolve(p).catch(() => {
        // Best-effort cleanup on unmount: the component is being torn down
        // and the scanner is discarded, so a stop() failure has nowhere to
        // surface.
      });
    } catch {
      // Best-effort cleanup on unmount: a synchronous stop() throw must not
      // escape and abort the rest of the hook's cleanup.
    }
  }

  return { scanning, starting, cameraError, startCamera, stopCamera, cleanup };
}
