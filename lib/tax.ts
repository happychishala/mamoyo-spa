import { todayISO } from "./format";

/** VAT rates by the Lusaka date they took effect, newest first. A document
 *  uses the rate in force on its own date (receipt date, invoice or quotation
 *  issue date), so earlier documents keep the rate they were issued under.
 *  Add a row here when ZRA changes the rate again. */
const VAT_RATES: { from: string; rate: number }[] = [
  { from: "2027-01-01", rate: 0.165 },
  { from: "0000-01-01", rate: 0.16 },
];

/** The VAT rate in force on a YYYY-MM-DD date (today, Lusaka time, if omitted). */
export function vatRateOn(dateISO?: string): number {
  const date = dateISO ?? todayISO();
  return (VAT_RATES.find((r) => date >= r.from) ?? VAT_RATES[VAT_RATES.length - 1]).rate;
}

/** A rate as a label: 0.165 → "16.5%". */
export const vatLabel = (rate: number) => `${+(rate * 100).toFixed(2)}%`;

export function inclusiveVatBreakdown(
  grossAmount: number,
  dateISO?: string
): {
  netAmount: number;
  vatAmount: number;
  grossAmount: number;
  rate: number;
} {
  const rate = vatRateOn(dateISO);
  const netAmount = grossAmount / (1 + rate);

  return {
    netAmount,
    vatAmount: grossAmount - netAmount,
    grossAmount,
    rate,
  };
}
