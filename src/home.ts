// What the Overview page leads with: what needs a person, which charges are out of the ordinary,
// whose accounts the spending came from, how the budgets stand, and which bills are on their way. All of it is read and
// worked out, and nothing is written here: a button says where to go, or carries the request that
// settles it (src/needs.ts), which is only sent when somebody presses it.
//
// The words here are counts, dates and names. Nothing from a sync review's detail is ever used, and
// a long run of digits inside a merchant's or an account's name is dropped, since it may be part of
// an account number.
import { budgetMonths, budgetStatus } from "./budgets.ts";
import type { Db } from "./db.ts";
import type { MonthFigures } from "./overview.ts";
import { today as todayStr } from "./money.ts";
import { plainName } from "./names.ts";
import { type Forecast, pricesAsked, renewalForecast } from "./recurring.ts";
import { type IncomeKind, type Outflow, type RecurringModel, type SpendingKind, addMonths, dayIn, isTransferCategory, median, merchantKey, monthEnd, monthlyTrend, recurringModel } from "./spending.ts";

/** A charge is out of the ordinary when it is at least this many times what the merchant usually charges, */
export const UNUSUAL_FACTOR = 1.6;
/** the merchant has been paid at least this often before, so that there is a usual, */
export const UNUSUAL_MIN_VISITS = 3;
/** the charge itself is worth a look, */
export const UNUSUAL_MIN_CENTS = 2000;
/** and so is the difference. */
export const UNUSUAL_MIN_OVER_CENTS = 1500;
/** How far back "usually" looks. */
export const UNUSUAL_LOOKBACK_MONTHS = 12;
/** How far ahead bills are listed, across the end of the month if need be. */
export const UPCOMING_DAYS = 21;
/** How many payers can be confirmed in one press, and the longest a payer's key can be for that. With more of either, each is answered on its own. */
export const CONFIRM_MAX = 20;
export const CONFIRM_MAX_KEY = 100;

const DAY = 86_400_000;
const addDays = (date: string, n: number) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-05" as "Dec 5". */
const day = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;
const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** An address the page understands (web/src/route.ts), with the one-person view kept if there is one. */
const address = (path: string, params: Record<string, string | undefined> = {}) => {
  const query = new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined));
  return `#${path}${query.size ? `?${query}` : ""}`;
};

// ── Out of the ordinary ──────────────────────────────────────────────────────

export interface UnusualCharge {
  transaction_id: number; posted_on: string; description: string; amount_cents: number;
  /** The middle of what the merchant charged before, and how many times it did. */
  usual_cents: number; visits: number;
  category: string | null;
  /** What the merchant is known by, and whether somebody has said it is a one-off: what correcting it starts from. */
  merchant: string; basis: "inferred" | "set";
  /** The account it left. */
  account: string;
  /** What "usually" was worked out from: the merchant's latest earlier charges, oldest first. */
  earlier: { posted_on: string; amount_cents: number }[];
  /** The address of the charge among the month's transactions. */
  goes_to: string;
}
/** How many earlier charges are sent along with one that stands out. `visits` still counts them all. */
export const EARLIER_SHOWN = 40;

/** Charges already looked at and waved through, which are not brought up again. */
const acknowledgedCharges = (db: Db): ReadonlySet<number> => new Set((db.prepare("SELECT transaction_id FROM charge_acks").all() as { transaction_id: number }[]).map((r) => r.transaction_id));

/** The name of the account each of a month's transactions is in, by the transaction's id. */
const accountsOf = (db: Db, month: string) => new Map(
  (db.prepare("SELECT t.id, a.name FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.posted_on >= ? AND t.posted_on < ?")
    .all(`${month}-01`, `${addMonths(month, 1)}-01`) as { id: number; name: string }[]).map((r) => [r.id, plainName(r.name, "An account")]),
);

