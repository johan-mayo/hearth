// Everything the web UI shows for one month, assembled from the shared queries.
import type { Db } from "./db.ts";
import { today as todayStr } from "./money.ts";
import { ACCOUNT_TYPES } from "./ledger.ts";
import { allocation, incomeSummary, listAccounts, netWorth, netWorthHistory, people, unvested } from "./queries.ts";
import { bankIncome, enteredIncome, payStubs } from "./income.ts";
import { syncStatus } from "./sync.ts";
import { homeBlock } from "./home.ts";
import { type Forecast, renewalForecast, withRenewals } from "./recurring.ts";
import { type RecurringModel, addMonths, moneyIn, monthAsOf, monthEnd, monthlyTrend, recurringModel, spendingBreakdown, spendingComparison } from "./spending.ts";

const INVESTMENT_TYPES = new Set(["brokerage", "crypto", "401k", "roth_401k", "ira", "roth_ira", "hsa"]);
const SPENDING_TYPES = new Set(["checking", "credit_card"]); // where day-to-day spending shows up
const STALE_AFTER_DAYS = 30;
const CONCENTRATION_PCT = 20; // a single-company holding above this share of investments gets flagged
// A broad fund being your largest holding is the goal, not a risk, so these classes are never flagged.
const DIVERSIFIED_CLASSES = new Set(["us_stock", "intl_stock", "bond", "cash", "fund", "target_date", "real_estate"]);

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/** Federal estimated-tax due dates (weekend and holiday shifts not applied). */
export function nextEstimatedTaxDue(asOf: string): { quarter: string; due: string } {
  const y = Number(asOf.slice(0, 4));
  const dates = [
    { quarter: `Q4 ${y - 1}`, due: `${y}-01-15` },
    { quarter: `Q1 ${y}`, due: `${y}-04-15` },
    { quarter: `Q2 ${y}`, due: `${y}-06-15` },
    { quarter: `Q3 ${y}`, due: `${y}-09-15` },
    { quarter: `Q4 ${y}`, due: `${y + 1}-01-15` },
  ];
  return dates.find((d) => d.due >= asOf)!;
}

const STOCK_PLAN_TYPES = new Set(["brokerage"]); // where unvested shares from an employer's plan sit
export type SetupStepKind = "transactions" | "positions" | "vesting" | "balance";
/**
 * `sync` marks a transactions step on an account linked to a bank feed. Such an account is
 * "waiting" while the feed has sent it nothing: there is nothing the person has to do, though
 * a file can still be uploaded to fill in meanwhile.
 */
export interface SetupStep { kind: SetupStepKind; state: "todo" | "done" | "skipped" | "waiting"; latest: string | null; sync?: true }

/**
 * What each account needs before it is fully set up, and how far along it is. Every account
 * needs a balance. Accounts you spend from also want their transactions, and accounts that hold
 * investments their positions; those two uploads can be skipped, a balance cannot.
 */
