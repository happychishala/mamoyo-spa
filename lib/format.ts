const kwacha = new Intl.NumberFormat("en-ZM", {
  maximumFractionDigits: 0,
});

export function formatMoney(amount: number): string {
  // Zambian convention: K1,250 rather than the ZK prefix Intl produces for ZMW
  return amount < 0 ? `-K${kwacha.format(-amount)}` : `K${kwacha.format(amount)}`;
}

// Suite stays are priced and shown in US dollars, unlike spa/café which are Kwacha.
export function formatUSD(amount: number): string {
  return amount < 0 ? `-$${kwacha.format(-amount)}` : `$${kwacha.format(amount)}`;
}

/** Format an amount in a record's own currency: USD for suite stays, Kwacha otherwise. */
export function formatAmount(amount: number, currency?: "USD"): string {
  return currency === "USD" ? formatUSD(amount) : formatMoney(amount);
}

export function formatDate(iso: string): string {
  return new Date(`${iso}T00:00:00`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function monthLabel(yyyyMm: string): string {
  return new Date(`${yyyyMm}-01T00:00:00`).toLocaleDateString("en-GB", {
    month: "short",
  });
}

/** Today's date (YYYY-MM-DD) in Lusaka, UTC+2 all year. The servers run on
 *  UTC, so without the offset sales between midnight and 02:00 would carry
 *  the previous day's date (and that day's VAT rate). */
export function todayISO(): string {
  return new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
}

export function addDaysISO(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
