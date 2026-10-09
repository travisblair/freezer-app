import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "@solidjs/testing-library";
import { useScanner } from "./useScanner";
import type { ScannerControls } from "./useScanner";
import { api } from "../api";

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

describe("useScanner shelf resolution", () => {
  it("re-arms the shelf pick and scans a known in-stock item to its first shelf", async () => {
    vi.mocked(api.getItem).mockResolvedValue({
      found: true,
      item: {
        id: 1,
        name: "Eggs",
        shelves: [{ id: 1, itemId: 1, shelfId: 3, count: 2 }],
      },
    });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    // A leftover pick from a previous create flow must not leak through.
    hook!.setSelectedShelfId(2);
    const onDecode = await captureDecode(hook!);
    onDecode("REARM-1");

    await vi.waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith("REARM-1", "increment", 1, 3),
    );
    expect(hook!.selectedShelfId()).toBe(1);
  });

  it("scans a known out-of-stock item back to its remembered shelf", async () => {
    vi.mocked(api.getItem).mockResolvedValue({
      found: true,
      item: { id: 2, name: "Bacon", lastShelfId: 2 },
    });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const onDecode = await captureDecode(hook!);
    onDecode("REARM-2");

    await vi.waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith("REARM-2", "increment", 1, 2),
    );
    // The dropdown must not adopt the resolved shelf — next prompt starts
    // fresh at shelf 1.
    expect(hook!.selectedShelfId()).toBe(1);
  });

  it("scans a known out-of-stock item with no memory to shelf 1", async () => {
    vi.mocked(api.getItem).mockResolvedValue({
      found: true,
      item: { id: 3, name: "Bread" },
    });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());

    const onDecode = await captureDecode(hook!);
    onDecode("REARM-3");

    await vi.waitFor(() =>
      expect(api.scan).toHaveBeenCalledWith("REARM-3", "increment", 1, 1),
    );
  });
});
