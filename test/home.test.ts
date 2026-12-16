// What the Overview leads with (src/home.ts): what needs a person, the unusual charges, who paid,
// and the bills on their way. Made-up households in throwaway databases.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb, openReadOnly, type Db } from "../src/db.ts";
import { EARLIER_SHOWN, UNUSUAL_FACTOR, UNUSUAL_LOOKBACK_MONTHS, UNUSUAL_MIN_CENTS, UNUSUAL_MIN_OVER_CENTS, UNUSUAL_MIN_VISITS, UPCOMING_DAYS, homeBlock } from "../src/home.ts";
import { plainName } from "../src/names.ts";
import { addAccount, addIncomeEvent, addIncomeSource, addPerson, addTaxPayment, setBalance, setIncomeOverride, setRecurringOverride, setStubSkip } from "../src/ledger.ts";
import { monthOverview } from "../src/overview.ts";
import { startServer } from "../src/server.ts";
import { addMonths, monthlyTrend, recurringModel, spendingBreakdown } from "../src/spending.ts";
import { transactionPage } from "../src/transactions.ts";
import { chargeIn, parseRoute } from "../web/src/route.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-home-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const TODAY = "2026-12-14";
const MONTH = "2026-12";

/** Alex and Sam: a joint checking account, and one each in their own names. Every balance is fresh. */
function household() {
  const path = join(dir, `h${n++}.db`);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const account = (name: string, type: string, owner?: string, balance: [number, string] | null = [100000, TODAY]) => {
    const id = addAccount(db, { name, type, owner });
    if (balance) setBalance(db, { account: name, balanceCents: balance[0], asOf: balance[1] });
    return id;
  };
  const ids = { joint: account("Checking", "checking"), alex: account("Alex Card", "credit_card", "Alex"), sam: account("Sam Card", "credit_card", "Sam") };
  let key = 0;
  const post = (date: string, cents: number, description: string, category: string | null = null, id = ids.joint) =>
    Number(db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)").run(id, date, cents, description, category, `k${key++}`).lastInsertRowid);
  const spend = (date: string, cents: number, description: string, category: string | null = null, id = ids.joint) => post(date, -cents, description, category, id);
  // A purchase on each card, long ago, so that no account is waiting for its transactions.
  const settle = () => { for (const id of Object.values(ids)) spend("2025-01-05", 100, "Opening purchase", null, id); };
  const home = (month = MONTH, today = TODAY, owner?: string) => monthOverview(db, month, today, owner).home;
  return { db, path, ids, account, post, spend, settle, home };
}
const kinds = (home: ReturnType<typeof homeBlock>) => home.needs.map((x) => x.kind);
const need = (home: ReturnType<typeof homeBlock>, id: string) => home.needs.find((x) => x.id === id);

// ── Unusual ──────────────────────────────────────────────────────────────────

test("the unusual rule is the agreed one", () => {
  assert.deepEqual([UNUSUAL_FACTOR, UNUSUAL_MIN_VISITS, UNUSUAL_MIN_CENTS, UNUSUAL_MIN_OVER_CENTS, UNUSUAL_LOOKBACK_MONTHS], [1.6, 3, 2000, 1500, 12]);
});

/** A bistro with these earlier charges, then one of `cents` this month: is it unusual? */
function bistro(earlier: [string, number][], cents: number, more: (h: ReturnType<typeof household>) => void = () => {}, category: string | null = "Dining") {
  const h = household();
  for (const [date, was] of earlier) h.spend(date, was, "Sample Bistro", category);
  const id = h.spend(`${MONTH}-10`, cents, "Sample Bistro", category);
  more(h);
  return { id, found: h.home().unusual };
}
/** Several a month and never the same, so it is neither a bill nor a subscription. */
const visits = (cents: number, count = 4): [string, number][] => Array.from({ length: count }, (_, i) => [`2026-11-${String(i * 3 + 1).padStart(2, "0")}`, cents]);

test("a charge is unusual from 1.6 times its usual", () => {
  assert.deepEqual(bistro(visits(5000), 7950).found, []); // 1.59×
  assert.deepEqual(bistro(visits(5000), 7999).found, []);
  const { id, found } = bistro(visits(5000), 8000); // 1.6× exactly
  assert.deepEqual(found, [{ transaction_id: id, posted_on: `${MONTH}-10`, description: "Sample Bistro", amount_cents: 8000, usual_cents: 5000, visits: 4, category: "Dining", merchant: "sample bistro", basis: "inferred", account: "Checking", earlier: visits(5000).map(([posted_on, amount_cents]) => ({ posted_on, amount_cents })), goes_to: `#transactions/${MONTH}?q=sample+bistro&charge=${id}` }]);
});

test("it takes three earlier visits, a charge of $20 and $15 over", () => {
  assert.deepEqual(bistro(visits(5000, 2), 20000).found, []);
  assert.equal(bistro(visits(5000, 3), 20000).found[0]!.visits, 3);
  assert.deepEqual(bistro(visits(400), 1999).found, []);
  assert.equal(bistro(visits(400), 2000).found.length, 1);
  assert.deepEqual(bistro(visits(2000), 3499).found, []); // 1.75× but $14.99 over
  assert.equal(bistro(visits(2000), 3500).found.length, 1);
});

