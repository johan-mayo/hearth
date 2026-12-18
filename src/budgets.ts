// Budgets: an amount for a category for a month, typed in by a person, for the whole household.
// Hearth never makes one up. It can say what a category usually comes to, and that is only a
// suggestion: reading it, or asking for it, saves nothing. There is no history and no rollover: a
// budget is what it is now, and every month is measured against that.
//
// Messages here are fixed sentences. What was sent is never repeated in one.
import { asOne } from "./as-one.ts";
import type { Db } from "./db.ts";
import { formatCents, today as todayStr } from "./money.ts";
import { plainName } from "./names.ts";
import { TOO_LATE, isReceipt, newReceipt, sameReceipt } from "./receipt.ts";
import { RequestError } from "./setup.ts";
import { type RecurringModel, addMonths, isTransferCategory, median, monthEnd, recurringModel } from "./spending.ts";

/** From this share of a budget spent, in percent, it is close; past the whole of it, it is over. */
export const NEAR_PERCENT = 85;
/** The most a budget can be: a million dollars a month. */
export const MAX_BUDGET_CENTS = 100_000_000;
export const MAX_BUDGETS = 60;
const MAX_NAME = 40;
/** How many whole months a suggestion looks back over, and how many of them must have spending for there to be a usual. */
const SUGGEST_MONTHS = 3;
const SUGGEST_MIN_MONTHS = 2;
/** A suggestion is a round number: up to the next $10. */
const SUGGEST_STEP_CENTS = 1000;
/** How many months of spending the editor lists the categories of. */
const LISTED_MONTHS = 6;

/** What spending with no category is called, here as in `spendingBreakdown`. */
const UNCATEGORISED = "Uncategorised";
/**
 * What two spellings of a category have in common. Only A to Z are folded, as SQLite's NOCASE does, so that
 * the budgets table, the figures here and the list of transactions all agree on which are the same.
 */
const fold = (category: string) => category.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** What no name may hold: a control character, or one that reorders or splits the text around it. */
export const NOT_PLAIN = /[\p{Cc}\p{Cs}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** A category's name as it will be kept, or undefined if it is not one: 1 to 40 characters, none of them a control character or one that reorders text. */
export function categoryName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_NAME * 8) return undefined;
  const name = value.trim();
  const length = [...name].length;
  return length >= 1 && length <= MAX_NAME && !NOT_PLAIN.test(name) ? name : undefined;
}
const canHaveBudget = (category: string) => categoryName(category) !== undefined && !isTransferCategory(category.trim());

export interface Budget {
  category: string;
  monthly_cents: number;
  /** No transaction on record, in any month, is under this name: the category was renamed, or never used. */
  unmatched: boolean;
}

export function listBudgets(db: Db): Budget[] {
  const rows = db.prepare("SELECT category, monthly_cents FROM budgets ORDER BY category COLLATE NOCASE, category").all() as { category: string; monthly_cents: number }[];
  if (rows.length === 0) return [];
  const used = new Set((db.prepare("SELECT DISTINCT COALESCE(category, ?) AS category FROM transactions").all(UNCATEGORISED) as { category: string }[]).map((r) => fold(r.category)));
  return rows.map(({ category, monthly_cents }) => ({ category, monthly_cents, unmatched: !used.has(fold(category)) }));
}

interface Stored { category: string; monthly_cents: number; set_at: string }
const budgetFor = (db: Db, name: string) => db.prepare("SELECT category, monthly_cents, set_at FROM budgets WHERE category = ? COLLATE NOCASE").get(name) as Stored | undefined;
const named = (category: unknown) => {
  const name = categoryName(category);
  if (name === undefined) throw new RequestError(400, "A category is 1 to 40 characters of plain text.");
  return name;
};

