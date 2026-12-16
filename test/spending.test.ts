import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb, type Db } from "../src/db.ts";
import { addAccount, setBalance, setHolding, setRecurringOverride } from "../src/ledger.ts";
import { monthOverview, nextEstimatedTaxDue } from "../src/overview.ts";
import { startServer } from "../src/server.ts";
import { addMonths, merchantKey, monthAsOf, monthEnd, spendingBreakdown } from "../src/spending.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-spend-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const path = join(dir, `s${n++}.db`);
  const db = openDb(path);
  addAccount(db, { name: "Checking", type: "checking" });
  return { path, db };
};
let key = 0;
const spend = (db: Db, date: string, dollars: number, description: string, category: string | null = null) =>
  db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (1, ?, ?, ?, ?, ?)")
    .run(date, -Math.round(dollars * 100), description, category, `t${key++}`);

test("month helpers", () => {
  assert.equal(addMonths("2026-01", -1), "2025-12");
  assert.equal(addMonths("2026-11", 3), "2027-02");
  assert.equal(monthEnd("2028-02"), "2028-02-29");
  assert.equal(monthAsOf("2026-12", "2026-12-09"), "2026-12-09");
  assert.equal(monthAsOf("2026-11", "2026-12-09"), "2026-11-30");
  assert.equal(merchantKey("DEMO GROCER #204 0412889"), "demo grocer");
  assert.equal(merchantKey("Demo Grocer #377"), "demo grocer");
  assert.deepEqual(nextEstimatedTaxDue("2026-12-09"), { quarter: "Q4 2026", due: "2027-01-15" });
  assert.deepEqual(nextEstimatedTaxDue("2026-04-15"), { quarter: "Q1 2026", due: "2026-04-15" });
});

test("recurring charges are inferred and split into bills, subscriptions, and ad hoc", () => {
  const { db } = fresh();
  for (const m of ["2026-08", "2026-09", "2026-10", "2026-11"]) {
    spend(db, `${m}-01`, 2850, "Sample Court Apartments");            // large, uncategorised: bill
    spend(db, `${m}-15`, m === "2026-10" ? 131 : 112, "Example Power", "Utilities"); // varies a little: bill
    spend(db, `${m}-03`, 23, "Samplecast Streaming");                     // small: subscription
    spend(db, `${m}-20`, 20, "Demo AI");                            // subscription, due later in the month
    spend(db, `${m}-07`, 60, "Demo Grocer #204", "Groceries");  // several a month: ad hoc
    spend(db, `${m}-21`, 95, "Demo Grocer #377", "Groceries");
    spend(db, `${m}-25`, 500, "Move to savings", "Transfer");        // not spending at all
  }
  spend(db, "2026-06-10", 15, "Old Magazine");                       // stopped long ago: not expected
  spend(db, "2026-07-10", 15, "Old Magazine");
  spend(db, "2026-08-10", 15, "Old Magazine");
  db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, dedupe_key) VALUES (1, '2026-12-05', 400000, 'Payroll', 'pay')").run();
  spend(db, "2026-12-01", 2850, "Sample Court Apartments");
  spend(db, "2026-12-03", 25, "Samplecast Streaming");                    // price went up; still the subscription
  spend(db, "2026-12-06", 189, "Example Outfitters", "Shopping");
  spend(db, "2026-12-07", 72, "Demo Grocer #204", "Groceries");

  const s = spendingBreakdown(db, "2026-12", "2026-12-09");
  assert.deepEqual([s.bills_cents, s.subscriptions_cents, s.adhoc_cents, s.spent_cents], [285000, 2500, 26100, 313600]);
  assert.deepEqual(s.bills.map((b) => [b.merchant, b.status, b.amount_cents, b.date]), [
    ["sample court apartments", "paid", 285000, "2026-12-01"],
    ["example power", "scheduled", 11200, "2026-12-15"],
  ]);
  assert.deepEqual(s.subscriptions.map((b) => [b.merchant, b.status, b.amount_cents]), [["samplecast streaming", "paid", 2500], ["demo ai", "scheduled", 2000]]);
  assert.equal(s.scheduled_cents, 13200);
  assert.equal(s.subscriptions_monthly_cents, 4500);
  assert.deepEqual(s.adhoc.by_category.map((c) => [c.category, c.amount_cents]), [["Shopping", 18900], ["Groceries", 7200]]);
  assert.equal(s.adhoc.largest[0]!.description, "Example Outfitters");

  // A finished month has nothing scheduled, and is unaffected by what "today" is.
  const nov = spendingBreakdown(db, "2026-11", "2026-12-09");
  assert.equal(nov.scheduled_cents, 0);
  assert.deepEqual([nov.bills_cents, nov.subscriptions_cents, nov.adhoc_cents], [296200, 4300, 15500]);

  // Overrides win in both directions.
  setRecurringOverride(db, "samplecast streaming", "adhoc");
  setRecurringOverride(db, "example outfitters", "subscription");
  const o = spendingBreakdown(db, "2026-12", "2026-12-09");
  assert.deepEqual(o.subscriptions.filter((i) => i.status === "paid").map((i) => i.merchant), ["example outfitters"]);
  assert.equal(o.adhoc_cents, 7200 + 2500);
  assert.throws(() => setRecurringOverride(db, "x", "weekly"), /Kind must be/);
});