function setupSteps(db: Db, today: string) {
  const latest = (table: "transactions" | "holdings", column: string) =>
    new Map((db.prepare(`SELECT account_id, MAX(${column}) AS latest FROM ${table} GROUP BY account_id`).all() as { account_id: number; latest: string }[]).map((r) => [r.account_id, r.latest]));
  const transactions = latest("transactions", "posted_on");
  const positions = latest("holdings", "as_of");
  // For vesting, the date shown is the next vest still to come; a schedule that has fully vested is still a finished step.
  const vesting = new Map((db.prepare("SELECT account_id, MIN(CASE WHEN vest_on > ? THEN vest_on END) AS next FROM vesting GROUP BY account_id").all(today) as { account_id: number; next: string | null }[]).map((r) => [r.account_id, r.next]));
  const skipped = new Set((db.prepare("SELECT account_id, step FROM setup_skips").all() as { account_id: number; step: string }[]).map((r) => `${r.account_id} ${r.step}`));
  const linked = new Set((db.prepare("SELECT account_id FROM account_links").all() as { account_id: number }[]).map((r) => r.account_id));

  return (id: number, type: string, balanceAsOf: string | null): SetupStep[] => {
    const upload = (kind: "transactions" | "positions" | "vesting", found: boolean, latest: string | null): SetupStep =>
      ({ kind, state: found ? "done" : skipped.has(`${id} ${kind}`) ? "skipped" : "todo", latest });
    const transactionsStep = (account: number, step: SetupStep): SetupStep =>
      linked.has(account) ? { ...step, state: step.state === "todo" ? "waiting" : step.state, sync: true } : step;
    const holds = INVESTMENT_TYPES.has(type) ? upload("positions", positions.has(id), positions.get(id) ?? null) : null;
    return [
      ...(SPENDING_TYPES.has(type) ? [transactionsStep(id, upload("transactions", transactions.has(id), transactions.get(id) ?? null))] : []),
      ...(holds ? [holds] : []),
      ...(STOCK_PLAN_TYPES.has(type) ? [upload("vesting", vesting.has(id), vesting.get(id) ?? null)] : []),
      // A positions file brings the balance with it, so the balance is only asked for on its own
      // once that upload is out of the way.
      ...(holds?.state === "todo" && !balanceAsOf ? [] : [{ kind: "balance" as const, state: balanceAsOf ? "done" as const : "todo" as const, latest: balanceAsOf }]),
    ];
  };
}

/**
 * One month for the whole household, or with `owner` for one person: only the accounts, spending,
 * holdings and income in that person's name. Joint accounts belong to no one person, so a
 * one-person view leaves them out and says how much that is. `home` is what the Overview page
 * leads with, worked out from the rest.
 */
export function monthOverview(db: Db, month: string, today: string = todayStr(), owner?: string) {
  // Which merchants recur is the slow part, and the figures, the trend and the home page all need it.
  const model = recurringModel(db, month, today, owner);
  const forecast = renewalForecast(db, today, owner);
  const figures = monthFigures(db, month, today, owner, model, forecast);
  return { ...figures, home: homeBlock(db, month, today, owner, figures, model, forecast) };
}

