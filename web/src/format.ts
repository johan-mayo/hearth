const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usdCompact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });

/** Whole dollars: "$12,480", "-$14,400". A few cents below nothing is "$0", not "-$0". */
export const money = (cents: number) => usd.format(Math.round(cents / 100) || 0);
const usdExact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
/** To the cent, for single transactions: "-$82.10". */
export const moneyExact = (cents: number) => usdExact.format(cents / 100);
/** To the cent only when there are cents to show: "$2,850", "$82.10". For a figure set beside whole-dollar ones. */
export const moneyAuto = (cents: number) => (cents % 100 ? moneyExact(cents) : money(cents));
const usdSigned = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", signDisplay: "exceptZero" });
/** With the direction spelled out, for a list mixing money in and out: "-$82.10", "+$60.00". */
export const moneySigned = (cents: number) => usdSigned.format(cents / 100);
export const moneyCompact = (cents: number) => usdCompact.format(cents / 100);
export const percent = (n: number) => `${n.toFixed(1)}%`;

const date = (iso: string) => new Date(`${iso.length === 7 ? `${iso}-01` : iso}T00:00:00`);
export const monthName = (iso: string) => date(iso).toLocaleDateString("en-US", { month: "long" });
export const monthShort = (iso: string) => date(iso).toLocaleDateString("en-US", { month: "short" });
export const monthYear = (iso: string) => date(iso).toLocaleDateString("en-US", { month: "short", year: "numeric" });
export const dayMonthYear = (iso: string) => date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
/** A share count: whole when it is whole, up to three decimals when it isn't. */
export const count = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 3 });
export const weekday = (iso: string) => date(iso).toLocaleDateString("en-US", { weekday: "short" });
export const dayMonth = (iso: string) => date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

const WORDS: Record<string, string> = {
  pre_tax: "Pre-tax", roth: "Roth", taxable: "Taxable", hsa: "HSA", none: "Other",
  w2: "W-2", "1099": "1099", business: "Business", other: "Other",
  paycheck: "Paychecks", bonus: "Bonus", rsu_vest: "RSU vests", "1099_payment": "Payments",
  employer_stock: "employer stock", us_stock: "US stocks", intl_stock: "international", bond: "bonds", cash: "cash",
};
export const label = (key: string | null | undefined) => (key ? (WORDS[key] ?? key.replaceAll("_", " ")) : "");
/**
 * Whose something is, for showing beside it. In a household of one it goes without saying,
 * so nothing is shown unless the thing is, unusually, not that person's.
 */
export function whose(people: { name: string }[], owner: string | null | undefined): string | null {
  if (!owner) return null;
  if (people.length === 1 && people[0]!.name.toLowerCase() === owner.toLowerCase()) return null;
  return owner === "joint" ? "Joint" : owner;
}
/** Whether bank sync is linked to accounts that take transactions but has not sent any for them yet. */
export const syncSilent = (sync: { spending_accounts: number; with_transactions: number } | null) => sync !== null && sync.spending_accounts > 0 && sync.with_transactions === 0;
/** A short list of names in a sentence: "Roth IRA, HSA", and past `most` of them "Roth IRA, HSA, Brokerage and 2 more". */
export const listed = (names: string[], most = 3) => (names.length > most ? `${names.slice(0, most).join(", ")} and ${names.length - most} more` : names.join(", "));
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