test("month overview and the web server", async () => {
  const { path, db } = fresh();
  addAccount(db, { name: "Brokerage", type: "brokerage", owner: "You" });
  addAccount(db, { name: "Car loan", type: "loan" });
  setBalance(db, { account: "Checking", balanceCents: 1000000, asOf: "2026-10-31" });
  setBalance(db, { account: "Brokerage", balanceCents: 5000000, asOf: "2026-11-30" });
  setBalance(db, { account: "Car loan", balanceCents: 1500000, asOf: "2026-11-30" });
  setBalance(db, { account: "Brokerage", balanceCents: 5200000, asOf: "2026-12-09" });
  setBalance(db, { account: "Car loan", balanceCents: 1450000, asOf: "2026-12-05" });
  setHolding(db, { account: "Brokerage", symbol: "ACME", valueCents: 4000000, asOf: "2026-12-09", assetClass: "employer_stock" });
  setHolding(db, { account: "Brokerage", symbol: "INDEX", valueCents: 1200000, asOf: "2026-12-09" });

  const o = monthOverview(db, "2026-12", "2026-12-09");
  assert.equal(o.net_worth.net_worth_cents, 1000000 + 5200000 - 1450000);
  assert.equal(o.net_worth.change_cents, 250000);
  assert.deepEqual(o.months, ["2026-10", "2026-11", "2026-12"]);
  const byName = Object.fromEntries(o.accounts.map((a) => [a.name, a]));
  assert.equal(byName["Car loan"]!.change_cents, 50000); // paying a loan down counts as up
  assert.deepEqual([byName["Checking"]!.stale, byName["Brokerage"]!.stale], [true, false]);
  assert.deepEqual(o.investments.concentration, { symbol: "ACME", asset_class: "employer_stock", pct: 76.9 });
  assert.equal(o.investments.total_cents, 5200000);
  assert.equal(o.income.next_estimate, null);
  assert.equal(monthOverview(db, "2026-11", "2026-12-09").accounts.some((a) => a.stale), false);
  db.close();

  const server = await startServer({ port: 0, dbPath: path });
  try {
    const month = await fetch(`${server.url}/api/month/2026-11`);
    assert.equal(month.status, 200);
    assert.equal(((await month.json()) as { as_of: string }).as_of, "2026-11-30");
    assert.equal((await fetch(`${server.url}/api/month/2026-13`)).status, 404);
    assert.equal((await fetch(`${server.url}/api/month`, { method: "POST" })).status, 405);
    assert.notEqual((await fetch(`${server.url}/..%2f..%2fpackage.json`)).headers.get("content-type"), "application/json");
  } finally {
    server.close();
  }
});