test("usual is the middle charge, so one earlier splurge does not hide the next", () => {
  const { found } = bistro([["2026-11-02", 3000], ["2026-11-08", 3000], ["2026-11-15", 90000], ["2026-11-20", 3200]], 9000);
  assert.equal(found[0]!.usual_cents, 3100);
});

test("only earlier days count: not the same day, not later, not more than a year back", () => {
  // Two earlier visits, and one more on the same day or afterwards.
  for (const other of [`${MONTH}-10`, `${MONTH}-12`]) assert.deepEqual(bistro(visits(3000, 2), 9000, (h) => h.spend(other, 3000, "Sample Bistro", "Dining")).found, [], other);
  // Earlier this month counts.
  assert.equal(bistro(visits(3000, 2), 9000, (h) => h.spend(`${MONTH}-02`, 3000, "Sample Bistro", "Dining")).found[0]!.visits, 3);
  // Twelve months back is in, the day before is out; the months between are beyond what the recurring model reads.
  assert.equal(bistro([["2025-12-01", 3000], ["2026-01-05", 3000], ["2026-02-07", 3000]], 9000).found.length, 1);
  assert.deepEqual(bistro([["2025-11-30", 3000], ["2026-01-05", 3000], ["2026-02-07", 3000]], 9000).found, []);
});

test("only the month in view is looked at", () => {
  const h = household();
  for (const [date, was] of visits(3000)) h.spend(date, was, "Sample Bistro", "Dining");
  h.spend("2026-11-28", 9000, "Sample Bistro", "Dining");
  assert.deepEqual(h.home().unusual, []);
  assert.equal(h.home("2026-11").unusual.length, 1);
});

test("bills, subscriptions and transfers are never unusual; a one-off said to be one is", () => {
  const monthly: [string, number][] = [["2026-09-04", 5000], ["2026-10-04", 5000], ["2026-11-04", 5000]];
  assert.deepEqual(bistro(monthly, 9000).found, [], "worked out to be a subscription");
  assert.equal(bistro(monthly, 9000, (h) => setRecurringOverride(h.db, "sample bistro", "adhoc")).found.length, 1);
  for (const kind of ["bill", "subscription"]) assert.deepEqual(bistro(visits(5000), 9000, (h) => setRecurringOverride(h.db, "sample bistro", kind)).found, [], `said to be a ${kind}`);
  for (const category of ["Transfer", "Credit card payment"]) assert.deepEqual(bistro(visits(5000), 9000, undefined, category).found, [], category);
});

test("one person's view measures against that person's own charges, the largest first", () => {
  const h = household();
  for (const [date] of visits(0)) { h.spend(date, 3000, "Sample Bistro", "Dining", h.ids.alex); h.spend(date, 20000, "Sample Bistro", "Dining", h.ids.sam); h.spend(date, 2000, "Demo Bakery", "Dining", h.ids.alex); }
  h.spend(`${MONTH}-03`, 6000, "Sample Bistro", "Dining", h.ids.alex);
  h.spend(`${MONTH}-04`, 9000, "Demo Bakery", "Dining", h.ids.alex);
  assert.deepEqual(h.home(MONTH, TODAY, "Alex").unusual.map((u) => [u.description, u.usual_cents]), [["Demo Bakery", 2000], ["Sample Bistro", 3000]]);
  assert.deepEqual(h.home(MONTH, TODAY, "Sam").unusual, []);
  assert.deepEqual(h.home().unusual.map((u) => u.description), ["Demo Bakery"]); // together, the bistro's usual is higher
});

test("what an unusual charge was judged by comes with it: the earlier ones in order, the latest of them if there are many", () => {
  const { found: [few] } = bistro([["2026-11-20", 3000], ["2026-10-02", 4000], ["2026-11-05", 2500]], 9000);
  assert.deepEqual(few!.earlier, [{ posted_on: "2026-10-02", amount_cents: 4000 }, { posted_on: "2026-11-05", amount_cents: 2500 }, { posted_on: "2026-11-20", amount_cents: 3000 }]);
  // The same day's and later ones are not among them, as they are not in what is usual.
  const { found: [alone] } = bistro(visits(3000), 9000, (h) => { h.spend(`${MONTH}-10`, 3100, "Sample Bistro", "Dining"); h.spend(`${MONTH}-12`, 3200, "Sample Bistro", "Dining"); });
  assert.deepEqual([alone!.visits, alone!.earlier.length], [4, 4]);
  const many = Array.from({ length: EARLIER_SHOWN + 15 }, (_, i): [string, number] => [new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10), 3000 + i]);
  const { found: [busy] } = bistro(many, 20000);
  assert.deepEqual([busy!.visits, busy!.earlier.length, busy!.earlier.at(-1)], [many.length, EARLIER_SHOWN, { posted_on: many.at(-1)![0], amount_cents: many.at(-1)![1] }]);
});

// ── The month, charge by charge ──────────────────────────────────────────────

