// Budgets (src/budgets.ts): the table they are kept in, how a month stands against them, what is
// suggested, and the one address that changes them. Made-up households in throwaway databases.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MAX_BUDGETS, MAX_BUDGET_CENTS, NEAR_PERCENT, budgetMonths, budgetStatus, budgetSuggestions, changeBudget, clearBudget, listBudgets, setBudget } from "../src/budgets.ts";
import { type Db, openDb, openReadOnly } from "../src/db.ts";
import { addAccount, addPerson } from "../src/ledger.ts";
import { changeNeeds } from "../src/needs.ts";
import { monthOverview } from "../src/overview.ts";
import { rawQuery } from "../src/queries.ts";
import { isReceipt, newReceipt } from "../src/receipt.ts";
import { changeRecurring } from "../src/recurring-actions.ts";
import { startServer } from "../src/server.ts";
import { recurringModel, spendingBreakdown } from "../src/spending.ts";
import { transactionPage } from "../src/transactions.ts";
import { monthSoFar, nextFor } from "../web/src/budget-figures.ts";
import { DEMO_TODAY, seedDemo } from "./helpers/demo.ts";
import { copyInto, everything as all, openAsOf, schema, version } from "./helpers/older.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-budgets-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const TODAY = "2026-12-14";
const MONTH = "2026-12";
let n = 0;

/** Alex and Sam, with a joint account and a card in Alex's name. */
function household() {
  const path = join(dir, `h${n++}.db`);
  const db = openDb(path);
  addPerson(db, { name: "Alex", birthYear: null, relationship: "self" });
  addPerson(db, { name: "Sam", birthYear: null, relationship: "partner" });
  const joint = addAccount(db, { name: "Checking", type: "checking" });
  const alex = addAccount(db, { name: "Alex Card", type: "credit_card", owner: "Alex" });
  let key = 0;
  const spend = (date: string, cents: number, category: string | null, description = "Pixelbox Shop", id = joint) =>
    void db.prepare("INSERT INTO transactions (account_id, posted_on, amount_cents, description, category, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)").run(id, date, -cents, description, category, `k${key++}`);
  const status = (month = MONTH) => budgetStatus(db, month, TODAY)!;
  const one = (category: string, month = MONTH) => status(month).find((b) => b.category === category)!;
  return { db, path, joint, alex, spend, status, one };
}
const budgets = (db: Db) => db.prepare("SELECT category, monthly_cents, set_at FROM budgets ORDER BY category").all().map((r) => ({ ...r }));
/** Every row of every table but the budgets, and what there was before the last change to each. */
const everything = (db: Db) => all(db, schema(db).filter((t) => t.type === "table" && t.name !== "budgets" && t.name !== "budget_undos").map((t) => t.name));

// ── The table ────────────────────────────────────────────────────────────────

test("the budgets table is added to a new database and to one from before it, and nothing that was there is touched", async () => {
  const open = await openAsOf(12, dir);
  const path = join(dir, "v12.db");
  const before = open(path);
  assert.equal(version(before), 12);
  assert.ok(!schema(before).some((t) => t.name === "budgets"));
  copyInto(before, seedDemo(after)); // the whole of the demo household
  const [was, wasSchema] = [all(before), schema(before)];
  const tables = Object.keys(was);
  assert.ok(was.transactions!.length > 100 && was.accounts!.length > 5);
  before.close();

  const now = openDb(path);
  const fresh = openDb(join(dir, "fresh.db"));
  assert.ok(version(now) >= 13);
  assert.equal(version(now), version(fresh));
  assert.deepEqual(schema(now), schema(fresh));
  assert.deepEqual(all(now, tables), was);
  for (const thing of wasSchema) assert.deepEqual(schema(now).find((t) => t.name === thing.name), thing, thing.name);
  assert.deepEqual(budgets(now), []); // and no budget is made for anyone
  assert.deepEqual(budgets(fresh), []);

  // Opening it again does nothing more, and keeps what has been set.
  setBudget(now, "Dining", 25000);
  const kept = budgets(now);
  const reached = version(now);
  now.close();
  const again = openDb(path);
  assert.deepEqual([version(again), schema(again), budgets(again), all(again, tables)], [reached, schema(fresh), kept, was]);
  again.close();
  fresh.close();
  // A copy of Hearth from before budgets won't run on the file: it says the database is from a later
  // release, and changes nothing (src/db.ts, SchemaNewer).
  const bytes = readFileSync(path);
  assert.throws(() => open(path), new RegExp(`^Error: This database has schema version ${reached}, and this Hearth knows only up to 12: .* Nothing was changed\\.`));
  assert.deepEqual(readFileSync(path), bytes);
});

test("the table itself refuses an amount that is not more than nothing, and a second budget for the same category", () => {
  const { db } = household();
  const add = (category: string, cents: unknown) => db.prepare("INSERT INTO budgets (category, monthly_cents) VALUES (?, ?)").run(category, cents as number);
  for (const cents of [0, -1, null]) assert.throws(() => add("Dining", cents), /constraint/, String(cents));
  add("Dining", 1);
  assert.throws(() => add("DINING", 2), /UNIQUE/);
});

// ── Setting and clearing ─────────────────────────────────────────────────────

