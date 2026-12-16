// What the Spending page works out from the month the server sends: what it opens with, how each category stands
// against its usual, what is still to come, which charges are on show, and where a charge sits among earlier ones. Nothing of the page in
// here, so that it can be tested alone. Nothing is guessed at either: every amount is one the server gave.
import type { MonthCharge, Overview, Spending, UnusualCharge } from "./api.ts";
import { groupSlices } from "./donut.ts";
import { money, monthName, monthShort } from "./format.ts";
import { chartSlices, type ChartSlice } from "./slices.ts";

/** The days a month's figures cover: "Dec 1–14" so far, or "Nov" once it is over. */
export function daysCovered(d: Pick<Overview, "as_of" | "month" | "in_progress">, name = monthShort(d.month)): string {
  const day = Number(d.as_of.slice(8, 10));
  return !d.in_progress ? name : `${name} ${day > 1 ? `1–${day}` : "1"}`;
}

/** What the page opens with: what was spent, in which days, and how far that is from what is usual by then; null while there is nothing to compare with. */
export function opening(d: Pick<Overview, "as_of" | "month" | "in_progress" | "spending">): { spent_cents: number; days: string; off: { cents: number; against: string } | null } {
  const { compared: c, spent_cents } = d.spending;
  const day = c?.through_day ?? null;
  // Two weeks in is as good as half way.
  const against = day === null ? "month" : day >= 13 && day <= 15 ? "first half" : day === 1 ? "first day" : `first ${day} days`;
  return { spent_cents, days: daysCovered(d, monthName(d.month)), off: c && c.usual_cents > 0 ? { cents: c.spent_cents - c.usual_cents, against: `a usual ${against}` } : null };
}

// ── Categories ───────────────────────────────────────────────────────────────

type Totals = Spending["by_category"];
const grouped = (totals: Totals) => groupSlices(totals.map((c) => ({ label: c.category, value: c.amount_cents, count: c.count })));

/** A month's spending as slices: the largest categories, and the small ones together. */
export const categorySlices = (totals: Totals): ChartSlice[] => chartSlices("category", grouped(totals), money);

// ── Against usual ────────────────────────────────────────────────────────────

/** A category nearer to usual than this, in cents, is as usual. */
const SAME_CENTS = 100;
export interface UsualRow { category: string; amount_cents: number; usual_cents: number; size_cents: number; over: boolean }

/** The categories that moved, furthest first whichever way they went, and those that did not, dearest first. */
export function againstUsual(compared: NonNullable<Spending["compared"]>): { moved: UsualRow[]; same: { category: string; amount_cents: number }[] } {
  const rows = compared.by_category.map((c) => ({ ...c, size: Math.abs(c.change_cents) })).sort((a, b) => b.size - a.size || a.category.localeCompare(b.category));
  const moved = rows.filter((c) => c.size >= SAME_CENTS);
  return {
    moved: moved.map((c) => ({ category: c.category, amount_cents: c.amount_cents, usual_cents: c.usual_cents, size_cents: c.size, over: c.change_cents > 0 })),
    same: rows.filter((c) => c.size < SAME_CENTS).map((c) => ({ category: c.category, amount_cents: c.amount_cents })).sort((a, b) => b.amount_cents - a.amount_cents),
  };
}

// ── Still to come ────────────────────────────────────────────────────────────

/** `late`: it was expected before today, and has not been seen. */
export interface ComingItem { name: string; kind: "bill" | "subscription"; expected_on: string; amount_cents: number; late: boolean; merchant: string }
export interface Coming { items: ComingItem[]; total_cents: number; this_month_cents: number; through: string }

/** The last day of a month. */
const lastDay = (month: string) => `${month}-${new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate()}`;

/**
 * What is expected from here on: the bills and subscriptions still scheduled this month, and those due in the
 * next three weeks, which run into the month after. One that is on both lists is the same charge, and is here
 * once: they are paired off by day, kind and amount, which both lists take from the same record. One that has been
 * late since the month before is still to come in this one. Null once a month is over.
 */
export function stillToCome({ month, spending, home }: { month: string; spending: Pick<Spending, "bills" | "subscriptions">; home: Pick<Overview["home"], "upcoming"> }): Coming | null {
  const { upcoming } = home;
  if (!upcoming) return null;
  const key = (i: { kind: string; amount_cents: number }, on: string) => `${on} ${i.kind} ${i.amount_cents}`;
  const items: ComingItem[] = upcoming.items.map((i) => ({ name: i.name, kind: i.kind, expected_on: i.expected_on, amount_cents: i.amount_cents, late: i.state === "expected_not_seen", merchant: i.merchant }));
  const listed = new Map<string, number>();
  for (const i of items) listed.set(key(i, i.expected_on), (listed.get(key(i, i.expected_on)) ?? 0) + 1);
  for (const s of [...spending.bills, ...spending.subscriptions]) {
    if (s.status !== "scheduled") continue;
    const left = listed.get(key(s, s.date)) ?? 0;
    if (left > 0) listed.set(key(s, s.date), left - 1);
    else items.push({ name: s.name, kind: s.kind, expected_on: s.date, amount_cents: s.amount_cents, late: s.overdue, merchant: s.merchant });
  }
  items.sort((a, b) => a.expected_on.localeCompare(b.expected_on) || b.amount_cents - a.amount_cents || a.name.localeCompare(b.name));
  const sum = (some: ComingItem[]) => some.reduce((n, i) => n + i.amount_cents, 0);
  const end = lastDay(month);
  return { items, total_cents: sum(items), this_month_cents: sum(items.filter((i) => i.expected_on <= end)), through: upcoming.through > end ? upcoming.through : end };
}

