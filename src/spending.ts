// Splits a month's spending into bills, subscriptions, and ad hoc purchases.
//
// Nothing in a bank export says "this is a subscription", so it is inferred: a merchant that
// charged once a month, for a similar amount, in at least three recent months is recurring.
// Recurring charges in bill-like categories (or large ones) are bills; the rest are
// subscriptions. `recurring_overrides` corrects any merchant the inference gets wrong.
import type { Db } from "./db.ts";
import { today as todayStr } from "./money.ts";

const BILL_CATEGORIES = new Set(["housing", "rent", "mortgage", "utilities", "insurance", "loan", "phone", "internet", "childcare", "tuition"]);
const TRANSFER_CATEGORIES = new Set(["transfer", "transfers", "credit card payment"]);
const LOOKBACK_MONTHS = 6;
const MIN_MONTHS_SEEN = 3;
export const MAX_AMOUNT_SPREAD = 0.35; // (max - min) / median; utilities wobble, groceries swing
const BILL_FLOOR_CENTS = 15000; // an uncategorised recurring charge this large is a bill

export type SpendingKind = "bill" | "subscription";

/** Which of the two a recurring charge is when nobody has said: a bill if its category is one that bills are filed under, or if it is a large one. */
export const usualKind = (category: string | null, cents: number): SpendingKind =>
  BILL_CATEGORIES.has((category ?? "").toLowerCase()) || cents >= BILL_FLOOR_CENTS ? "bill" : "subscription";

export interface RecurringItem {
  name: string;
  merchant: string;
  kind: SpendingKind;
  /** Whether the kind was worked out from past charges or set by hand. */
  basis: "inferred" | "set";
  amount_cents: number;
  date: string;
  status: "paid" | "scheduled";
  overdue: boolean;
}