test("a budget is a whole number of cents for a short plain name, one to a category whatever its capitals", () => {
  const { db } = household();
  for (const cents of [0, -1, -25000, 0.5, 250.25, NaN, Infinity, -Infinity, MAX_BUDGET_CENTS + 1, Number.MAX_SAFE_INTEGER, 1e300, "25000", "", true, [25000], {}, null, undefined]) {
    assert.throws(() => setBudget(db, "Dining", cents), { status: 400, message: "A budget is a whole number of cents, from $0.01 to $1,000,000." }, String(cents));
  }
  for (const name of ["", "   ", "x".repeat(41), "x".repeat(5000), "\u{1F35C}".repeat(41), "Din\u0000ing", "Din\ning", "Din\ting", "Din\u0085ing", "Din\u2028ing", "\u202egninid", "Din\ud800ing", 5, null, undefined, ["Dining"], { category: "Dining" }]) {
    assert.throws(() => setBudget(db, name, 25000), { status: 400, message: "A category is 1 to 40 characters of plain text." }, JSON.stringify(name));
    assert.throws(() => clearBudget(db, name), { status: 400, message: "A category is 1 to 40 characters of plain text." }, JSON.stringify(name));
  }
  for (const name of ["Transfer", "transfer", " TRANSFERS "]) assert.throws(() => setBudget(db, name, 25000), { status: 400, message: /^Transfers are your own money moving/ }, name);
  assert.deepEqual(budgets(db), []);

  // The smallest, the largest, and names that look like something else: kept as they are.
  const odd = ["<img src=x onerror=alert(1)>", "100%", "_", "' OR 1=1 --", "Café \u{1F35C}", "\u{1F35C}".repeat(40), "x".repeat(40), "\\"];
  for (const name of odd) assert.deepEqual(setBudget(db, name, 1), { category: name, monthly_cents: 1, previous_cents: null });
  assert.deepEqual(setBudget(db, "Housing", MAX_BUDGET_CENTS), { category: "Housing", monthly_cents: MAX_BUDGET_CENTS, previous_cents: null });
  assert.deepEqual(listBudgets(db).map((b) => b.category).sort(), [...odd, "Housing"].sort());
  for (const name of odd) assert.deepEqual(clearBudget(db, name), { category: name, monthly_cents: null, previous_cents: 1 });
  assert.deepEqual(listBudgets(db).map((b) => b.category), ["Housing"]); // "%" and "_" took nothing else with them

  // Capitals and the spaces around it don't make another category; the spelling it had stays.
  assert.deepEqual(setBudget(db, "  Dining ", 25000), { category: "Dining", monthly_cents: 25000, previous_cents: null });
  assert.deepEqual(setBudget(db, "DINING", 30000), { category: "Dining", monthly_cents: 30000, previous_cents: 25000 });
  assert.deepEqual(clearBudget(db, "dining"), { category: "Dining", monthly_cents: null, previous_cents: 30000 });
  // One that has gone already is as it was asked to be.
  assert.deepEqual(clearBudget(db, "Dining"), { category: "Dining", monthly_cents: null, previous_cents: null });
});

test("sixty budgets at most: one more is refused, and those there can still be changed", () => {
  const { db } = household();
  for (let i = 0; i < MAX_BUDGETS; i++) setBudget(db, `Category ${i}`, 100);
  assert.throws(() => setBudget(db, "One more", 100), { status: 409 });
  assert.equal(setBudget(db, "category 7", 200).previous_cents, 100);
  clearBudget(db, "Category 0");
  setBudget(db, "One more", 100);
  assert.equal(listBudgets(db).length, MAX_BUDGETS);
});

// ── How a month stands ───────────────────────────────────────────────────────

// ── Undoing ──────────────────────────────────────────────────────────────────

const LATE = { status: 409, message: "That can't be undone any more." };
/** A household whose budgets are changed as the page changes them. `back` undoes a change by its receipt. */
function changing() {
  const h = household();
  const set = (category: string, monthly_cents: number | null) => changeBudget(h.db, { category, monthly_cents });
  const back = (change: { category: string; receipt: string | null }) => changeBudget(h.db, { category: change.category, receipt: change.receipt });
  const undos = () => h.db.prepare("SELECT * FROM budget_undos ORDER BY rowid").all() as { category: string; receipt: string }[];
  return { ...h, set, back, undos };
}

test("an undo puts back the budget that was kept, exactly as it was: new, changed or removed", () => {
  const h = changing();
  const made = h.set("Dining", 25000);
  assert.ok(isReceipt(made.receipt));
  assert.deepEqual(h.back(made), { category: "Dining", monthly_cents: null, previous_cents: 25000, receipt: null });
  assert.deepEqual(budgets(h.db), []);

  // When it was set is put back with it, and so is its spelling.
  h.db.prepare("INSERT INTO budgets (category, monthly_cents, set_at) VALUES ('Dining', 25000, '2026-01-02 03:04:05')").run();
  const was = budgets(h.db);
  assert.deepEqual(h.back(h.set("DINING", 30000)), { category: "Dining", monthly_cents: 25000, previous_cents: 30000, receipt: null });
  assert.deepEqual(budgets(h.db), was);
  const removed = h.set("dining", null);
  assert.deepEqual(budgets(h.db), []);
  assert.deepEqual(h.back({ ...removed, category: " dINING " }), { category: "Dining", monthly_cents: 25000, previous_cents: null, receipt: null });
  assert.deepEqual(budgets(h.db), was);
  assert.deepEqual(h.undos(), []);
  // Removing what isn't there changes nothing, so there is nothing to undo.
  assert.equal(h.set("Gas", null).receipt, null);
  assert.deepEqual(h.undos(), []);
});

