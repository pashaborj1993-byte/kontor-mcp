import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AuditLog, memorySink } from "../src/audit.js";
import { LexwareClient } from "../src/client.js";
import type { WriteMode } from "../src/config.js";
import { createServer } from "../src/server.js";
import { mockFetch, noSleep, page } from "./mockFetch.js";

const CONTACT = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

function lexwareMock() {
  return mockFetch((call) => {
    const p = call.url.pathname;
    if (p === "/v1/profile") return { body: { organizationId: "org", companyName: "Bäckerei Müller GmbH", taxType: "net", smallBusiness: false } };
    if (p === "/v1/invoices" && call.method === "POST") return { body: { id: "11111111-1111-4111-8111-111111111111", resourceUri: "x", createdDate: "", updatedDate: "", version: 1 } };
    if (p === "/v1/contacts" && call.method === "POST") return { body: { id: "22222222-2222-4222-8222-222222222222", resourceUri: "x", createdDate: "", updatedDate: "", version: 1 } };
    if (p === "/v1/voucherlist") {
      const type = call.url.searchParams.get("voucherType");
      if (type?.startsWith("invoice"))
        return {
          body: page([
            { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", voucherType: "invoice", voucherStatus: "overdue", voucherNumber: "RE-1", voucherDate: "2026-10-01", dueDate: "2026-10-15", contactId: CONTACT, contactName: "ACME GmbH", totalAmount: 119, openAmount: 119, currency: "EUR" },
          ]),
        };
      return { body: page([]) };
    }
    if (p.startsWith("/v1/invoices/"))
      return { body: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", voucherStatus: "open", taxConditions: { taxType: "net" }, taxAmounts: [{ taxRatePercentage: 19, netAmount: 100, taxAmount: 19 }] } };
    return undefined;
  });
}

async function connect(writeMode: WriteMode, opts: { elicit?: "accept" | "decline" } = {}) {
  const fetch = lexwareMock();
  const sink = memorySink();
  const audit = new AuditLog(sink);
  const server = createServer({
    client: new LexwareClient({ apiKey: "test", fetch, sleep: noSleep }),
    audit,
    writeMode,
    today: () => new Date("2026-12-12T10:00:00Z"),
  });
  const client = new Client({ name: "test", version: "0" }, { capabilities: opts.elicit ? { elicitation: { form: {} } } : {} });
  const elicitations: string[] = [];
  if (opts.elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitations.push(req.params.message);
      return opts.elicit === "accept" ? { action: "accept", content: { approve: true } } : { action: "decline" };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = (res.content[0] as { text: string }).text;
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { res, json };
  };
  return { client, call, fetch, audit, elicitations };
}

const invoiceArgs = {
  contactId: CONTACT,
  voucherDate: "2026-12-12",
  lineItems: [{ name: "Brötchen-Abo Dezember", quantity: 30, unitName: "Lieferung", netUnitPrice: 12.5, taxRatePercentage: 7 }],
};

describe("read-only mode (default)", () => {
  it("does not expose any write tool", async () => {
    const { client } = await connect("off");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("lexware_get_profile");
    expect(names).toContain("kontor_open_items_report");
    expect(names.some((n) => n.includes("create") || n.includes("confirm"))).toBe(false);
  });

  it("marks every tool read-only", async () => {
    const { client } = await connect("off");
    for (const t of (await client.listTools()).tools) expect(t.annotations?.readOnlyHint, t.name).toBe(true);
  });

  it("returns the profile and an open-items report", async () => {
    const { call } = await connect("off");
    expect((await call("lexware_get_profile")).json.companyName).toBe("Bäckerei Müller GmbH");
    const report = (await call("kontor_open_items_report", { asOf: "2026-12-12" })).json;
    expect(report.totalOpen).toBe(119);
    expect(report.buckets["31_60"]).toBe(119);
  });

  it("computes a VAT summary from invoice details", async () => {
    const { call, fetch } = await connect("off");
    const r = (await call("kontor_vat_summary", { from: "2026-10-01", to: "2026-10-31" })).json;
    expect(r.byRate).toEqual([{ taxRatePercentage: 19, netAmount: 100, taxAmount: 19 }]);
    expect(fetch.calls.filter((c) => c.url.pathname.startsWith("/v1/invoices/"))).toHaveLength(1);
  });

  it("turns API errors into tool errors instead of crashing", async () => {
    const { call } = await connect("off");
    const { res } = await call("lexware_get_contact", { id: "99999999-9999-4999-8999-999999999999" });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/HTTP 404/);
  });
});

describe("draft mode, client without elicitation (two-step approval)", () => {
  it("stages the invoice, writes nothing, then executes once on confirm", async () => {
    const { call, fetch, audit } = await connect("draft");
    const staged = (await call("lexware_create_invoice", invoiceArgs)).json;
    expect(staged.status).toBe("pending_approval");
    expect(staged.irreversible).toBe(false);
    expect(staged.preview.estimatedTotals.gross).toMatch(/401,25/);
    expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    const pending = (await call("kontor_list_pending_actions")).json.pending;
    expect(pending).toHaveLength(1);

    const done = (await call("kontor_confirm_action", { actionId: staged.actionId })).json;
    expect(done.status).toBe("done");
    const posts = fetch.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url.searchParams.has("finalize")).toBe(false);
    expect((posts[0]!.body as any).lineItems[0].unitPrice).toEqual({ currency: "EUR", netAmount: 12.5, taxRatePercentage: 7 });

    // replay is impossible
    const again = await call("kontor_confirm_action", { actionId: staged.actionId });
    expect(again.res.isError).toBe(true);
    expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(1);

    expect(audit.tail(10).map((e) => e.event)).toEqual(["proposed", "approved", "executed"]);
    expect(audit.verify().ok).toBe(true);
  });

  it("ignores finalize=true because finalizing is disabled in draft mode", async () => {
    const { call, fetch } = await connect("draft");
    const staged = (await call("lexware_create_invoice", { ...invoiceArgs, finalize: true })).json;
    await call("kontor_confirm_action", { actionId: staged.actionId });
    expect(fetch.calls.find((c) => c.method === "POST")!.url.searchParams.has("finalize")).toBe(false);
  });

  it("cancel discards the action", async () => {
    const { call, fetch, audit } = await connect("draft");
    const staged = (await call("lexware_create_contact", { companyName: "Kiez Café UG" })).json;
    expect((await call("kontor_cancel_action", { actionId: staged.actionId })).json.cancelled).toBe(true);
    expect((await call("kontor_confirm_action", { actionId: staged.actionId })).res.isError).toBe(true);
    expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(audit.tail(5).map((e) => e.event)).toEqual(["proposed", "declined"]);
  });

  it("rejects invalid input before anything is staged", async () => {
    const { call } = await connect("draft");
    const { res } = await call("lexware_create_invoice", { ...invoiceArgs, lineItems: [{ name: "x", quantity: 1, netUnitPrice: 1, taxRatePercentage: 16 }] });
    expect(res.isError).toBe(true);
  });
});