/** "DEMO GROCER #204 0412889" and "Demo Grocer #377" both become "demo grocer". */
export function merchantKey(description: string): string {
  return description
    .toLowerCase()
    .replace(/[#*]\S*/g, " ")
    .replace(/\d{3,}/g, " ")
    .replace(/[^a-z0-9&.' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function addMonths(month: string, n: number): string {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export function monthEnd(month: string): string {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
}

/** A day of the month as a date in `month`; a day the month does not have is its last. */
export function dayIn(month: string, day: number): string {
  return `${month}-${String(Math.min(day, Number(monthEnd(month).slice(8, 10)))).padStart(2, "0")}`;
}

/** The date a month should be valued at: today while it is in progress, otherwise its last day. */
export function monthAsOf(month: string, today: string = todayStr()): string {
  const end = monthEnd(month);
  return today.slice(0, 7) === month ? today : end;
}

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : Math.round((s[s.length / 2 - 1]! + s[s.length / 2]!) / 2);
};

interface Txn { posted_on: string; amount_cents: number; description: string; category: string | null }

/** Whether a category is your own money moving rather than money spent: those rows count as neither spending nor income. */
export const isTransferCategory = (category: string | null) => TRANSFER_CATEGORIES.has((category ?? "").toLowerCase());

/** Money that went out: positive cents, the key its merchant is known by, and whose account it left. */
export interface Outflow extends Txn { id: number; merchant: string; owner: string }
/** How a recurring merchant behaves: what it usually costs, the day of the month it usually charges, and its name as last seen. */
export interface RecurringMerchant { kind: SpendingKind; basis: "inferred" | "set"; expected: number; day: number; name: string }
export interface RecurringModel {
  month: string;
  as_of: string;
  in_progress: boolean;
  /** The first day learned from. */
  since: string;
  /** Everything spent in the month and the months it was learned from, oldest first. Transfers are left out. */
  outflows: Outflow[];
  /** What each merchant charged in the months before this one. */
  history: Map<string, Outflow[]>;
  overrides: Map<string, string>;
  /** The merchants that recur, by key. */
  recurring: Map<string, RecurringMerchant>;
  /** Whether a merchant is a bill or a subscription, worked out or set by hand; undefined for anything else. */
  kindOf: (merchant: string) => SpendingKind | undefined;
}

/**
 * What is known by `month` about which merchants recur, learned from the months before it, and the
 * spending it was learned from. Several figures rest on it, so whoever needs more than one of them
 * asks for it once and hands it to each.
 */
export function recurringModel(db: Db, month: string, today: string = todayStr(), owner?: string): RecurringModel {
  const start = `${month}-01`;
  const since = `${addMonths(month, -LOOKBACK_MONTHS)}-01`;
  const outflows = (
    db
      .prepare(
        // With an owner, only what was spent from that person's accounts (or the joint ones, for 'joint').
        `SELECT t.id, t.posted_on, -t.amount_cents AS amount_cents, t.description, t.category, a.owner
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.amount_cents < 0 AND t.posted_on BETWEEN ? AND ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
         ORDER BY t.posted_on, t.id`,
      )
      .all(since, monthEnd(month), owner ?? null, owner ?? null) as unknown as Omit<Outflow, "merchant">[]
  ).filter((t) => !isTransferCategory(t.category)).map((t) => ({ ...t, merchant: merchantKey(t.description) }));
  const overrides = new Map(
    (db.prepare("SELECT merchant, kind FROM recurring_overrides").all() as { merchant: string; kind: string }[]).map((r) => [r.merchant, r.kind]),
  );

  // Learn each merchant's pattern from the months before this one.
  const history = new Map<string, Outflow[]>();
  for (const t of outflows) {
    if (t.posted_on >= start) break;
    const seen = history.get(t.merchant);
    if (seen) seen.push(t); else history.set(t.merchant, [t]);
  }
  const recurring: RecurringModel["recurring"] = new Map();
  const stillActiveFrom = `${addMonths(month, -2)}-01`;
  for (const [key, seen] of history) {
    const override = overrides.get(key);
    if (override === "adhoc") continue;
    const amounts = seen.map((t) => t.amount_cents);
    const months = new Set(seen.map((t) => t.posted_on.slice(0, 7)));
    const last = seen.at(-1)!;
    const regular =
      months.size >= MIN_MONTHS_SEEN &&
      seen.length === months.size &&
      (Math.max(...amounts) - Math.min(...amounts)) / median(amounts) <= MAX_AMOUNT_SPREAD &&
      last.posted_on >= stillActiveFrom;
    if (!regular && !override) continue;
    const expected = median(amounts.slice(-3));
    recurring.set(key, {
      basis: override ? "set" : "inferred",
      kind: (override as SpendingKind | undefined) ?? usualKind(last.category, expected),
      expected,
      day: median(seen.map((t) => Number(t.posted_on.slice(8, 10)))),
      name: last.description,
    });
  }
  const kindOf = (merchant: string): SpendingKind | undefined => {
    const override = overrides.get(merchant);
    return recurring.get(merchant)?.kind ?? (override === "bill" || override === "subscription" ? override : undefined);
  };
  return { month, as_of: monthAsOf(month, today), in_progress: today.slice(0, 7) === month, since, outflows, history, overrides, recurring, kindOf };
}

/**
 * Money out and money in for each of the twelve months up to `month` that has transactions.
 * Earlier months are split using what is known by `month` about which merchants recur, so a bill
 * is a bill all the way back rather than only from the month it was first recognised.
 */
export function monthlyTrend(db: Db, month: string, today: string = todayStr(), owner?: string, model: RecurringModel = recurringModel(db, month, today, owner)) {
  const { kindOf } = model;
  const from = `${addMonths(month, -11)}-01`;
  const out = (
    db
      .prepare(
        `SELECT t.posted_on, -t.amount_cents AS amount_cents, t.description, t.category
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.amount_cents < 0 AND t.posted_on BETWEEN ? AND ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)`,
      )
      .all(from, monthEnd(month), owner ?? null, owner ?? null) as unknown as Txn[]
  ).filter((t) => !isTransferCategory(t.category));
  const months = new Map<string, { month: string; bills_cents: number; subscriptions_cents: number; adhoc_cents: number; in_cents: number }>();
  for (const t of out) {
    const m = t.posted_on.slice(0, 7);
    const row = months.get(m) ?? { month: m, bills_cents: 0, subscriptions_cents: 0, adhoc_cents: 0, in_cents: 0 };
    const kind = kindOf(merchantKey(t.description));
    row[kind === "bill" ? "bills_cents" : kind === "subscription" ? "subscriptions_cents" : "adhoc_cents"] += t.amount_cents;
    months.set(m, row);
  }
  return [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((row) => ({ ...row, in_cents: moneyIn(db, row.month, today, owner).total_cents }));
}

/** One month's spending split into bills, subscriptions and everything else. `model` is for whoever already has it. */
export function spendingBreakdown(db: Db, month: string, today: string = todayStr(), owner?: string, model: RecurringModel = recurringModel(db, month, today, owner)) {
  const { as_of: asOf, in_progress: inProgress, outflows, history, overrides, recurring, kindOf } = model;
  const start = `${month}-01`;
  const stillActiveFrom = `${addMonths(month, -2)}-01`;

  const items: RecurringItem[] = [];
  const adhoc: Outflow[] = [];
  const charged = new Set<string>();
  const byCategory = new Map<string, { amount_cents: number; count: number }>();
  const bump = (map: typeof byCategory, t: Txn) => {
    const c = map.get(t.category ?? "Uncategorised") ?? { amount_cents: 0, count: 0 };
    map.set(t.category ?? "Uncategorised", { amount_cents: c.amount_cents + t.amount_cents, count: c.count + 1 });
  };
  const adhocByCategory: typeof byCategory = new Map();

  for (const t of outflows) {
    if (t.posted_on < start) continue;
    bump(byCategory, t);
    const key = t.merchant;
    const kind = kindOf(key);
    if (kind) {
      charged.add(key);
      items.push({ name: t.description, merchant: key, kind, basis: overrides.has(key) ? "set" : "inferred", amount_cents: t.amount_cents, date: t.posted_on, status: "paid", overdue: false });
    } else {
      adhoc.push(t);
      bump(adhocByCategory, t);
    }
  }
  // Only a month still in progress has anything left to come.
  if (inProgress) {
    for (const [key, r] of recurring) {
      if (charged.has(key)) continue;
      const due = dayIn(month, r.day);
      items.push({ name: r.name, merchant: key, kind: r.kind, basis: r.basis, amount_cents: r.expected, date: due, status: "scheduled", overdue: due < asOf });
    }
  }

  const sum = (kind: SpendingKind, status: "paid" | "scheduled") =>
    items.filter((i) => i.kind === kind && i.status === status).reduce((n, i) => n + i.amount_cents, 0);
  const sorted = (map: typeof byCategory) =>
    [...map].map(([category, v]) => ({ category, ...v })).sort((a, b) => b.amount_cents - a.amount_cents);
  const list = (kind: SpendingKind) => items.filter((i) => i.kind === kind).sort((a, b) => b.amount_cents - a.amount_cents);
  const adhocTotal = adhoc.reduce((n, t) => n + t.amount_cents, 0);
  // The same purchases by merchant, so one that is really a bill or a subscription can be found and said so.
  const adhocMerchants = new Map<string, { merchant: string; name: string; category: string | null; amount_cents: number; count: number; basis: "inferred" | "set" }>();
  for (const t of adhoc) {
    const key = t.merchant;
    const m = adhocMerchants.get(key) ?? { merchant: key, name: t.description, category: t.category, amount_cents: 0, count: 0, basis: overrides.get(key) === "adhoc" ? "set" as const : "inferred" as const };
    adhocMerchants.set(key, { ...m, name: t.description, amount_cents: m.amount_cents + t.amount_cents, count: m.count + 1 });
  }
  // A single charge for exactly what the same merchant charged a month or two ago is the usual sign of
  // a subscription too young to be recognised. Say which month it matched, so it can be offered for a
  // second look. To the cent on purpose: a restaurant comes close from month to month, a renewal is identical.
  const repeatOf = (m: { merchant: string; amount_cents: number; count: number }): string | null => {
    if (m.count !== 1 || overrides.has(m.merchant)) return null;
    const match = (history.get(m.merchant) ?? []).findLast((t) => t.amount_cents === m.amount_cents && t.posted_on >= stillActiveFrom);
    return match ? match.posted_on.slice(0, 7) : null;
  };
  const bills = sum("bill", "paid");
  const subscriptions = sum("subscription", "paid");

  return {
    month,
    as_of: asOf,
    in_progress: inProgress,
    spent_cents: bills + subscriptions + adhocTotal,
    bills_cents: bills,
    subscriptions_cents: subscriptions,
    adhoc_cents: adhocTotal,
    scheduled_cents: sum("bill", "scheduled") + sum("subscription", "scheduled"),
    // What each kind costs in a normal month, paid or not yet.
    bills_monthly_cents: bills + sum("bill", "scheduled"),
    subscriptions_monthly_cents: subscriptions + sum("subscription", "scheduled"),
    bills: list("bill"),
    subscriptions: list("subscription"),
    adhoc: {
      count: adhoc.length,
      by_category: sorted(adhocByCategory),
      largest: [...adhoc].sort((a, b) => b.amount_cents - a.amount_cents).slice(0, 6).map(({ posted_on, amount_cents, description, category }) => ({ posted_on, amount_cents, description, category })),
      merchants: [...adhocMerchants.values()].sort((a, b) => b.amount_cents - a.amount_cents).slice(0, 40).map((m) => ({ ...m, repeat_of: repeatOf(m) })),
    },
    by_category: sorted(byCategory),
  };
}

// ── Money in ─────────────────────────────────────────────────────────────────

export type IncomeKind = "recurring" | "one_off" | "not_income";
const PAY_WORDS = /\b(payroll|salary|paycheck|pay ?check|direct dep|dir dep|wages|pension|social security|ssa treas)\b/i;
const PAY_CATEGORIES = new Set(["income", "paycheck", "paychecks", "payroll", "salary", "wages"]);
const isTransfer = (t: { category: string | null }) => isTransferCategory(t.category);

/**
 * Deposits into owned accounts between two dates, added up by payer and month, each saying
 * whether it counts as income. Follows the same rule as `moneyIn`: a payer's answer in
 * `income_overrides` if there is one, otherwise everything but what the bank files as a transfer.
 */
export function depositsByPayer(db: Db, from: string, to: string, owner?: string) {
  const txns = db
    .prepare(
      `SELECT t.id, t.posted_on, t.amount_cents, t.description, t.category, a.owner
       FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.amount_cents > 0 AND a.type IN ('checking', 'savings') AND t.posted_on BETWEEN ? AND ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
       ORDER BY t.posted_on, t.id`,
    )
    .all(from, to, owner ?? null, owner ?? null) as unknown as (Txn & { id: number; owner: string })[];
  const overrides = new Map((db.prepare("SELECT payer, kind FROM income_overrides").all() as { payer: string; kind: IncomeKind }[]).map((r) => [r.payer, r.kind]));
  const rows = new Map<string, { payer: string; month: string; name: string; amount_cents: number; count: number; counts: boolean; owners: Set<string>; transactions: { id: number; posted_on: string; amount_cents: number; description: string }[] }>();
  for (const t of txns) {
    const payer = merchantKey(t.description);
    const month = t.posted_on.slice(0, 7);
    const row = rows.get(`${payer}|${month}`) ?? { payer, month, name: t.description, amount_cents: 0, count: 0, counts: true, owners: new Set<string>(), transactions: [] };
    row.transactions.push({ id: t.id, posted_on: t.posted_on, amount_cents: t.amount_cents, description: t.description });
    const override = overrides.get(payer);
    // The latest deposit of the month decides, as it does in moneyIn.
    rows.set(`${payer}|${month}`, { ...row, name: t.description, amount_cents: row.amount_cents + t.amount_cents, count: row.count + 1, counts: override ? override !== "not_income" : !isTransfer(t), owners: row.owners.add(t.owner) });
  }
  return [...rows.values()];
}

/**
 * Deposits into the accounts you own, for one month. Any money arriving is taken to be income
 * unless it is filed as a transfer or has been marked as not income. Whether a payer is
 * recurring is inferred: it paid in at least two of the three months before, or, for a payer
 * never seen before, it reads like a paycheck or has paid more than once already. A payer seen
 * for the first time is flagged as new so the guess can be confirmed; `income_overrides` holds
 * the answers.
 */
export function moneyIn(db: Db, month: string, today: string = todayStr(), owner?: string) {
  const start = `${month}-01`;
  const end = monthEnd(month);
  const firstOnRecord = (db.prepare("SELECT MIN(posted_on) AS d FROM transactions").get() as { d: string | null }).d;
  const txns = (
    db
      .prepare(
        // Income lands in a cash account. Money arriving on a debt pays it down, and money arriving in a
        // retirement, health or brokerage account is a contribution or a transfer, counted where it was earned.
        `SELECT t.posted_on, t.amount_cents, t.description, t.category
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.amount_cents > 0 AND a.type IN ('checking', 'savings') AND t.posted_on BETWEEN ? AND ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
         ORDER BY t.posted_on, t.id`,
      )
      .all(`${addMonths(month, -LOOKBACK_MONTHS)}-01`, end, owner ?? null, owner ?? null) as unknown as Txn[]
  );
  const overrides = new Map((db.prepare("SELECT payer, kind FROM income_overrides").all() as { payer: string; kind: IncomeKind }[]).map((r) => [r.payer, r.kind]));

  const before = new Map<string, Txn[]>();
  const now = new Map<string, Txn[]>();
  for (const t of txns) {
    const map = t.posted_on < start ? before : now;
    const key = merchantKey(t.description);
    map.set(key, [...(map.get(key) ?? []), t]);
  }
  const recent = [1, 2, 3].map((n) => addMonths(month, -n));
  /** What the payer brought in during each of the three months before, for the months it paid at all. */
  const monthly = (key: string) => recent.map((m) => (before.get(key) ?? []).filter((t) => t.posted_on.startsWith(m)).reduce((n, t) => n + t.amount_cents, 0)).filter((n) => n > 0);

  const describe = (key: string, deposits: Txn[]) => {
    const past = monthly(key);
    const seenBefore = before.has(key);
    const override = overrides.get(key);
    const last = deposits.at(-1) ?? before.get(key)!.at(-1)!;
    const looksLikePay = PAY_WORDS.test(last.description) || PAY_CATEGORIES.has((last.category ?? "").toLowerCase());
    // What the bank files as a transfer is your own money moving, unless you say otherwise.
    const transfer = isTransfer(last);
    const guess: IncomeKind = transfer ? "not_income" : past.length >= 2 || (!seenBefore && (looksLikePay || deposits.length >= 2)) ? "recurring" : "one_off";
    const why = transfer ? "the bank filed it as a transfer"
      : past.length >= 2 ? `paid in ${past.length} of the last 3 months`
      : seenBefore ? "paid before, but not regularly"
      : looksLikePay ? "reads like a paycheck"
      : deposits.length >= 2 ? "has paid more than once this month"
      : "a single deposit from a payer not seen before";
    return {
      payer: key,
      name: last.description,
      amount_cents: deposits.reduce((n, t) => n + t.amount_cents, 0),
      count: deposits.length,
      last_on: deposits.at(-1)?.posted_on ?? null,
      kind: override ?? guess,
      basis: override ? "set" as const : "inferred" as const,
      why,
      // New means first seen this month, with earlier months on record to compare against or not.
      is_new: !seenBefore,
      usual_cents: past.length ? median(past) : null,
    };
  };

  const sources = [...now].map(([key, deposits]) => describe(key, deposits)).sort((a, b) => b.amount_cents - a.amount_cents);
  const counted = sources.filter((s) => s.kind !== "not_income");
  // Recurring payers that have not paid yet this month: only worth listing while the month is open.
  const inProgress = today.slice(0, 7) === month;
  const expected = !inProgress ? [] : [...before.keys()]
    .filter((key) => !now.has(key))
    .map((key) => describe(key, []))
    .filter((s) => s.kind === "recurring" && s.usual_cents !== null && (s.basis === "set" || monthly(s.payer).length >= 2))
    .map((s) => ({ payer: s.payer, name: s.name, usual_cents: s.usual_cents!, basis: s.basis }))
    .sort((a, b) => b.usual_cents - a.usual_cents);
  const sum = (kind: IncomeKind) => sources.filter((s) => s.kind === kind).reduce((n, s) => n + s.amount_cents, 0);

  return {
    total_cents: counted.reduce((n, s) => n + s.amount_cents, 0),
    recurring_cents: sum("recurring"),
    one_off_cents: sum("one_off"),
    not_income_cents: sum("not_income"),
    sources,
    expected,
    // New payers whose kind is still a guess: the ones to ask about.
    questions: sources.filter((s) => s.is_new && s.basis === "inferred" && s.kind !== "not_income").length,
    // With a single month on record everything is new, which says more about the record than about the income.
    first_month: firstOnRecord !== null && firstOnRecord >= start,
  };
}

// ── Trends ───────────────────────────────────────────────────────────────────

/**
 * This month against the three before it, category by category. While the month is still open
 * the earlier months are cut off at the same day, so nine days are compared with nine days.
 * Null until there is at least one earlier month of transactions to compare with.
 */
export function spendingComparison(db: Db, month: string, today: string = todayStr(), owner?: string) {
  const asOf = monthAsOf(month, today);
  const partial = asOf !== monthEnd(month);
  const cutoff = partial ? asOf.slice(8) : "31";
  const rows = (
    db
      .prepare(
        `SELECT substr(t.posted_on, 1, 7) AS month, COALESCE(t.category, 'Uncategorised') AS category, SUM(-t.amount_cents) AS amount_cents
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.amount_cents < 0 AND t.posted_on BETWEEN ? AND ? AND substr(t.posted_on, 9, 2) <= ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
         GROUP BY 1, 2`,
      )
      .all(`${addMonths(month, -3)}-01`, asOf, cutoff, owner ?? null, owner ?? null) as { month: string; category: string; amount_cents: number }[]
  ).filter((r) => !isTransferCategory(r.category));

  const earlier = [...new Set(rows.filter((r) => r.month !== month).map((r) => r.month))].sort();
  if (earlier.length === 0) return null;
  const categories = new Map<string, { amount_cents: number; usual_cents: number }>();
  for (const r of rows) {
    const c = categories.get(r.category) ?? { amount_cents: 0, usual_cents: 0 };
    if (r.month === month) c.amount_cents += r.amount_cents;
    else c.usual_cents += r.amount_cents / earlier.length;
    categories.set(r.category, c);
  }
  const byCategory = [...categories].map(([category, c]) => ({ category, amount_cents: c.amount_cents, usual_cents: Math.round(c.usual_cents), change_cents: c.amount_cents - Math.round(c.usual_cents) }));
  const total = (pick: (c: (typeof byCategory)[number]) => number) => byCategory.reduce((n, c) => n + pick(c), 0);
  return {
    // The months averaged, oldest first, and the day of the month they were cut off at (null for whole months).
    months: earlier,
    through_day: partial ? Number(cutoff) : null,
    spent_cents: total((c) => c.amount_cents),
    usual_cents: total((c) => c.usual_cents),
    by_category: byCategory.sort((a, b) => Math.abs(b.change_cents) - Math.abs(a.change_cents)),
  };
}

/** One merchant or payer over time: what it came to in each recent month, its latest transactions, and its category. */
export function merchantHistory(db: Db, key: string, flow: "in" | "out", today: string = todayStr()) {
  const thisMonth = today.slice(0, 7);
  const months = Array.from({ length: 6 }, (_, i) => addMonths(thisMonth, i - 5));
  const txns = (db
    .prepare(`SELECT id, posted_on, ABS(amount_cents) AS amount_cents, description, category FROM transactions WHERE amount_cents ${flow === "in" ? ">" : "<"} 0 AND posted_on >= ? ORDER BY posted_on DESC, id DESC`)
    .all(`${addMonths(thisMonth, -12)}-01`) as unknown as (Txn & { id: number })[]).filter((t) => merchantKey(t.description) === key);
  return {
    key,
    flow,
    name: txns[0]?.description ?? key,
    category: txns[0]?.category ?? null,
    months: months.map((m) => {
      const mine = txns.filter((t) => t.posted_on.startsWith(m));
      return { month: m, amount_cents: mine.reduce((n, t) => n + t.amount_cents, 0), count: mine.length };
    }),
    recent: txns.slice(0, 5).map(({ posted_on, amount_cents, description }) => ({ posted_on, amount_cents, description })),
    categories: (db.prepare("SELECT DISTINCT category FROM transactions WHERE category IS NOT NULL ORDER BY category").all() as { category: string }[]).map((r) => r.category),
  };
}

/** The ids of every transaction on record for a merchant, for refiling them under a new category. */
export function merchantTransactionIds(db: Db, key: string): number[] {
  return (db.prepare("SELECT id, description FROM transactions").all() as { id: number; description: string }[]).filter((t) => merchantKey(t.description) === key).map((t) => t.id);
}