test("an undo works once, for its own category, and not after any later change to it", () => {
  const h = changing();
  h.set("Dining", 25000);
  const first = h.set("Dining", 30000), gas = h.set("Gas", 10000);
  // Not another's receipt, a made-up one, or its own twice.
  for (const receipt of [gas.receipt, newReceipt(), `${first.receipt!.slice(0, -1)}${first.receipt!.endsWith("A") ? "E" : "A"}`]) assert.throws(() => h.back({ category: "Dining", receipt }), LATE);
  assert.throws(() => h.back({ category: "Groceries", receipt: first.receipt }), LATE);
  assert.equal(budgetOf("Dining"), 30000);
  h.back(first);
  assert.equal(budgetOf("Dining"), 25000);
  assert.throws(() => h.back(first), LATE);
  // Changing Dining never touched the receipt for Gas.
  h.back(gas);
  assert.equal(budgetOf("Gas"), undefined);

  // Whatever the later change was: another amount, the same one again, a removal, one not made on the page, or an undo.
  const later: [string, () => unknown][] = [
    ["another amount", () => h.set("dining", 41000)], ["the same amount", () => h.set("Dining", 40000)], ["removed", () => h.set("Dining", null)],
    ["set elsewhere", () => setBudget(h.db, "DINING", 42000)], ["removed elsewhere", () => clearBudget(h.db, "dining")], ["undone", () => h.back(h.set("Dining", 43000))],
  ];
  for (const [what, change] of later) {
    const old = h.set("Dining", 40000);
    change();
    const now = budgets(h.db);
    assert.throws(() => h.back(old), LATE, what);
    assert.deepEqual(budgets(h.db), now, what);
  }
  // Nor is one for a budget that has been removed and made again.
  const removed = h.set("Dining", 100) && h.set("Dining", null);
  h.set("Dining", 200);
  assert.throws(() => h.back(removed), LATE);
  assert.equal(budgetOf("Dining"), 200);
  function budgetOf(category: string) { return listBudgets(h.db).find((b) => b.category === category)?.monthly_cents; }
});

test("an undo is refused once the budget has been changed by anything else, whatever was changed and even if nothing voided the receipt", () => {
  const writes: [string, number | null, string][] = [
    ["the amount", 30000, "UPDATE budgets SET monthly_cents = 30001"], ["only when", 30000, "UPDATE budgets SET set_at = '2031-01-01 00:00:00'"], ["only the spelling", 30000, "UPDATE budgets SET category = 'DINING'"],
    ["gone", 30000, "DELETE FROM budgets"], ["there again", null, "INSERT INTO budgets (category, monthly_cents) VALUES ('dining', 25000)"],
  ];
  for (const [what, cents, sql] of writes) {
    const h = changing();
    h.set("Dining", 25000);
    const done = h.set("Dining", cents);
    h.db.exec(sql);
    const now = [budgets(h.db), h.undos()];
    assert.throws(() => h.back(done), LATE, what);
    assert.deepEqual([budgets(h.db), h.undos()], now, what);
  }
});

test("a category has one budget whatever its capitals, by the table's own rule, so what an undo puts back replaces and never joins", () => {
  const h = changing();
  const unique = h.db.prepare("SELECT i.name FROM pragma_index_list('budgets') l JOIN pragma_index_xinfo(l.name) i WHERE l.[unique] = 1 AND i.key = 1 AND i.coll = 'NOCASE'").all();
  assert.deepEqual(unique.map((r) => r.name), ["category"]);
  h.db.prepare("INSERT INTO budgets (category, monthly_cents, set_at) VALUES ('Dining', 25000, '2026-01-02 03:04:05')").run();
  const was = budgets(h.db);
  assert.throws(() => h.db.prepare("INSERT INTO budgets (category, monthly_cents) VALUES ('dINING', 1)").run(), /UNIQUE/);
  h.set("Dining", null);
  const made = h.set("DINING", 30000); // removed, and made again under another spelling
  assert.deepEqual(h.back(made).monthly_cents, null);
  h.db.prepare("INSERT INTO budgets (category, monthly_cents, set_at) VALUES ('Dining', 25000, '2026-01-02 03:04:05')").run();
  h.back(h.set("dining", 40000));
  assert.deepEqual(budgets(h.db), was);
});

test("no amount is taken from an undo, and one that isn't a receipt is refused", () => {
  const h = changing();
  h.set("Dining", 25000);
  const { receipt } = h.set("Dining", 30000);
  const now = budgets(h.db);
  const only = { status: 400, message: "To undo a change, send its category and its receipt, and nothing else." };
  for (const extra of [{ monthly_cents: 1 }, { monthly_cents: null }, { previous_cents: 1 }, { was_monthly_cents: 1 }]) assert.throws(() => changeBudget(h.db, { category: "Dining", receipt, ...extra }), only);
  for (const bad of [null, "", 5, true, [receipt], { receipt }, `${receipt} `, receipt!.slice(1)]) assert.throws(() => changeBudget(h.db, { category: "Dining", receipt: bad }), { status: 400, message: "Send the receipt that came with what is to be undone." }, JSON.stringify(bad));
  assert.throws(() => changeBudget(h.db, { receipt }), { status: 400 });
  assert.deepEqual(budgets(h.db), now);
  h.back({ category: "Dining", receipt });
  assert.equal(budgets(h.db)[0]!.monthly_cents, 25000);
});

