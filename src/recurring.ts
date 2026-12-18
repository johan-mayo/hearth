// The Recurring list: the bills and subscriptions a household has said are theirs, what each comes to
// in a month and a year, when it is next due, and what else looks as if it renews.
//
// Everything here is read and worked out. The list itself is rows of its own (recurring_items), kept by
// src/recurring-actions.ts when somebody presses something. A charge belongs to an item if it is from the
// item's merchant, and from its account if it has one; that is worked out each time, so nothing is written
// on a transaction. A suggestion is only ever worked out too, until it is confirmed or turned down.
import type { Db } from "./db.ts";
import { today as todayStr } from "./money.ts";
import { plainName } from "./names.ts";
import { MAX_AMOUNT_SPREAD, type RecurringModel, type SpendingKind, addMonths, dayIn, isTransferCategory, median, merchantKey, monthEnd, recurringModel, spendingBreakdown, usualKind } from "./spending.ts";

export type Cadence = "weekly" | "monthly" | "yearly";
export type Status = "active" | "paused" | "cancelled" | "dismissed";
export const SECTIONS: readonly SpendingKind[] = ["bill", "subscription"];
export const CADENCES: readonly Cadence[] = ["weekly", "monthly", "yearly"];

/** A renewal a year on comes between this many months after the last and this many. */
const YEAR_APART = [11, 13] as const;
/** A monthly item is "not seen yet" once this many days have gone by since it was due. */
export const LATE_AFTER_DAYS = 7;
/** How many days before it is due a charge can come and still be the one that was due. */
const EARLY_DAYS: Record<Cadence, number> = { weekly: 3, monthly: 14, yearly: 45 };

/** A charge is another price when it is off the saved one by more than both of these. */
const PRICE_CENTS = 50, PRICE_SHARE = 0.02;
/** Less than this much of the price is a part of it, and not a new one. */
const PART_OF_PRICE = 0.5;
/** Charges this many days apart or fewer are the same time round. */
const SAME_ROUND_DAYS: Record<Cadence, number> = { weekly: 3, monthly: 15, yearly: 180 };
/** A subscription is asked about once it has been charged this many months in a row with nobody changing anything about it. */
const LONG_RUNNING_MONTHS = 6;
/** How long "Snooze" puts the question off. */
export const SNOOZE_MONTHS = 3;
/** Categories that say nothing about what a subscription is for, so that two in one are not two of a kind. */
const SAYS_NOTHING = new Set(["uncategorised", "uncategorized", "subscription", "subscriptions"]);

const DAY = 86_400_000;
export const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);
/** The same day some months on, or the last of a month that has no such day. */
export const monthsOn = (date: string, n: number) => dayIn(addMonths(date.slice(0, 7), n), Number(date.slice(8, 10)));
/** The nth time something is due after `from`. Counted from the first and not from the one before, so the 31st stays the 31st after a shorter month. */
export const due = (from: string, cadence: Cadence, n: number) => (cadence === "weekly" ? addDays(from, 7 * n) : monthsOn(from, cadence === "yearly" ? 12 * n : n));

// ── What it comes to ─────────────────────────────────────────────────────────

/** What an item comes to in a month, in whole cents: a yearly price by twelfths, a weekly one at 52 weeks to the year. */
export const perMonth = (cents: number, cadence: Cadence) => (cadence === "monthly" ? cents : Math.round(cadence === "yearly" ? cents / 12 : (cents * 52) / 12));
/** What it comes to in a year. Worked out from the price itself, so that a yearly one is exactly its price. */
export const perYear = (cents: number, cadence: Cadence) => (cadence === "yearly" ? cents : cents * (cadence === "monthly" ? 12 : 52));

export interface Totals { monthly_cents: number; yearly_cents: number }
/** Only what is active counts: one that is paused or cancelled costs nothing. */
export const totalsOf = (items: { status: Status; amount_cents: number; cadence: Cadence }[]): Totals =>
  items.filter((i) => i.status === "active").reduce((sum, i) => ({ monthly_cents: sum.monthly_cents + perMonth(i.amount_cents, i.cadence), yearly_cents: sum.yearly_cents + perYear(i.amount_cents, i.cadence) }), { monthly_cents: 0, yearly_cents: 0 });

// ── Charges ──────────────────────────────────────────────────────────────────

