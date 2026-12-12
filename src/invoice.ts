/**
 * Validates a simplified invoice request and turns it into a Lexware Office
 * invoice payload plus a human-readable preview with computed totals.
 */
import { z } from "zod";
import { berlinMidnight, formatEur, fromCents, toCents, vatCents } from "./money.js";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");

export const lineItemInput = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  quantity: z.number().positive().max(1_000_000),
  unitName: z.string().min(1).max(50).default("Stück"),
  netUnitPrice: z.number().min(0).max(10_000_000).describe("Net price per unit in EUR"),
  taxRatePercentage: z.union([z.literal(0), z.literal(7), z.literal(19)]).describe("German VAT rate: 19, 7 or 0"),
});

export const invoiceObject = z.object({
    contactId: z.uuid().optional().describe("Existing Lexware Office contact id (preferred)"),
    address: z
      .object({
        name: z.string().min(1),
        supplement: z.string().optional(),
        street: z.string().optional(),
        zip: z.string().optional(),
        city: z.string().optional(),
        countryCode: z.string().length(2).default("DE"),
      })
      .optional()
      .describe("One-off address, used only when no contactId is given"),
    voucherDate: isoDate.optional().describe("Invoice date, defaults to today"),
    shippingDate: isoDate.optional().describe("Leistungsdatum (date of supply, required on German invoices), defaults to the invoice date"),
    shippingEndDate: isoDate.optional().describe("End of the service period, if the supply covers a period"),
    title: z.string().max(25).optional(),
    introduction: z.string().max(2000).optional(),
    remark: z.string().max(2000).optional(),
    paymentTermDays: z.number().int().min(0).max(365).optional(),
    lineItems: z.array(lineItemInput).min(1).max(100),
  });

export const hasRecipient = (v: { contactId?: string; address?: unknown }) => !!(v.contactId || v.address);
export const recipientMessage = { message: "Give either contactId or address" };
export const invoiceInput = invoiceObject.refine(hasRecipient, recipientMessage);

export type InvoiceInput = z.infer<typeof invoiceInput>;

export function buildInvoice(input: InvoiceInput, today: Date) {
  const voucherDate = input.voucherDate ?? today.toISOString().slice(0, 10);
  const shippingDate = input.shippingDate ?? voucherDate;

  const lexLineItems = input.lineItems.map((li) => ({
    type: "custom" as const,
    name: li.name,
    ...(li.description ? { description: li.description } : {}),
    quantity: li.quantity,
    unitName: li.unitName,
    unitPrice: { currency: "EUR", netAmount: li.netUnitPrice, taxRatePercentage: li.taxRatePercentage },
    discountPercentage: 0,
  }));

  const perRate = new Map<number, number>();
  const previewLines = input.lineItems.map((li) => {
    const lineNet = Math.round(toCents(li.netUnitPrice) * li.quantity);
    perRate.set(li.taxRatePercentage, (perRate.get(li.taxRatePercentage) ?? 0) + lineNet);
    return `${li.quantity} ${li.unitName} × ${li.name} @ ${formatEur(li.netUnitPrice)} net (${li.taxRatePercentage}% USt) = ${formatEur(fromCents(lineNet))}`;
  });
  let net = 0;
  let tax = 0;
  for (const [rate, n] of perRate) {
    net += n;
    tax += vatCents(n, rate);
  }

  const payload = {
    voucherDate: berlinMidnight(voucherDate),
    address: input.contactId ? { contactId: input.contactId } : { ...input.address },
    lineItems: lexLineItems,
    totalPrice: { currency: "EUR" },
    taxConditions: { taxType: "net" },
    shippingConditions: input.shippingEndDate
      ? { shippingType: "serviceperiod", shippingDate: berlinMidnight(shippingDate), shippingEndDate: berlinMidnight(input.shippingEndDate) }
      : { shippingType: "service", shippingDate: berlinMidnight(shippingDate) },
    ...(input.paymentTermDays !== undefined ? { paymentConditions: { paymentTermLabel: `Zahlbar innerhalb von ${input.paymentTermDays} Tagen`, paymentTermDuration: input.paymentTermDays } } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.introduction ? { introduction: input.introduction } : {}),
    ...(input.remark ? { remark: input.remark } : {}),
  };

  const preview = {
    recipient: input.contactId ? `contact ${input.contactId}` : input.address!.name,
    voucherDate,
    shippingDate: input.shippingEndDate ? `${shippingDate} – ${input.shippingEndDate}` : shippingDate,
    lines: previewLines,
    estimatedTotals: {
      net: formatEur(fromCents(net)),
      vat: formatEur(fromCents(tax)),
      gross: formatEur(fromCents(net + tax)),
      note: "Estimate; Lexware Office computes the binding totals.",
    },
  };

  return { payload, preview, totals: { netCents: net, taxCents: tax } };
}

export const contactInput = z
  .object({
    companyName: z.string().min(1).max(255).optional(),
    firstName: z.string().max(255).optional(),
    lastName: z.string().max(255).optional(),
    role: z.enum(["customer", "vendor", "both"]).default("customer"),
    email: z.email().optional(),
    vatRegistrationId: z.string().max(20).optional().describe("USt-IdNr., e.g. DE123456789"),
    street: z.string().optional(),
    zip: z.string().optional(),
    city: z.string().optional(),
    countryCode: z.string().length(2).default("DE"),
    note: z.string().max(1000).optional(),
  })
  .refine((v) => !!v.companyName !== !!v.lastName, { message: "Give either companyName or lastName (person), not both" });

export type ContactInput = z.infer<typeof contactInput>;

export function buildContact(c: ContactInput) {
  const roles = c.role === "both" ? { customer: {}, vendor: {} } : { [c.role]: {} };
  return {
    version: 0,
    roles,
    ...(c.companyName
      ? { company: { name: c.companyName, ...(c.vatRegistrationId ? { vatRegistrationId: c.vatRegistrationId } : {}) } }
      : { person: { ...(c.firstName ? { firstName: c.firstName } : {}), lastName: c.lastName! } }),
    ...(c.street || c.zip || c.city
      ? { addresses: { billing: [{ street: c.street, zip: c.zip, city: c.city, countryCode: c.countryCode }] } }
      : {}),
    ...(c.email ? { emailAddresses: { business: [c.email] } } : {}),
    ...(c.note ? { note: c.note } : {}),
  };
}