test("an undo that fails half way changes nothing, and its receipt is still good, as with a change", () => {
  const h = changing();
  h.set("Dining", 25000);
  const changed = h.set("Dining", 30000);
  const now = [budgets(h.db), h.undos()];
  // The receipt has been used up by the time the amount is refused.
  h.db.exec("CREATE TRIGGER no_budget BEFORE INSERT ON budgets BEGIN SELECT RAISE(ABORT, 'stop here'); END");
  assert.throws(() => h.back(changed), /stop here/);
  assert.throws(() => h.set("Dining", 40000), /stop here/);
  assert.deepEqual([budgets(h.db), h.undos()], now);
  h.db.exec("DROP TRIGGER no_budget");
  assert.equal(h.back(changed).monthly_cents, 25000);
});

test("a receipt for a budget is no good on the Recurring list or for deposits, nor theirs for a budget", () => {
  const h = changing();
  const budget = h.set("Dining", 25000);
  const item = changeRecurring(h.db, { action: "add", name: "Example Club", amount_cents: 900, cadence: "monthly" }, TODAY);
  const now = all(h.db);
  assert.throws(() => h.back({ category: "Dining", receipt: item.receipt }), LATE);
  assert.throws(() => changeRecurring(h.db, { action: "undo", id: item.id, receipt: budget.receipt }, TODAY), LATE);
  assert.deepEqual(changeNeeds(h.db, { action: "undo_confirm_deposits", receipt: budget.receipt }, TODAY), { undone: 0 });
  assert.deepEqual(all(h.db), now);
});

test("only the last sixty are kept, and undoing a removal can't make a sixty-first budget", () => {
  const h = changing();
  const made = Array.from({ length: MAX_BUDGETS }, (_, i) => h.set(`Category ${i}`, 100));
  const removed = h.set("Category 0", null);
  h.set("One more", 100);
  assert.equal(h.undos().length, MAX_BUDGETS);
  assert.throws(() => h.back(made[1]!), LATE); // the oldest gave way
  assert.throws(() => h.back(removed), { status: 409, message: /^Hearth keeps 60 budgets at most/ });
  assert.equal(listBudgets(h.db).length, MAX_BUDGETS);
  // Refusing it didn't use it up.
  h.set("One more", null);
  assert.equal(h.back(removed).monthly_cents, 100);
  for (const change of made.slice(2)) h.back(change);
  assert.deepEqual(listBudgets(h.db).map((b) => b.category), ["Category 0", "Category 1"]);
});

test("close from 85% of a budget, over once past the whole of it, and not a cent before", () => {
  assert.equal(NEAR_PERCENT, 85);
  const cases: [number, "ok" | "near" | "over"][] = [[0, "ok"], [50000, "ok"], [84900, "ok"], [84999, "ok"], [85000, "near"], [99999, "near"], [100000, "near"], [100001, "over"], [100010, "over"], [250000, "over"]];
  for (const [cents, state] of cases) {
    const h = household();
    setBudget(h.db, "Dining", 100000);
    if (cents) h.spend(`${MONTH}-03`, cents, "Dining");
    const b = h.one("Dining");
    assert.deepEqual([b.state, b.spent_cents, b.left_cents, b.over_cents, b.ratio], [state, cents, Math.max(100000 - cents, 0), Math.max(cents - 100000, 0), cents / 100000], String(cents));
    if (!cents) assert.equal(b.why, null);
  }
});

test("what counts is the month's own spending under that name, in any capitals, for the whole household", () => {
  const h = household();
  setBudget(h.db, "Dining", 10000);
  setBudget(h.db, "Uncategorised", 10000);
  setBudget(h.db, "Books", 10000);
  h.spend("2026-11-30", 5000, "Dining");
  h.spend("2026-12-01", 100, "Dining");
  h.spend("2026-12-02", 20, "DINING", "Example Noodles", h.alex);
  h.spend("2026-12-03", 3, "dining");
  h.spend("2026-12-04", 700, null, "Example Mystery");
  h.spend("2026-12-05", 90000, "Transfer", "To savings");
  h.spend("2026-12-06", -4000, "Dining", "Refund"); // money in is not less spending here, as it is not in Spending
  assert.deepEqual(h.status().map((b) => [b.category, b.spent_cents, b.unmatched]), [["Uncategorised", 700, false], ["Dining", 123, false], ["Books", 0, true]]);
  // A month that is over is measured against the budgets as they are now.
  assert.equal(h.one("Dining", "2026-11").spent_cents, 5000);
  assert.equal(h.one("Dining", "2026-10").spent_cents, 0);
  // One person's view has none, and says so by having nothing, not an empty list.
  assert.equal(budgetStatus(h.db, MONTH, TODAY, "Alex"), null);
  assert.equal(monthOverview(h.db, MONTH, TODAY, "Alex").home.budgets, null);
  assert.deepEqual(budgetStatus(household().db, MONTH, TODAY), []);
  // "See why" opens the list of transactions on the same name, and it finds the same ones.
  const listed = (category: string) => transactionPage(h.db, { month: MONTH, category }).rows.filter((r) => r.amount_cents < 0).reduce((sum, r) => sum - r.amount_cents, 0);
  assert.deepEqual([listed("Dining"), listed("Uncategorised"), listed("Books")], [123, 700, 0]);
});