/** Refuses one budget more than there may be. */
function roomForOne(db: Db): void {
  if ((db.prepare("SELECT COUNT(*) AS n FROM budgets").get() as { n: number }).n >= MAX_BUDGETS) throw new RequestError(409, `Hearth keeps ${MAX_BUDGETS} budgets at most. Remove one to add another.`);
}
/** Whatever changes a budget calls this first, so that no undo from before the change is good after it. */
const forgetUndo = (db: Db, name: string): void => { db.prepare("DELETE FROM budget_undos WHERE category = ? COLLATE NOCASE").run(name); };

/** What a change did: the category as it is kept, what its budget is now, and what it was before (null for none). */
export interface BudgetChange { category: string; monthly_cents: number | null; previous_cents: number | null }

/** Sets a category's budget, new or not. A name that differs only in capitals is the same budget, and keeps the spelling it had. */
export function setBudget(db: Db, category: unknown, cents: unknown): BudgetChange {
  const name = named(category);
  if (isTransferCategory(name)) throw new RequestError(400, "Transfers are your own money moving, not spending, so they can't have a budget.");
  if (typeof cents !== "number" || !Number.isInteger(cents) || cents < 1 || cents > MAX_BUDGET_CENTS) throw new RequestError(400, "A budget is a whole number of cents, from $0.01 to $1,000,000.");
  const before = budgetFor(db, name);
  if (!before) roomForOne(db);
  forgetUndo(db, name);
  db.prepare("INSERT INTO budgets (category, monthly_cents) VALUES (?, ?) ON CONFLICT (category) DO UPDATE SET monthly_cents = excluded.monthly_cents, set_at = datetime('now')").run(name, cents);
  return { category: before?.category ?? name, monthly_cents: cents, previous_cents: before?.monthly_cents ?? null };
}

/** Takes a category's budget away. One that has already gone is no error: it is as it was asked to be. */
export function clearBudget(db: Db, category: unknown): BudgetChange {
  const name = named(category);
  const before = budgetFor(db, name);
  forgetUndo(db, name);
  db.prepare("DELETE FROM budgets WHERE category = ? COLLATE NOCASE").run(name);
  return { category: before?.category ?? name, monthly_cents: null, previous_cents: before?.monthly_cents ?? null };
}