test("every charge of the month is listed once, the latest first, under the account it left, and they add up to what was spent", () => {
  const h = household();
  h.spend("2026-11-30", 999, "Demo Grocer", "Groceries");
  const first = h.spend(`${MONTH}-02`, 4200, "Sample Bistro #20417789", "Dining", h.ids.alex);
  const second = h.spend(`${MONTH}-09`, 1800, "Demo Grocer", null);
  const third = h.spend(`${MONTH}-09`, 700, "Demo Grocer", "Groceries", h.ids.sam);
  h.spend(`${MONTH}-10`, 50000, "To savings", "Transfer");
  h.post(`${MONTH}-11`, 90000, "Acme Payroll", "Income");
  const { charges } = h.home();
  assert.deepEqual(charges.map((c) => [c.id, c.posted_on, c.name, c.amount_cents, c.category, c.account, c.kind]), [
    [third, `${MONTH}-09`, "Demo Grocer", 700, "Groceries", "Sam Card", "adhoc"],
    [second, `${MONTH}-09`, "Demo Grocer", 1800, null, "Checking", "adhoc"],
    [first, `${MONTH}-02`, "Sample Bistro", 4200, "Dining", "Alex Card", "adhoc"],
  ]);
  assert.deepEqual(h.home(MONTH, TODAY, "Alex").charges.map((c) => c.id), [first]);
  assert.deepEqual(h.home("2026-11").charges.map((c) => c.amount_cents), [999]);
});

test("in the demo the list agrees with the figures over it: all of it, by kind, and by category", () => {
  const db = openReadOnly(seedDemo(after));
  for (const [month, owner] of [["2026-12", undefined], ["2026-12", "Alex"], ["2026-11", undefined], ["2026-06", "Sam"]] as const) {
    const { spending: s, home } = monthOverview(db, month, DEMO_TODAY, owner);
    const of = (some: typeof home.charges) => some.reduce((sum, c) => sum + c.amount_cents, 0);
    const about = `${month} ${owner ?? ""}`;
    assert.equal(of(home.charges), s.spent_cents, about);
    assert.deepEqual((["bill", "subscription", "adhoc"] as const).map((kind) => of(home.charges.filter((c) => c.kind === kind))), [s.bills_cents, s.subscriptions_cents, s.adhoc_cents], about);
    for (const c of s.by_category) assert.deepEqual([of(home.charges.filter((x) => (x.category ?? "Uncategorised") === c.category)), home.charges.filter((x) => (x.category ?? "Uncategorised") === c.category).length], [c.amount_cents, c.count], `${about} ${c.category}`);
  }
  db.close();
});

test("the months to pick from: the twelve up to this one, some after an earlier one, and only this one unfinished", () => {
  const h = household();
  for (let m = addMonths(MONTH, -13); m <= MONTH; m = addMonths(m, 1)) h.spend(`${m}-03`, 1000, "Demo Grocer", "Groceries");
  const months = (month: string) => h.home(month).months;
  assert.deepEqual([months(MONTH).length, months(MONTH)[0]!.month, months(MONTH).at(-1)!.month], [12, "2026-01", MONTH]);
  assert.deepEqual(months(MONTH).filter((m) => m.in_progress).map((m) => m.month), [MONTH]);
  // From September the three since are there to go forward to, and December is still unfinished seen from there.
  assert.deepEqual([months("2026-09").at(-1)!.month, months("2026-09").at(-1)!.in_progress], [MONTH, true]);
  assert.deepEqual([months("2026-03").at(-1)!.month, months("2026-03").some((m) => m.in_progress)], ["2026-09", false]);
  assert.ok(months("2026-03").some((m) => m.month === "2026-03"));
});

// ── Who paid ─────────────────────────────────────────────────────────────────

test("who paid adds up to what was spent, transfers and other months left out", () => {
  const h = household();
  h.spend(`${MONTH}-01`, 285000, "Sample Court Apartments", "Housing");
  h.spend(`${MONTH}-02`, 4001, "Sample Bistro", "Dining", h.ids.alex);
  h.spend(`${MONTH}-02`, 1999, "Sample Bistro", "Dining", h.ids.alex);
  h.spend(`${MONTH}-03`, 777, "Example Noodles", null, h.ids.sam);
  h.spend(`${MONTH}-04`, 50000, "Move to savings", "Transfer");
  h.spend("2026-11-30", 12345, "Last month", null, h.ids.sam);
  h.post(`${MONTH}-05`, 99999, "Payroll");
  const { home, spending } = monthOverview(h.db, MONTH, TODAY);
  assert.deepEqual(home.who_paid, { owners: [{ owner: "joint", amount_cents: 285000, count: 1 }, { owner: "Alex", amount_cents: 6000, count: 2 }, { owner: "Sam", amount_cents: 777, count: 1 }], only_one_bucket: false });
  assert.equal(home.who_paid!.owners.reduce((sum, o) => sum + o.amount_cents, 0), spending.spent_cents);
  // One person's view has one payer, so there is nothing to split.
  assert.equal(h.home(MONTH, TODAY, "Alex").who_paid, null);
});

test("who paid says when it is all one account owner, and when there is nothing", () => {
  const h = household();
  assert.deepEqual(h.home().who_paid, { owners: [], only_one_bucket: false });
  h.spend(`${MONTH}-02`, 4000, "Sample Bistro");
  assert.deepEqual(h.home().who_paid, { owners: [{ owner: "joint", amount_cents: 4000, count: 1 }], only_one_bucket: true });
});

// ── Coming up ────────────────────────────────────────────────────────────────

/** The same charge on a day of each of the four months before December. */
const monthly = (h: ReturnType<typeof household>, day: number, cents: number, name: string, category: string | null = null, id?: number) => {
  for (const m of ["2026-08", "2026-09", "2026-10", "2026-11"]) h.spend(`${m}-${String(Math.min(day, m === "2026-09" || m === "2026-11" ? 30 : 31)).padStart(2, "0")}`, cents, name, category, id);
};
const coming = (home: ReturnType<typeof homeBlock>) => home.upcoming!.items.map((i) => [i.name, i.expected_on, i.state]);