/** Words to find a description by: the most of its merchant's key that stands in it as written, since a key leaves out what was between. */
function searchFor(description: string): string | undefined {
  const raw = description.toLowerCase();
  const words = merchantKey(description).split(" ").filter(Boolean).slice(0, 12);
  for (let length = words.length; length > 0; length--) {
    for (let from = 0; from + length <= words.length; from++) {
      const text = words.slice(from, from + length).join(" ");
      if (text.length <= 100 && raw.includes(text)) return text;
    }
  }
  return undefined;
}

/**
 * The month's charges that are well over what the same merchant usually charges, the largest first,
 * whether or not somebody has said they are fine. Only charges made on an earlier day count towards
 * "usually". Bills and subscriptions are left out: what they cost is followed as bills and subscriptions.
 */
export function flaggedCharges(db: Db, month: string, today: string = todayStr(), owner?: string, model: RecurringModel = recurringModel(db, month, today, owner)): UnusualCharge[] {
  const start = `${month}-01`;
  const candidates = model.outflows.filter((t) => t.posted_on >= start && t.amount_cents >= UNUSUAL_MIN_CENTS && !model.kindOf(t.merchant));
  if (candidates.length === 0) return [];
  // The model already has the last few months; this is the rest of the year before them.
  const older = (
    db
      .prepare(
        `SELECT t.posted_on, -t.amount_cents AS amount_cents, t.description, t.category
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.amount_cents < 0 AND t.posted_on >= ? AND t.posted_on < ? AND (? IS NULL OR a.owner = ? COLLATE NOCASE)
         ORDER BY t.posted_on, t.id`,
      )
      .all(`${addMonths(month, -UNUSUAL_LOOKBACK_MONTHS)}-01`, model.since, owner ?? null, owner ?? null) as unknown as Pick<Outflow, "posted_on" | "amount_cents" | "description" | "category">[]
  ).filter((t) => !isTransferCategory(t.category));
  const wanted = new Set(candidates.map((t) => t.merchant));
  const charges = new Map<string, { posted_on: string; amount_cents: number }[]>();
  const add = (merchant: string, t: { posted_on: string; amount_cents: number }) => {
    if (!wanted.has(merchant)) return;
    const seen = charges.get(merchant);
    if (seen) seen.push(t); else charges.set(merchant, [t]);
  };
  for (const t of older) add(merchantKey(t.description), t);
  for (const t of model.outflows) add(t.merchant, t);
  const accounts = accountsOf(db, month);

  return candidates.flatMap((t) => {
    const before = charges.get(t.merchant)!.filter((c) => c.posted_on < t.posted_on);
    if (before.length < UNUSUAL_MIN_VISITS) return [];
    const usual = median(before.map((c) => c.amount_cents));
    // In whole numbers, so that a charge at exactly the factor is never lost to rounding.
    const over = t.amount_cents * 100 >= usual * Math.round(UNUSUAL_FACTOR * 100) && t.amount_cents - usual >= UNUSUAL_MIN_OVER_CENTS;
    return over ? [{ transaction_id: t.id, posted_on: t.posted_on, description: plainName(t.description), amount_cents: t.amount_cents, usual_cents: usual, visits: before.length, category: t.category, merchant: t.merchant, basis: model.overrides.has(t.merchant) ? "set" as const : "inferred" as const, account: accounts.get(t.id)!, earlier: before.slice(-EARLIER_SHOWN).map(({ posted_on, amount_cents }) => ({ posted_on, amount_cents })), goes_to: address(`transactions/${month}`, { who: owner, q: searchFor(t.description), charge: String(t.id) }) }] : [];
  }).sort((a, b) => b.amount_cents - a.amount_cents || a.transaction_id - b.transaction_id);
}

// ── The month, charge by charge ──────────────────────────────────────────────

export interface MonthCharge {
  id: number; posted_on: string; name: string; amount_cents: number; category: string | null; account: string;
  kind: SpendingKind | "adhoc";
  /** What the merchant is known by, and whether its kind was worked out or said: what correcting it starts from. */
  merchant: string; basis: "inferred" | "set";
}

