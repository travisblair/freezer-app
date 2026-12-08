import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "@solidjs/testing-library";
import { useScanner } from "./useScanner";
import type { ScannerControls } from "./useScanner";
import { api } from "../api";
import { statusMessage } from "../store";
import type { Item } from "../types";

const camMocks = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("html5-qrcode", () => ({
  Html5Qrcode: class {
    start = camMocks.start;
    stop = camMocks.stop;
  },
}));

vi.mock("../api", () => ({
  api: {
    getItem: vi.fn().mockResolvedValue({ found: false }),
    scan: vi.fn().mockResolvedValue(undefined),
    create: vi.fn(),
    linkBarcode: vi.fn(),
    allShelves: vi.fn().mockResolvedValue([]),
  },
}));

function TestHarness(props: { onHook: (c: ScannerControls) => void }) {
  const controls = useScanner();
  // eslint-disable-next-line solid/reactivity -- test harness hands the hook controls back once; there is no reactive read to track
  props.onHook(controls);
  return <div data-testid="sc" />;
}

beforeEach(() => {
  vi.clearAllMocks();
  camMocks.start.mockResolvedValue(undefined);
  camMocks.stop.mockResolvedValue(undefined);
  vi.mocked(api.getItem).mockResolvedValue({ found: false });
  vi.mocked(api.scan).mockResolvedValue({ action: "updated" });
  vi.mocked(api.allShelves).mockResolvedValue([]);
});

/** Start the camera and return the html5-qrcode decode callback so tests
 *  can drive a barcode through the real scan flow. */
async function captureDecode(hook: ScannerControls): Promise<(text: string) => void> {
  await hook.startCamera();
  const call = camMocks.start.mock.calls.at(-1);
  if (!call) throw new Error("camera start was never called");
  return call[2] as (text: string) => void;
}

describe("useScanner 409 handling", () => {
  it("shows error feedback instead of a duplicate offer when the 409 carries no item", async () => {
    // UNIQUE-race fallback: 409 with no item. The old code rendered
    // DuplicateOffer with existing=undefined and threw mid-render.
    vi.mocked(api.create).mockRejectedValue(
      Object.assign(new Error("barcode already exists"), {
        status: 409,
        error: "barcode already exists",
      }),
    );

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    await hook!.handleCreateNew("Milk", 1);

    expect(hook!.duplicateOffer()).toBeNull();
    expect(hook!.feedback()?.type).toBe("error");
  });
});

describe("useScanner known-barcode shelf modal", () => {
  const eggs: Item = {
    id: 1,
    name: "Eggs",
    shelves: [{ id: 1, itemId: 1, shelfId: 3, count: 2 }],
  };

  it("opens the shelf prompt on a known barcode instead of auto-scanning", async () => {
    vi.mocked(api.getItem).mockResolvedValue({ found: true, item: eggs });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    await hook!.toggleExpanded();
    // A leftover pick from a previous create flow must not leak through.
    hook!.setSelectedShelfId(2);
    const onDecode = await captureDecode(hook!);
    onDecode("MODAL-1");

    await vi.waitFor(() => expect(hook!.scanPrompt()).not.toBeNull());
    expect(api.scan).not.toHaveBeenCalled();
    expect(hook!.scanPrompt()!.barcode).toBe("MODAL-1");
    expect(hook!.scanPrompt()!.item.name).toBe("Eggs");
    expect(camMocks.stop).toHaveBeenCalled();
    expect(hook!.scanning()).toBe(false);
    expect(hook!.selectedShelfId()).toBe(1);
  });

  it("confirms with the picked shelf, qty and decrement mode, then clears the prompt", async () => {
    vi.mocked(api.getItem).mockResolvedValue({ found: true, item: eggs });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    await hook!.toggleExpanded();
    hook!.setMode("decrement");
    hook!.setQuantity(2);
    const onDecode = await captureDecode(hook!);
    onDecode("MODAL-2");
    await vi.waitFor(() => expect(hook!.scanPrompt()).not.toBeNull());

    await hook!.handleConfirmScanShelf(5, 3);

    expect(api.scan).toHaveBeenCalledTimes(1);
    expect(api.scan).toHaveBeenCalledWith("MODAL-2", "decrement", 3, 5);
    expect(hook!.scanPrompt()).toBeNull();
    expect(hook!.feedback()?.type).toBe("success");
    expect(hook!.quantity()).toBe(1);
    // Success collapses the scanner like the other scan paths.
    expect(hook!.expanded()).toBe(false);
  });

  it("keeps the prompt open and flashes the error when the scan is rejected", async () => {
    vi.mocked(api.getItem).mockResolvedValue({ found: true, item: eggs });
    vi.mocked(api.scan).mockRejectedValue(
      Object.assign(new Error("not enough stock"), {
        status: 409,
        error: "Not enough stock to remove",
      }),
    );

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const onDecode = await captureDecode(hook!);
    onDecode("MODAL-3");
    await vi.waitFor(() => expect(hook!.scanPrompt()).not.toBeNull());

    await hook!.handleConfirmScanShelf(3, 9);

    expect(api.scan).toHaveBeenCalledTimes(1);
    expect(hook!.scanPrompt()).not.toBeNull();
    expect(hook!.scanPrompt()!.barcode).toBe("MODAL-3");
    expect(statusMessage()?.text).toBe("Not enough stock to remove");
  });
});
