/**
 * Bookkeeping reports computed from Lexware Office data.
 * All arithmetic is in integer cents.
 */
import type { Invoice, VoucherListItem } from "./client.js";
import { fromCents, toCents } from "./money.js";

const DAY = 86_400_000;

export const AGING_BUCKETS = ["not_due", "1_30", "31_60", "61_90", "over_90"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

export function agingBucket(dueDate: string | null | undefined, today: Date): AgingBucket {
  if (!dueDate) return "not_due";
  const days = Math.floor((startOfDay(today) - startOfDay(new Date(dueDate))) / DAY);
  if (days <= 0) return "not_due";
  if (days <= 30) return "1_30";
  if (days <= 60) return "31_60";
  if (days <= 90) return "61_90";
  return "over_90";
}

function startOfDay(d: Date): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export interface OpenItemsReport {
  asOf: string;
  currency: string;
  invoiceCount: number;
  totalOpen: number;
  buckets: Record<AgingBucket, number>;
  byCustomer: {
    contactName: string;
    contactId: string | null;
    totalOpen: number;
    oldestDueDate: string | null;
    invoices: { id: string; voucherNumber?: string; dueDate?: string | null; openAmount: number; daysOverdue: number; bucket: AgingBucket }[];
  }[];
}

/** Offene-Posten-Liste (accounts receivable aging) from voucherlist items. */
export function openItemsReport(vouchers: VoucherListItem[], today: Date): OpenItemsReport {
  const buckets = Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0])) as Record<AgingBucket, number>;
  const groups = new Map<string, OpenItemsReport["byCustomer"][number] & { _cents: number }>();
  let totalCents = 0;
  let count = 0;

  for (const v of vouchers) {
    if (!["open", "overdue"].includes(v.voucherStatus)) continue;
    const openCents = toCents(v.openAmount ?? v.totalAmount);
    if (openCents <= 0) continue;
    count++;
    totalCents += openCents;
    const bucket = agingBucket(v.dueDate, today);
    buckets[bucket] += openCents;
    const days = v.dueDate ? Math.max(0, Math.floor((startOfDay(today) - startOfDay(new Date(v.dueDate))) / DAY)) : 0;

    const key = v.contactId ?? `name:${v.contactName ?? "Unbekannt"}`;
    const g = groups.get(key) ?? { contactName: v.contactName ?? "Unbekannt", contactId: v.contactId ?? null, totalOpen: 0, oldestDueDate: null, invoices: [], _cents: 0 };
    g._cents += openCents;
    g.invoices.push({ id: v.id, voucherNumber: v.voucherNumber, dueDate: v.dueDate, openAmount: fromCents(openCents), daysOverdue: days, bucket });
    if (v.dueDate && (!g.oldestDueDate || v.dueDate < g.oldestDueDate)) g.oldestDueDate = v.dueDate;
    groups.set(key, g);
  }

  const byCustomer = [...groups.values()]
    .sort((a, b) => b._cents - a._cents)
    .map(({ _cents, ...g }) => ({ ...g, totalOpen: fromCents(_cents), invoices: g.invoices.sort((a, b) => b.daysOverdue - a.daysOverdue) }));

  return {
    asOf: today.toISOString().slice(0, 10),
    currency: "EUR",
    invoiceCount: count,
    totalOpen: fromCents(totalCents),
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, c]) => [k, fromCents(c)])) as Record<AgingBucket, number>,
    byCustomer,
  };
}

export interface VatSummary {
  from: string;
  to: string;
  documents: number;
  byRate: { taxRatePercentage: number; netAmount: number; taxAmount: number }[];
  totalNet: number;
  totalTax: number;
  totalGross: number;
  skipped: { id: string; reason: string }[];
  disclaimer: string;
}

/**
 * Output-VAT summary by rate for a period (Umsatzsteuer nach Steuersätzen).
 * Credit notes are passed with sign -1 so they reduce the totals.
 */
export function vatSummary(docs: { doc: Invoice; sign: 1 | -1 }[], from: string, to: string): VatSummary {
  const rates = new Map<number, { net: number; tax: number }>();
  const skipped: VatSummary["skipped"] = [];
  let counted = 0;

  for (const { doc, sign } of docs) {
    if (doc.taxConditions && doc.taxConditions.taxType !== "net" && doc.taxConditions.taxType !== "gross") {
      // e.g. intraCommunitySupply, constructionService13b, thirdPartyCountryService: no German output VAT.
      skipped.push({ id: doc.id, reason: `taxType ${doc.taxConditions.taxType} (no German output VAT, report separately)` });
      continue;
    }
    if (!doc.taxAmounts?.length) {
      skipped.push({ id: doc.id, reason: "no taxAmounts on document" });
      continue;
    }
    counted++;
    for (const t of doc.taxAmounts) {
      const r = rates.get(t.taxRatePercentage) ?? { net: 0, tax: 0 };
      r.net += sign * toCents(t.netAmount);
      r.tax += sign * toCents(t.taxAmount);
      rates.set(t.taxRatePercentage, r);
    }
  }

  const byRate = [...rates.entries()]
    .sort(([a], [b]) => b - a)
    .map(([rate, v]) => ({ taxRatePercentage: rate, netAmount: fromCents(v.net), taxAmount: fromCents(v.tax) }));
  const totalNetC = [...rates.values()].reduce((s, v) => s + v.net, 0);
  const totalTaxC = [...rates.values()].reduce((s, v) => s + v.tax, 0);

  return {
    from,
    to,
    documents: counted,
    byRate,
    totalNet: fromCents(totalNetC),
    totalTax: fromCents(totalTaxC),
    totalGross: fromCents(totalNetC + totalTaxC),
    skipped,
    disclaimer:
      "Working figures from sales invoices and credit notes by voucher date (Sollversteuerung). Not a UStVA: it ignores input VAT, Istversteuerung, reverse charge and corrections. Check with your Steuerberater.",
  };
}