/**
 * Everything spent in the month, the latest first: the very charges `spendingBreakdown` adds up, so a list of them always
 * comes to the page's own figures. Money in and transfers are not spending, and are only in the list of transactions.
 */
export function monthCharges(db: Db, model: RecurringModel): MonthCharge[] {
  const accounts = accountsOf(db, model.month);
  return model.outflows.filter((t) => t.posted_on >= `${model.month}-01`).map((t): MonthCharge => ({
    id: t.id, posted_on: t.posted_on, name: plainName(t.description), amount_cents: t.amount_cents, category: t.category, account: accounts.get(t.id)!,
    kind: model.kindOf(t.merchant) ?? "adhoc", merchant: t.merchant, basis: model.overrides.has(t.merchant) ? "set" : "inferred",
  })).sort((a, b) => b.posted_on.localeCompare(a.posted_on) || b.id - a.id);
}

/** How many months after the one on show are there to go forward to. */
const MONTHS_AFTER = 6;
/**
 * The months to pick from: up to twelve, with the one on show among them, and some after it when it is an earlier one.
 * `trend` is the one that ends with the month on show. The month under way says so, as it is not comparable with a whole one.
 */
export function monthsToPick(db: Db, month: string, today: string, owner: string | undefined, trend: ReturnType<typeof monthlyTrend>) {
  const [now, later] = [today.slice(0, 7), addMonths(month, MONTHS_AFTER)];
  const last = later < now ? later : now;
  return (last <= month ? trend : monthlyTrend(db, last, today, owner)).map((m) => ({ ...m, in_progress: m.month === now }));
}

// ── Who paid ─────────────────────────────────────────────────────────────────

/**
 * The month's spending by whose account it left, the largest first: "joint", or a person. The same
 * transactions as `spendingBreakdown`, so the parts add up to its `spent_cents`. It says whose account
 * paid, not who bought. One person's view has only that person's accounts, so there it is null.
 */
export function whoPaid(model: RecurringModel, owner?: string) {
  if (owner !== undefined) return null;
  const start = `${model.month}-01`;
  const owners = new Map<string, { owner: string; amount_cents: number; count: number }>();
  for (const t of model.outflows) {
    if (t.posted_on < start) continue;
    const key = t.owner.toLowerCase();
    const row = owners.get(key) ?? { owner: key === "joint" ? "joint" : t.owner, amount_cents: 0, count: 0 };
    owners.set(key, { ...row, amount_cents: row.amount_cents + t.amount_cents, count: row.count + 1 });
  }
  return { owners: [...owners.values()].sort((a, b) => b.amount_cents - a.amount_cents || a.owner.localeCompare(b.owner)), only_one_bucket: owners.size === 1 };
}

// ── Coming up ────────────────────────────────────────────────────────────────

export interface UpcomingBill {
  name: string; merchant: string; kind: SpendingKind; expected_on: string;
  /** What it usually costs: a guess from its last charges, never a bill that has been seen. */
  amount_cents: number;
  /** "expected_not_seen" is a bill whose usual day has gone by with no charge on record yet. */
  state: "upcoming" | "expected_not_seen";
  basis: "inferred" | "set";
}

/**
 * Bills and subscriptions expected in the next three weeks, and what the checking accounts hold to
 * meet them. One not yet charged this month is expected on its usual day, and stays listed after that
 * day until the charge appears. One already charged is next expected next month. What is on the Recurring list
 * goes by that instead: its saved price and next day, and nothing for one that is paused, cancelled or not
 * recurring after all. Null once a month is over.
 */