test("bills still to come this month, and the start of the next for those already paid", () => {
  const h = household();
  monthly(h, 1, 285000, "Sample Court Apartments", "Housing");
  monthly(h, 20, 11900, "Example Power & Water", "Utilities");
  monthly(h, 14, 2300, "Samplecast Streaming");
  monthly(h, 6, 9000, "Demo Mobile", "Phone");
  h.spend(`${MONTH}-01`, 285000, "Sample Court Apartments", "Housing");
  h.spend(`${MONTH}-06`, 9000, "Demo Mobile", "Phone");
  const { upcoming } = h.home();
  assert.equal(UPCOMING_DAYS, 21);
  assert.equal(upcoming!.through, "2027-01-04");
  assert.deepEqual(coming(h.home()), [
    ["Samplecast Streaming", "2026-12-14", "upcoming"], // due today is not late
    ["Example Power & Water", "2026-12-20", "upcoming"],
    ["Sample Court Apartments", "2027-01-01", "upcoming"], // paid on December 1, so next in January
  ]); // Demo Mobile is next due January 6, past the three weeks
  assert.equal(upcoming!.total_cents, 2300 + 11900 + 285000);
  assert.deepEqual(upcoming!.items[1], { name: "Example Power & Water", merchant: "example power & water", kind: "bill", expected_on: "2026-12-20", amount_cents: 11900, state: "upcoming", basis: "inferred" });
});

test("a bill whose day has passed without a charge is expected, not seen, and listed once", () => {
  const h = household();
  monthly(h, 3, 14200, "Placeholder Auto Insurance", "Insurance");
  assert.deepEqual(coming(h.home()), [["Placeholder Auto Insurance", "2026-12-03", "expected_not_seen"]]); // and not again for January 3
  h.spend(`${MONTH}-13`, 14200, "Placeholder Auto Insurance", "Insurance");
  assert.deepEqual(coming(h.home()), [["Placeholder Auto Insurance", "2027-01-03", "upcoming"]]);
});

test("a bill on the 31st falls on the last day of a shorter month", () => {
  const h = household();
  for (const m of ["2026-07", "2026-08", "2026-10", "2026-12"]) h.spend(`${m}-31`, 5000, "Month End Storage");
  h.spend("2027-01-31", 5000, "Month End Storage");
  assert.deepEqual(coming(h.home("2027-01", "2027-01-31")), []); // paid today, and February 28 is four weeks off
  assert.deepEqual(coming(h.home("2027-02", "2027-02-10")), [["Month End Storage", "2027-02-28", "upcoming"]]);
});

test("a month that is over has nothing coming up", () => {
  const h = household();
  monthly(h, 20, 11900, "Example Power & Water", "Utilities");
  assert.equal(h.home("2026-11").upcoming, null);
});

test("the next estimate is only there with untaxed income, and stays out of the total", () => {
  const h = household();
  assert.equal(h.home().upcoming!.est_tax, null);
  addIncomeSource(h.db, { name: "Tutoring", kind: "1099", owner: "Sam" });
  addIncomeEvent(h.db, { source: "Tutoring", paidOn: "2026-10-01", type: "1099_payment", grossCents: 60000 });
  assert.deepEqual(h.home().upcoming!.est_tax, { quarter: "Q4 2026", due: "2027-01-15", amount_cents: null });
  addTaxPayment(h.db, { taxYear: 2026, jurisdiction: "federal", paidOn: "2026-06-15", amountCents: 100000 });
  addTaxPayment(h.db, { taxYear: 2026, jurisdiction: "federal", paidOn: "2026-09-15", amountCents: 50001 });
  addTaxPayment(h.db, { taxYear: 2026, jurisdiction: "state", paidOn: "2026-09-15", amountCents: 999900 });
  const { est_tax, total_cents } = h.home().upcoming!;
  assert.deepEqual([est_tax!.amount_cents, total_cents], [75001, 0]);
  // The payments are the household's: in Sam's view there is a date but no figure, and Alex has no untaxed income.
  assert.deepEqual(h.home(MONTH, TODAY, "Sam").upcoming!.est_tax, { quarter: "Q4 2026", due: "2027-01-15", amount_cents: null });
  assert.equal(h.home(MONTH, TODAY, "Alex").upcoming!.est_tax, null);
});

test("what is there to pay with: open checking accounts, each as old as it is", () => {
  const h = household();
  h.account("Alex Checking", "checking", "Alex", [25000, "2026-12-05"]);
  h.account("Savings", "savings", undefined, [900000, TODAY]);
  h.account("New Checking", "checking", "Sam", null);
  const { accounts, total_cents } = h.home().upcoming!.cash_cover!;
  assert.deepEqual(accounts.sort((a, b) => a.name.localeCompare(b.name)), [{ name: "Alex Checking", balance_cents: 25000, as_of: "2026-12-05", days_old: 9 }, { name: "Checking", balance_cents: 100000, as_of: TODAY, days_old: 0 }]);
  assert.equal(total_cents, 125000);
  assert.equal(h.home(MONTH, TODAY, "Alex").upcoming!.cash_cover!.total_cents, 25000);
  assert.equal(h.home(MONTH, TODAY, "Sam").upcoming!.cash_cover, null);
});