test("in the demo, every budget's spending is what Spending says for the category, this month and before", () => {
  const db = openDb(seedDemo(after));
  assert.deepEqual(budgetStatus(db, MONTH, DEMO_TODAY)!.map((b) => [b.category, b.state]), [["Subscriptions", "over"], ["Dining", "over"], ["Phone", "near"], ["Groceries", "ok"], ["Gas", "ok"]]);
  db.prepare("DELETE FROM budgets").run();
  const categories = budgetSuggestions(db, MONTH).map((s) => s.category);
  for (const category of categories) setBudget(db, category.toUpperCase(), 10000);
  for (const month of [MONTH, "2026-11", "2026-07"]) {
    const { by_category } = spendingBreakdown(db, month, DEMO_TODAY);
    const status = budgetStatus(db, month, DEMO_TODAY)!;
    assert.equal(status.length, categories.length);
    for (const b of status) assert.equal(b.spent_cents, by_category.find((c) => c.category.toUpperCase() === b.category)?.amount_cents ?? 0, `${month} ${b.category}`);
    assert.deepEqual(monthOverview(db, month, DEMO_TODAY).home.budgets, status);
  }
  db.close();
});

test("those over come first, then those close, then the rest, the fullest first in each", () => {
  const h = household();
  for (const [category, cents] of [["A", 10], ["B", 90], ["C", 120], ["D", 85], ["E", 300], ["F", 50], ["G", 50]] as const) { setBudget(h.db, category, 10000); h.spend(`${MONTH}-02`, cents * 100, category); }
  assert.deepEqual(h.status().map((b) => b.category), ["E", "C", "B", "D", "F", "G", "A"]);
});

test("why: the two merchants that took the most, and how much of it they were, always in the same sentence", () => {
  const why = (charges: [string, number][]) => {
    const h = household();
    setBudget(h.db, "Dining", 1000);
    for (const [name, cents] of charges) h.spend(`${MONTH}-05`, cents, "Dining", name);
    return h.one("Dining").why;
  };
  assert.equal(why([["Example Noodles", 4200]]), "Example Noodles $42 makes up all of it.");
  assert.equal(why([["Example Noodles", 4200], ["Sample Bistro", 6800]]), "Sample Bistro $68 and Example Noodles $42 make up all of it.");
  assert.equal(why([["Example Noodles", 5000], ["Example Noodles", 5000], ["Sample Bistro", 6000], ["Sample Taqueria", 4000]]), "Example Noodles $100 and Sample Bistro $60 make up 80% of it.");
  // The same amount: in the order of their names, every time.
  assert.equal(why([["Zeta Cafe", 1000], ["Alpha Cafe", 1000], ["Mid Cafe", 1000]]), "Alpha Cafe $10 and Mid Cafe $10 make up 67% of it.");
  assert.equal(why([["Mid Cafe", 1000], ["Alpha Cafe", 1000], ["Zeta Cafe", 1000]]), "Alpha Cafe $10 and Mid Cafe $10 make up 67% of it.");
  // Nearly all of it is not all of it, and less than a dollar is not nothing.
  assert.equal(why([["Example Noodles", 500000], ["Sample Bistro", 400000], ["Kiosk", 1]]), "Example Noodles $5,000 and Sample Bistro $4,000 make up 99% of it.");
  assert.equal(why([["Kiosk", 45]]), "Kiosk $0.45 makes up all of it.");
  // A name comes without what may be an account number, and no longer than a name needs to be.
  assert.equal(why([["Example Noodles #20417789", 4200]]), "Example Noodles $42 makes up all of it.");
  assert.equal(why([["12345678", 4200]]), "Unnamed $42 makes up all of it.");
  assert.match(why([["Very ".repeat(1000), 4200]])!, /^(Very ){7}V?e?r?y?… \$42 makes up all of it\.$/);
  assert.equal(why([["<b>Bold</b>", 4200]]), "<b>Bold</b> $42 makes up all of it.");
});

// ── The Budgets page ─────────────────────────────────────────────────────────

test("the months before: up to six, none from before the records start, each with what was spent in it", () => {
  const h = household();
  setBudget(h.db, "dining", 10000);
  for (const [date, cents] of [["2026-09-03", 8000], ["2026-10-03", 12000], ["2026-10-20", 500], ["2026-12-02", 700]] as const) h.spend(date, cents, "Dining");
  const months = (month = MONTH, owner?: string) => budgetMonths(h.db, month, owner, recurringModel(h.db, month, TODAY, owner));
  assert.deepEqual(months()!.budgets, [{ category: "dining", fixed: false, past: [{ month: "2026-09", spent_cents: 8000 }, { month: "2026-10", spent_cents: 12500 }, { month: "2026-11", spent_cents: 0 }] }]);
  assert.deepEqual(months("2026-09")!.budgets[0]!.past, []);
  h.spend("2025-01-03", 100, "Dining");
  assert.deepEqual(months()!.budgets[0]!.past.map((m) => m.month), ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
  // Budgets are the household's, so one person's view has none of this.
  assert.equal(months(MONTH, "Alex"), null);
});

test("what has no budget is listed at its usual amount, without what has one and what is mostly bills", () => {
  const h = household();
  for (const m of ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]) {
    h.spend(`${m}-01`, 200000, "Housing", "Sample Apartments");
    h.spend(`${m}-04`, 9000, "Phone", "Demo Mobile");
    // Twice a month and never the same, so they are no bills.
    h.spend(`${m}-0${Number(m.slice(6)) % 5 + 2}`, 2100 + Number(m.slice(5)) * 130, "Shopping", "Demo Outfitters");
    h.spend(`${m}-1${Number(m.slice(6)) % 4 + 4}`, 1400 + Number(m.slice(5)) * 50, "Shopping", "Demo Outfitters");
    h.spend(`${m}-1${Number(m.slice(6)) % 3}`, 12000 + Number(m.slice(5)) * 900, "Groceries", "Demo Grocer");
    h.spend(`${m}-2${Number(m.slice(6)) % 4}`, 19000 - Number(m.slice(5)) * 700, "Groceries", "Demo Grocer");
  }
  setBudget(h.db, "Phone", 10000);
  setBudget(h.db, "groceries", 40000);
  const months = budgetMonths(h.db, MONTH, undefined, recurringModel(h.db, MONTH, TODAY))!;
  assert.deepEqual(months.budgets.map((b) => [b.category, b.fixed]).sort(), [["Phone", true], ["groceries", false]]);
  assert.deepEqual(months.without, [{ category: "Shopping", usual_cents: budgetSuggestions(h.db, MONTH).find((s) => s.category === "Shopping")!.monthly_cents, spent_cents: 5660 }]);
});