export function upcomingBills(model: RecurringModel, today: string, owner: string | undefined, overview: Pick<MonthFigures, "accounts" | "income">, forecast: Forecast) {
  if (!model.in_progress) return null;
  const { month, outflows, recurring } = model;
  const through = addDays(today, UPCOMING_DAYS);
  const charged = new Set(outflows.filter((t) => t.posted_on >= `${month}-01`).map((t) => t.merchant));
  const state = (day: string) => (day < today ? "expected_not_seen" as const : "upcoming" as const);
  const saved = forecast.until(through).map((i): UpcomingBill => ({ name: plainName(i.name), merchant: plainName(i.merchant), kind: i.kind, expected_on: i.date, amount_cents: i.amount_cents, state: state(i.date), basis: "set" }));
  const items = [...recurring].flatMap(([merchant, r]): UpcomingBill[] => {
    if (forecast.listed.has(merchant)) return [];
    const expected_on = dayIn(charged.has(merchant) ? addMonths(month, 1) : month, r.day);
    if (expected_on > through) return [];
    return [{ name: plainName(r.name), merchant: plainName(merchant), kind: r.kind, expected_on, amount_cents: r.expected, state: state(expected_on), basis: r.basis }];
  }).concat(saved).sort((a, b) => a.expected_on.localeCompare(b.expected_on) || b.amount_cents - a.amount_cents || a.merchant.localeCompare(b.merchant));

  const { next_estimate: next, tax_year, estimated_tax_payments } = overview.income;
  // What the year's federal payments have averaged. They are the household's, so one person's view has no figure.
  const federal = (estimated_tax_payments as { jurisdiction: string; payments: number; amount_cents: number }[]).find((p) => p.jurisdiction === "federal");
  const known = owner === undefined && next?.quarter.endsWith(String(tax_year)) && federal ? Math.round(federal.amount_cents / federal.payments) : null;
  const checking = overview.accounts.filter((a) => a.type === "checking" && a.balance_as_of !== null);
  return {
    items,
    total_cents: items.reduce((n, i) => n + i.amount_cents, 0),
    through,
    // Kept apart from the bills and out of their total: it may be due after the days listed here.
    est_tax: next && { ...next, amount_cents: known },
    cash_cover: checking.length === 0 ? null : {
      accounts: checking.map((a) => ({ name: plainName(a.name, "Checking"), balance_cents: a.balance_cents, as_of: a.balance_as_of!, days_old: a.days_old! })),
      total_cents: checking.reduce((n, a) => n + a.balance_cents, 0),
    },
  };
}

/** The category of each merchant that recurs, so that it can be drawn beside its name: the one its latest charge is filed under, or the one given on the Recurring list. */
export function recurringGroups(model: RecurringModel, forecast: Forecast): { merchant: string; category: string | null }[] {
  const groups = new Map<string, string | null>();
  for (const t of model.outflows) if (model.kindOf(t.merchant)) groups.set(t.merchant, t.category);
  for (const [merchant, category] of forecast.groups) groups.set(merchant, category);
  return [...groups].map(([merchant, category]) => ({ merchant, category }));
}

// ── Needs you ────────────────────────────────────────────────────────────────

export type NeedKind = "setup" | "sync" | "deposits" | "stub" | "unusual" | "stale";
export interface Need {
  id: string; kind: NeedKind; count: number; title: string;
  /** Names, and for bank sync counts. No amounts, and nothing numeric from an account. */
  lines: string[];
  button: { label: string; effect: string; goes_to: string };
  /** False if the button only goes somewhere. Otherwise what it asks POST /api/needs for; `goes_to` is then the other way, one at a time. */
  write: false | ConfirmRequest;
}
export interface ConfirmRequest { action: "confirm_deposits"; month: string; payers: string[]; owner?: string }

/**
 * The payers to ask about: new this month, with a guess at what they are, and not one the bank filed as a
 * transfer. With a single month on record every payer is new, so there is nothing to single out.
 */
export const depositsToAnswer = <T extends { is_new: boolean; basis: "inferred" | "set"; kind: IncomeKind }>(money_in: { first_month: boolean; sources: T[] }): T[] =>
  money_in.first_month ? [] : money_in.sources.filter((s) => s.is_new && s.basis === "inferred" && s.kind !== "not_income");

