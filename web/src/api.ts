// The shape of GET /api/month/:month (built by src/overview.ts on the server). Money is integer cents.
import { useCallback, useEffect, useState } from "react";

export interface Account {
  id: number;
  name: string;
  institution: string | null;
  type: string;
  class: "asset" | "liability";
  tax_treatment: string;
  owner: string;
  /** Zero, with a null date, until the first balance is recorded. */
  balance_cents: number;
  balance_as_of: string | null;
  change_cents: number | null;
  days_old: number | null;
  stale: boolean;
  steps: SetupStep[];
}

/** One thing an account needs before it is fully set up. `latest` is the date of the newest data behind a finished step. */
/** `sync`: the account is linked to bank sync. "waiting": linked, and the feed has sent it no transactions yet. */
export interface SetupStep { kind: "transactions" | "positions" | "vesting" | "balance"; state: "todo" | "done" | "skipped" | "waiting"; latest: string | null; sync?: true }

export interface RecurringItem {
  name: string;
  merchant: string;
  kind: "bill" | "subscription";
  /** Whether Hearth worked the kind out from past months or you set it. */
  basis: "inferred" | "set";
  amount_cents: number;
  date: string;
  status: "paid" | "scheduled";
  overdue: boolean;
}

export interface CategoryTotal { category: string; amount_cents: number; count: number }

export interface Spending {
  in_progress: boolean;
  spent_cents: number;
  bills_cents: number;
  subscriptions_cents: number;
  adhoc_cents: number;
  scheduled_cents: number;
  bills_monthly_cents: number;
  subscriptions_monthly_cents: number;
  bills: RecurringItem[];
  subscriptions: RecurringItem[];
  adhoc: {
    count: number;
    by_category: CategoryTotal[];
    largest: { posted_on: string; amount_cents: number; description: string; category: string | null }[];
    /** What went to each merchant that is not a bill or a subscription, largest first. */
    merchants: {
      merchant: string; name: string; category: string | null; amount_cents: number; count: number; basis: "inferred" | "set";
      /** The earlier month in which it charged the same amount: a likely subscription not yet recognised. */
      repeat_of: string | null;
    }[];
  };
  by_category: CategoryTotal[];
  /** This month against the average of the months before it; null until there is an earlier month. */
  compared: {
    months: string[];
    /** While the month is open, earlier months are cut off at this day too. */
    through_day: number | null;
    spent_cents: number;
    usual_cents: number;
    by_category: { category: string; amount_cents: number; usual_cents: number; change_cents: number }[];
  } | null;
  /** Up to twelve months ending with this one, oldest first. */
  trend: { month: string; bills_cents: number; subscriptions_cents: number; adhoc_cents: number; in_cents: number }[];
  /** The date of the newest transaction on record. */
  transactions_through: string | null;
}

export type IncomeKind = "recurring" | "one_off" | "not_income";

/** Deposits into accounts you own: take-home money, as it arrived. */
export interface MoneyIn {
  total_cents: number;
  recurring_cents: number;
  one_off_cents: number;
  not_income_cents: number;
  sources: {
    payer: string; name: string; amount_cents: number; count: number; last_on: string | null;
    kind: IncomeKind; basis: "inferred" | "set"; why: string;
    /** Seen for the first time this month. */
    is_new: boolean;
    usual_cents: number | null;
  }[];
  /** Recurring payers that have not paid yet this month. */
  expected: { payer: string; name: string; usual_cents: number; basis: "inferred" | "set" }[];
  /** New payers whose kind is still a guess. */
  questions: number;
  first_month: boolean;
}

export interface BankIncome {
  year_cents: number;
  month_cents: number;
  payers: {
    payer: string; name: string;
    /** What it adds to the year, and to this month. */
    amount_cents: number; month_cents: number;
    /** Everything it deposited this year, counted or not. */
    deposited_cents: number;
    months: string[];
    /** The entered income source it is the take-home side of, if any. */
    source: { id: number; name: string; basis: "auto" | "set" } | null;
    owner: string;
    kind: IncomeKind | null;
    basis: "inferred" | "set";
    /** How it is taxed (w2, 1099, business, other): its stream's kind, a guess from the description, or not known. */
    income_kind: string | null;
    income_kind_basis: "set" | "guessed" | null;
    income_kind_why: string | null;
  }[];
  /** Payers whose deposits are all accounted for by entered pay. */
  covered: { payer: string; name: string; deposited_cents: number; source: string }[];
  by_owner: { owner: string; amount_cents: number }[];
  by_kind: { kind: string; amount_cents: number }[];
  /** Everything each stream's payers deposited this year: the take-home side of what was entered. */
  deposited_by_source: { source: string; deposited_cents: number }[];
}

