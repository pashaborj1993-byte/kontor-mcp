import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApprovalGate, type ApprovalOutcome, type Elicitor } from "./approval.js";
import type { AuditLog } from "./audit.js";
import { LexwareApiError, type LexwareClient } from "./client.js";
import type { WriteMode } from "./config.js";
import { buildContact, buildInvoice, contactInput, hasRecipient, invoiceInput, invoiceObject, recipientMessage } from "./invoice.js";
import { openItemsReport, vatSummary } from "./reports.js";

export const VERSION = "0.1.0";

export interface ServerDeps {
  client: LexwareClient;
  audit: AuditLog;
  writeMode: WriteMode;
  approvalTtlMs?: number;
  today?: () => Date;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  const message =
    err instanceof LexwareApiError
      ? `Lexware Office rejected the request (HTTP ${err.status}). ${err.body.slice(0, 800)}`
      : err instanceof Error
        ? err.message
        : String(err);
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return fail(err);
  }
}

export function createServer(deps: ServerDeps): McpServer {
  const { client, audit, writeMode } = deps;
  const today = deps.today ?? (() => new Date());
  const gate = new ApprovalGate(audit, deps.approvalTtlMs ?? 600_000);

  const server = new McpServer(
    { name: "kontor-mcp", version: VERSION },
    {
      capabilities: { tools: {}, prompts: {} },
      instructions:
        "Kontor connects to a German company's Lexware Office (lexoffice) account. Read tools are safe. " +
        `Write mode is "${writeMode}". Every write needs a human's approval: either the server asks the user directly, ` +
        "or the write tool returns a pending actionId that must be shown to the user and only confirmed with kontor_confirm_action after the user explicitly agrees. " +
        "Never confirm an action the user has not approved in this conversation. Amounts are EUR. Reports are working figures, not tax advice.",
    },
  );

  /** Uses MCP elicitation if the connected client supports it. */
  const elicitor = (): Elicitor | undefined => {
    if (!server.server.getClientCapabilities()?.elicitation) return undefined;
    return async (message) => {
      const res = await server.server.elicitInput({
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          properties: { approve: { type: "boolean", title: "Approve this write to Lexware Office", default: false } },
          required: ["approve"],
        },
      });
      return res.action === "accept" && res.content?.approve === true ? "approved" : "declined";
    };
  };

  const outcomeToResult = <R>(outcome: ApprovalOutcome<R>): CallToolResult => {
    if (outcome.status === "executed") return ok({ status: "done", approvedVia: outcome.via, result: outcome.result });
    if (outcome.status === "declined") return ok({ status: "declined", message: "The user declined. Nothing was written." });
    const a = outcome.action;
    return ok({
      status: "pending_approval",
      actionId: a.id,
      expiresAt: new Date(a.expiresAt).toISOString(),
      irreversible: a.irreversible,
      summary: a.summary,
      preview: a.preview,
      nextStep:
        "Show this preview to the user and ask for explicit approval. Only if they say yes, call kontor_confirm_action with this actionId. Nothing has been sent to Lexware Office yet.",
    });
  };

  // ───────────────────────────── Read tools ─────────────────────────────

  server.registerTool(
    "lexware_get_profile",
    {
      title: "Company profile",
      description: "Returns the connected Lexware Office organisation: company name, tax type, small-business (Kleinunternehmer) flag.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => guarded(async () => ok(await client.getProfile())),
  );

  server.registerTool(
    "lexware_search_contacts",
    {
      title: "Search contacts",
      description: "Search customers and vendors. name/email need at least 3 characters and match substrings.",
      inputSchema: {
        name: z.string().min(3).optional(),
        email: z.string().min(3).optional(),
        number: z.number().int().optional().describe("Customer or vendor number"),
        role: z.enum(["customer", "vendor"]).optional(),
        page: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ name, email, number, role, page }) =>
      guarded(async () => {
        const res = await client.listContacts({
          name,
          email,
          number,
          customer: role === "customer" ? true : undefined,
          vendor: role === "vendor" ? true : undefined,
          page,
          size: 25,
        });
        return ok({
          page: res.number,
          totalPages: res.totalPages,
          totalElements: res.totalElements,
          contacts: res.content.map((c) => ({
            id: c.id,
            name: c.company?.name ?? [c.person?.firstName, c.person?.lastName].filter(Boolean).join(" "),
            customerNumber: c.roles.customer?.number,
            vendorNumber: c.roles.vendor?.number,
            email: Object.values(c.emailAddresses ?? {}).flat()[0],
            archived: c.archived ?? false,
          })),
        });
      }),
  );

  server.registerTool(
    "lexware_get_contact",
    {
      title: "Get contact",
      description: "Full details of one contact by id.",
      inputSchema: { id: z.uuid() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ id }) => guarded(async () => ok(await client.getContact(id))),
  );

  server.registerTool(
    "lexware_list_vouchers",
    {
      title: "List vouchers",
      description:
        "Search the Belegliste: invoices, credit notes, quotations, purchase invoices and more, filtered by type, status and date range.",
      inputSchema: {
        voucherType: z
          .array(z.enum(["invoice", "salesinvoice", "creditnote", "salescreditnote", "purchaseinvoice", "purchasecreditnote", "downpaymentinvoice", "quotation", "orderconfirmation", "deliverynote"]))
          .min(1)
          .default(["invoice"]),
        voucherStatus: z
          .array(z.enum(["draft", "open", "overdue", "paid", "paidoff", "voided", "transferred", "sepadebit", "accepted", "rejected", "unchecked"]))
          .min(1)
          .default(["open", "overdue"]),
        from: isoDate.optional().describe("voucherDate from (inclusive)"),
        to: isoDate.optional().describe("voucherDate to (inclusive)"),
        contactName: z.string().optional(),
        page: z.number().int().min(0).default(0),
        size: z.number().int().min(1).max(250).default(50),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) =>
      guarded(async () => {
        const res = await client.listVouchers({
          voucherType: a.voucherType.join(","),
          voucherStatus: a.voucherStatus.join(","),
          voucherDateFrom: a.from,
          voucherDateTo: a.to,
          contactName: a.contactName,
          page: a.page,
          size: a.size,
        });
        return ok({ page: res.number, totalPages: res.totalPages, totalElements: res.totalElements, vouchers: res.content });
      }),
  );

  server.registerTool(
    "lexware_get_invoice",
    {
      title: "Get invoice",
      description: "Full invoice with line items, tax amounts and totals.",
      inputSchema: { id: z.uuid() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ id }) => guarded(async () => ok(await client.getInvoice(id))),
  );

  server.registerTool(
    "lexware_get_payment_status",
    {
      title: "Payment status",
      description: "Open amount, payment status and payment items (bank, cash, offsets) for any voucher id.",
      inputSchema: { voucherId: z.uuid() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ voucherId }) => guarded(async () => ok(await client.getPayments(voucherId))),
  );

  server.registerTool(
    "kontor_open_items_report",
    {
      title: "Open items (Offene Posten)",
      description:
        "Accounts-receivable aging: all open and overdue sales invoices grouped by customer, with buckets not due / 1–30 / 31–60 / 61–90 / 90+ days overdue. Use it to plan reminders (Mahnungen).",
      inputSchema: { asOf: isoDate.optional().describe("Reference date, defaults to today") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ asOf }) =>
      guarded(async () => {
        const vouchers = await client.listAllVouchers({ voucherType: "invoice,downpaymentinvoice", voucherStatus: "open,overdue" });
        return ok(openItemsReport(vouchers, asOf ? new Date(`${asOf}T12:00:00Z`) : today()));
      }),
  );

  server.registerTool(
    "kontor_vat_summary",
    {
      title: "VAT by rate (USt-Übersicht)",
      description:
        "Output VAT by rate (19 %, 7 %, 0 %) for sales invoices and credit notes in a date range. Working figures to prepare a UStVA with your Steuerberater, not a filing.",
      inputSchema: {
        from: isoDate,
        to: isoDate,
        maxDocuments: z.number().int().min(1).max(1000).default(300).describe("Safety cap: each document is one API call at 2 req/s"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ from, to, maxDocuments }) =>
      guarded(async () => {
        if (from > to) throw new Error("from must be on or before to");
        const status = "open,overdue,paid,paidoff";
        const [invoices, credits] = await Promise.all([
          client.listAllVouchers({ voucherType: "invoice", voucherStatus: status, voucherDateFrom: from, voucherDateTo: to }),
          client.listAllVouchers({ voucherType: "creditnote", voucherStatus: status, voucherDateFrom: from, voucherDateTo: to }),
        ]);
        const all = [...invoices.map((v) => ({ v, sign: 1 as const })), ...credits.map((v) => ({ v, sign: -1 as const }))];
        if (all.length > maxDocuments) {
          throw new Error(`${all.length} documents in range, above maxDocuments=${maxDocuments}. Narrow the range or raise the cap (≈${Math.ceil(all.length / 2)} s at the API limit).`);
        }
        const docs = [];
        for (const { v, sign } of all) {
          const doc = sign === 1 ? await client.getInvoice(v.id) : await client.getCreditNote(v.id);
          docs.push({ doc, sign });
        }
        return ok(vatSummary(docs, from, to));
      }),
  );

  server.registerTool(
    "kontor_audit_log",
    {
      title: "Audit log",
      description: "Shows the latest entries of Kontor's hash-chained audit log of proposed, approved and executed writes, and verifies the chain is intact.",
      inputSchema: { last: z.number().int().min(1).max(200).default(20) },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ last }) => guarded(async () => ok({ integrity: audit.verify(), entries: audit.tail(last) })),
  );

  server.registerPrompt(
    "month_end_review",
    {
      title: "Month-end review",
      description: "Walks through open items and VAT for a month and drafts a short summary for the Steuerberater.",
      argsSchema: { month: z.string().regex(/^\d{4}-\d{2}$/).describe("YYYY-MM") },
    },
    ({ month }) => {
      const [y, m] = month.split("-").map(Number) as [number, number];
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Do a month-end review for ${month}. 1) Call kontor_vat_summary from ${month}-01 to ${month}-${String(lastDay).padStart(2, "0")}. ` +
                `2) Call kontor_open_items_report. 3) List customers more than 30 days overdue and suggest which need a reminder. ` +
                `4) Write a short German summary for the Steuerberater. Do not create or change anything in Lexware Office.`,
            },
          },
        ],
      };
    },
  );

  // ───────────────────────────── Write tools ─────────────────────────────
  // Not registered at all in "off" mode, so the model cannot even try.

  if (writeMode === "off") return server;

  server.registerTool(
    "lexware_create_contact",
    {
      title: "Create contact (needs approval)",
      description: "Creates a customer and/or vendor. Requires human approval before anything is written.",
      inputSchema: contactInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async () => {
        const payload = buildContact(input);
        const name = input.companyName ?? [input.firstName, input.lastName].filter(Boolean).join(" ");
        const outcome = await gate.run({
          tool: "lexware_create_contact",
          summary: `Create ${input.role} contact "${name}"`,
          preview: payload,
          payload,
          execute: () => client.createContact(payload),
          elicit: elicitor(),
        });
        return outcomeToResult(outcome);
      }),
  );

  const createInvoiceSchema =
    writeMode === "full"
      ? invoiceObject
          .extend({ finalize: z.boolean().default(false).describe("true = finalize now (gets a number, legally binding, cannot be deleted). Default: draft.") })
          .refine(hasRecipient, recipientMessage)
      : invoiceInput;

  server.registerTool(
    "lexware_create_invoice",
    {
      title: writeMode === "full" ? "Create invoice (needs approval)" : "Create invoice draft (needs approval)",
      description:
        (writeMode === "full"
          ? "Creates an invoice as a draft, or finalized if finalize=true. "
          : "Creates an invoice draft (finalizing is disabled in this server's configuration). ") +
        "Net prices in EUR, VAT 19/7/0 %. Requires human approval before anything is written.",
      inputSchema: createInvoiceSchema,
      annotations: { readOnlyHint: false, destructiveHint: writeMode === "full", idempotentHint: false, openWorldHint: true },
    },
    (input: z.infer<typeof invoiceInput> & { finalize?: boolean }) =>
      guarded(async () => {
        const finalize = writeMode === "full" && input.finalize === true;
        const { payload, preview } = buildInvoice(input, today());
        const outcome = await gate.run({
          tool: "lexware_create_invoice",
          summary: `${finalize ? "Create and FINALIZE" : "Create draft"} invoice for ${preview.recipient}, ${preview.estimatedTotals.gross} gross`,
          preview: { ...preview, finalize },
          payload: { payload, finalize },
          irreversible: finalize,
          execute: () => client.createInvoice(payload, finalize),
          elicit: elicitor(),
        });
        return outcomeToResult(outcome);
      }),
  );

  server.registerTool(
    "kontor_confirm_action",
    {
      title: "Confirm a pending write",
      description:
        "Executes a write that a create tool staged. ONLY call this after the user has seen the preview and explicitly approved it in this conversation.",
      inputSchema: { actionId: z.uuid() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ actionId }) =>
      guarded(async () => {
        const { action, result } = await gate.confirm(actionId);
        return ok({ status: "done", summary: action.summary, result });
      }),
  );

  server.registerTool(
    "kontor_cancel_action",
    {
      title: "Cancel a pending write",
      description: "Discards a staged write without executing it.",
      inputSchema: { actionId: z.uuid() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ actionId }) => guarded(async () => ok({ cancelled: gate.cancel(actionId) })),
  );

  server.registerTool(
    "kontor_list_pending_actions",
    {
      title: "List pending writes",
      description: "Staged writes waiting for approval, with their previews and expiry.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => guarded(async () => ok({ pending: gate.list().map((a) => ({ ...a, expiresAt: new Date(a.expiresAt).toISOString(), createdAt: new Date(a.createdAt).toISOString() })) })),
  );

  return server;
}