export interface Charge { id: number; posted_on: string; amount_cents: number; description: string; category: string | null; account_id: number; merchant: string }

/** Every charge on record up to a day, or between two, by merchant, oldest first. Transfers are left out, as they are from spending. */
export function chargesByMerchant(db: Db, today: string, from = ""): Map<string, Charge[]> {
  const rows = db
    .prepare("SELECT id, posted_on, -amount_cents AS amount_cents, description, category, account_id FROM transactions WHERE amount_cents < 0 AND posted_on BETWEEN ? AND ? ORDER BY posted_on, id")
    .all(from, today) as unknown as Omit<Charge, "merchant">[];
  const found = new Map<string, Charge[]>();
  // The same few descriptions come round again and again, and working out a key is most of the cost.
  const keys = new Map<string, string>();
  for (const row of rows) {
    if (isTransferCategory(row.category)) continue;
    let merchant = keys.get(row.description);
    if (merchant === undefined) keys.set(row.description, (merchant = merchantKey(row.description)));
    const seen = found.get(merchant);
    if (seen) seen.push({ ...row, merchant }); else found.set(merchant, [{ ...row, merchant }]);
  }
  return found;
}

// ── The list ─────────────────────────────────────────────────────────────────

/** A row of recurring_items as it is kept. */
export interface StoredItem {
  id: number; name: string; merchant: string | null; section: SpendingKind; amount_cents: number; cadence: Cadence; next_charge_on: string | null; charged_through: string | null;
  owner: string | null; owner_set: number; account_id: number | null; category: string | null; status: Status; origin: "detected" | "manual";
  cancelled_on: string | null; created_at: string; updated_at: string | null;
}
export const storedItems = (db: Db): StoredItem[] => db.prepare("SELECT * FROM recurring_items ORDER BY id").all().map((r) => ({ ...r })) as unknown as StoredItem[];

/** What an item's charges go by. One added by hand before it had any goes by its own name, so that it is recognised once they come. */
export const merchantOfItem = (item: Pick<StoredItem, "merchant" | "name">) => item.merchant ?? merchantKey(item.name);

// ── What is worth asking about an item ───────────────────────────────────────

/** A charge that came to another amount than the one saved. Nothing about the item changes until somebody says which is right. */
export interface PriceQuestion { was_cents: number; now_cents: number; charged_on: string }
export type NudgeKind = "unused" | "duplicate";
/** "Still using this?", and why it is asked: how many months it has been charged in a row, and which others are in its category. */
export interface Nudge { kinds: NudgeKind[]; months: number; same_as: string[] }

interface Answer { item_id: number; kind: "price_change" | NudgeKind; decision: "accepted" | "kept" | "dismissed" | "snoozed"; amount_cents: number | null; snooze_until: string | null }
const allAnswers = (db: Db) => db.prepare("SELECT item_id, kind, decision, amount_cents, snooze_until FROM recurring_nudges").all() as unknown as Answer[];

export const anotherPrice = (cents: number, price: number) => Math.abs(cents - price) > PRICE_CENTS && Math.abs(cents - price) > price * PRICE_SHARE;

/**
 * Whether the latest charge is another price than the one saved. It is not when it is a part of it, when the saved
 * price was charged the same time round too (a second thing from the same merchant), when that price has been answered
 * about already, or when no two of the charges before it agree: what comes to something else each time has no price.
 */
function priceQuestion(item: StoredItem, charges: Charge[], answers: Answer[]): PriceQuestion | null {
  const last = charges.at(-1);
  if (item.status !== "active" || !last || !anotherPrice(last.amount_cents, item.amount_cents)) return null;
  const from = addDays(last.posted_on, -SAME_ROUND_DAYS[item.cadence]);
  const round = charges.filter((c) => c.posted_on >= from), before = charges.filter((c) => c.posted_on < from).slice(-4);
  if (round.some((c) => !anotherPrice(c.amount_cents, item.amount_cents))) return null;
  if (last.amount_cents < item.amount_cents && (round.length > 1 || last.amount_cents < item.amount_cents * PART_OF_PRICE)) return null;
  if (before.length >= 3 && before.every((c, i) => i === 0 || anotherPrice(c.amount_cents, before[i - 1]!.amount_cents))) return null;
  const kept = answers.find((a) => a.kind === "price_change" && a.decision === "kept")?.amount_cents ?? null;
  return kept !== null && !anotherPrice(last.amount_cents, kept) ? null : { was_cents: item.amount_cents, now_cents: last.amount_cents, charged_on: last.posted_on };
}