test("in the demo, what the Budgets page has is what the month itself says", () => {
  const db = openReadOnly(seedDemo(after));
  const { home } = monthOverview(db, MONTH, DEMO_TODAY);
  assert.deepEqual(home.budget_months!.budgets.map((b) => b.category).sort(), home.budgets!.map((b) => b.category).sort());
  for (const b of home.budget_months!.budgets) for (const m of b.past) {
    assert.equal(m.spent_cents, spendingBreakdown(db, m.month, DEMO_TODAY).by_category.find((c) => c.category === b.category)?.amount_cents ?? 0, `${b.category} ${m.month}`);
  }
  assert.deepEqual(home.budget_months!.budgets.filter((b) => b.fixed).map((b) => b.category).sort(), ["Phone", "Subscriptions"]);
  for (const c of home.budget_months!.without) assert.ok(!home.budgets!.some((b) => b.category === c.category), c.category);
  db.close();
});

// How a budget is spoken of on the page (web/src/budget-figures.ts).
const december = (day: number) => ({ month: MONTH, as_of: `${MONTH}-${String(day).padStart(2, "0")}`, in_progress: true });
const november = { month: "2026-11", as_of: "2026-11-30", in_progress: false };

test("how far the month has got, and nowhere in particular once it is over", () => {
  assert.deepEqual(monthSoFar(december(14)), { day: 14, days: 31, pace: 14 / 31 });
  assert.deepEqual(monthSoFar(november), { day: 30, days: 30, pace: null });
  assert.deepEqual(monthSoFar({ month: "2028-02", as_of: "2028-02-29", in_progress: true }), { day: 29, days: 29, pace: 1 });
});

test("what comes next for a budget, in a sentence", () => {
  const spend = (left_cents: number, state: "ok" | "near" | "over", day = 14) => nextFor({ left_cents, state }, december(day), false, []);
  assert.equal(spend(51600, "ok", 16), "About $34 a day for 15 days.");
  assert.equal(spend(5000, "near", 30), "About $50 a day for 1 day.");
  assert.equal(spend(1600, "near"), "17 days to go.", "less than a dollar a day is not a figure to live by");
  assert.equal(spend(5000, "ok", 31), "The month ends today.");
  assert.equal(spend(0, "over"), "It passed the limit with 17 days to go.");
  assert.equal(spend(0, "over", 31), "");
  // What mostly renews by itself is not spent by the day: it says what is still to come.
  const renews = (state: "ok" | "over", coming: [string, number][]) => nextFor({ left_cents: 1000, state }, december(14), true, coming.map(([name, amount_cents]) => ({ name, amount_cents })));
  assert.equal(renews("ok", []), "Nothing more is expected this month.");
  assert.equal(renews("ok", [["Demo Cloud", 1000], ["Demo Music", 500]]), "Still to come: Demo Cloud, Demo Music, about $15.");
  assert.equal(renews("over", [["Demo Cloud", 1000]]), "Still to come: Demo Cloud, about $10.");
  assert.equal(renews("over", []), "These renew by themselves. Cancel one, or raise the limit.");
  // A month that is over has nothing next.
  for (const fixed of [true, false]) assert.equal(nextFor({ left_cents: 1000, state: "ok" }, november, fixed, []), "");
});

// ── Suggestions ──────────────────────────────────────────────────────────────