// ── The list ─────────────────────────────────────────────────────────────────

export type Show = "all" | "recurring" | "adhoc";
/** What narrows the list. Everything empty is everything. */
export interface Narrowing { show: Show; category: string; account: string; q: string }
export const WIDE: Narrowing = { show: "all", category: "", account: "", q: "" };

/** What a charge with no category is called, here as on the server. */
export const categoryOf = (c: { category: string | null }) => c.category ?? "Uncategorised";
const isShown = (show: Show, kind: MonthCharge["kind"]) => show === "all" || (show === "adhoc") === (kind === "adhoc");

/** The charges that are on show, in the order they came. What is searched for may stand anywhere in the name, in any capitals. */
export function narrowed(charges: MonthCharge[], { show, category, account, q }: Narrowing): MonthCharge[] {
  const text = q.trim().toLowerCase();
  return charges.filter((c) => isShown(show, c.kind) && (category === "" || categoryOf(c) === category) && (account === "" || c.account === account) && c.name.toLowerCase().includes(text));
}

/** Charges by day, in the order they are in, with what each day comes to. */
export function byDay(charges: MonthCharge[]): { day: string; total_cents: number; charges: MonthCharge[] }[] {
  const days = new Map<string, MonthCharge[]>();
  for (const c of charges) days.set(c.posted_on, [...(days.get(c.posted_on) ?? []), c]);
  return [...days].map(([day, of]) => ({ day, total_cents: of.reduce((n, c) => n + c.amount_cents, 0), charges: of }));
}

/** What each category comes to, the largest first. */
export function byCategory(charges: MonthCharge[]): { category: string; amount_cents: number }[] {
  const totals = new Map<string, number>();
  for (const c of charges) totals.set(categoryOf(c), (totals.get(categoryOf(c)) ?? 0) + c.amount_cents);
  return [...totals].map(([category, amount_cents]) => ({ category, amount_cents })).sort((a, b) => b.amount_cents - a.amount_cents || a.category.localeCompare(b.category));
}

// ── A charge among the earlier ones ──────────────────────────────────────────

/** A charge where it is drawn: how far along, and how far up, in percent. */
export interface Spot { x: number; y: number }
export interface Evidence { before: Spot[]; charge: Spot; usual: number; ticks: { cents: number; y: number }[]; months: { label: string; x: number }[] }

const STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 1_000_000, 10_000_000].map((dollars) => dollars * 100);
/** More months than this, and only every other one is named. */
const MONTHS_NAMED = 7;

/** Where a charge and the ones before it go on a chart that starts with the month of the first of them and ends with this one's. */
export function evidence({ posted_on, amount_cents, usual_cents, earlier }: Pick<UnusualCharge, "posted_on" | "amount_cents" | "usual_cents" | "earlier">): Evidence {
  const first = (earlier[0]?.posted_on ?? posted_on).slice(0, 7);
  const [from, to] = [Date.parse(`${first}-01`), Date.parse(lastDay(posted_on.slice(0, 7)))];
  const most = Math.max(amount_cents, ...earlier.map((c) => c.amount_cents));
  const top = most * 1.1; // so that the largest is not on the edge
  const at = (day: string) => ((Date.parse(day) - from) / (to - from)) * 100;
  const spot = (c: { posted_on: string; amount_cents: number }): Spot => ({ x: at(c.posted_on), y: (c.amount_cents / top) * 100 });
  const step = STEPS.find((s) => s >= most / 2.5) ?? most;
  const months: Evidence["months"] = [];
  for (let d = new Date(from); d.getTime() <= to; d.setUTCMonth(d.getUTCMonth() + 1)) months.push({ label: monthShort(d.toISOString().slice(0, 7)), x: ((d.getTime() - from) / (to - from)) * 100 });
  return {
    before: earlier.map(spot), charge: spot({ posted_on, amount_cents }), usual: (usual_cents / top) * 100,
    ticks: Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => ({ cents: i * step, y: ((i * step) / top) * 100 })),
    months: months.length > MONTHS_NAMED ? months.filter((_, i) => (months.length - 1 - i) % 2 === 0) : months,
  };
}