/** How many months in a row it has been charged in, up to this one or the last. */
function monthsRunning(charges: Charge[], today: string): number {
  const months = new Set(charges.map((c) => c.posted_on.slice(0, 7)));
  const month = today.slice(0, 7);
  let at = months.has(month) ? month : addMonths(month, -1), n = 0;
  for (; months.has(at); at = addMonths(at, -1)) n++;
  return n;
}

/** Whether a subscription is worth a "Still using this?". `all` is what else is on the list, in whoever's view it is. It is a guess, and only ever a question. */
function nudgeFor(item: StoredItem, charges: Charge[], all: StoredItem[], answers: Answer[], today: string): Nudge | null {
  if (item.status !== "active" || item.section !== "subscription") return null;
  const months = monthsRunning(charges, today);
  const category = item.category?.trim().toLowerCase() ?? "";
  const same = category === "" || SAYS_NOTHING.has(category) ? [] : all.filter((i) => i.status === "active" && i.section === "subscription" && i.category?.trim().toLowerCase() === category && merchantOfItem(i) !== merchantOfItem(item));
  const open = (kind: NudgeKind) => { const a = answers.find((x) => x.kind === kind); return !a || (a.decision === "snoozed" && today >= a.snooze_until!); };
  const kinds: NudgeKind[] = [];
  if (item.cadence !== "yearly" && item.updated_at === null && months >= LONG_RUNNING_MONTHS && open("unused")) kinds.push("unused");
  if (same.length > 0 && open("duplicate")) kinds.push("duplicate");
  return kinds.length > 0 ? { kinds, months, same_as: same.map((i) => i.name) } : null;
}

export interface RecurringEntry {
  id: number; name: string; section: SpendingKind; amount_cents: number; cadence: Cadence;
  /** What its charges are searched for by, or null if there are none on record. */
  merchant: string | null;
  /** The next day it is due; one in the past is a charge that was expected and has not been seen. Null when it is not known. */
  next_charge_on: string | null;
  /** The day a monthly charge was due, once a week has gone by without it. */
  not_seen_since: string | null;
  last_charge: { posted_on: string; amount_cents: number } | null;
  /** A person, "joint", or null when there is neither an account nor an answer to go by. */
  owner: string | null;
  /** Whether somebody said whose it is, rather than it following the account. */
  owner_set: boolean;
  account: { id: number; name: string } | null;
  category: string | null;
  status: Exclude<Status, "dismissed">;
  origin: "detected" | "manual";
  cancelled_on: string | null;
  monthly_cents: number; yearly_cents: number;
  price: PriceQuestion | null;
  nudge: Nudge | null;
}

/**
 * When an item is next due: counted on from the day it was said to be, past every charge that has come since.
 * A charge up to a little before a due day is the one that was due, unless it was there already when the day was
 * given. If one was missed it is the latest day that has gone by, and `missed` is the first, from which there has
 * been nothing.
 */
export function nextDue({ next_charge_on: from, charged_through, cadence }: Pick<StoredItem, "next_charge_on" | "charged_through" | "cadence">, last: string | undefined, today: string): { next: string | null; missed: string | null } {
  if (!from) return { next: last ? nextDue({ next_charge_on: last, charged_through: null, cadence }, last, today).next : null, missed: null };
  let n = 0;
  if (last && (charged_through === null || last > charged_through)) while (last >= addDays(due(from, cadence, n), -EARLY_DAYS[cadence])) n++;
  const missed = due(from, cadence, n) < today ? due(from, cadence, n) : null;
  while (missed && due(from, cadence, n + 1) <= today) n++;
  return { next: due(from, cadence, n), missed };
}

/** Whether something of this owner's is shown in a person's view: what is theirs and what is joint. Together shows everything, and anyone can ask for it: a view is not a permission. */
const shownTo = (who: string | undefined, owner: string | null) => who === undefined || owner === null || owner.toLowerCase() === "joint" || owner.toLowerCase() === who.toLowerCase();

const accountsById = (db: Db) => new Map((db.prepare("SELECT id, name, owner FROM accounts").all() as { id: number; name: string; owner: string }[]).map((a) => [a.id, a]));