test("one person's bills are those on their own accounts", () => {
  const h = household();
  monthly(h, 20, 2000, "Demo AI Assistant", null, h.ids.alex);
  monthly(h, 21, 11900, "Example Power & Water", "Utilities");
  assert.deepEqual(coming(h.home(MONTH, TODAY, "Alex")).map(([name]) => name), ["Demo AI Assistant"]);
  assert.deepEqual(coming(h.home(MONTH, TODAY, "Sam")), []);
});

// ── Needs you ────────────────────────────────────────────────────────────────

/** One of everything that can need a person. */
function needy() {
  const h = household();
  h.settle();
  // Two accounts not set up: one with no transactions, one with nothing at all.
  h.account("Second Card", "credit_card");
  h.account("Savings", "savings", "Sam", null);
  h.account("Roth IRA", "roth_ira", "Sam", [4175000, "2026-10-31"]);
  h.db.prepare("INSERT INTO setup_skips (account_id, step) SELECT id, 'positions' FROM accounts WHERE name = 'Roth IRA'").run();
  // Bank sync: a batch refused since the last good one, an account with no match here, and a transaction it disagrees with.
  h.db.prepare("INSERT INTO sync_runs (batch_id, source, status) VALUES ('a', 'feed', 'applied')").run();
  h.db.prepare("INSERT INTO sync_runs (batch_id, source, status, errors) VALUES ('b', 'feed', 'failed', '[\"REFUSED-TEXT\"]')").run();
  h.db.prepare("INSERT INTO feed_accounts (source, source_account_id, institution, name, class) VALUES ('feed', 'FEED-ID-99887766', 'Bank', 'FEED-NAME', 'cash')").run();
  const disputed = h.spend("2026-11-09", 4400, "Pixelbox Garden");
  h.db.prepare("INSERT INTO sync_reviews (kind, transaction_id, detail) VALUES ('changed', ?, ?)").run(disputed, JSON.stringify({ posted_on: "2026-11-10", amount_cents: 123456, description: "DETAIL-TEXT" }));
  // Two payers never seen before, and a paycheck with no stub.
  h.post(`${MONTH}-03`, 64000, "Sample Tutoring Payroll");
  h.post(`${MONTH}-04`, 180000, "Example Studio");
  addIncomeSource(h.db, { name: "Employer A", kind: "w2", owner: "Alex" });
  for (const m of ["2026-09", "2026-10", "2026-11"]) setStubSkip(h.db, h.post(`${m}-05`, 365000, "Employer A Payroll"), true);
  const paycheck = h.post(`${MONTH}-05`, 365000, "Employer A Payroll");
  for (const [date, was] of visits(3000)) h.spend(date, was, "Sample Bistro", "Dining");
  h.spend(`${MONTH}-10`, 9000, "Sample Bistro", "Dining");
  return { ...h, paycheck };
}

test("what needs you comes in order, each with its count, its names and where it goes", () => {
  const h = needy();
  const home = h.home();
  assert.deepEqual(home.needs.map((x) => [x.id, x.count, x.title]), [
    ["setup", 2, "2 accounts to finish setting up"],
    ["sync", 3, "Bank sync needs a look"],
    ["deposits", 2, "2 deposits need an answer"],
    ["stub", 1, "Pay stub missing for Dec 5"],
    ["unusual", 1, "1 charge looks unusual"],
    ["stale", 1, "1 balance is 44 days old"],
  ]);
  assert.deepEqual(need(home, "setup")!.lines, ["Second Card: transactions", "Savings: balance"]);
  assert.deepEqual(need(home, "sync")!.lines, ["1 batch refused", "1 account not linked yet", "1 difference to review"]);
  assert.deepEqual(need(home, "deposits")!.lines, ["Example Studio: a single deposit from a payer not seen before", "Sample Tutoring Payroll: reads like a paycheck"]);
  assert.deepEqual(need(home, "stub")!.lines, ["Employer A, Dec 5"]);
  assert.deepEqual(need(home, "unusual")!.lines, ["Sample Bistro, Dec 10"]);
  assert.deepEqual(need(home, "stale")!.lines, ["Roth IRA"]);
  assert.deepEqual(home.needs.map((x) => x.button.label), ["Finish setting up", "Open Bank sync", "Confirm 2 deposits", "Add the pay stub", "Review 1 charge", "Update 1 balance"]);
  assert.ok(home.needs.every((x) => x.button.effect.length > 0));
  // Only the deposits can be settled from here, and what that would send names the payers being asked about.
  assert.deepEqual(home.needs.filter((x) => x.write).map((x) => [x.id, x.write]), [["deposits", { action: "confirm_deposits", month: MONTH, payers: ["example studio", "sample tutoring payroll"] }]]);

  // Every address is one the page understands, and means what it should there.
  const to = Object.fromEntries(home.needs.map((x) => [x.id, parseRoute(x.button.goes_to)]));
  assert.ok(Object.values(to).every((r) => r.month === MONTH && r.who === null));
  assert.deepEqual(home.needs.map((x) => to[x.id]!.topic), ["setup", "overview", "spending", "income", "spending", "accounts"]);
  assert.equal(to.sync!.opens.sync, true);
  assert.equal(to.stub!.opens.stub, String(h.paycheck));
  const roth = (h.db.prepare("SELECT id FROM accounts WHERE name = 'Roth IRA'").get() as { id: number }).id;
  assert.deepEqual(to.stale!.opens.update, [String(roth)]);
});