const STEP_NAME = { transactions: "transactions", positions: "holdings", vesting: "vesting schedule", balance: "balance" } as const;

/**
 * What is waiting on a person, in the order it is worth doing: an account that is not set up, or a
 * sync that stopped, throws off everything after it. Accounts and sync are as of today, so they are
 * only asked about in the current month; a past month can still have deposits and pay stubs to answer for.
 */
export function needs(overview: MonthFigures, unusual: UnusualCharge[]): Need[] {
  const { month, in_progress: now, money_in, sync, income } = overview;
  const who = overview.viewing ?? undefined;
  const list: Need[] = [];
  const add = (need: Omit<Need, "write">, write: Need["write"] = false) => list.push({ ...need, write });

  const unfinished = now ? overview.accounts.map((a) => ({ name: plainName(a.name, "An account"), missing: a.steps.filter((s) => s.state === "todo").map((s) => STEP_NAME[s.kind]) })).filter((a) => a.missing.length) : [];
  if (unfinished.length) add({
    id: "setup", kind: "setup", count: unfinished.length,
    title: `${some(unfinished.length, "account")} to finish setting up`,
    lines: unfinished.map((a) => `${a.name}: ${a.missing.join(", ")}`),
    button: { label: "Finish setting up", effect: "Opens the checklist. Nothing changes until you add something.", goes_to: address(`setup/${month}`, { who }) },
  });

  // Bank sync is the household's, so it is not raised in one person's view (the foot of the page still says it).
  const syncLines = now && !who && sync ? [
    sync.refused_batches && `${some(sync.refused_batches, "batch", "batches")} refused`,
    sync.unlinked_accounts && `${some(sync.unlinked_accounts, "account")} not linked yet`,
    sync.to_review && `${some(sync.to_review, "difference")} to review`,
  ].filter((line): line is string => !!line) : [];
  if (syncLines.length) add({
    id: "sync", kind: "sync", count: sync!.refused_batches + sync!.unlinked_accounts + sync!.to_review,
    title: "Bank sync needs a look",
    lines: syncLines,
    button: { label: "Open Bank sync", effect: "Shows what is waiting. Nothing changes until you decide.", goes_to: address(`overview/${month}`, { sync: "1" }) },
  });

  const asked = depositsToAnswer(money_in);
  const payers = asked.map((s) => s.payer);
  // All of them in one press, or none: a button that left some out would not do what it says.
  const confirmable = payers.length <= CONFIRM_MAX && payers.every((p) => p.length >= 1 && p.length <= CONFIRM_MAX_KEY);
  if (asked.length) add({
    id: "deposits", kind: "deposits", count: asked.length,
    title: asked.length === 1 ? "1 deposit needs an answer" : `${asked.length} deposits need an answer`,
    lines: asked.map((s) => `${plainName(s.name)}: ${s.why}`),
    button: {
      label: `${confirmable ? "Confirm" : "Answer"} ${some(asked.length, "deposit")}`,
      effect: !confirmable ? "Opens Spending, where each one is asked about."
        : `Marks ${asked.length === 1 ? "it" : asked.length === 2 ? "both" : `all ${asked.length}`} as income, as Hearth guessed. Nothing else changes.`,
      goes_to: address(`spending/${month}`, { who }),
    },
  }, confirmable && { action: "confirm_deposits", month, payers, ...(who && { owner: who }) });

  // A deposit that a stub on file already looks like is not missing one; it is raised on its own line below.
  const missing = income.stubs.streams.flatMap((s) => s.deposits.filter((x) => x.status === "wanted" && !x.match && (now || x.posted_on.startsWith(month))).map((x) => ({ ...x, payer: s.source.name })))
    .sort((a, b) => b.posted_on.localeCompare(a.posted_on) || b.transaction_id - a.transaction_id);
  if (missing.length) {
    const latest = missing[0]!;
    add({
      id: "stub", kind: "stub", count: missing.length,
      title: missing.length === 1 ? `Pay stub missing for ${day(latest.posted_on)}` : `${missing.length} pay stubs missing`,
      lines: missing.map((x) => `${plainName(x.payer)}, ${day(x.posted_on)}`),
      button: { label: missing.length === 1 ? "Add the pay stub" : `Add the ${day(latest.posted_on)} pay stub`, effect: `Opens Income with the ${day(latest.posted_on)} deposit picked.`, goes_to: address(`income/${month}`, { who, stub: String(latest.transaction_id) }) },
    });
  }
  if (now && income.stubs.to_tie) add({
    id: "stub-tie", kind: "stub", count: income.stubs.to_tie,
    title: income.stubs.to_tie === 1 ? "1 pay stub matches a deposit" : `${income.stubs.to_tie} pay stubs match a deposit`,
    lines: income.stubs.streams.filter((s) => s.untied.some((u) => u.deposit)).map((s) => plainName(s.source.name)),
    button: { label: income.stubs.to_tie === 1 ? "Check the match" : "Check the matches", effect: "Opens Income, where you say whether they belong together.", goes_to: address(`income/${month}`, { who }) },
  });

  if (unusual.length) add({
    id: "unusual", kind: "unusual", count: unusual.length,
    title: unusual.length === 1 ? "1 charge looks unusual" : `${unusual.length} charges look unusual`,
    lines: unusual.map((t) => `${t.description}, ${day(t.posted_on)}`),
    button: { label: `Review ${some(unusual.length, "charge")}`, effect: "Opens Spending, with each beside its usual. Nothing changes until you choose.", goes_to: address(`spending/${month}`, { who }) },
  });

  const stale = overview.accounts.filter((a) => a.stale).sort((a, b) => b.days_old! - a.days_old!);
  if (stale.length) {
    const [least, most] = [stale.at(-1)!.days_old!, stale[0]!.days_old!];
    const age = least === most ? `${most} days old` : `at least ${least} days old`;
    add({
      id: "stale", kind: "stale", count: stale.length,
      title: stale.length === 1 ? `1 balance is ${age}` : `${stale.length} balances are ${age}`,
      lines: stale.map((a) => plainName(a.name, "An account")),
      button: { label: stale.length === 1 ? "Update 1 balance" : `Update ${stale.length} balances`, effect: stale.length === 1 ? "Opens Accounts at its balance." : "Opens Accounts at each balance in turn.", goes_to: address(`accounts/${month}`, { who, update: stale.map((a) => a.id).join(",") }) },
    });
  }
  return list;
}

