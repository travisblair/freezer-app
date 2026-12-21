import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "@solidjs/testing-library";
import { useScanner } from "./useScanner";
import type { ScannerControls } from "./useScanner";
import { api } from "../api";
import { statusMessage } from "../store";
import type { Item, LookupResult } from "../types";
import { SCANNER_PROCESSING_TIMEOUT_MS } from "../constants";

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
  vi.mocked(api.getItem).mockReset();
  vi.mocked(api.getItem).mockResolvedValue({ found: false });
  vi.mocked(api.scan).mockReset();
  vi.mocked(api.scan).mockResolvedValue({ action: "updated" });
  vi.mocked(api.create).mockReset();
  vi.mocked(api.linkBarcode).mockReset();
  vi.mocked(api.allShelves).mockReset();
  vi.mocked(api.allShelves).mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Let a chain of resolved promises settle under real or fake timers. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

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

describe("useScanner existing-item shelf targeting (F17)", () => {
  const chicken: Item = {
    id: 7,
    name: "Chicken Breast",
    shelves: [{ id: 99, itemId: 7, shelfId: 2, count: 3 }],
  };

  it("links then scans onto the existing item's shelf, not selectedShelfId(1)", async () => {
    vi.mocked(api.getItem).mockResolvedValue({ found: false });
    vi.mocked(api.linkBarcode).mockResolvedValue(chicken);

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());
    const h = hook!;

    await h.toggleExpanded();
    const onDecode = await captureDecode(h);
    onDecode("LINK-SHELF-1");
    await vi.waitFor(() => expect(h.prompt()).not.toBeNull());

    h.handleOpenLinkModal();
    expect(h.linkBarcode()).toBe("LINK-SHELF-1");
    // The reported bug: scan submitted the re-armed shelf pick (1).
    h.setSelectedShelfId(1);
    h.setQuantity(2);

    await h.handleConfirmLink(7);

    expect(api.linkBarcode).toHaveBeenCalledWith(7, "LINK-SHELF-1");
    expect(api.scan).toHaveBeenCalledWith("LINK-SHELF-1", "increment", 2, 2);
  });

  it("resolves the DuplicateOffer scan onto the existing item's lastShelfId when out of stock", async () => {
    const outOfStock: Item = {
      id: 8,
      name: "Yogurt",
      shelves: [],
      lastShelfId: 4,
    };

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());
    const h = hook!;

    h.setDuplicateOffer({ barcode: "DUP-SHELF-4", existing: outOfStock });
    h.setQuantity(3);
    h.setSelectedShelfId(1);

    await h.handleDuplicateResolve("increment");

    expect(api.scan).toHaveBeenCalledWith("DUP-SHELF-4", "increment", 3, 4);
  });
});

describe("useScanner scan-response race (F4)", () => {
  it("drops a stale scan response that resolves after a newer scan", async () => {
    vi.useFakeTimers();
    let resolveA!: (v: LookupResult) => void;
    let resolveB!: (v: LookupResult) => void;
    const pendingA = new Promise<LookupResult>((res) => { resolveA = res; });
    const pendingB = new Promise<LookupResult>((res) => { resolveB = res; });
    vi.mocked(api.getItem).mockImplementation((barcode: string) => {
      if (barcode === "RACE-A") return pendingA;
      if (barcode === "RACE-B") return pendingB;
      return Promise.resolve({ found: false });
    });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    expect(hook).not.toBeNull();
    const h = hook!;

    await h.toggleExpanded();
    const onDecode = await captureDecode(h);

    onDecode("RACE-A");
    expect(api.getItem).toHaveBeenCalledWith("RACE-A");

    // The 5s processing timeout frees the scanner while A is still pending.
    vi.advanceTimersByTime(SCANNER_PROCESSING_TIMEOUT_MS + 1);
    onDecode("RACE-B");
    expect(api.getItem).toHaveBeenCalledWith("RACE-B");

    resolveB({ found: false });
    await flushMicrotasks();
    expect(h.prompt()).toEqual({ barcode: "RACE-B" });
    expect(h.scanPrompt()).toBeNull();

    // A resolves last with a known item — its stale prompt must not win.
    resolveA({ found: true, item: { id: 99, name: "Stale", shelves: [] } });
    await flushMicrotasks();

    expect(h.prompt()).toEqual({ barcode: "RACE-B" });
    expect(h.scanPrompt()).toBeNull();
  });
});

describe("useScanner collapse cleanup (F24)", () => {
  const sample: Item = {
    id: 1,
    name: "Eggs",
    shelves: [{ id: 1, itemId: 1, shelfId: 2, count: 1 }],
  };

  it("clears prompts and modals when collapsing the scanner", async () => {
    vi.mocked(api.getItem).mockResolvedValue({ found: false });

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());
    const h = hook!;

    await h.toggleExpanded();
    expect(h.expanded()).toBe(true);

    h.setScanPrompt({ barcode: "SCAN-P", item: sample });
    h.setDuplicateOffer({ barcode: "DUP-P", existing: sample });

    const onDecode = await captureDecode(h);
    onDecode("COLLAPSE-1");
    await vi.waitFor(() => expect(h.prompt()).not.toBeNull());
    h.handleOpenLinkModal();
    expect(h.linkBarcode()).toBe("COLLAPSE-1");

    onDecode("COLLAPSE-2");
    await vi.waitFor(() => expect(h.prompt()).not.toBeNull());
    expect(h.scanPrompt()).not.toBeNull();
    expect(h.duplicateOffer()).not.toBeNull();
    expect(h.linkBarcode()).toBe("COLLAPSE-1");

    await h.toggleExpanded(); // collapse

    expect(h.expanded()).toBe(false);
    expect(h.prompt()).toBeNull();
    expect(h.scanPrompt()).toBeNull();
    expect(h.linkBarcode()).toBeNull();
    expect(h.duplicateOffer()).toBeNull();
  });

  it("does not resurrect a prompt when an in-flight lookup resolves after collapse", async () => {
    let resolveLookup!: (v: LookupResult) => void;
    vi.mocked(api.getItem).mockReturnValue(
      new Promise<LookupResult>((res) => {
        resolveLookup = res;
      }),
    );

    let hook: ScannerControls | null = null;
    render(() => <TestHarness onHook={(c) => { hook = c; }} />);
    await vi.waitFor(() => expect(hook).not.toBeNull());
    const h = hook!;

    await h.toggleExpanded();
    const onDecode = await captureDecode(h);
    onDecode("COLLAPSE-INFLIGHT-1");
    expect(api.getItem).toHaveBeenCalledWith("COLLAPSE-INFLIGHT-1");

    await h.toggleExpanded(); // collapse while the lookup is pending
    expect(h.expanded()).toBe(false);

    resolveLookup({ found: true, item: sample });
    await flushMicrotasks();

    expect(h.prompt()).toBeNull();
    expect(h.scanPrompt()).toBeNull();
    expect(h.isProcessing()).toBe(false);
  });
});