test("what sync found is only ever counted", () => {
  const text = JSON.stringify(needy().home());
  for (const secret of ["DETAIL-TEXT", "123456", "REFUSED-TEXT", "FEED-NAME", "FEED-ID", "99887766", "Pixelbox Garden"]) assert.ok(!text.includes(secret), secret);
});

test("with nothing waiting there is nothing to show", () => {
  const h = household();
  h.settle();
  assert.deepEqual(h.home().needs, []);
});

test("each row goes when it has been dealt with", () => {
  const h = needy();
  setIncomeOverride(h.db, "example studio", "one_off");
  assert.deepEqual([need(h.home(), "deposits")!.title, need(h.home(), "deposits")!.button.label], ["1 deposit needs an answer", "Confirm 1 deposit"]);
  setIncomeOverride(h.db, "sample tutoring payroll", "recurring");
  setStubSkip(h.db, h.paycheck, true);
  setBalance(h.db, { account: "Roth IRA", balanceCents: 4200000, asOf: TODAY });
  h.db.prepare("UPDATE sync_reviews SET state = 'dismissed'").run();
  h.db.prepare("DELETE FROM feed_accounts").run();
  h.db.prepare("INSERT INTO sync_runs (batch_id, source, status) VALUES ('c', 'feed', 'applied')").run();
  assert.deepEqual(kinds(h.home()), ["setup", "unusual"]);
});

test("in the first month on record no deposit is singled out", () => {
  const h = household();
  h.post(`${MONTH}-04`, 180000, "Example Studio");
  assert.equal(need(h.home(), "deposits"), undefined);
  h.spend("2026-11-04", 100, "Anything");
  assert.equal(need(h.home(), "deposits")!.count, 1);
});

test("one person's view asks only about what is theirs, and keeps to their view", () => {
  const h = needy();
  const [alex, sam] = [h.home(MONTH, TODAY, "Alex"), h.home(MONTH, TODAY, "Sam")];
  assert.deepEqual(alex.needs, []); // everything of Alex's own is in order; the rest is joint, or the household's
  assert.deepEqual(kinds(sam), ["setup", "stale"]);
  assert.deepEqual(need(sam, "setup")!.lines, ["Savings: balance"]);
  for (const x of sam.needs) assert.equal(parseRoute(x.button.goes_to).who, "Sam", x.id);
});

test("a past month keeps its deposits and stubs, not what only makes sense now", () => {
  const h = needy();
  assert.deepEqual(h.home("2026-12", "2027-01-10").needs.map((x) => x.id), ["deposits", "stub", "unusual"]);
  assert.equal(parseRoute(need(h.home("2026-12", "2027-01-10"), "stub")!.button.goes_to).month, "2026-12");
  // December's missing stub is not November's.
  assert.equal(need(h.home("2026-11"), "stub"), undefined);
});

test("several missing stubs start with the latest, and one that has a match is to be checked instead", () => {
  const h = household();
  h.settle();
  addIncomeSource(h.db, { name: "Employer A", kind: "w2", owner: "Alex" });
  h.post("2026-11-05", 365000, "Employer A Payroll");
  const latest = h.post(`${MONTH}-05`, 366000, "Employer A Payroll");
  const stub = need(h.home(), "stub")!;
  assert.deepEqual([stub.title, stub.button.label, stub.lines], ["2 pay stubs missing", "Add the Dec 5 pay stub", ["Employer A, Dec 5", "Employer A, Nov 5"]]);
  assert.equal(parseRoute(stub.button.goes_to).opens.stub, String(latest));
  // A stub for November turns out to be on file already, only not tied to its deposit.
  addIncomeEvent(h.db, { source: "Employer A", paidOn: "2026-11-05", type: "paycheck", grossCents: 500000, netCents: 365000 });
  const home = h.home();
  assert.equal(need(home, "stub")!.title, "Pay stub missing for Dec 5");
  assert.deepEqual([need(home, "stub-tie")!.title, need(home, "stub-tie")!.lines], ["1 pay stub matches a deposit", ["Employer A"]]);
});

test("each unusual charge has an address of its own among the month's transactions", () => {
  const h = household();
  h.settle();
  for (const [date] of visits(0)) { h.spend(date, 3000, "Sample Bistro", "Dining"); h.spend(date, 3000, "Sample Pharmacy", "Other"); }
  h.spend(`${MONTH}-10`, 9000, "Sample Bistro", "Dining");
  h.spend(`${MONTH}-11`, 9000, "Sample Pharmacy", "Other");
  // What the key leaves out of a description is not searched for, or the charge would not be found.
  for (const [date] of visits(0)) h.spend(date, 3000, "SQ *EXAMPLE 0412 NOODLES BAR", "Dining");
  h.spend(`${MONTH}-12`, 8000, "SQ *EXAMPLE 0412 NOODLES BAR", "Dining");
  const home = h.home();
  assert.deepEqual([need(home, "unusual")!.title, need(home, "unusual")!.button.goes_to], ["3 charges look unusual", `#spending/${MONTH}`]);
  for (const u of home.unusual) {
    const { topic, month, filters } = parseRoute(u.goes_to);
    assert.deepEqual([topic, month, chargeIn(u.goes_to)], ["transactions", MONTH, u.transaction_id]);
    assert.ok(transactionPage(h.db, { month: MONTH, q: filters.q }).rows.some((r) => r.id === u.transaction_id), u.goes_to);
  }
  assert.deepEqual(home.unusual.map((u) => parseRoute(u.goes_to).filters.q), ["sample bistro", "sample pharmacy", "noodles bar"]);
});