/** The charges that are an item's. */
export const chargesOf = (item: StoredItem, charges: Map<string, Charge[]>): Charge[] =>
  (charges.get(merchantOfItem(item)) ?? []).filter((c) => item.account_id === null || c.account_id === item.account_id);

/** What is on the list, whatever its status, soonest due first. `who` is the person whose view it is. */
export function recurringItems(db: Db, today: string = todayStr(), who?: string, charges: Map<string, Charge[]> = chargesByMerchant(db, today)): RecurringEntry[] {
  const accounts = accountsById(db);
  const answers = allAnswers(db);
  const accountOf = (item: StoredItem) => (item.account_id === null ? undefined : accounts.get(item.account_id));
  const ownerOf = (item: StoredItem) => (item.owner_set ? item.owner : accountOf(item)?.owner ?? null);
  const shown = storedItems(db).filter((item) => item.status !== "dismissed" && shownTo(who, ownerOf(item)));
  return shown.map((item): RecurringEntry => {
    const [account, owner, mine, answered] = [accountOf(item), ownerOf(item), chargesOf(item, charges), answers.filter((a) => a.item_id === item.id)];
    const last = mine.at(-1);
    const { next, missed } = nextDue(item, last?.posted_on, today);
    return {
      id: item.id, name: item.name, section: item.section, amount_cents: item.amount_cents, cadence: item.cadence,
      merchant: charges.has(merchantOfItem(item)) ? merchantOfItem(item) : null,
      next_charge_on: next,
      not_seen_since: item.status === "active" && item.cadence === "monthly" && missed && addDays(missed, LATE_AFTER_DAYS) < today ? missed : null,
      last_charge: last ? { posted_on: last.posted_on, amount_cents: last.amount_cents } : null,
      owner, owner_set: item.owner_set === 1,
      account: account ? { id: account.id, name: plainName(account.name, "An account") } : null,
      category: item.category, status: item.status as RecurringEntry["status"], origin: item.origin, cancelled_on: item.cancelled_on,
      monthly_cents: perMonth(item.amount_cents, item.cadence), yearly_cents: perYear(item.amount_cents, item.cadence),
      price: priceQuestion(item, mine, answered), nudge: nudgeFor(item, mine, shown, answered, today),
    };
  }).sort((a, b) => (a.next_charge_on ?? "9999").localeCompare(b.next_charge_on ?? "9999") || b.amount_cents - a.amount_cents || a.name.localeCompare(b.name) || a.id - b.id);
}

// ── Suggestions ──────────────────────────────────────────────────────────────

export interface Suggestion {
  merchant: string; name: string; section: SpendingKind; amount_cents: number; cadence: "monthly" | "yearly"; next_charge_on: string;
  account: { id: number; name: string }; owner: string; category: string | null;
  /** Why it is suggested: charged month after month, the same amount twice so far, or a year apart. */
  why: "monthly" | "seen_twice" | "yearly";
  /** How many months it has been charged in, for a monthly one; how many times, for the others. */
  seen: number;
}

/** The charges of a merchant that renews by the year: the latest ones, each about a year after the one before, for about the same amount. */
function yearlyRun(charges: Charge[], today: string): Charge[] | undefined {
  const last = charges.at(-1)!;
  if (last.posted_on < monthsOn(today, -YEAR_APART[1])) return undefined;
  const run = [last];
  for (const before of charges.slice(0, -1).reverse()) {
    const after = run[0]!.posted_on;
    if (after < monthsOn(before.posted_on, YEAR_APART[0]) || after > monthsOn(before.posted_on, YEAR_APART[1])) break;
    run.unshift(before);
  }
  const amounts = run.map((c) => c.amount_cents);
  return run.length >= 2 && (Math.max(...amounts) - Math.min(...amounts)) / median(amounts) <= MAX_AMOUNT_SPREAD ? run : undefined;
}

/**
 * What looks as if it renews and is not on the list: what Hearth already takes to recur, a charge that has come
 * round once for exactly the same amount, and what is charged once a year. Anything on the list is left out, one
 * that was turned down included. It is worked out for the whole household, and `who` narrows what is shown.
 */