/** Everything in `monthOverview` but `home`, which is built on it. */
export type MonthFigures = ReturnType<typeof monthFigures>;
function monthFigures(db: Db, month: string, today: string, owner: string | undefined, model: RecurringModel, forecast: Forecast) {
  const asOf = monthAsOf(month, today);
  const inProgress = today.slice(0, 7) === month;
  const now = netWorth(db, asOf, owner);
  const before = netWorth(db, monthEnd(addMonths(month, -1)), owner);
  const mine = (a: { owner: string }) => owner === undefined || a.owner.toLowerCase() === owner.toLowerCase();
  const joint = owner === undefined ? null : netWorth(db, asOf, "joint");
  const previousBalance = new Map(before.accounts.map((a) => [a.name, a.balance_cents]));

  const ids = new Map((db.prepare("SELECT id, name FROM accounts").all() as { id: number; name: string }[]).map((r) => [r.name, r.id]));
  // An account that has never had a balance counts for nothing yet, but it is listed for the
  // current month so that it can be seen and filled in.
  const waiting = inProgress ? listAccounts(db).filter((a) => a.balance_as_of === null && a.closed_on === null && mine(a)) : [];
  const steps = setupSteps(db, today);
  const accounts = [...now.accounts, ...waiting.map((a) => ({ ...a, balance_cents: 0 }))].map((a) => {
    const days_old = a.balance_as_of === null ? null : daysBetween(a.balance_as_of, asOf);
    const previous = previousBalance.get(a.name);
    const id = ids.get(a.name)!;
    return {
      id, name: a.name, institution: a.institution, type: a.type, class: a.class, tax_treatment: a.tax_treatment, owner: a.owner,
      balance_cents: a.balance_cents, balance_as_of: a.balance_as_of,
      // Signed so that positive always means net worth went up (a loan paid down is positive).
      change_cents: previous === undefined ? null : (a.balance_cents - previous) * (a.class === "liability" ? -1 : 1),
      days_old,
      stale: inProgress && days_old !== null && days_old > STALE_AFTER_DAYS,
      steps: steps(id, a.type, a.balance_as_of),
    };
  });

  const spending = withRenewals(spendingBreakdown(db, month, today, owner, model), forecast);
  const incoming = moneyIn(db, month, today, owner);
  const alloc = allocation(db, asOf, owner);
  const invested = accounts.filter((a) => a.class === "asset" && INVESTMENT_TYPES.has(a.type));
  const investedTotal = invested.reduce((n, a) => n + a.balance_cents, 0);
  const byTax = new Map<string, { amount_cents: number; accounts: string[] }>();
  for (const a of invested) {
    const t = byTax.get(a.tax_treatment) ?? { amount_cents: 0, accounts: [] };
    byTax.set(a.tax_treatment, { amount_cents: t.amount_cents + a.balance_cents, accounts: [...t.accounts, a.name] });
  }
  const top = alloc.positions.find((p) => !DIVERSIFIED_CLASSES.has(p.asset_class ?? ""));

  const income = incomeSummary(db, Number(month.slice(0, 4)), owner) as unknown as {
    by_source: Record<string, unknown>[];
    by_kind: { kind: string; gross_cents: number }[];
    by_owner: Record<string, unknown>[];
    estimated_tax_payments: Record<string, unknown>[];
  };
  const grossIncome = income.by_kind.reduce((n, k) => n + k.gross_cents, 0);
  // How this month reads each payer (recurring or one-off, guessed or said), for the payers it has seen.
  const depositKind = new Map<string, { kind: string; basis: string }>([
    ...incoming.expected.map((e) => [e.payer, { kind: "recurring", basis: e.basis }] as const),
    ...incoming.sources.map((x) => [x.payer, { kind: x.kind, basis: x.basis }] as const),
  ]);
  const fromBank = bankIncome(db, Number(month.slice(0, 4)), month, owner);
  const enteredThisMonth = enteredIncome(db, month, owner);
  // 1099 and business income arrives with nothing withheld, whether it was entered or only seen in the bank.
  const untaxed = (k: { kind: string }) => k.kind === "1099" || k.kind === "business";
  const untaxedIncome = income.by_kind.filter(untaxed).reduce((n, k) => n + k.gross_cents, 0) + fromBank.by_kind.filter(untaxed).reduce((n, k) => n + k.amount_cents, 0);
  const types = new Map<string, { kind: string; entered_cents: number; bank_cents: number }>();
  const type = (kind: string) => types.get(kind) ?? types.set(kind, { kind, entered_cents: 0, bank_cents: 0 }).get(kind)!;
  for (const k of income.by_kind) type(k.kind).entered_cents += k.gross_cents;
  for (const k of fromBank.by_kind) type(k.kind).bank_cents += k.amount_cents;

  // Money in and out for each of the last twelve months that has transactions, this one last.
  const trend = monthlyTrend(db, month, today, owner, model);
  const lastTransaction = db.prepare("SELECT MAX(posted_on) AS d FROM transactions").get() as { d: string | null };

  const first = db.prepare("SELECT MIN(as_of) AS d FROM balance_snapshots").get() as { d: string | null };
  const months: string[] = [];
  for (let m = (first.d ?? today).slice(0, 7); m <= today.slice(0, 7); m = addMonths(m, 1)) months.push(m);

  return {
    people: people(db),
    // Whose money this is: null for the whole household.
    viewing: owner ?? null,
    joint_left_out: joint && joint.accounts.length > 0 ? { accounts: joint.accounts.length, net_worth_cents: joint.net_worth_cents } : null,
    month,
    as_of: asOf,
    in_progress: inProgress,
    months,
    sync: bankSync(db),
    net_worth: {
      net_worth_cents: now.net_worth_cents,
      assets_cents: now.assets_cents,
      liabilities_cents: now.liabilities_cents,
      change_cents: before.accounts.length ? now.net_worth_cents - before.net_worth_cents : null,
      previous_month: addMonths(month, -1),
      history: netWorthHistory(db, { from: `${addMonths(month, -11)}-01`, to: asOf, interval: "month", owner }),
    },
    accounts,
    closed_accounts: db.prepare("SELECT id, name, closed_on FROM accounts WHERE closed_on IS NOT NULL AND closed_on <= ? AND (? IS NULL OR owner = ? COLLATE NOCASE) ORDER BY name").all(asOf, owner ?? null, owner ?? null),
    account_types: ACCOUNT_TYPES, // what the add-account form offers, with each type's class and usual tax treatment
    spending: {
      ...spending,
      // This month against the three before it; null until there is an earlier month to compare with.
      compared: spendingComparison(db, month, today, owner),
      trend,
      transactions_through: lastTransaction.d,
    },
    // Deposits into accounts you own. Take-home amounts, unlike the gross figures under income.
    money_in: incoming,
    investments: {
      total_cents: investedTotal,
      positions: alloc.positions,
      positions_total_cents: alloc.holdings_total_cents,
      by_account: invested.map((a) => ({ name: a.name, tax_treatment: a.tax_treatment, owner: a.owner, amount_cents: a.balance_cents })).sort((a, b) => b.amount_cents - a.amount_cents),
      by_tax_treatment: [...byTax].map(([tax_treatment, v]) => ({ tax_treatment, ...v })).sort((a, b) => b.amount_cents - a.amount_cents),
      concentration: top && (top.pct_of_holdings ?? 0) >= CONCENTRATION_PCT ? { symbol: top.symbol, asset_class: top.asset_class, pct: top.pct_of_holdings } : null,
    },
    // Potential, not wealth: none of this is in any figure above. Only given for the current month,
    // since the schedule on record and the share price are both as of now.
    unvested: unvested(db, inProgress ? asOf : "9999-12-31", owner),
    income: {
      tax_year: Number(month.slice(0, 4)),
      ...income,
      gross_cents: grossIncome,
      // What the bank shows arriving that no entered pay accounts for. Take-home, not gross.
      from_bank: { ...fromBank, payers: fromBank.payers.map((p) => ({ ...p, ...(depositKind.get(p.payer) ?? { kind: p.kind, basis: p.kind ? "set" : "inferred" }) })) },
      // Entered and bank income together, for the year and for this month.
      total_cents: grossIncome + fromBank.year_cents,
      // Each paycheck from a W-2 stream, and whether its pay stub has been added.
      stubs: payStubs(db, Number(month.slice(0, 4)), owner),
      // The same total by how it is taxed; "unknown" is bank income nobody has put a type to yet.
      by_type: [...types.values()].sort((a, b) => b.entered_cents + b.bank_cents - (a.entered_cents + a.bank_cents)),
      month: { entered_cents: enteredThisMonth, bank_cents: fromBank.month_cents, total_cents: enteredThisMonth + fromBank.month_cents },
      untaxed_income_cents: untaxedIncome,
      next_estimate: untaxedIncome > 0 ? nextEstimatedTaxDue(asOf) : null,
    },
  };
}

/** When bank sync last ran and how much is waiting on a person, or null if it has never been set up. */
function bankSync(db: Db) {
  const s = syncStatus(db);
  if (!s.sources.length && s.linked + s.unlinked.length === 0 && !s.failed_since_last_sync.length) return null;
  return {
    // UTC, as SQLite records it ("YYYY-MM-DD HH:MM:SS"); null until a batch has been applied.
    last_applied_at: s.sources.map((x) => x.applied_at).sort().at(-1) ?? null,
    to_review: s.open_reviews,
    unlinked_accounts: s.unlinked.length,
    refused_batches: s.failed_since_last_sync.length,
    // Linked accounts that take transactions, and how many of those the feed has sent anything for.
    ...(db.prepare(
      `SELECT COUNT(*) AS spending_accounts,
              COALESCE(SUM(EXISTS (SELECT 1 FROM transactions t WHERE t.account_id = a.id AND t.source_txn_id IS NOT NULL)), 0) AS with_transactions
       FROM account_links l JOIN accounts a ON a.id = l.account_id
       WHERE a.closed_on IS NULL AND a.type IN (${[...SPENDING_TYPES].map((t) => `'${t}'`).join(", ")})`,
    ).get() as { spending_accounts: number; with_transactions: number }),
  };
}
