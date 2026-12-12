/**
 * Thin, typed client for the Lexware Office (formerly lexoffice) Public API.
 *
 * - Respects the documented 2 requests/second limit with a small scheduler.
 * - Retries HTTP 429 and 5xx with exponential backoff.
 * - `fetch` is injectable so the whole client runs against mocks in tests.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface Page<T> {
  content: T[];
  totalPages: number;
  totalElements: number;
  number: number;
  size: number;
  first: boolean;
  last: boolean;
}

export interface Profile {
  organizationId: string;
  companyName: string;
  taxType?: string;
  smallBusiness?: boolean;
  [key: string]: unknown;
}

export interface Contact {
  id: string;
  version: number;
  roles: { customer?: { number?: number }; vendor?: { number?: number } };
  company?: { name: string; taxNumber?: string; vatRegistrationId?: string };
  person?: { salutation?: string; firstName?: string; lastName: string };
  emailAddresses?: Record<string, string[]>;
  archived?: boolean;
  [key: string]: unknown;
}

export type VoucherType =
  | "salesinvoice"
  | "salescreditnote"
  | "purchaseinvoice"
  | "purchasecreditnote"
  | "invoice"
  | "downpaymentinvoice"
  | "creditnote"
  | "orderconfirmation"
  | "quotation"
  | "deliverynote";

export type VoucherStatus = "draft" | "open" | "overdue" | "paid" | "paidoff" | "voided" | "transferred" | "sepadebit" | "accepted" | "rejected" | "unchecked";

export interface VoucherListItem {
  id: string;
  voucherType: string;
  voucherStatus: string;
  voucherNumber?: string;
  voucherDate: string;
  dueDate?: string | null;
  contactId?: string | null;
  contactName?: string;
  totalAmount: number;
  openAmount?: number;
  currency: string;
  archived?: boolean;
}

export interface LineItem {
  type: "custom" | "material" | "service" | "text";
  name: string;
  description?: string;
  quantity?: number;
  unitName?: string;
  unitPrice?: { currency: string; netAmount?: number; grossAmount?: number; taxRatePercentage: number };
  discountPercentage?: number;
  lineItemAmount?: number;
}

export interface Invoice {
  id: string;
  voucherNumber?: string;
  voucherStatus: string;
  voucherDate: string;
  dueDate?: string;
  address: { contactId?: string; name?: string; countryCode?: string; [k: string]: unknown };
  lineItems: LineItem[];
  totalPrice: { currency: string; totalNetAmount: number; totalGrossAmount: number; totalTaxAmount: number };
  taxAmounts?: { taxRatePercentage: number; taxAmount: number; netAmount: number }[];
  taxConditions?: { taxType: string };
  [key: string]: unknown;
}

export interface CreateResult {
  id: string;
  resourceUri: string;
  createdDate: string;
  updatedDate: string;
  version: number;
}

export interface PaymentStatus {
  openAmount: number;
  currency: string;
  paymentStatus: "balanced" | "openRevenue" | "openExpense" | string;
  voucherType: string;
  voucherStatus: string;
  paidDate?: string;
  paymentItems?: { paymentItemType: string; postingDate: string; amount: number; currency: string }[];
}

export class LexwareApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    public readonly path: string,
  ) {
    super(`Lexware Office API ${status} on ${path}: ${body.slice(0, 500)}`);
    this.name = "LexwareApiError";
  }
}

export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  requestsPerSecond?: number;
  fetch?: FetchLike;
  maxRetries?: number;
  /** Override for tests; defaults to setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class LexwareClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private nextSlot = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: ClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "https://api.lexware.io").replace(/\/+$/, "");
    this.minIntervalMs = 1000 / Math.max(0.1, opts.requestsPerSecond ?? 2);
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = opts.maxRetries ?? 4;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  /** Serialises calls so they are spaced at least `minIntervalMs` apart. */
  private throttle(): Promise<void> {
    const run = this.queue.then(async () => {
      const wait = this.nextSlot - this.now();
      if (wait > 0) await this.sleep(wait);
      this.nextSlot = Math.max(this.now(), this.nextSlot) + this.minIntervalMs;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async request<T>(method: "GET" | "POST" | "PUT", path: string, opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    for (let attempt = 0; ; attempt++) {
      await this.throttle();
      const res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      if (res.ok) {
        const text = await res.text();
        return (text ? JSON.parse(text) : {}) as T;
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
        await this.sleep(backoff);
        continue;
      }
      throw new LexwareApiError(res.status, await res.text(), path);
    }
  }

  getProfile() {
    return this.request<Profile>("GET", "/v1/profile");
  }

  listContacts(filter: { name?: string; email?: string; number?: number; customer?: boolean; vendor?: boolean; page?: number; size?: number }) {
    return this.request<Page<Contact>>("GET", "/v1/contacts", { query: { ...filter } });
  }

  getContact(id: string) {
    return this.request<Contact>("GET", `/v1/contacts/${encodeURIComponent(id)}`);
  }

  createContact(body: unknown) {
    return this.request<CreateResult>("POST", "/v1/contacts", { body });
  }

  listVouchers(filter: {
    voucherType: string;
    voucherStatus: string;
    voucherDateFrom?: string;
    voucherDateTo?: string;
    contactName?: string;
    page?: number;
    size?: number;
  }) {
    return this.request<Page<VoucherListItem>>("GET", "/v1/voucherlist", { query: { ...filter } });
  }

  /** Fetches every page of a voucher list query (bounded by maxPages). */
  async listAllVouchers(filter: Parameters<LexwareClient["listVouchers"]>[0], maxPages = 20): Promise<VoucherListItem[]> {
    const items: VoucherListItem[] = [];
    for (let page = 0; page < maxPages; page++) {
      const res = await this.listVouchers({ ...filter, page, size: 250 });
      items.push(...res.content);
      if (res.last || res.content.length === 0) break;
    }
    return items;
  }

  getInvoice(id: string) {
    return this.request<Invoice>("GET", `/v1/invoices/${encodeURIComponent(id)}`);
  }

  createInvoice(body: unknown, finalize: boolean) {
    return this.request<CreateResult>("POST", "/v1/invoices", { body, query: finalize ? { finalize: true } : undefined });
  }

  getCreditNote(id: string) {
    return this.request<Invoice>("GET", `/v1/credit-notes/${encodeURIComponent(id)}`);
  }

  getPayments(voucherId: string) {
    return this.request<PaymentStatus>("GET", `/v1/payments/${encodeURIComponent(voucherId)}`);
  }
}