/** Keeps the budget as it was before a change and as the change left it, and gives the receipt that takes the change back. As many are kept as there can be budgets, which is the most that one press of Save can change. */
function keepForUndo(db: Db, category: string, was: Stored | undefined): string {
  const receipt = newReceipt();
  const columns = (b: Stored | undefined) => [b?.category ?? null, b?.monthly_cents ?? null, b?.set_at ?? null];
  db.prepare("INSERT INTO budget_undos (category, receipt, was_category, was_monthly_cents, was_set_at, became_category, became_monthly_cents, became_set_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(category, receipt, ...columns(was), ...columns(budgetFor(db, category)));
  db.prepare("DELETE FROM budget_undos WHERE rowid NOT IN (SELECT rowid FROM budget_undos ORDER BY rowid DESC LIMIT ?)").run(MAX_BUDGETS);
  return receipt;
}

/** Takes back the last change to a category's budget, as long as it has not been changed again since. The amount put back is the one kept here, and none of it is from the request. */
function undoBudget(db: Db, category: unknown, receipt: unknown): BudgetChange {
  const name = named(category);
  if (!isReceipt(receipt)) throw new RequestError(400, "Send the receipt that came with what is to be undone.");
  const kept = db.prepare("SELECT * FROM budget_undos WHERE category = ?").get(name) as { receipt: string; was_category: string | null; was_monthly_cents: number | null; was_set_at: string | null; became_category: string | null; became_monthly_cents: number | null; became_set_at: string | null } | undefined;
  if (!kept || !sameReceipt(kept.receipt, receipt)) throw new RequestError(409, TOO_LATE);
  const now = budgetFor(db, name);
  // Changed since by something that left the receipt where it was.
  if ((now?.category ?? null) !== kept.became_category || (now?.monthly_cents ?? null) !== kept.became_monthly_cents || (now?.set_at ?? null) !== kept.became_set_at) throw new RequestError(409, TOO_LATE);
  if (kept.was_category === null) return clearBudget(db, name);
  if (!now) roomForOne(db);
  forgetUndo(db, name);
  db.prepare("INSERT OR REPLACE INTO budgets (category, monthly_cents, set_at) VALUES (?, ?, ?)").run(kept.was_category, kept.was_monthly_cents, kept.was_set_at);
  return { category: kept.was_category, monthly_cents: kept.was_monthly_cents, previous_cents: now?.monthly_cents ?? null };
}

export interface BudgetStatus extends Budget {
  spent_cents: number;
  /** What is left of it, or how far past it the month is. One of the two is always 0. */
  left_cents: number;
  over_cents: number;
  /** Spent as a part of the budget: 1 is all of it. */
  ratio: number;
  state: "ok" | "near" | "over";
  /** What most of it went to, in one sentence, or null if nothing was spent. */
  why: string | null;
}

const ORDER = { over: 0, near: 1, ok: 2 } as const;
/** Whole dollars, or to the cent for less than one. */
const dollars = (cents: number) => (cents < 100 ? formatCents(cents) : `$${Math.round(cents / 100).toLocaleString("en-US")}`);

/** A merchant's name as it goes in a sentence: a bank can send hundreds of characters, and the start of them says who it is. */
const inBrief = (name: string) => { const letters = [...plainName(name)]; return letters.length > MAX_NAME ? `${letters.slice(0, MAX_NAME - 1).join("").trim()}…` : letters.join(""); };

/** "Example Noodles $131 and Sample Bistro $68 make up 67% of it." Always this sentence: only the names and figures in it come from the data. */
function whySpent(merchants: Map<string, { name: string; amount_cents: number }>, total: number): string | null {
  const [first, second, third] = [...merchants].sort(([a, x], [b, y]) => y.amount_cents - x.amount_cents || (a < b ? -1 : 1)).map(([, m]) => m);
  if (!first) return null;
  const names = [first, ...(second ? [second] : [])].map((m) => `${inBrief(m.name)} ${dollars(m.amount_cents)}`).join(" and ");
  // All of it only if it is all of it: with anything left over, the share stops at 99%.
  const share = third ? `${Math.min(Math.round(((first.amount_cents + second!.amount_cents) / total) * 100), 99)}%` : "all";
  return `${names} ${second ? "make" : "makes"} up ${share} of it.`;
}

/**
 * How the month stands against each budget, those over first, then those close, then the rest. Spending is what
 * `spendingBreakdown` counts for the category in the same month. Budgets are the household's, so in one person's
 * view there is nothing to say, which is null. `model` is for whoever already has it.
 */
export function budgetStatus(db: Db, month: string, today: string = todayStr(), owner?: string, model?: RecurringModel): BudgetStatus[] | null {
  if (owner !== undefined) return null;
  const budgets = listBudgets(db);
  if (budgets.length === 0) return [];
  const spent = new Map(budgets.map((b) => [fold(b.category), { amount_cents: 0, merchants: new Map<string, { name: string; amount_cents: number }>() }]));
  for (const t of (model ?? recurringModel(db, month, today)).outflows) {
    if (t.posted_on < `${month}-01`) continue;
    const category = spent.get(fold(t.category ?? UNCATEGORISED));
    if (!category) continue;
    category.amount_cents += t.amount_cents;
    // The latest charge names the merchant, as it does everywhere else.
    category.merchants.set(t.merchant, { name: t.description, amount_cents: (category.merchants.get(t.merchant)?.amount_cents ?? 0) + t.amount_cents });
  }
  return budgets.map((b): BudgetStatus => {
    const { amount_cents, merchants } = spent.get(fold(b.category))!;
    const left = b.monthly_cents - amount_cents;
    return {
      ...b, spent_cents: amount_cents, left_cents: Math.max(left, 0), over_cents: Math.max(-left, 0), ratio: amount_cents / b.monthly_cents,
      // In whole numbers, so that exactly 85% is never lost to rounding.
      state: left < 0 ? "over" : amount_cents * 100 >= b.monthly_cents * NEAR_PERCENT ? "near" : "ok",
      why: whySpent(merchants, amount_cents),
    };
  }).sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.ratio - a.ratio || (a.category < b.category ? -1 : 1));
}

