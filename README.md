# Kontor MCP

**A safe-by-default MCP server for Lexware Office (formerly lexoffice).** It lets Claude and other MCP clients read your German bookkeeping, build *Offene-Posten* and VAT reports, and draft invoices. Nothing is ever written without a human saying yes, and every write is recorded in a tamper-evident audit log.

[![CI](https://github.com/pashaborj1993-byte/kontor-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/pashaborj1993-byte/kontor-mcp/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue) ![License: MIT](https://img.shields.io/badge/license-MIT-green)

> *Kontor* is the old German word for a merchant's counting house.

---

## Why another Lexware Office server?

Several MCP servers for Lexware Office already exist (see [Landscape](#landscape-december-2026)). Most of them map the API one-to-one and leave safety to the client config: if a write tool is enabled, the model can call it. For bookkeeping that is risky. A finalized invoice gets a number and, under GoBD, can't be edited or deleted.

Kontor takes the opposite approach:

| | Typical API-wrapper server | Kontor |
|---|---|---|
| Default | All tools on | **Read-only.** Write tools aren't even registered. |
| Writes | Model calls `create-*` directly | **Human approval** via MCP elicitation, or a staged two-step flow |
| What gets executed | Whatever the model sends | The **frozen payload** the human previewed (SHA-256 pinned) |
| Finalizing invoices | A tool among others | Off unless `KONTOR_WRITE_MODE=full`, flagged as irreversible |
| Traceability | None | **Hash-chained JSONL audit log** with a verify tool |
| Rate limit (2 req/s) | Often 429s | Built-in scheduler + backoff on 429/5xx |
| Reports | Raw lists | **Aging report** (Offene Posten) and **VAT by rate** for UStVA prep |

## Tools

**Read (always available)**

| Tool | What it does |
|---|---|
| `lexware_get_profile` | Company, tax type, Kleinunternehmer flag |
| `lexware_search_contacts` | Search customers/vendors by name, email, number |
| `lexware_get_contact` | One contact in full |
| `lexware_list_vouchers` | The Belegliste: invoices, credit notes, quotations, purchase invoices… by type, status, date |
| `lexware_get_invoice` | Invoice with line items and tax amounts |
| `lexware_get_payment_status` | Open amount and payment items for any voucher |
| `kontor_open_items_report` | Open and overdue invoices per customer, aged into not due / 1–30 / 31–60 / 61–90 / 90+ days |
| `kontor_vat_summary` | Output VAT by rate (19 / 7 / 0 %) for a period, credit notes subtracted, reverse-charge and intra-EU listed separately |
| `kontor_audit_log` | Latest audit entries plus a chain-integrity check |

**Prompt:** `month_end_review` runs the VAT summary and open items for a month and drafts a German note for the Steuerberater, without writing anything.

**Write (only with `KONTOR_WRITE_MODE=draft` or `full`, always approval-gated)**

| Tool | What it does |
|---|---|
| `lexware_create_contact` | New customer and/or vendor |
| `lexware_create_invoice` | Invoice **draft** from net prices and German VAT rates, with Leistungsdatum or service period. In `full` mode, `finalize: true` is allowed and flagged as irreversible. |
| `kontor_confirm_action` | Executes a staged write (two-step flow only) |
| `kontor_cancel_action` | Discards a staged write |
| `kontor_list_pending_actions` | What's waiting for approval |

## How approval works

```mermaid
sequenceDiagram
    participant M as Model
    participant K as Kontor
    participant H as Human (client UI)
    participant L as Lexware Office
    M->>K: lexware_create_invoice(...)
    K->>K: validate, compute totals, audit "proposed"
    alt client supports elicitation
        K->>H: "Create draft invoice for ACME, 401,25 € gross?"
        H-->>K: approve / decline
    else no elicitation
        K-->>M: pending_approval + actionId + preview
        M->>H: shows preview, asks
        H-->>M: "yes"
        M->>K: kontor_confirm_action(actionId)  [client asks: destructive tool]
    end
    K->>L: POST /v1/invoices (exact previewed payload)
    K->>K: audit "approved", "executed"
```

1. **MCP elicitation (preferred).** If the client supports [elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation), the server asks the human directly. The model has no tool to bypass it.
2. **Two-step fallback.** Otherwise the write is *staged* and nothing is sent. `kontor_confirm_action` is annotated `destructiveHint: true`, so clients that confirm destructive tools prompt the human. Staged actions expire (default 10 minutes), run at most once, and execute the payload exactly as previewed.

Be honest with yourself about the fallback: if your client auto-approves every tool, the model could confirm on its own. Use a client with elicitation or per-tool approval for write modes, or keep the default read-only mode.

## Audit log

Each line in `kontor-audit.jsonl` holds `seq`, timestamp, event (`proposed`, `approved`, `declined`, `expired`, `executed`, `failed`), tool, summary, details and the SHA-256 of the previous line. Editing, deleting or reordering a line breaks the chain, and `kontor_audit_log` tells you where. The file is created with mode `600` and never contains your API key. It complements, and doesn't replace, Lexware Office's own history.

## Setup

1. In Lexware Office, create a Public API key: **Erweiterungen → Public API**.
2. Build:

   ```bash
   git clone https://github.com/pashaborj1993-byte/kontor-mcp.git
   cd kontor-mcp && npm ci && npm run build
   ```

3. Add it to your client.

   **Claude Desktop** (`claude_desktop_config.json`):

   ```json
   {
     "mcpServers": {
       "kontor": {
         "command": "node",
         "args": ["/absolute/path/to/kontor-mcp/dist/index.js"],
         "env": {
           "LEXWARE_API_KEY": "your-key",
           "KONTOR_WRITE_MODE": "off",
           "KONTOR_AUDIT_LOG": "/absolute/path/to/kontor-audit.jsonl"
         }
       }
     }
   }
   ```

   **Claude Code:**

   ```bash
   claude mcp add kontor -e LEXWARE_API_KEY=your-key -e KONTOR_WRITE_MODE=draft -- node /absolute/path/to/kontor-mcp/dist/index.js
   ```

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LEXWARE_API_KEY` | – (required) | Public API key. `LEXOFFICE_API_KEY` also works. |
| `KONTOR_WRITE_MODE` | `off` | `off` read-only · `draft` contacts + invoice drafts · `full` also finalizing |
| `KONTOR_AUDIT_LOG` | `./kontor-audit.jsonl` | Audit log path |
| `KONTOR_APPROVAL_TTL_SECONDS` | `600` | How long a staged write stays confirmable |
| `KONTOR_RPS` | `2` | Requests per second (Lexware's documented limit is 2) |
| `LEXWARE_BASE_URL` | `https://api.lexware.io` | API gateway |

## Example prompts

- *"Welche Kunden sind mehr als 30 Tage überfällig? Sortiere nach Betrag."*
- *"Give me VAT by rate for November 2026 and compare it with October."*
- *"Draft an invoice for Kiez Café: 30 bread deliveries at 12.50 € net, 7 % VAT, service period 1–30 November."*
- *"Run the month_end_review for 2026-11."*

## Development

```bash
npm ci
npm test          # 37 tests: client, audit chain, reports, invoice builder, full MCP round-trips
npm run typecheck
npm run build
```

The tests run against a mock of the Lexware Office API (`test/mockFetch.ts`) and connect a real MCP client to the server over an in-memory transport, including the elicitation path. They don't call the live API. Request and response shapes follow the [Lexware API documentation](https://developers.lexware.io/docs/).

```
src/
  index.ts      stdio entry point
  server.ts     tool and prompt registration
  client.ts     typed API client, rate limiter, retries
  approval.ts   elicitation + staged two-step approval
  audit.ts      hash-chained audit log
  reports.ts    open items aging, VAT summary
  invoice.ts    input validation and payload builder
  money.ts      cent arithmetic, Europe/Berlin dates
```

## Landscape (December 2026)

What existed when this was built, to be fair to prior work:

- **Lexware Office** has an official provider-run MCP server (XL plan only) and community servers, the largest being [jannikwempe/mcp-lexware-office](https://github.com/jannikwempe/mcp-lexware-office) with ~50 tools and config-based tool disabling. Hosted connectors exist from Composio, Apideck and others.
- **sevDesk** has several community servers and hosted connectors, no official one.
- **DATEV** has no official server. [klardaten](https://klardaten.com/en/products/mcp) offers a commercial one for DATEV modules, and `datev-extf-mcp` validates and writes EXTF booking files.

Kontor doesn't try to cover every endpoint. It focuses on what the others leave out: approval, auditability and bookkeeping reports.

## Limitations

- Covers contacts, invoices, credit notes (read), voucher list, payments and profile. No quotations or purchase-voucher writes yet.
- `kontor_vat_summary` is a working figure by voucher date (Sollversteuerung). It is not a UStVA and ignores input VAT, Istversteuerung and corrections.
- Not tested against a live account in CI. Run it in `off` mode first against your data.
- Not tax or legal advice.

## License

[MIT](LICENSE)
