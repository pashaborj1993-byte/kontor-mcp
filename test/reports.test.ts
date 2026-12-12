import { describe, expect, it } from "vitest";
import type { Invoice, VoucherListItem } from "../src/client.js";
import { agingBucket, openItemsReport, vatSummary } from "../src/reports.js";

const today = new Date("2026-12-12T10:00:00Z");
const v = (o: Partial<VoucherListItem>): VoucherListItem => ({ id: "x", voucherType: "invoice", voucherStatus: "open", voucherDate: "2026-11-01", totalAmount: 0, currency: "EUR", ...o });

describe("agingBucket", () => {
  it.each([
    ["2026-12-20", "not_due"],
    ["2026-12-12", "not_due"],
    ["2026-12-11", "1_30"],
    ["2026-11-12", "1_30"],
    ["2026-11-11", "31_60"],
    ["2026-09-13", "61_90"],
    ["2026-01-01", "over_90"],
  ])("due %s -> %s", (due, bucket) => expect(agingBucket(due, today)).toBe(bucket));
});

describe("openItemsReport", () => {
  it("groups by customer, uses openAmount for partial payments and sums in cents", () => {
    const r = openItemsReport(
      [
        v({ id: "a", contactId: "c1", contactName: "ACME GmbH", dueDate: "2026-10-01", totalAmount: 119, openAmount: 0.1 }),
        v({ id: "b", contactId: "c1", contactName: "ACME GmbH", dueDate: "2026-12-01", totalAmount: 0.2, voucherStatus: "overdue" }),
        v({ id: "c", contactId: "c2", contactName: "Kiez Café", dueDate: "2027-01-10", totalAmount: 50 }),
        v({ id: "d", contactId: "c3", contactName: "Paid AG", totalAmount: 999, voucherStatus: "paid" }),
      ],
      today,
    );
    expect(r.invoiceCount).toBe(3);
    expect(r.totalOpen).toBe(50.3);
    expect(r.buckets).toEqual({ not_due: 50, "1_30": 0.2, "31_60": 0, "61_90": 0.1, over_90: 0 });
    expect(r.byCustomer[0]!.contactName).toBe("Kiez Café");
    const acme = r.byCustomer.find((c) => c.contactId === "c1")!;
    expect(acme.totalOpen).toBe(0.3);
    expect(acme.oldestDueDate).toBe("2026-10-01");
    expect(acme.invoices[0]!.id).toBe("a"); // most overdue first
  });
});

describe("vatSummary", () => {
  const inv = (id: string, taxAmounts: Invoice["taxAmounts"], taxType = "net"): Invoice =>
    ({ id, voucherStatus: "open", voucherDate: "", address: {}, lineItems: [], totalPrice: { currency: "EUR", totalNetAmount: 0, totalGrossAmount: 0, totalTaxAmount: 0 }, taxAmounts, taxConditions: { taxType } }) as Invoice;

  it("sums by rate and subtracts credit notes", () => {
    const r = vatSummary(
      [
        { doc: inv("1", [{ taxRatePercentage: 19, netAmount: 1000, taxAmount: 190 }, { taxRatePercentage: 7, netAmount: 100, taxAmount: 7 }]), sign: 1 },
        { doc: inv("2", [{ taxRatePercentage: 19, netAmount: 0.1, taxAmount: 0.02 }]), sign: 1 },
        { doc: inv("3", [{ taxRatePercentage: 19, netAmount: 200, taxAmount: 38 }]), sign: -1 },
      ],
      "2026-11-01",
      "2026-11-30",
    );
    expect(r.byRate).toEqual([
      { taxRatePercentage: 19, netAmount: 800.1, taxAmount: 152.02 },
      { taxRatePercentage: 7, netAmount: 100, taxAmount: 7 },
    ]);
    expect(r.totalGross).toBe(1059.12);
    expect(r.documents).toBe(3);
  });

  it("skips reverse-charge / intra-EU documents and says why", () => {
    const r = vatSummary([{ doc: inv("eu", [{ taxRatePercentage: 0, netAmount: 500, taxAmount: 0 }], "intraCommunitySupply"), sign: 1 }], "a", "b");
    expect(r.documents).toBe(0);
    expect(r.skipped[0]!.reason).toMatch(/intraCommunitySupply/);
  });
});