test("balances of different ages are said to be at least as old as the freshest of them", () => {
  const h = household();
  h.settle();
  h.account("Savings", "savings", undefined, [100, "2026-11-01"]);
  h.account("Roth Savings", "savings", undefined, [100, "2026-10-01"]);
  const row = need(h.home(), "stale")!;
  assert.deepEqual([row.title, row.lines, row.button.label], ["2 balances are at least 43 days old", ["Roth Savings", "Savings"], "Update 2 balances"]);
});

// ── Names ────────────────────────────────────────────────────────────────────

test("a name keeps its words and loses anything that could be an account number", () => {
  const cases: [string, string][] = [
    ["Sample Pharmacy", "Sample Pharmacy"], ["9-Twelve 204", "9-Twelve 204"], ["50% Off & Sons", "50% Off & Sons"], ["SQ *SAMPLE BISTRO", "SQ *SAMPLE BISTRO"],
    ["DEMO GROCER #204 0412889", "DEMO GROCER #204"], ["Pixelbank ****1234", "Pixelbank"], ["Card xx1234 payment", "Card payment"], ["Card •• 1234", "Card"], ["Card ***12", "Card"],
    ["Transfer 000123456789", "Transfer"], ["Maxx2000 Gym", "Maxx Gym"], ["Sample Fuel #0412", "Sample Fuel"],
  ];
  for (const [name, expected] of cases) assert.equal(plainName(name), expected, name);
  for (const name of ["123456789", "****1234", "#", "", "  ", "- 12345 -"]) assert.equal(plainName(name, "An account"), "An account", JSON.stringify(name));
});

