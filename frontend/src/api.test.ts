import { describe, it, expect, vi, afterEach } from "vitest";
import { api } from "./api";

const jsonHeaders = {
  get: (name: string) => (name === "content-type" ? "application/json" : null),
};

function stubFetch() {
  const calls: string[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return { ok: true, status: 200, headers: jsonHeaders, json: async () => [] };
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("api.getNotifications wire contract", () => {
  it("never sends an actions filter — the feed must show every audited action", async () => {
    const calls = stubFetch();
    await api.getNotifications();
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("/api/notifications?");
    expect(calls[0]).toContain("limit=50");
    expect(calls[0]).not.toContain("actions=");
  });

  it("passes since through when provided and omits it otherwise", async () => {
    const calls = stubFetch();
    await api.getNotifications();
    expect(calls[0]).not.toContain("since=");
    await api.getNotifications("2026-09-29T00:00:00.000Z");
    expect(calls[1]).toContain("since=2026-09-29T00%3A00%3A00.000Z");
  });
});

describe("api item barcode route contract", () => {
  it("getItem uses the static /item/barcode/ prefix", async () => {
    const calls = stubFetch();
    await api.getItem("ABC-123");
    expect(calls).toEqual(["/api/item/barcode/ABC-123"]);
    await api.getItem("A/B C");
    expect(calls[1]).toBe("/api/item/barcode/A%2FB%20C");
  });

  it("deleteByBarcode uses the static /item/barcode/ prefix with DELETE", async () => {
    const calls: string[] = [];
    const methods: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(String(input));
        methods.push(init?.method ?? "GET");
        return {
          ok: true,
          status: 200,
          headers: jsonHeaders,
          json: async () => ({ deleted: true }),
        };
      }),
    );
    await api.deleteByBarcode("ABC-123");
    expect(calls).toEqual(["/api/item/barcode/ABC-123"]);
    expect(methods).toEqual(["DELETE"]);
  });
});
