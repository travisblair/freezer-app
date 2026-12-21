// ── Camera mock for scanner specs ──────────────────────────────────────
// Headless browsers have no camera, so specs that exercise the real scanner
// UI stub the html5-qrcode hardware library at the module level. The fake
// exposes the decode callback the real library would call on a decoded
// frame; every line of app code (useCamera, useScanner, prompts, modals,
// API calls) still runs for real. Without this the old specs injected DOM
// by hand and could pass even if the scanner UI was deleted.

import { expect } from "@playwright/test";

const FAKE_HTML5_QRCODE = `
export class Html5Qrcode {
  constructor(elementId) {
    this.elementId = elementId;
    this.active = false;
    this.onSuccess = null;
  }
  async start(_cameraIdOrConfig, _config, onSuccess) {
    this.onSuccess = onSuccess;
    this.active = true;
    window.__freezerTestCamera = this;
  }
  async stop() {
    this.active = false;
    if (window.__freezerTestCamera === this) window.__freezerTestCamera = null;
  }
  clear() {}
}
`;

/** Route Vite's prebundled html5-qrcode module to the fake above. */
export async function installCameraMock(page) {
  // Vite dev serves the optimized dependency from
  // /node_modules/.vite/deps/html5-qrcode.js?v=<hash>.
  await page.route(/\/node_modules\/\.vite\/deps\/html5-qrcode\.js(\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: FAKE_HTML5_QRCODE,
    }),
  );
}

/** Wait until the fake camera is live, then deliver one decoded barcode. */
export async function simulateScan(page, barcode) {
  await expect(page.getByRole("button", { name: "Stop Camera" })).toBeVisible();
  await page.waitForFunction(
    () => window.__freezerTestCamera && window.__freezerTestCamera.active,
  );
  await page.evaluate((text) => {
    const cam = window.__freezerTestCamera;
    if (!cam || typeof cam.onSuccess !== "function") {
      throw new Error("fake camera is not scanning");
    }
    cam.onSuccess(text);
  }, barcode);
}
