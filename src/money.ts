/**
 * Money helpers. Everything is computed in integer cents so that
 * 0.1 + 0.2 never ends up on a VAT report.
 */
export const toCents = (amount: number): number => Math.round(amount * 100);
export const fromCents = (cents: number): number => cents / 100;

/** VAT (Umsatzsteuer) for a net amount at a given rate, rounded half-up per line. */
export function vatCents(netCents: number, ratePercent: number): number {
  return Math.round((netCents * ratePercent) / 100);
}

export function formatEur(amount: number): string {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(amount);
}

/** Standard German VAT rates accepted by Lexware Office line items. */
export const GERMAN_VAT_RATES = [0, 7, 19] as const;

/**
 * "2026-07-01" -> "2026-07-01T00:00:00.000+02:00", using the Europe/Berlin
 * offset that applies on that day (CET +01:00 / CEST +02:00).
 */
export function berlinMidnight(isoDate: string): string {
  const noonUtc = new Date(`${isoDate}T12:00:00Z`);
  const tz = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Berlin", timeZoneName: "longOffset" })
    .formatToParts(noonUtc)
    .find((p) => p.type === "timeZoneName")?.value; // e.g. "GMT+02:00"
  const offset = tz && tz !== "GMT" ? tz.replace("GMT", "") : "+00:00";
  return `${isoDate}T00:00:00.000${offset}`;
}
