import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@solidjs/testing-library";
import Scanner from "./Scanner";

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
    scan: vi.fn().mockResolvedValue({ action: "updated" }),
    create: vi.fn(),
    linkBarcode: vi.fn(),
    allShelves: vi.fn().mockResolvedValue([]),
  },
}));

beforeEach(() => {
  camMocks.start.mockReset();
  camMocks.start.mockResolvedValue(undefined);
  camMocks.stop.mockReset();
  camMocks.stop.mockResolvedValue(undefined);
});

describe("Scanner camera error retry (F19)", () => {
  it("keeps a Start Camera retry button visible after a camera error", async () => {
    camMocks.start.mockRejectedValueOnce(new Error("permission denied"));
    render(() => <Scanner />);

    fireEvent.click(screen.getByRole("button", { name: "Start Scanner" }));
    const startCamera = await screen.findByRole("button", { name: "Start Camera" });
    fireEvent.click(startCamera);

    await waitFor(() =>
      expect(screen.getByText(/Camera access denied/)).toBeTruthy(),
    );

    // The error must not replace the only control that can retry it.
    const retry = screen.getByRole("button", { name: "Start Camera" });
    expect(retry).toBeTruthy();

    // Retrying clears the error and enters scanning state.
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stop Camera" })).toBeTruthy(),
    );
    expect(screen.queryByText(/Camera access denied/)).toBeNull();
  });
});