/** GET /api/merchant: one merchant or payer over the last six months. */
export interface MerchantDetail {
  key: string;
  flow: "in" | "out";
  name: string;
  category: string | null;
  months: { month: string; amount_cents: number; count: number }[];
  recent: { posted_on: string; amount_cents: number; description: string }[];
  categories: string[];
  /** For a payer: the income sources entered by hand, and the one it is taken to be. */
  sources?: { id: number; name: string; kind: string; owner: string }[];
  source_id?: number | null;
  source_basis?: "auto" | "set";
  kind_guess?: { kind: string; why: string } | null;
}

export interface Position {
  symbol: string;
  asset_class: string | null;
  value_cents: number;
  accounts: string;
  pct_of_holdings: number | null;
}

export interface IncomeRow {
  source?: string;
  kind?: string;
  owner?: string;
  type?: string;
  events: number;
  gross_cents: number;
  federal_withheld_cents: number;
  state_withheld_cents: number;
  social_security_cents: number;
  medicare_cents: number;
  sdi_cents: number;
  pretax_401k_cents: number;
  hsa_cents: number;
}

export interface Person { id: number; name: string; birth_year: number | null; relationship: string }

export interface Overview {
  /** Everyone in the household, yourself first. Empty until the first-run step has been done. */
  people: Person[];
  /** Whose money this is: null for the whole household. */
  viewing: string | null;
  /** In a one-person view, the joint accounts that are not shown. */
  joint_left_out: { accounts: number; net_worth_cents: number } | null;
  month: string;
  as_of: string;
  in_progress: boolean;
  months: string[];
  /** Bank sync, if it has been set up: when a batch was last applied (UTC) and what is waiting on a person. */
  /** `spending_accounts`: linked accounts that take transactions; `with_transactions`: how many the feed has sent any for. */
  sync: { last_applied_at: string | null; to_review: number; unlinked_accounts: number; refused_batches: number; spending_accounts: number; with_transactions: number } | null;
  net_worth: {
    net_worth_cents: number;
    assets_cents: number;
    liabilities_cents: number;
    change_cents: number | null;
    previous_month: string;
    history: { date: string; net_worth_cents: number }[];
  };
  accounts: Account[];
  closed_accounts: { id: number; name: string; closed_on: string }[];
  account_types: Record<string, { class: "asset" | "liability"; tax: string }>;
  spending: Spending;
  money_in: MoneyIn;
  investments: {
    total_cents: number;
    positions: Position[];
    positions_total_cents: number;
    by_account: { name: string; tax_treatment: string; owner: string; amount_cents: number }[];
    by_tax_treatment: { tax_treatment: string; amount_cents: number; accounts: string[] }[];
    concentration: { symbol: string; asset_class: string | null; pct: number } | null;
  };
  unvested: Unvested;
  income: {
    tax_year: number;
    by_source: IncomeRow[];
    by_kind: IncomeRow[];
    by_owner: IncomeRow[];
    estimated_tax_payments: { jurisdiction: string; payments: number; amount_cents: number }[];
    /** Entered by hand: gross pay, before anything was withheld. */
    gross_cents: number;
    /** Picked up from bank deposits, for the months no entered pay accounts for. Take-home. */
    from_bank: BankIncome;
    /** Entered and bank income together, for the tax year and for this month. */
    total_cents: number;
    month: { entered_cents: number; bank_cents: number; total_cents: number };
    /** Each paycheck from a W-2 stream this year, newest first, and whether its pay stub is in. */
    stubs: {
      wanted: number;
      /** Account updates a stub has suggested that are still waiting for an answer. */
      suggested: number;
      /** `accounts` is where each kind of contribution from the stream went last time. */
      /** Stubs saved before their paycheck was on record that now have a deposit to be tied to. */
      to_tie: number;
      /** Every W-2 stream, with or without deposits. `untied` are its stubs that have no deposit yet. */
      streams: { source: { id: number; name: string; owner: string }; accounts: Partial<Record<ContributionKind, number>>; wanted: number; deposits: StubDeposit[]; untied: UntiedStub[] }[];
    };
    /** The total by how it is taxed; "unknown" is bank income with no type yet. */
    by_type: { kind: string; entered_cents: number; bank_cents: number }[];
    untaxed_income_cents: number;
    next_estimate: { quarter: string; due: string } | null;
  };
  home: Home;
}