describe("tool schemas", () => {
  it("publishes real JSON schemas for write tools (finalize only in full mode)", async () => {
    const full = (await (await connect("full")).client.listTools()).tools;
    const draft = (await (await connect("draft")).client.listTools()).tools;
    const props = (tools: typeof full, n: string) => Object.keys(tools.find((t) => t.name === n)!.inputSchema.properties ?? {});
    expect(props(full, "lexware_create_invoice")).toEqual(expect.arrayContaining(["contactId", "lineItems", "finalize"]));
    expect(props(draft, "lexware_create_invoice")).not.toContain("finalize");
    expect(props(draft, "lexware_create_contact")).toContain("companyName");
    expect(full.find((t) => t.name === "kontor_confirm_action")!.annotations?.destructiveHint).toBe(true);
  });
});

describe("approval through MCP elicitation", () => {
  it("asks the human and writes only after they accept", async () => {
    const { call, fetch, elicitations } = await connect("full", { elicit: "accept" });
    const r = (await call("lexware_create_invoice", { ...invoiceArgs, finalize: true })).json;
    expect(r.status).toBe("done");
    expect(r.approvedVia).toBe("elicitation");
    expect(elicitations[0]).toMatch(/FINALIZE/);
    expect(elicitations[0]).toMatch(/cannot be undone/);
    expect(fetch.calls.find((c) => c.method === "POST")!.url.searchParams.get("finalize")).toBe("true");
  });

  it("writes nothing when the human declines", async () => {
    const { call, fetch, audit } = await connect("draft", { elicit: "decline" });
    const r = (await call("lexware_create_contact", { companyName: "ACME GmbH" })).json;
    expect(r.status).toBe("declined");
    expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(audit.tail(5).map((e) => e.event)).toEqual(["proposed", "declined"]);
  });
});

describe("month_end_review prompt", () => {
  it("fills in the last day of the month", async () => {
    const { client } = await connect("off");
    const p = await client.getPrompt({ name: "month_end_review", arguments: { month: "2026-02" } });
    expect((p.messages[0]!.content as { text: string }).text).toContain("2026-02-28");
  });
});
