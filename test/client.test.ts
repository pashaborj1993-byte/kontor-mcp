import { describe, expect, it } from "vitest";
import { LexwareApiError, LexwareClient } from "../src/client.js";
import { mockFetch, noSleep, page } from "./mockFetch.js";

describe("LexwareClient", () => {
  it("sends bearer auth and query params to the new api.lexware.io gateway", async () => {
    const f = mockFetch(() => ({ body: page([]) }));
    const c = new LexwareClient({ apiKey: "secret", fetch: f, sleep: noSleep });
    await c.listVouchers({ voucherType: "invoice", voucherStatus: "open,overdue", voucherDateFrom: "2026-01-01" });
    const call = f.calls[0]!;
    expect(call.url.origin).toBe("https://api.lexware.io");
    expect(call.url.pathname).toBe("/v1/voucherlist");
    expect(call.url.searchParams.get("voucherStatus")).toBe("open,overdue");
    expect(call.url.searchParams.get("voucherDateFrom")).toBe("2026-01-01");
    expect(call.url.searchParams.has("voucherDateTo")).toBe(false);
    expect(call.headers.Authorization).toBe("Bearer secret");
  });

  it("retries 429 using Retry-After, then succeeds", async () => {
    let n = 0;
    const sleeps: number[] = [];
    const f = mockFetch(() => (++n < 3 ? { status: 429, body: { message: "slow down" }, headers: { "retry-after": "1" } } : { body: { organizationId: "o", companyName: "Bäckerei Müller GmbH" } }));
    let t = 0;
    const c = new LexwareClient({ apiKey: "k", fetch: f, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
    const p = await c.getProfile();
    expect(p.companyName).toBe("Bäckerei Müller GmbH");
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it("does not retry 4xx and surfaces the API message", async () => {
    const f = mockFetch(() => ({ status: 400, body: { message: "Validation failed: voucherDate" } }));
    const c = new LexwareClient({ apiKey: "k", fetch: f, sleep: noSleep });
    await expect(c.createInvoice({}, false)).rejects.toBeInstanceOf(LexwareApiError);
    await expect(c.createInvoice({}, false)).rejects.toThrow(/Validation failed/);
    expect(f.calls).toHaveLength(2);
  });

  it("spaces requests to respect 2 req/s", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const f = mockFetch(() => ({ body: {} }));
    const c = new LexwareClient({
      apiKey: "k",
      fetch: f,
      requestsPerSecond: 2,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
    await Promise.all([c.getProfile(), c.getProfile(), c.getProfile()]);
    expect(f.calls).toHaveLength(3);
    expect(sleeps).toEqual([500, 500]);
  });

  it("follows voucherlist pagination", async () => {
    const f = mockFetch((call) => {
      const p = Number(call.url.searchParams.get("page"));
      return { body: page([{ id: `v${p}` }], p, 3) };
    });
    const c = new LexwareClient({ apiKey: "k", fetch: f, sleep: noSleep });
    const all = await c.listAllVouchers({ voucherType: "invoice", voucherStatus: "open" });
    expect(all.map((v) => v.id)).toEqual(["v0", "v1", "v2"]);
    expect(f.calls[0]!.url.searchParams.get("size")).toBe("250");
  });
});