test("a suggestion is the middle of the last three whole months, up to the next $10, and saves nothing", () => {
  const h = household();
  const spend = (category: string | null, ...months: [string, number][]) => { for (const [month, cents] of months) h.spend(`${month}-09`, cents, category); };
  spend("Dining", ["2026-08", 999999], ["2026-09", 36101], ["2026-10", 20000], ["2026-11", 90000], [MONTH, 777777]);
  spend("Even", ["2026-09", 25000], ["2026-10", 25000], ["2026-11", 25000]); // a round number stays as it is
  spend("Two", ["2026-09", 10000], ["2026-11", 20100]); // the month between had none: halfway between the two that did
  spend("Once", ["2026-11", 5000]);
  spend("Lately", [MONTH, 5000], ["2026-11", 5000]);
  spend("Before", ["2026-07", 5000], ["2026-08", 5000]);
  spend("Transfer", ["2026-09", 50000], ["2026-10", 50000], ["2026-11", 50000]);
  spend("x".repeat(41), ["2026-09", 100], ["2026-10", 100], ["2026-11", 100]); // too long a name to have a budget
  spend(null, ["2026-09", 100], ["2026-10", 100], ["2026-11", 100]);
  h.spend("2026-11-10", 100, "DINING"); // counted with the rest of November's
  const before = everything(h.db);
  assert.deepEqual(budgetSuggestions(h.db, MONTH), [
    { category: "Dining", monthly_cents: 37000 }, { category: "Even", monthly_cents: 25000 }, { category: "Two", monthly_cents: 16000 }, { category: "Uncategorised", monthly_cents: 1000 },
  ]);
  assert.deepEqual(budgets(h.db), []);
  assert.deepEqual(everything(h.db), before);
  // It works on a handle that could not save anything if it tried.
  const ro = openReadOnly(h.path);
  assert.equal(budgetSuggestions(ro, MONTH).length, 4);
  ro.close();
});

// ── Over HTTP ────────────────────────────────────────────────────────────────

test("/api/budgets: a GET saves nothing, a POST changes one budget, and nothing sent is ever repeated in a refusal", async () => {
  const path = seedDemo(after);
  const server = await startServer({ port: 0, dbPath: path });
  const port = Number(new URL(server.url).port);
  const raw = (method: string, at: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const req = request({ host: "127.0.0.1", port, method, path: at, headers }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => { text += c; }).on("end", () => done({ status: res.statusCode!, body: text }));
      });
      req.on("error", fail).end(body);
    });
  const own = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const post = async (body: unknown, headers: Record<string, string> = own) => { const res = await raw("POST", "/api/budgets", headers, typeof body === "string" ? body : JSON.stringify(body)); return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown> }; };
  const get = async (query = "") => { const res = await raw("GET", `/api/budgets${query}`, { host: own.host }); return { status: res.status, body: JSON.parse(res.body) as { budgets: any[]; suggestions: any[]; categories: string[]; error?: string } }; };
  const stored = <T>(read: (db: Db) => T) => { const db = openReadOnly(path); try { return read(db); } finally { db.close(); } };
  const start = stored(budgets);
  const rest = stored(everything);

  try {
    const first = await get(`?month=${MONTH}`);
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body), ["budgets", "suggestions", "categories"]);
    assert.deepEqual(first.body.budgets.map((b) => [b.category, b.monthly_cents, b.unmatched]), [["Dining", 25000, false], ["Gas", 16000, false], ["Groceries", 100000, false], ["Phone", 10000, false], ["Subscriptions", 10000, false]]);
    assert.ok(first.body.suggestions.every((s) => Object.keys(s).join() === "category,monthly_cents" && s.monthly_cents % 1000 === 0 && first.body.categories.includes(s.category)));
    assert.ok(first.body.categories.length > 8 && !first.body.categories.some((c) => /transfer/i.test(c)));
    assert.equal((await get()).status, 200);
    assert.deepEqual(stored(budgets), start);

    // Set, change, remove, and put back: what it was comes back with each, and a receipt, which is all undoing needs.
    const changes = async (body: object, expected: object) => {
      const { status, body: { receipt, ...rest } } = await post(body);
      assert.deepEqual({ status, ...rest }, { status: 200, ...expected });
      assert.ok(isReceipt(receipt));
      return receipt;
    };
    await changes({ category: "Housing", monthly_cents: 300000 }, { category: "Housing", monthly_cents: 300000, previous_cents: null });
    const stale = await changes({ category: "HOUSING", monthly_cents: 310000 }, { category: "Housing", monthly_cents: 310000, previous_cents: 300000 });
    await changes({ category: "Housing", monthly_cents: null }, { category: "Housing", monthly_cents: null, previous_cents: 310000 });
    assert.deepEqual(await post({ category: "Housing", receipt: stale }), { status: 409, body: { error: LATE.message } });
    const receipt = await changes({ category: "Dining", monthly_cents: null }, { category: "Dining", monthly_cents: null, previous_cents: 25000 });
    const without = await get();
    assert.ok(!without.body.budgets.some((b) => b.category === "Dining"));
    assert.ok(!JSON.stringify(without.body).includes(receipt)); // a read never has one
    assert.equal((await get(`?category=Dining&receipt=${receipt}`)).status, 200); // and never undoes anything
    assert.deepEqual(stored(budgets), start.filter((b) => b.category !== "Dining"));
    assert.deepEqual(await post({ category: "Dining", receipt }), { status: 200, body: { category: "Dining", monthly_cents: 25000, previous_cents: null, receipt: null } });
    assert.equal((await post({ category: "Dining", receipt })).status, 409);
    assert.deepEqual(stored(budgets), start);

    // A budget under a name no transaction has is listed, and says so, and comes back as the text it is.
    for (const name of ["<img src=x onerror=alert(1)>", "100%", "Café \u{1F35C}"]) {
      assert.equal((await post({ category: name, monthly_cents: 5000 })).status, 200);
      assert.deepEqual((await get()).body.budgets.find((b) => b.category === name), { category: name, monthly_cents: 5000, unmatched: true });
      assert.equal((await post({ category: name, monthly_cents: null })).status, 200);
    }

    // Refused, with one of a few fixed sentences.
    const settled = stored(budgets);
    const MARK = "Mallory7f3a";
    const said = new Set<string>();
    const refused: [unknown, number][] = [
      [{ category: "Dining", monthly_cents: 0 }, 400], [{ category: "Dining", monthly_cents: -5 }, 400], [{ category: "Dining", monthly_cents: 12.5 }, 400], [{ category: "Dining", monthly_cents: MAX_BUDGET_CENTS + 1 }, 400],
      [{ category: "Dining", monthly_cents: MARK }, 400], [{ category: "Dining", monthly_cents: [MARK] }, 400], [{ category: "Dining" }, 400], [{ category: "Dining", monthly_cents: 100, [MARK]: 1 }, 400], [{ category: "Dining", monthly_cents: null, month: MARK }, 400],
      [{ monthly_cents: 100 }, 400], [{ monthly_cents: null }, 400], [{}, 400], [{ category: MARK + "x".repeat(5000), monthly_cents: 100 }, 400], [{ category: `${MARK}\n`.repeat(2), monthly_cents: 100 }, 400], [{ category: `${MARK}\u0000`, monthly_cents: 100 }, 400],
      [{ category: { [MARK]: 1 }, monthly_cents: 100 }, 400], [{ category: "Transfer", monthly_cents: 100 }, 400],
      [{ category: "Dining", receipt: MARK }, 400], [{ category: "Dining", receipt: "A".repeat(43), [MARK]: 1 }, 400], [{ category: MARK, receipt: "A".repeat(43) }, 409],
      [`{"category": "${MARK}"`, 400], [`["${MARK}"]`, 400], ["null", 400], ["", 400],
      [{ category: "Dining", monthly_cents: 100, pad: MARK + "x".repeat(40_000_000) }, 413],
    ];
    for (const [body, status] of refused) {
      const res = await post(body);
      assert.equal(res.status, status, JSON.stringify(body).slice(0, 80));
      assert.deepEqual(Object.keys(res.body), ["error"]);
      assert.ok(!JSON.stringify(res.body).includes("Mallory"), JSON.stringify(res.body));
      said.add(res.body.error as string);
    }
    assert.ok(said.size <= 11, [...said].join("\n"));
    for (const month of ["2026-13", "2026-1", "", MARK, `${MONTH}-01`, "%3Cscript%3E"]) assert.deepEqual(await get(`?month=${month}`), { status: 400, body: { error: "The month must be given as YYYY-MM." } }, month);

    // Who may ask, and how: the same gate as every other change.
    const change = JSON.stringify({ category: "Dining", monthly_cents: 1 });
    assert.equal((await raw("GET", "/api/budgets", { host: "evil.example" })).status, 403);
    assert.equal((await raw("POST", "/api/budgets", { ...own, host: "evil.example" }, change)).status, 403);
    assert.equal((await post(change, { ...own, origin: "https://evil.example" })).status, 403);
    assert.equal((await post(change, { ...own, origin: "null" })).status, 403);
    for (const site of ["cross-site", "same-site"]) assert.equal((await post(change, { host: own.host, "content-type": "application/json", "sec-fetch-site": site })).status, 403, site);
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) assert.equal((await post(change, { ...own, "content-type": type })).status, 415, type);
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) assert.equal((await raw(method, "/api/budgets?category=Dining", own, method === "HEAD" ? undefined : change)).status, 405, method);
    for (const at of ["/api/budgets/", "/api/budgets/Dining"]) for (const method of ["GET", "POST"]) assert.equal((await raw(method, at, own, method === "POST" ? change : undefined)).status, 404, `${method} ${at}`);
    // A GET with everything a change needs in its address is still only a GET.
    assert.equal((await get("?category=Dining&monthly_cents=1")).status, 200);

    assert.deepEqual(stored(budgets), settled);
    assert.deepEqual(stored(everything), rest); // budgets are all it ever changed
  } finally {
    await server.close();
  }
});