/** Everything the Overview page adds to the month. `overview` is the rest of that month, already worked out. */
export function homeBlock(db: Db, month: string, today: string, owner: string | undefined, overview: MonthFigures, model: RecurringModel = recurringModel(db, month, today, owner), forecast: Forecast = renewalForecast(db, today, owner)) {
  const acknowledged = acknowledgedCharges(db);
  const flagged = flaggedCharges(db, month, today, owner, model);
  const unusual = flagged.filter((t) => !acknowledged.has(t.transaction_id));
  // Everything "Worth a second look" on Spending asks about, which the phone's nav says on every page. Prices are the
  // Recurring list's, which is as it is today, so they are only asked about in the current month.
  const to_check = unusual.length + depositsToAnswer(overview.money_in).length + (overview.in_progress ? pricesAsked(db, today, owner) : 0);
  return { needs: needs(overview, unusual), to_check, unusual, checked: flagged.filter((t) => acknowledged.has(t.transaction_id)), who_paid: whoPaid(model, owner), upcoming: upcomingBills(model, today, owner, overview, forecast), groups: recurringGroups(model, forecast), budgets: budgetStatus(db, month, today, owner, model), budget_months: budgetMonths(db, month, owner, model), charges: monthCharges(db, model), months: monthsToPick(db, month, today, owner, overview.spending.trend) };
}