/** What was spent in each category in each month of a stretch, transfers left out, under the spelling used most. */
function spentByCategory(db: Db, from: string, to: string) {
  const rows = db
    .prepare(
      `SELECT substr(posted_on, 1, 7) AS month, COALESCE(category, ?) AS category, SUM(-amount_cents) AS amount_cents, COUNT(*) AS count
       FROM transactions WHERE amount_cents < 0 AND posted_on BETWEEN ? AND ? GROUP BY 1, 2 ORDER BY 2, 1`,
    )
    .all(UNCATEGORISED, `${from}-01`, monthEnd(to)) as { month: string; category: string; amount_cents: number; count: number }[];
  const found = new Map<string, { spellings: Map<string, number>; months: Map<string, number> }>();
  for (const r of rows) {
    if (!canHaveBudget(r.category)) continue;
    const key = fold(r.category);
    const c = found.get(key) ?? { spellings: new Map(), months: new Map() };
    found.set(key, c);
    c.spellings.set(r.category.trim(), (c.spellings.get(r.category.trim()) ?? 0) + r.count);
    c.months.set(r.month, (c.months.get(r.month) ?? 0) + r.amount_cents);
  }
  return [...found].map(([key, c]) => ({ key, category: [...c.spellings].sort(([, a], [, b]) => b - a)[0]![0], months: c.months }));
}

export interface BudgetSuggestion { category: string; monthly_cents: number }

/**
 * What each category usually comes to: the middle one of the last three whole months before `month`, rounded up to the
 * next $10. A month with nothing in a category says nothing about what it costs, so it is not counted, and with fewer
 * than two months there is no usual. Read only: nothing becomes a budget until someone saves it as one.
 */
export function budgetSuggestions(db: Db, month: string): BudgetSuggestion[] {
  return spentByCategory(db, addMonths(month, -SUGGEST_MONTHS), addMonths(month, -1))
    .filter((c) => c.months.size >= SUGGEST_MIN_MONTHS)
    .map((c) => ({ category: c.category, monthly_cents: Math.min(Math.ceil(median([...c.months.values()]) / SUGGEST_STEP_CENTS) * SUGGEST_STEP_CENTS, MAX_BUDGET_CENTS) }))
    .sort((a, b) => a.category.localeCompare(b.category));
}

/** How many whole months each budget is held up against. */
const PAST_MONTHS = 6;

export interface BudgetMonths {
  /** For each budget: what was spent under it in the whole months before this one, oldest first, and whether most of it goes to bills and subscriptions. */
  budgets: { category: string; fixed: boolean; past: { month: string; spent_cents: number }[] }[];
  /** The categories with a usual and no budget, dearest first. Those that are mostly bills are left out: a budget says little about what is the same every month. */
  without: { category: string; usual_cents: number; spent_cents: number }[];
}

/**
 * What the Budgets page adds to how the month stands: how each budget would have done in the months before, going by what it
 * is now, and what has none. Months from before the first transaction on record say nothing, and are not there. Null in one
 * person's view, like `budgetStatus`.
 */