export function recurringSuggestions(db: Db, today: string = todayStr(), who?: string, charges: Map<string, Charge[]> = chargesByMerchant(db, today), model: RecurringModel = recurringModel(db, today.slice(0, 7), today)): Suggestion[] {
  const month = today.slice(0, 7);
  const listed = new Set(storedItems(db).map(merchantOfItem));
  const accounts = accountsById(db);
  const found = new Map<string, Suggestion>();
  const add = (merchant: string, cents: number, cadence: Suggestion["cadence"], next: string, why: Suggestion["why"], seen: number) => {
    const last = charges.get(merchant)?.at(-1);
    if (!last || listed.has(merchant) || found.has(merchant)) return;
    const account = accounts.get(last.account_id)!;
    if (!shownTo(who, account.owner)) return;
    found.set(merchant, {
      merchant, name: plainName(last.description), section: model.kindOf(merchant) ?? usualKind(last.category, cents), amount_cents: cents, cadence, next_charge_on: next,
      account: { id: account.id, name: plainName(account.name, "An account") }, owner: account.owner, category: last.category, why, seen,
    });
  };
  // First, because a yearly charge that has been said to be a bill is taken to come every month.
  for (const [merchant, all] of charges) {
    if (listed.has(merchant) || model.overrides.get(merchant) === "adhoc") continue;
    const run = yearlyRun(all, today);
    if (run) add(merchant, median(run.slice(-3).map((c) => c.amount_cents)), "yearly", monthsOn(run.at(-1)!.posted_on, 12), "yearly", run.length);
  }
  const chargedNow = (merchant: string) => charges.get(merchant)?.at(-1)?.posted_on.startsWith(month) ?? false;
  for (const [merchant, r] of model.recurring) {
    add(merchant, r.expected, "monthly", dayIn(chargedNow(merchant) ? addMonths(month, 1) : month, r.day), "monthly", new Set(charges.get(merchant)?.map((c) => c.posted_on.slice(0, 7))).size);
  }
  for (const m of spendingBreakdown(db, month, today, undefined, model).adhoc.merchants) {
    const last = charges.get(m.merchant)?.at(-1);
    if (m.repeat_of && last) add(m.merchant, m.amount_cents, "monthly", monthsOn(last.posted_on, 1), "seen_twice", 2);
  }
  return [...found.values()].sort((a, b) => a.next_charge_on.localeCompare(b.next_charge_on) || b.amount_cents - a.amount_cents || a.merchant.localeCompare(b.merchant));
}

// ── What is still to come ─────────────────────────────────────────────────────

/** One time an item is due. */
export interface Due { name: string; merchant: string; kind: SpendingKind; amount_cents: number; date: string }
export interface Forecast {
  /** Every merchant somebody has answered about. What is worked out from past charges gives way to the answer, "not recurring" included. */
  listed: Set<string>;
  /** What is due up to a day, at its saved price: one that is late on the day it was due, and one by the week each time. */
  until: (day: string) => Due[];
  /** The category each merchant on it is filed under. */
  groups: [merchant: string, category: string | null][];
}

/**
 * What the list says is coming. One that is paused, cancelled or turned down is not. A person's view of the month is of
 * what is paid in their name, so here, unlike on the list itself, what is joint is left out of it.
 */
export function renewalForecast(db: Db, today: string, owner?: string): Forecast {
  const stored = storedItems(db);
  // A charge longer ago than this cannot be the one that was due last, whatever it comes round by.
  const charges = stored.length > 0 ? chargesByMerchant(db, today, monthsOn(today, -14)) : new Map<string, Charge[]>();
  const accounts = accountsById(db);
  const coming = stored.flatMap((item) => {
    const whose = item.owner_set ? item.owner : accounts.get(item.account_id ?? 0)?.owner;
    if (item.status !== "active" || (owner !== undefined && whose?.toLowerCase() !== owner.toLowerCase())) return [];
    const { next } = nextDue(item, chargesOf(item, charges).at(-1)?.posted_on, today);
    return next ? [{ item, next }] : [];
  });
  return {
    listed: new Set(stored.map(merchantOfItem)),
    groups: coming.map(({ item }) => [merchantOfItem(item), item.category]),
    until: (day) => coming.flatMap(({ item, next }) => {
      const days = [next];
      if (item.cadence === "weekly") while (days.at(-1)! < day) days.push(addDays(days.at(-1)!, 7));
      return days.filter((date) => date <= day).map((date) => ({ name: item.name, merchant: merchantOfItem(item), kind: item.section, amount_cents: item.amount_cents, date }));
    }),
  };
}