test("a hostile merchant name goes through as the text it is, and cannot change where a button goes", () => {
  const hostile = [`<img src=x onerror=alert(1)>`, `"><script>alert('x')</script>`, "100% & more?who=Sam#setup", `${"Very long name ".repeat(400)}end`];
  for (const name of hostile) {
    const h = household();
    h.settle();
    for (const [date] of visits(0)) h.spend(date, 3000, name, name);
    h.spend(`${MONTH}-10`, 9000, name, name);
    h.post(`${MONTH}-04`, 180000, name);
    const home = h.home();
    const said = name.replace(/\s+/g, " ").trim();
    assert.equal(home.unusual[0]!.description, said);
    assert.deepEqual(need(home, "unusual")!.lines, [`${said}, Dec 10`]);
    assert.ok(need(home, "deposits")!.lines[0]!.startsWith(`${said}: `));
    const { goes_to, transaction_id } = home.unusual[0]!;
    assert.match(goes_to, /^#transactions\/2026-12\?q=[A-Za-z0-9*\-._+%]+&charge=\d+$/);
    const back = parseRoute(goes_to);
    assert.deepEqual([back.topic, back.month, back.who, back.filters.category, chargeIn(goes_to)], ["transactions", MONTH, null, "", transaction_id]);
    assert.ok(name.toLowerCase().includes(back.filters.q), back.filters.q);
  }
});

// ── The demo, and the whole of it over HTTP ──────────────────────────────────

/** Every string in a value, with the path to it. */
function strings(value: unknown, at = "home"): [string, string][] {
  if (typeof value === "string") return [[at, value]];
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => strings(v, `${at}.${k}`));
  return [];
}
/** What is left of a string once the dates, the quarter and the app's own addresses are out of it: none of those come from a name. */
const worded = (text: string) => text.replace(/^\d{4}-\d{2}(-\d{2})?$/, "").replace(/^Q[1-4] \d{4}$/, "").replace(/^#[a-z-]+\/\d{4}-\d{2}(\?(who|category|stub|update|sync|q)=[^#?]*)?$/, (address) => `${parseRoute(address).filters.category} ${parseRoute(address).filters.q}`);

test("the demo has one of everything, adds up, and shows no long number in any name", () => {
  const db = openReadOnly(seedDemo(after));
  for (const owner of [undefined, "Alex", "Sam"]) for (const month of [MONTH, "2026-11", "2026-06"]) {
    const { home, spending } = monthOverview(db, month, DEMO_TODAY, owner);
    for (const [at, text] of strings(home)) assert.doesNotMatch(worded(text), /\d{4}/, `${owner ?? "together"} ${month} ${at}: ${text}`);
    if (!owner) assert.equal(home.who_paid!.owners.reduce((sum, o) => sum + o.amount_cents, 0), spending.spent_cents, month);
  }
  const home = monthOverview(db, MONTH, DEMO_TODAY).home;
  assert.deepEqual(home.needs.map((x) => [x.id, x.count]), [["deposits", 2], ["stub", 1], ["unusual", 3], ["stale", 2]]);
  assert.deepEqual(home.who_paid!.owners.map((o) => o.owner), ["joint", "Alex", "Sam"]);
  assert.deepEqual(home.unusual.map((u) => u.description), ["Sample Bistro", "Demo Bakery", "Sample Pharmacy"]);
  assert.equal(home.upcoming!.items.length, 9);
});

test("the model worked out once gives the same figures as working it out each time", () => {
  const db = openReadOnly(seedDemo(after));
  for (const owner of [undefined, "Alex"]) {
    const model = recurringModel(db, MONTH, DEMO_TODAY, owner);
    const before = structuredClone({ outflows: model.outflows, recurring: model.recurring, history: model.history });
    assert.deepEqual(spendingBreakdown(db, MONTH, DEMO_TODAY, owner, model), spendingBreakdown(db, MONTH, DEMO_TODAY, owner));
    assert.deepEqual(monthlyTrend(db, MONTH, DEMO_TODAY, owner, model), monthlyTrend(db, MONTH, DEMO_TODAY, owner));
    const overview = monthOverview(db, MONTH, DEMO_TODAY, owner);
    assert.deepEqual(homeBlock(db, MONTH, DEMO_TODAY, owner, overview, model), overview.home);
    assert.deepEqual({ outflows: model.outflows, recurring: model.recurring, history: model.history }, before); // and nobody changed it on the way
  }
});

test("GET /api/month has home in it, keeps to itself what sync said, and is still only a GET", async () => {
  const h = needy();
  h.db.close();
  const server = await startServer({ port: 0, dbPath: h.path });
  try {
    const res = await fetch(`${server.url}/api/month/${MONTH}`);
    const text = await res.text();
    const home = (JSON.parse(text) as { home: ReturnType<typeof homeBlock> }).home;
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(home), ["needs", "to_check", "unusual", "checked", "who_paid", "upcoming", "groups", "budgets", "budget_months", "charges", "months"]);
    for (const secret of ["DETAIL-TEXT", "123456", "REFUSED-TEXT", "FEED-NAME", "FEED-ID", "99887766"]) assert.ok(!text.includes(secret), secret);
    for (const [at, value] of strings(home)) assert.doesNotMatch(worded(value), /\d{4}/, at);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const refused = await fetch(`${server.url}/api/month/${MONTH}`, { method, headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(refused.status, 405, method);
    }
  } finally {
    await server.close();
  }
});

/** Two years of a busy household, to see how long a month takes to put together. Logged, and only failed if it is far out. */
test("a month of a two-year, 20,000-transaction household is put together quickly", (t) => {
  const path = join(dir, "large.db");
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const owners = ["joint", "Alex", "Sam"];
  const accounts = owners.map((owner, i) => addAccount(db, { name: `Checking ${i}`, type: "checking", owner }));
  for (let m = 0; m < 24; m++) for (const i of [0, 1, 2]) setBalance(db, { account: `Checking ${i}`, balanceCents: 100000 + m, asOf: `${addMonths("2025-01", m)}-28` });
  const insert = db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)");
  const pad = (x: number) => String(x).padStart(2, "0");
  db.exec("BEGIN");
  let rows = 0;
  for (let m = 0; m < 24; m++) {
    const month = addMonths("2025-01", m);
    for (let i = 0; i < 834; i++) {
      const merchant = (i * 7 + m) % 400;
      const income = i % 50 === 0;
      insert.run(accounts[i % 3]!, `${month}-${pad(1 + (i % 28))}`, income ? 250000 + i : -(1000 + ((i * 37 + m * 11) % 9000)), income ? `Employer ${i % 5} Payroll #${i}` : `Merchant ${String.fromCharCode(97 + (merchant % 26))}${String.fromCharCode(97 + Math.floor(merchant / 26))} Store #${i}`, income ? "Income" : ["Dining", "Groceries", "Shopping", "Other"][i % 4]!, `big${rows++}`);
    }
  }
  db.exec("COMMIT");
  const time = (owner?: string) => {
    monthOverview(db, "2026-12", "2026-12-28", owner);
    const runs = [1, 2, 3].map(() => { const from = performance.now(); monthOverview(db, "2026-12", "2026-12-28", owner); return performance.now() - from; });
    return runs.sort((a, b) => a - b)[1]!;
  };
  const [together, alex] = [time(), time("Alex")];
  t.diagnostic(`${rows} transactions: ${together.toFixed(0)} ms together, ${alex.toFixed(0)} ms for one person`);
  assert.ok(together < 2000, `${together} ms`); // the aim is under 500; this much slack is for a busy machine
  db.close();
});

test("GET /api/month for a name that is not in the household says so without repeating it", async () => {
  const server = await startServer({ port: 0, dbPath: seedDemo(after) });
  try {
    for (const path of ["/api/month", `/api/month/${MONTH}`]) {
      // "joint" is an answer to whose an account is, and not a person; an empty name is no one's either.
      for (const name of ["Mallory-7f3a", "<script>alert(1)</script>", "joint", "", "x".repeat(5000)]) {
        const res = await fetch(`${server.url}${path}?owner=${encodeURIComponent(name)}`);
        assert.equal(res.status, 404);
        assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
        assert.equal(await res.text(), JSON.stringify({ error: "No one by that name is in the household." }));
      }
      // Someone who is in it is found however the name is typed.
      const known = await fetch(`${server.url}${path}?owner=aLEX`);
      assert.equal(known.status, 200);
      assert.equal(((await known.json()) as { viewing: string }).viewing, "Alex");
    }
  } finally {
    server.close();
  }
});