export function budgetMonths(db: Db, month: string, owner: string | undefined, model: RecurringModel): BudgetMonths | null {
  if (owner !== undefined) return null;
  const first = (db.prepare("SELECT MIN(posted_on) AS first FROM transactions").get() as { first: string | null }).first?.slice(0, 7) ?? month;
  const months = Array.from({ length: PAST_MONTHS }, (_, i) => addMonths(month, i - PAST_MONTHS)).filter((m) => m >= first);
  const spent = new Map(spentByCategory(db, addMonths(month, -PAST_MONTHS), month).map((c) => [c.key, c.months]));
  const totals = new Map<string, { all: number; recurring: number }>();
  for (const t of model.outflows) {
    const key = fold(t.category ?? UNCATEGORISED);
    const was = totals.get(key) ?? { all: 0, recurring: 0 };
    totals.set(key, { all: was.all + t.amount_cents, recurring: was.recurring + (model.kindOf(t.merchant) ? t.amount_cents : 0) });
  }
  const fixed = (category: string) => { const of = totals.get(fold(category)); return of !== undefined && of.recurring * 2 > of.all; };
  const budgets = listBudgets(db);
  const has = new Set(budgets.map((b) => fold(b.category)));
  return {
    budgets: budgets.map(({ category }) => ({ category, fixed: fixed(category), past: months.map((m) => ({ month: m, spent_cents: spent.get(fold(category))?.get(m) ?? 0 })) })),
    without: budgetSuggestions(db, month).filter((s) => !has.has(fold(s.category)) && !fixed(s.category))
      .map((s) => ({ category: s.category, usual_cents: s.monthly_cents, spent_cents: spent.get(fold(s.category))?.get(month) ?? 0 }))
      .sort((a, b) => b.usual_cents - a.usual_cents || a.category.localeCompare(b.category)),
  };
}

/** GET /api/budgets: what the editor opens on. `month` is YYYY-MM, this month when left out; a month still to come is read as this one, which is the last with anything known before it. */
export function budgetsRequest(db: Db, query: URLSearchParams, thisMonth: string) {
  const asked = query.get("month") ?? thisMonth;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(asked)) throw new RequestError(400, "The month must be given as YYYY-MM.");
  const month = asked > thisMonth ? thisMonth : asked;
  const budgets = listBudgets(db);
  // A category that has a budget goes by the budget's spelling in all three lists, so that they can be matched by name.
  const kept = new Map(budgets.map((b) => [fold(b.category), b.category]));
  const name = (category: string) => kept.get(fold(category)) ?? category;
  return {
    budgets,
    suggestions: budgetSuggestions(db, month).map((s) => ({ ...s, category: name(s.category) })),
    categories: spentByCategory(db, addMonths(month, 1 - LISTED_MONTHS), month).map((c) => name(c.category)).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * POST /api/budgets: `{category, monthly_cents}` sets one budget, and `monthly_cents: null` takes it away. One at a time, and
 * never by leaving something out. What comes back has a receipt, or null if there was nothing to change, and
 * `{category, receipt}` takes that change back. A change and its receipt, or the undo and the end of its receipt, are made
 * together or not at all.
 */
export function changeBudget(db: Db, body: Record<string, unknown>): BudgetChange & { receipt: string | null } {
  if (body.receipt !== undefined) {
    if (Object.keys(body).some((key) => key !== "category" && key !== "receipt")) throw new RequestError(400, "To undo a change, send its category and its receipt, and nothing else.");
    return asOne(db, () => ({ ...undoBudget(db, body.category, body.receipt), receipt: null }));
  }
  if (Object.keys(body).some((key) => key !== "category" && key !== "monthly_cents")) throw new RequestError(400, "Send a category and its monthly_cents, and nothing else.");
  if (body.monthly_cents === undefined) throw new RequestError(400, "Send monthly_cents: an amount, or null to remove the budget.");
  return asOne(db, () => {
    const before = budgetFor(db, named(body.category));
    const change = body.monthly_cents === null ? clearBudget(db, body.category) : setBudget(db, body.category, body.monthly_cents);
    return { ...change, receipt: before || change.monthly_cents !== null ? keepForUndo(db, change.category, before) : null };
  });
}