/** What the Overview page leads with (src/home.ts). */
export interface Home {
  /** What is waiting on a person, first things first. */
  needs: Need[];
  /** How many things "Worth a second look" on Spending has in it. */
  to_check: number;
  /** This month's charges well over what the same merchant usually charges, largest first. */
  unusual: UnusualCharge[];
  /** Those that would be among them, if somebody had not said they are fine. */
  checked: UnusualCharge[];
  /** The month's spending by whose account it left ("joint", or a person); null in a one-person view. */
  who_paid: { owners: { owner: string; amount_cents: number; count: number }[]; only_one_bucket: boolean } | null;
  /** The category of each merchant that recurs. */
  groups: { merchant: string; category: string | null }[];
  /** Bills and subscriptions expected in the next three weeks; null once a month is over. */
  upcoming: {
    items: { name: string; merchant: string; kind: "bill" | "subscription"; expected_on: string; amount_cents: number; state: "upcoming" | "expected_not_seen"; basis: "inferred" | "set" }[];
    total_cents: number;
    through: string;
    /** The next federal estimate, not part of the total. The amount is what this year's have averaged, if there were any. */
    est_tax: { quarter: string; due: string; amount_cents: number | null } | null;
    /** What the checking accounts held when each was last updated. */
    cash_cover: { accounts: { name: string; balance_cents: number; as_of: string; days_old: number }[]; total_cents: number } | null;
  } | null;
  /** How the month stands against each budget: over first, then close, then the rest. Budgets are the household's, so null in a one-person view. */
  budgets: BudgetStatus[] | null;
  /** What the Budgets page adds to that; null in a one-person view too. */
  budget_months: BudgetMonths | null;
  /** Everything spent in the month, the latest first. It adds up to `spending.spent_cents`. */
  charges: MonthCharge[];
  /** The months to pick from, oldest first, as `spending.trend` has them: up to twelve, with later ones when an earlier month is on show. */
  months: (Spending["trend"][number] & { in_progress: boolean })[];
}

export interface MonthCharge {
  id: number; posted_on: string; name: string; amount_cents: number; category: string | null; account: string;
  kind: "bill" | "subscription" | "adhoc"; merchant: string; basis: "inferred" | "set";
}
/** `budgets`: what was spent under each in the six whole months before, as far as there are records, and whether it is mostly bills and subscriptions. `without`: what has no budget, with what it usually comes to. */
export interface BudgetMonths {
  budgets: { category: string; fixed: boolean; past: { month: string; spent_cents: number }[] }[];
  without: { category: string; usual_cents: number; spent_cents: number }[];
}

export interface UnusualCharge {
  transaction_id: number; posted_on: string; description: string; amount_cents: number; usual_cents: number; visits: number; category: string | null;
  merchant: string; basis: "inferred" | "set"; account: string;
  /** The merchant's latest charges before it, oldest first. */
  earlier: { posted_on: string; amount_cents: number }[];
  /** Its address among the month's transactions. */
  goes_to: string;
}

/** One category's budget. `unmatched`: no transaction on record is under its name. */
export interface Budget { category: string; monthly_cents: number; unmatched: boolean }
export interface BudgetStatus extends Budget {
  spent_cents: number; left_cents: number; over_cents: number; ratio: number;
  state: "ok" | "near" | "over";
  /** What most of it went to, as a sentence; null if nothing was spent. */
  why: string | null;
}
/** What GET /api/budgets answers: what the editor opens on. A category is spelled the same in all three. */
export interface BudgetChoices { budgets: Budget[]; suggestions: { category: string; monthly_cents: number }[]; categories: string[] }
/** What POST /api/budgets answers: the budget now, and before, null for none. The receipt takes the change back; null if nothing changed, or it was an undo. */
export interface BudgetChange { category: string; monthly_cents: number | null; previous_cents: number | null; receipt: string | null }

