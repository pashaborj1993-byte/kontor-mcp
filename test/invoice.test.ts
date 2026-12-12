import { describe, expect, it } from "vitest";
import { buildContact, buildInvoice, contactInput, invoiceInput } from "../src/invoice.js";
import { berlinMidnight } from "../src/money.js";

describe("berlinMidnight", () => {
  it("uses CET in winter and CEST in summer", () => {
    expect(berlinMidnight("2026-01-15")).toBe("2026-01-15T00:00:00.000+01:00");
    expect(berlinMidnight("2026-07-15")).toBe("2026-07-15T00:00:00.000+02:00");
  });
});

describe("buildInvoice", () => {
  it("builds a Lexware payload with Leistungsdatum and VAT per rate", () => {
    const input = invoiceInput.parse({
      contactId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      voucherDate: "2026-12-12",
      lineItems: [
        { name: "Beratung", quantity: 3, unitName: "Stunde", netUnitPrice: 95, taxRatePercentage: 19 },
        { name: "Fachbuch", quantity: 1, netUnitPrice: 39.9, taxRatePercentage: 7 },
      ],
    });
    const { payload, preview, totals } = buildInvoice(input, new Date());
    expect(payload.address).toEqual({ contactId: "3fa85f64-5717-4562-b3fc-2c963f66afa6" });
    expect(payload.shippingConditions).toEqual({ shippingType: "service", shippingDate: "2026-12-12T00:00:00.000+01:00" });
    expect(payload.taxConditions).toEqual({ taxType: "net" });
    expect(payload.lineItems[1]!.unitName).toBe("Stück");
    expect(totals).toEqual({ netCents: 32490, taxCents: 5415 + 279 });
    expect(preview.estimatedTotals.gross).toMatch(/381,84/);
  });

  it("supports a service period", () => {
    const input = invoiceInput.parse({
      address: { name: "Kiez Café" },
      voucherDate: "2026-12-01",
      shippingDate: "2026-11-01",
      shippingEndDate: "2026-11-30",
      lineItems: [{ name: "Wartung", quantity: 1, netUnitPrice: 100, taxRatePercentage: 19 }],
    });
    expect(buildInvoice(input, new Date()).payload.shippingConditions.shippingType).toBe("serviceperiod");
  });

  it("rejects non-German VAT rates and missing recipient", () => {
    expect(() => invoiceInput.parse({ contactId: "3fa85f64-5717-4562-b3fc-2c963f66afa6", lineItems: [{ name: "x", quantity: 1, netUnitPrice: 1, taxRatePercentage: 16 }] })).toThrow();
    expect(() => invoiceInput.parse({ lineItems: [{ name: "x", quantity: 1, netUnitPrice: 1, taxRatePercentage: 19 }] })).toThrow(/contactId or address/);
  });
});

describe("buildContact", () => {
  it("company customer with USt-IdNr. and billing address", () => {
    const c = buildContact(contactInput.parse({ companyName: "ACME GmbH", vatRegistrationId: "DE123456789", city: "Berlin", email: "rechnung@acme.example" }));
    expect(c).toMatchObject({ version: 0, roles: { customer: {} }, company: { name: "ACME GmbH", vatRegistrationId: "DE123456789" }, addresses: { billing: [{ city: "Berlin", countryCode: "DE" }] }, emailAddresses: { business: ["rechnung@acme.example"] } });
  });
  it("requires exactly one of company or person", () => {
    expect(() => contactInput.parse({ companyName: "A", lastName: "B" })).toThrow();
    expect(() => contactInput.parse({ role: "vendor" })).toThrow();
  });
});