/** A month's bills and subscriptions with what is still scheduled taken from the list, wherever the list has an answer. What has been paid is as it was. */
export function withRenewals(spending: ReturnType<typeof spendingBreakdown>, forecast: Forecast): ReturnType<typeof spendingBreakdown> {
  if (!spending.in_progress || forecast.listed.size === 0) return spending;
  const due = forecast.until(monthEnd(spending.month));
  const list = (kind: SpendingKind) => [
    ...spending[kind === "bill" ? "bills" : "subscriptions"].filter((i) => i.status === "paid" || !forecast.listed.has(i.merchant)),
    ...due.filter((i) => i.kind === kind).map((i) => ({ ...i, basis: "set" as const, status: "scheduled" as const, overdue: i.date < spending.as_of })),
  ].sort((a, b) => b.amount_cents - a.amount_cents);
  const [bills, subscriptions] = [list("bill"), list("subscription")];
  const scheduled = (items: typeof bills) => items.filter((i) => i.status === "scheduled").reduce((n, i) => n + i.amount_cents, 0);
  return {
    ...spending, bills, subscriptions,
    scheduled_cents: scheduled(bills) + scheduled(subscriptions),
    bills_monthly_cents: spending.bills_cents + scheduled(bills),
    subscriptions_monthly_cents: spending.subscriptions_cents + scheduled(subscriptions),
  };
}

// ── All of it ────────────────────────────────────────────────────────────────

/** What the Recurring list shows: both sections with what they come to, the two together, and what is suggested for it. */
export function recurringList(db: Db, today: string = todayStr(), who?: string) {
  const charges = chargesByMerchant(db, today);
  const items = recurringItems(db, today, who, charges);
  const section = (kind: SpendingKind) => {
    const mine = items.filter((i) => i.section === kind);
    return { items: mine, ...totalsOf(mine) };
  };
  return { as_of: today, viewing: who ?? null, bill: section("bill"), subscription: section("subscription"), totals: totalsOf(items), suggestions: recurringSuggestions(db, today, who, charges) };
}

/** How many prices on the list are being asked about, for whoever's view it is. With nothing on it, the charges are not read. */
export const pricesAsked = (db: Db, today: string, who?: string): number =>
  (storedItems(db).length === 0 ? 0 : recurringItems(db, today, who).filter((i) => i.status === "active" && i.price).length);

/** The list for an assistant: the two sections and what they come to. What Hearth asks or suggests about it is left out, since only the page can answer. */
export function recurringSummary(db: Db, today: string = todayStr()) {
  const { as_of, bill, subscription, totals } = recurringList(db, today);
  const section = ({ items, ...sums }: typeof bill) => ({
    items: items.map((i) => ({
      name: i.name, amount_cents: i.amount_cents, cadence: i.cadence, status: i.status, next_charge_on: i.next_charge_on, not_seen_since: i.not_seen_since, last_charge: i.last_charge,
      owner: i.owner, account: i.account?.name ?? null, category: i.category, cancelled_on: i.cancelled_on, monthly_cents: i.monthly_cents, yearly_cents: i.yearly_cents,
    })),
    ...sums,
  });
  return { as_of, bills: section(bill), subscriptions: section(subscription), totals };
}

/**
 * What GET /api/recurring answers: the list, and what the page needs to change it. `listed` is every merchant that
 * somebody has answered about, one that was turned down included, and the accounts are those that are charged.
 */
export function recurringRequest(db: Db, today: string = todayStr(), who?: string) {
  const accounts = db.prepare("SELECT id, name, owner FROM accounts WHERE closed_on IS NULL AND (type IN ('checking', 'credit_card') OR id IN (SELECT account_id FROM transactions)) ORDER BY name COLLATE NOCASE").all() as { id: number; name: string; owner: string }[];
  const categories = (db.prepare("SELECT DISTINCT category FROM transactions WHERE category IS NOT NULL ORDER BY category COLLATE NOCASE").all() as { category: string }[]).map((r) => r.category);
  return {
    ...recurringList(db, today, who),
    listed: [...new Set(storedItems(db).map(merchantOfItem))],
    accounts: accounts.map(({ id, name, owner }) => ({ id, name: plainName(name, "An account"), owner })),
    categories: categories.filter((c) => !isTransferCategory(c)),
  };
}