/** One row of "Needs you". `lines` are names and counts; `goes_to` is an address of the app's own. */
export interface Need {
  id: string;
  kind: "setup" | "sync" | "deposits" | "stub" | "unusual" | "stale";
  count: number;
  title: string;
  lines: string[];
  button: { label: string; effect: string; goes_to: string };
  /** False if the button only goes somewhere; otherwise what it sends to POST /api/needs when it is pressed. */
  write: false | ConfirmRequest;
}
export interface ConfirmRequest { action: "confirm_deposits"; month: string; payers: string[]; owner?: string }
/** What POST /api/needs answers. `receipt` is what undoing it sends back: null if nothing was confirmed. */
export interface DepositsConfirmed { confirmed: number; skipped: number; receipt: string | null }
export interface DepositsUndone { undone: number }
export interface ChargeMark { transaction_id: number; acked: boolean }

/** One of the bills and subscriptions that are kept. */
export interface RenewalItem {
  id: number; name: string; section: "bill" | "subscription"; amount_cents: number; cadence: "weekly" | "monthly" | "yearly";
  /** What its charges are searched for by, or null if there are none on record. */
  merchant: string | null;
  /** Null when it is not known; in the past when a charge was expected and has not been seen. */
  next_charge_on: string | null;
  /** The day a monthly charge was due, once a week has gone by without it. */
  not_seen_since: string | null;
  last_charge: { posted_on: string; amount_cents: number } | null;
  owner: string | null;
  /** Whether somebody said whose it is, rather than it following the account. */
  owner_set: boolean;
  account: { id: number; name: string } | null;
  category: string | null;
  status: "active" | "paused" | "cancelled";
  origin: "detected" | "manual";
  cancelled_on: string | null;
  monthly_cents: number; yearly_cents: number;
  /** The latest charge, when it came to another price than the one saved. */
  price: { was_cents: number; now_cents: number; charged_on: string } | null;
  /** "Still using this?", and why: the months it has been charged in a row, and the others in its category. */
  nudge: { kinds: ("unused" | "duplicate")[]; months: number; same_as: string[] } | null;
}
export interface RenewalSuggestion {
  merchant: string; name: string; section: RenewalItem["section"]; amount_cents: number; cadence: "monthly" | "yearly"; next_charge_on: string;
  account: { id: number; name: string }; owner: string; category: string | null; why: "monthly" | "seen_twice" | "yearly"; seen: number;
}
export interface RenewalTotals { monthly_cents: number; yearly_cents: number }
/** What GET /api/recurring answers: the list as it is today, whatever month is on show. */
export interface Renewals {
  as_of: string; viewing: string | null;
  bill: RenewalTotals & { items: RenewalItem[] }; subscription: RenewalTotals & { items: RenewalItem[] }; totals: RenewalTotals;
  suggestions: RenewalSuggestion[];
  /** Every merchant somebody has answered about, those turned down included. */
  listed: string[];
  accounts: { id: number; name: string; owner: string }[];
  categories: string[];
}
/** What POST /api/recurring answers: the item as it is now, or null if it is not on the list, and the receipt that undoing it sends back, if it can be. */
export interface RenewalChange { id: number; item: RenewalItem | null; receipt: string | null }

/** Shares not yet vested. Potential only: none of it is in net worth, a balance, or the holdings. */
export interface Unvested {
  /** What the stocks with a known price come to. */
  total_cents: number;
  /** Stocks with no known share price, which `total_cents` leaves out. */
  unpriced: string[];
  symbols: { symbol: string; shares: number; price_cents: number | null; price_as_of: string | null; price_source: "holdings" | "manual" | null; value_cents: number | null; next_vest_on: string; last_vest_on: string }[];
  vests: { id: number; account_id: number; account: string; symbol: string; vest_on: string; shares: number; value_cents: number | null }[];
}

/**
 * Why a month could not be loaded. "network": nothing answered at all, so the server is not
 * running or cannot be reached. "http": the server answered and said what was wrong; `logged`
 * when the fault was the server's own, which is the only kind it writes to its log.
 */