// ── The assistant's way in ───────────────────────────────────────────────────

test("the MCP server has the same eleven tools, and no way to set a budget", async () => {
  const h = household();
  setBudget(h.db, "Dining", 25000);
  const kept = budgets(h.db);
  h.db.close();
  const ro = openReadOnly(h.path);
  const writes = ["INSERT INTO budgets (category, monthly_cents) VALUES ('Gas', 1)", "UPDATE budgets SET monthly_cents = 1", "DELETE FROM budgets", "DROP TABLE budgets"];
  for (const sql of writes) {
    assert.throws(() => ro.exec(sql), /readonly/, sql);
    assert.throws(() => rawQuery(ro, sql), /Only a single SELECT/, sql);
  }
  assert.throws(() => setBudget(ro, "Gas", 1), /readonly/);
  assert.throws(() => clearBudget(ro, "Dining"), /readonly/);

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/mcp.ts")], env: { ...process.env, FIN_DB: h.path } as Record<string, string> }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "cashflow", "describe_schema", "income_summary", "list_accounts", "list_transactions", "net_worth", "net_worth_history", "portfolio_allocation", "query", "spending_breakdown", "sync_status",
    ]);
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true && !/budget/i.test(JSON.stringify(t))));
    for (const sql of writes) assert.equal(((await client.callTool({ name: "query", arguments: { sql } })) as { isError?: boolean }).isError, true, sql);
  } finally {
    await client.close();
  }
  assert.deepEqual(budgets(ro), kept);
  ro.close();
});