export type LoadError = { kind: "network" } | { kind: "http"; message: string; logged: boolean };
/** An income stream's kind as recorded, and the one asked for. */
export interface KindConflict { current: string; requested: string }
/** The server said no, and why. */
export class Refused extends Error {
  status: number;
  /** Set when a name is already on record as another kind of income, and the change has to be confirmed. */
  kindConflict: KindConflict | undefined;
  constructor(status: number, message: string, kindConflict?: KindConflict) { super(message); this.status = status; this.kindConflict = kindConflict; }
}
type State = { data: Overview | null; error: LoadError | null; loading: boolean };

/**
 * Loads one month; `null` asks the server for the current month. `owner` narrows it to one
 * person. Keeps the old data on screen while the next loads.
 */
export function useMonth(month: string | null, owner: string | null = null): State & { reload: () => void } {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<State>({ data: null, error: null, loading: true });
  useEffect(() => {
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true }));
    fetch(`api/month${month ? `/${month}` : ""}${owner ? `?owner=${encodeURIComponent(owner)}` : ""}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Refused(res.status, (await res.json().catch(() => null))?.error ?? `The server answered ${res.status}`);
        return res.json() as Promise<Overview>;
      })
      .then((data) => setState({ data, error: null, loading: false }))
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        // A request that never got an answer is a TypeError; anything else came back from the server.
        const error: LoadError = err instanceof TypeError ? { kind: "network" }
          : err instanceof Refused ? { kind: "http", message: err.message, logged: err.status >= 500 }
          : { kind: "http", message: "The server's answer could not be read", logged: false };
        setState({ data: null, error, loading: false });
      });
    return () => controller.abort();
  }, [month, owner, version]);
  return { ...state, reload: useCallback(() => setVersion((v) => v + 1), []) };
}

/** Sends one request that changes or checks something. A refusal is thrown with the server's own explanation. */
export async function send<T = unknown>(method: "POST" | "PATCH", path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Refused(res.status, answer?.error ?? `The server answered ${res.status}`, answer?.kind_conflict);
  return answer as T;
}

/** What GET /api/sync answers: where bank sync stands. Counts, except for the transactions under review. */
export interface SyncState {
  mode: "manual" | "on_open";
  /** A sync at work on the inbox right now, somewhere other than this page, and when it began. */
  running: { since: string } | null;
  last_applied_at: string | null;
  pending: { batches: number; accounts: number; transactions: number; balances: number; holdings: number; already_applied: number; rejected: { file: string; errors: string[] }[] };
  refused: { file: string | null; at: string; errors: string[] }[];
  unlinked: {
    source: string; source_account_id: string; institution: string | null; name: string | null; kind: string; class: string; suggested_type: string;
    candidates: { id: number; name: string; type: string; institution: string | null }[];
  }[];
  reviews: {
    id: number; kind: "not_seen" | "changed"; account: string; posted_on: string; amount_cents: number; description: string;
    feed: { posted_on: string; amount_cents: number; description: string } | null;
  }[];
}

/** What POST /api/sync answers to `apply` or `auto`. `applied` is false when `auto` met the "manual" setting. */
export type SyncRun =
  | { applied: false; state: SyncState }
  | {
    applied: true; state: SyncState; batches: number; already_applied: number; refused: { file: string; errors: string[] }[];
    transactions: { added: number; already_here: number; before_cutover: number; for_unlinked: number };
    balances: { written: number; kept_manual: number }; holdings: { written: number; closed: number };
    to_review: number; unlinked_accounts: number;
  };

export type CsvColumn = "date" | "description" | "amount" | "debit" | "credit" | "category";
export interface CsvOptions { columns: Partial<Record<CsvColumn, string>>; invert: boolean; header_line: number }

/** What POST /api/accounts/:id/import answers, for a preview and for the import itself. */
export interface CsvImport {
  committed: boolean;
  remembered: boolean;
  headers: string[];
  options: CsvOptions;
  missing: string[];
  rows: number;
  new: number;
  duplicates: number;
  after_cutover: number;
  cutover_on: string | null;
  /** Linked to bank sync, which has sent this account nothing yet, so the day files stop can still be chosen. */
  cutover_open: boolean;
  files_through: string | null;
  /** The latest date on any row in the file. */
  file_last: string | null;
  /** The latest date among rows already imported from files. */
  files_reach: string | null;
  invalid: string[];
  invalid_count: number;
  first: string | null;
  last: string | null;
  money_in_cents: number;
  money_out_cents: number;
  sample: { posted_on: string; description: string; amount_cents: number; category: string | null; is_new: boolean }[];
}

export type PositionColumn = "symbol" | "description" | "quantity" | "value" | "costBasis" | "account";
export interface PositionsOptions { columns: Partial<Record<PositionColumn, string>>; header_line: number; account_value: string | null }

/** What POST /api/accounts/:id/positions answers, for a preview and for the import itself. */
export interface PositionsImport {
  committed: boolean;
  remembered: boolean;
  headers: string[];
  options: PositionsOptions;
  missing: string[];
  account_values: string[];
  needs_account: boolean;
  ignored: number;
  as_of: string;
  balance_set: boolean;
  positions: { symbol: string; description: string | null; quantity: number | null; value_cents: number; cost_basis_cents: number | null; asset_class: string | null; previous_value_cents: number | null }[];
  sold: { symbol: string; asset_class: string | null; previous_value_cents: number }[];
  total_cents: number;
}

export type VestingColumn = "date" | "shares" | "symbol" | "recordType";
export interface VestingOptions { columns: Partial<Record<VestingColumn, string>>; sheet: string; header_line: number; symbol: string | null }

/** What POST /api/accounts/:id/vesting answers when sent a file, for a preview and for the import itself. */
export interface VestingImport {
  committed: boolean;
  sheets: string[];
  headers: string[];
  options: VestingOptions;
  missing: string[];
  needs_symbol: boolean;
  already_vested: number;
  /** How many vests on record the import would replace. */
  replaces: number;
  vests: { symbol: string; vest_on: string; shares: number }[];
  shares: number;
}

export interface StubDeposit {
  transaction_id: number;
  posted_on: string;
  amount_cents: number;
  description: string;
  /** "entered": pay for that month was recorded some other way, so no stub is asked for. */
  status: "on_file" | "wanted" | "skipped" | "entered";
  stub: { id: number; gross_cents: number; net_cents: number | null } | null;
  contributions: StubContribution[];
  /** For "entered": the pay entered without a deposit that this month's deposits are not added on top of. */
  covered_by: { id: number; paid_on: string }[];
  /** A stub saved earlier that looks like this deposit's: same take-home pay, near its pay date. */
  match: { id: number; paid_on: string } | null;
}

/** A pay stub recorded before its paycheck showed up in the bank records. */
export interface UntiedStub {
  id: number;
  paid_on: string;
  type: string;
  gross_cents: number;
  net_cents: number | null;
  contributions: StubContribution[];
  /** The deposit that looks like this stub's paycheck, once one has arrived. */
  deposit: { transaction_id: number; posted_on: string } | null;
}

export type ContributionKind = "401k" | "hsa" | "rsu";

/** What a stub says went into an account. A suggestion: nothing changes until it is accepted. */
export interface StubContribution {
  id: number;
  kind: ContributionKind;
  /** Yours and the employer's together; `employer_cents` is the employer's part. */
  amount_cents: number;
  employer_cents: number;
  account_id: number | null;
  account: string | null;
  state: "suggested" | "applied" | "dismissed";
  /** The date of the account's latest balance when that is after the paycheck, so already includes it. */
  newer_balance: string | null;
  /** A deposit of the same amount in the account's own transactions. */
  seen: { posted_on: string; amount_cents: number } | null;
}

export type StubField = "gross" | "federal" | "state" | "social_security" | "medicare" | "sdi" | "pretax_401k" | "hsa" | "net";
/** On the stub and bound for an account, but not withheld from pay as tax. */
export type StubExtra = "match_401k" | "roth_401k" | "hsa_employer" | "rsu";

/** What POST /api/paystub answers when sent a PDF: the figures it could find, for the form to show. */
export interface StubRead {
  paid_on: string | null;
  cents: Partial<Record<StubField, number>>;
  extra: Partial<Record<StubExtra, number>>;
  missing: string[];
  unreadable: boolean;
  /** How many Social Security or account numbers were taken out of the text. */
  removed: number;
  text: string;
}
