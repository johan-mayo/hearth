import assert from "node:assert/strict";
import { test } from "node:test";
import { BATCH_FORMAT, decimalToCents, readBatch, scrubName } from "../src/batch.ts";

import { CARD, CHECKING, PLAN, sampleBatch } from "./helpers/samples.ts";

const errorsOf = (text: string) => { const r = readBatch(text); return r.ok ? [] : r.errors; };

test("feed amounts round half-even to the cent, and nothing malformed gets through", () => {
  assert.deepEqual(["12.3450", "12.3550", "12.3451", "-12.3450", "-0.0049", "7", "0.005", "0.015", "1234567.89"].map(decimalToCents), [1234, 1236, 1235, -1234, 0, 700, 0, 2, 123456789]);
  for (const bad of ["12.34567", "$5", "1,000.00", "", "abc", "1e3", "+5", ".5"]) assert.throws(() => decimalToCents(bad), /Invalid amount/, bad);
});

test("an account's name loses anything that could be part of its number", () => {
  assert.deepEqual(
    ["Example Checking ...4821", "Rewards Pixelcard x9917", "CHECKING ****1234", "Savings - 00123456", "Roth 401k", "Pixelbox Saver", "Plan (5512)", "20481234"].map(scrubName),
    ["Example Checking", "Rewards Pixelcard", "CHECKING", "Savings", "Roth 401k", "Pixelbox Saver", "Plan", null],
  );
});

test("a well-formed batch is read into cents, scrubbed names and tidy text", () => {
  const r = readBatch(sampleBatch());
  assert.ok(r.ok);
  const { batch } = r;
  assert.deepEqual(batch.accounts.map((a) => [a.name, a.class]), [["Example Checking", "cash"], ["Rewards Pixelcard", "liability"], ["Sharebox Plan", "investment"]]);
  assert.deepEqual(batch.balances.map((b) => b.currentCents), [412055, 61234]);
  assert.deepEqual(batch.transactions.map((t) => [t.amountCents, t.description, t.categoryDetail]), [[-5412, "PIXELBOX MARKET #12", "FOOD_AND_DRINK_GROCERIES"], [250000, "PAYROLL NORTHWIND", "INCOME_WAGES"], [-1999, "STREAMCO", null]]);
  assert.deepEqual(batch.holdings.map((h) => [h.symbol, h.quantity, h.valueCents, h.costBasisCents]), [["NWND", 120.5, 497062, null], [null, 310.12, 31012, 31012]]);
  // Nothing of what was read says what the feed's available credit was, or carries a field Hearth did not ask for.
  assert.ok(!JSON.stringify(batch).includes("4821") && !JSON.stringify(batch).includes("9917"));
});

test("a batch that is wrong anywhere is refused whole, with the reason", () => {
  const cases: [string, (b: any) => void, RegExp][] = [
    ["a later version", (b) => { b.version = 2; }, /version 2 is not supported/],
    ["another format", (b) => { b.format = "something-else"; }, /Not a hearth-bank-batch file/],
    ["a pending row", (b) => { b.transactions[0].pending = true; }, /transactions\[0\]\.pending: pending rows are not accepted/],
    ["a mask on an account", (b) => { b.accounts[0].mask = "4821"; }, /accounts\[0\]: unknown field "mask"/],
    ["an unknown field at the top", (b) => { b.investment_transactions = []; }, /batch: unknown field "investment_transactions"/],
    ["an account number as the id", (b) => { b.accounts[0].source_account_id = "000123456789"; }, /accounts\[0\]\.source_account_id: an opaque id, not a number/],
    ["another currency", (b) => { b.transactions[1].currency = "EUR"; }, /transactions\[1\]\.currency: only USD/],
    ["an amount with five decimals", (b) => { b.transactions[0].amount = "-54.12345"; }, /transactions\[0\]\.amount: a decimal string/],
    ["an amount as a number", (b) => { b.transactions[0].amount = -54.12; }, /transactions\[0\]\.amount/],
    ["a date that does not exist", (b) => { b.transactions[0].date = "2026-02-30"; }, /transactions\[0\]\.date: not a real date/],
    ["a row dated after the batch", (b) => { b.transactions[0].date = "2026-12-20"; }, /transactions\[0\]: dated 2026-12-20, after the batch was made/],
    ["a row for an account not listed", (b) => { b.transactions[0].source_account_id = "acct-nowhere"; }, /transactions\[0\]: account "acct-nowhere" is not in accounts/],
    ["the same row twice", (b) => { b.transactions[1].source_txn_id = "t-001"; }, /transactions\[1\]: "t-001" appears twice/],
    ["two balances for one day", (b) => { b.balances.push({ ...b.balances[0] }); }, /balances\[2\]: a second balance/],
    ["coverage running backwards", (b) => { b.coverage[0].date_from = "2026-12-31"; }, /coverage\[0\]: date_from is after date_to/],
    ["a holding without its id", (b) => { delete b.holdings[0].source_security_id; }, /holdings\[0\]\.source_security_id/],
    ["a price as a number", (b) => { b.holdings[0].price = 41.25; }, /holdings\[0\]\.price/],
    ["a symbol that is not one", (b) => { b.holdings[0].symbol = "NW<ND>"; }, /holdings\[0\]\.symbol: a ticker symbol/],
    ["a local time", (b) => { b.created_at = "2026-12-10T10:00:00-08:00"; }, /created_at: an ISO-8601 time in UTC/],
    ["an empty description", (b) => { b.transactions[0].description = "   "; }, /transactions\[0\]\.description: empty/],
  ];
  for (const [name, change, expected] of cases) {
    const errors = errorsOf(sampleBatch(change));
    assert.ok(errors.length > 0, `${name} should be refused`);
    assert.match(errors.join("\n"), expected, name);
  }
  assert.deepEqual(errorsOf("{not json"), ["The file is not valid JSON."]);
  assert.deepEqual(errorsOf("[]"), ["The file is not a batch: it should be one JSON object."]);
});

test("a batch with only accounts, or with optional parts left out, is still a batch", () => {
  const r = readBatch(sampleBatch((b) => { delete b.transactions; delete b.holdings; delete b.balances; delete b.coverage; }));
  assert.ok(r.ok);
  assert.deepEqual([r.batch.transactions.length, r.batch.holdings.length, r.batch.balances.length, r.batch.coverage.length, r.batch.accounts.length], [0, 0, 0, 0, 3]);
});

// ---------------------------------------------------------------------------------------
// Applying batches

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, openDb } from "../src/db.ts";
import { importCsvText } from "../src/import-csv.ts";
import { addAccount, addPerson, setBalance, setHolding, setMerchantCategory } from "../src/ledger.ts";
import { merchantKey } from "../src/spending.ts";
import { categoryMap, dismissReview, linkAccount, openReviews, remapCategories, setCategoryMapping, syncFile, syncInbox, syncStatus } from "../src/sync.ts";

const dir = mkdtempSync(join(tmpdir(), "home-finance-sync-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let made = 0;

/** A database with the three accounts the sample batch talks about, none of them linked yet. */
function household(): Db {
  const db = openDb(join(dir, `db-${++made}.db`));
  addAccount(db, { name: "Checking", type: "checking", owner: "Alex" });
  addAccount(db, { name: "Zebra Card", type: "credit_card", owner: "Alex" });
  addAccount(db, { name: "Sharebox plan", type: "brokerage", owner: "Alex" });
  return db;
}
function linkAll(db: Db, batch = sampleBatch()): void {
  const read = readBatch(batch);
  assert.ok(read.ok);
  for (const [feed, account] of [[CHECKING, "Checking"], [CARD, "Zebra Card"], [PLAN, "Sharebox plan"]] as const) linkAccount(db, { feedAccount: feed, account, batch: read.batch });
}
function apply(db: Db, text: string, dryRun = false) {
  const file = join(dir, `batch-${++made}.json`);
  writeFileSync(file, text);
  const result = syncFile(db, file, dryRun);
  assert.ok(result.ok, (result.errors ?? []).join("\n"));
  return result.counts!;
}
const txns = (db: Db) => db.prepare("SELECT a.name AS account, t.posted_on, t.amount_cents, t.description, t.category, t.source, t.source_txn_id FROM transactions t JOIN accounts a ON a.id = t.account_id ORDER BY t.posted_on, t.id").all() as any[];
const count = (db: Db, table: string, where = "1") => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n);
/** Everything in the database, hashed: two equal hashes mean nothing at all was written in between. */
function fingerprint(db: Db): string {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const hash = createHash("sha256");
  for (const t of tables) hash.update(t).update(JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
  return hash.digest("hex");
}
let batchNo = 0;
/** A later batch than any made before it, so it is never taken for a stale one. */
const later = (change: (b: any) => void = () => {}) => sampleBatch((b) => {
  batchNo++;
  b.batch_id = `batch-${String(batchNo).padStart(4, "0")}`;
  b.created_at = `2026-12-10T11:${String(batchNo).padStart(2, "0")}:00Z`;
  change(b);
});
const row = (id: string, date: string, amount: string, description: string, extra: object = {}) =>
  ({ source_txn_id: id, source_account_id: CHECKING, date, amount, currency: "USD", description, merchant_name: null, category: null, ...extra });

test("rows for an account that is not linked are reported and not stored; once linked, the same batch fills in", () => {
  const db = household();
  const first = apply(db, sampleBatch());
  assert.deepEqual([first.transactions.unlinked, first.transactions.inserted, first.balances.unlinked, first.holdings.unlinked], [3, 0, 2, 2]);
  assert.deepEqual(first.unknown_accounts.map((u) => [u.name, u.class, u.transactions, u.balances, u.holdings]), [["Example Checking", "cash", 2, 1, 0], ["Rewards Pixelcard", "liability", 1, 1, 0], ["Sharebox Plan", "investment", 0, 0, 2]]);
  assert.deepEqual([count(db, "transactions"), count(db, "accounts"), count(db, "feed_accounts"), count(db, "holdings")], [0, 3, 3, 0]);
  assert.equal(syncStatus(db).unlinked.length, 3);

  // The start of the feed's id is enough to say which account is meant.
  const linked = linkAccount(db, { feedAccount: "acct-check", account: "Checking" });
  assert.deepEqual([linked.account, linked.cutover_on, linked.warning], ["Checking", null, null]);
  linkAccount(db, { feedAccount: CARD, account: "Zebra Card" });
  linkAccount(db, { feedAccount: PLAN, account: "Sharebox plan" });
  assert.throws(() => linkAccount(db, { feedAccount: "acct-", account: "Checking" }), /matches 3 feed accounts/);
  assert.throws(() => linkAccount(db, { feedAccount: "nope", account: "Checking" }), /No feed account "nope"/);
  assert.match(linkAccount(db, { feedAccount: CARD, account: "Zebra Card" }).warning ?? "", /^$/);

  const second = apply(db, sampleBatch());
  assert.deepEqual(second.transactions, { inserted: 3, duplicate: 0, before_cutover: 0, already_in_csv: 0, unlinked: 0, not_a_cash_account: 0, rekeyed: 0, changed: 0, not_seen: 0 });
  assert.deepEqual(second.balances, { written: 2, unchanged: 0, kept_manual: 0, kept_newer: 0, unlinked: 0 });
  assert.deepEqual([second.holdings.written, second.holdings.closed, second.unknown_accounts.length], [2, 0, 0]);
  assert.deepEqual(txns(db).map((t) => [t.account, t.posted_on, t.amount_cents, t.description, t.category, t.source, t.source_txn_id]), [
    ["Checking", "2026-12-01", -5412, "PIXELBOX MARKET #12", "Groceries", "testfeed", "t-001"],
    ["Zebra Card", "2026-12-03", -1999, "STREAMCO", "Entertainment", "testfeed", "t-003"],
    ["Checking", "2026-12-05", 250000, "PAYROLL NORTHWIND", "Paycheck", "testfeed", "t-002"],
  ]);
  // A card's balance is what is owed, as a positive amount, on the day the feed gave it.
  assert.deepEqual(db.prepare("SELECT a.name, b.as_of, b.balance_cents, b.source FROM balance_snapshots b JOIN accounts a ON a.id = b.account_id ORDER BY a.name").all().map((r: any) => [r.name, r.as_of, r.balance_cents, r.source]),
    [["Checking", "2026-12-09", 412055, "testfeed"], ["Zebra Card", "2026-12-09", 61234, "testfeed"]]);
  // A holding with no ticker gets a name that stays put; the feed's word for its kind is used when Hearth has none.
  assert.deepEqual(db.prepare("SELECT symbol, value_cents, asset_class, as_of FROM holdings ORDER BY symbol").all().map((r: any) => [r.symbol, r.value_cents, r.asset_class, r.as_of]),
    [["CASH", 31012, "cash", "2026-12-09"], ["NWND", 497062, "stock", "2026-12-09"]]);

  // The same batch again changes nothing.
  const before = [count(db, "transactions"), count(db, "balance_snapshots"), count(db, "holdings"), count(db, "sync_reviews")];
  const third = apply(db, sampleBatch());
  assert.deepEqual([third.transactions.inserted, third.transactions.duplicate, third.balances.unchanged, third.balances.written], [0, 3, 2, 0]);
  assert.deepEqual([count(db, "transactions"), count(db, "balance_snapshots"), count(db, "holdings"), count(db, "sync_reviews")], before);
  db.close();
});

test("a dry run reports what a real run would do and writes nothing at all", () => {
  const db = household();
  linkAll(db);
  const before = fingerprint(db);
  const dry = apply(db, sampleBatch(), true);
  assert.equal(fingerprint(db), before);
  assert.deepEqual([dry.transactions.inserted, dry.balances.written, dry.holdings.written], [3, 2, 2]);
  const real = apply(db, sampleBatch());
  assert.deepEqual(real, dry);
  assert.notEqual(fingerprint(db), before);

  // A batch that is refused in a dry run leaves no trace either; in a real run it is logged as refused.
  const bad = join(dir, "bad.json");
  writeFileSync(bad, sampleBatch((b) => { b.transactions[0].pending = true; }));
  const mark = fingerprint(db);
  assert.equal(syncFile(db, bad, true).ok, false);
  assert.equal(fingerprint(db), mark);
  assert.equal(syncFile(db, bad).ok, false);
  assert.deepEqual([count(db, "sync_runs", "status = 'failed'"), count(db, "transactions")], [1, 3]);
  db.close();
});

test("a linked account takes files before its cutover and the feed after it, so nothing is counted twice", () => {
  const db = household();
  // What a bank's own export looks like: other wording for the same purchases the feed reports.
  const csv = ["Date,Description,Amount,Category", "11/24/2026,POS CORNER MKT 0012 CA,-31.10,Groceries", "11/28/2026,ACH NORTHWIND PAYROLL,2500.00,Paycheck", "12/02/2026,POS PIXELBOX COFFEE,-4.75,Coffee Shops"].join("\n");
  assert.equal(importCsvText(db, "Checking", csv).inserted, 3);
  const read = readBatch(sampleBatch());
  assert.ok(read.ok);
  // Worked out when the link is made: the day after the last row that came from a file.
  assert.equal(linkAccount(db, { feedAccount: CHECKING, account: "Checking", batch: read.batch }).cutover_on, "2026-12-03");

  const batch = () => later((b) => {
    b.accounts = [b.accounts[0]]; b.balances = []; b.holdings = []; b.coverage = [{ source_account_id: CHECKING, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete: true }];
    b.transactions = [
      row("f-1", "2026-11-24", "-31.10", "PIXELBOX MARKET #12"), row("f-2", "2026-11-28", "2500.00", "NORTHWIND PAYROLL"), row("f-3", "2026-12-02", "-4.75", "PIXELBOX COFFEE"),
      row("f-4", "2026-12-03", "-12.00", "BOOKSHOP"), row("f-5", "2026-12-08", "-60.00", "PIXELBOX FUEL"),
    ];
  });
  const first = apply(db, batch());
  assert.deepEqual([first.transactions.before_cutover, first.transactions.inserted, first.transactions.not_seen], [3, 2, 0]);
  assert.deepEqual(txns(db).map((t) => [t.posted_on, t.source]), [["2026-11-24", "csv"], ["2026-11-28", "csv"], ["2026-12-02", "csv"], ["2026-12-03", "testfeed"], ["2026-12-08", "testfeed"]]);

  // A later export from the bank overlaps what the feed has since supplied: those rows are left out and counted.
  const newer = `${csv}\n12/03/2026,POS BOOKSHOP 44,-12.00,Shopping\n12/08/2026,POS PIXELBOX FUEL,-60.00,Gas & Fuel`;
  const again = importCsvText(db, "Checking", newer);
  assert.deepEqual([again.inserted, again.duplicates, again.afterCutover, again.cutoverOn], [0, 3, 2, "2026-12-03"]);
  assert.equal(count(db, "transactions"), 5);

  // Moving the cutover back by hand, into what a file already covered, still does not double anything:
  // a feed row is left out when a file row for the same account, day and amount is already here.
  linkAccount(db, { feedAccount: CHECKING, account: "Checking", cutover: "2026-11-26" });
  const moved = apply(db, batch());
  assert.deepEqual([moved.transactions.before_cutover, moved.transactions.already_in_csv, moved.transactions.inserted, moved.transactions.duplicate], [1, 2, 0, 2]);
  const repeat = apply(db, batch());
  assert.deepEqual([repeat.transactions.already_in_csv, repeat.transactions.inserted, count(db, "transactions")], [2, 0, 5]);

  // Two real purchases of the same amount on a day the file only had one of: one more is owed, and only one is added, however often it runs.
  const twin = () => later((b) => {
    b.accounts = [b.accounts[0]]; b.balances = []; b.holdings = []; b.coverage = [];
    b.transactions = [row("f-3", "2026-12-02", "-4.75", "PIXELBOX COFFEE"), row("f-3b", "2026-12-02", "-4.75", "PIXELBOX COFFEE")];
  });
  assert.deepEqual([apply(db, twin()).transactions.inserted, apply(db, twin()).transactions.inserted, count(db, "transactions")], [1, 0, 6]);
  db.close();
});

test("a row the feed drops or tells differently is put up for review, and never changed or removed", () => {
  const db = household();
  linkAll(db);
  const base = (rows: object[]) => later((b) => {
    b.accounts = [b.accounts[0]]; b.balances = []; b.holdings = []; b.transactions = rows;
    b.coverage = [{ source_account_id: CHECKING, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete: true }];
  });
  const original = [row("r-a", "2026-12-01", "-20.00", "PIXELBOX HARDWARE"), row("r-b", "2026-12-02", "-8.00", "BAKERY"), row("r-c", "2026-12-04", "-15.00", "CINEMA")];
  const firstText = base(original);
  assert.equal(apply(db, firstText).transactions.inserted, 3);
  const before = JSON.stringify(txns(db));

  // The feed now gives r-a a tip, and no longer lists r-b.
  const revised = [row("r-a", "2026-12-01", "-23.50", "PIXELBOX HARDWARE"), original[2]!];
  const second = apply(db, base(revised));
  assert.deepEqual([second.transactions.changed, second.transactions.not_seen, second.transactions.inserted, second.transactions.duplicate], [1, 1, 0, 1]);
  assert.equal(JSON.stringify(txns(db)), before);
  const reviews = openReviews(db);
  assert.deepEqual(reviews.map((r) => [r.kind, r.description, r.amount_cents, r.feed?.amount_cents ?? null]), [["not_seen", "BAKERY", -800, null], ["changed", "PIXELBOX HARDWARE", -2000, -2350]]);
  assert.equal(syncStatus(db).open_reviews, 2);

  // Settling one keeps the row, and the same disagreement is not raised again night after night.
  assert.equal(dismissReview(db, reviews[0]!.id), true);
  const third = apply(db, base(revised));
  assert.deepEqual([third.transactions.changed, third.transactions.not_seen, openReviews(db).length], [1, 0, 1]);

  // An older batch applied late fills gaps but raises nothing and settles nothing.
  const stale = apply(db, firstText);
  assert.deepEqual([stale.stale, stale.transactions.changed, stale.transactions.not_seen, openReviews(db).length], [true, 0, 0, 1]);

  // When the feed agrees with Hearth again, the question answers itself.
  const fourth = apply(db, base(original));
  assert.deepEqual([fourth.transactions.duplicate, fourth.transactions.changed, openReviews(db).length], [3, 0, 0]);
  assert.equal(JSON.stringify(txns(db)), before);

  // Coverage that does not claim to be complete says nothing about what is missing.
  const partial = apply(db, later((b) => { b.accounts = [b.accounts[0]]; b.balances = []; b.holdings = []; b.transactions = [original[0]]; b.coverage = [{ source_account_id: CHECKING, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete: false }]; }));
  assert.deepEqual([partial.transactions.not_seen, openReviews(db).length], [0, 0]);
  db.close();
});

test("when the feed re-issues its ids, the rows already here are recognised instead of being added again", () => {
  const db = household();
  linkAll(db);
  const rows = (prefix: string) => [row(`${prefix}1`, "2026-12-01", "-20.00", "PIXELBOX HARDWARE"), row(`${prefix}2`, "2026-12-02", "-4.75", "PIXELBOX COFFEE"), row(`${prefix}3`, "2026-12-02", "-4.75", "PIXELBOX COFFEE")];
  const batch = (prefix: string, complete: boolean) => later((b) => {
    b.accounts = [b.accounts[0]]; b.balances = []; b.holdings = []; b.transactions = rows(prefix);
    b.coverage = [{ source_account_id: CHECKING, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete }];
  });
  assert.equal(apply(db, batch("old-", true)).transactions.inserted, 3);
  // A correction made in the app in the meantime must survive.
  db.prepare("UPDATE transactions SET category = 'Tools' WHERE description = 'PIXELBOX HARDWARE'").run();

  const relinked = apply(db, batch("new-", true));
  assert.deepEqual([relinked.transactions.rekeyed, relinked.transactions.inserted, relinked.transactions.not_seen, count(db, "transactions")], [3, 0, 0, 3]);
  assert.deepEqual(txns(db).map((t) => [t.source_txn_id, t.category]), [["new-1", "Tools"], ["new-2", null], ["new-3", null]]);
  assert.deepEqual([apply(db, batch("new-", true)).transactions.duplicate, count(db, "transactions"), count(db, "sync_reviews")], [3, 3, 0]);

  // The usual way it happens: the bank connection is made again, the account comes back under a new id and is
  // linked again by hand, and the next batch is only a partial one. Rows from before that link are still recognised.
  db.prepare("UPDATE transactions SET imported_at = datetime('now', '-2 days')").run();
  db.prepare("UPDATE account_links SET linked_at = datetime('now', '-3 days')").run();
  const moved = "acct-checking-0002";
  const relinkedBatch = later((b) => {
    b.accounts = [{ ...b.accounts[0], source_account_id: moved }]; b.balances = []; b.holdings = [];
    b.transactions = [...rows("third-"), row("third-4", "2026-12-06", "-7.00", "NEWSAGENT")].map((t) => ({ ...t, source_account_id: moved }));
    b.coverage = [{ source_account_id: moved, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete: false }];
  });
  const read = readBatch(relinkedBatch);
  assert.ok(read.ok);
  const link = linkAccount(db, { feedAccount: moved, account: "Checking", batch: read.batch });
  assert.deepEqual([link.replaced, link.cutover_on], [CHECKING, null]);
  const after = apply(db, relinkedBatch);
  assert.deepEqual([after.transactions.rekeyed, after.transactions.inserted, count(db, "transactions"), count(db, "sync_reviews")], [3, 1, 4, 0]);
  assert.equal(txns(db).find((t) => t.description === "PIXELBOX HARDWARE").category, "Tools");
  db.close();
});

test("feed categories are put in Hearth's words; a choice made in the app wins; unknown ones are reported and can be mapped later", () => {
  const db = household();
  linkAll(db);
  setMerchantCategory(db, merchantKey("PIXELBOX MARKET #12"), "Household");
  const counts = apply(db, later((b) => {
    b.accounts = [b.accounts[0]]; b.balances = []; b.holdings = []; b.coverage = [];
    b.transactions = [
      row("c-1", "2026-12-01", "-54.12", "PIXELBOX MARKET #12", { category: "FOOD_AND_DRINK", category_detail: "FOOD_AND_DRINK_GROCERIES" }),
      row("c-2", "2026-12-02", "400.00", "TRANSFER FROM SAVINGS", { category: "TRANSFER_IN", category_detail: "TRANSFER_IN_ACCOUNT_TRANSFER" }),
      row("c-3", "2026-12-03", "-250.00", "PIXELCARD EPAY", { category: "LOAN_PAYMENTS", category_detail: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }),
      row("c-4", "2026-12-04", "-1800.00", "PIXELBOX LOAN SERVICING", { category: "LOAN_PAYMENTS", category_detail: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" }),
      row("c-5", "2026-12-05", "-30.00", "PIXELBOX PETS", { category: "PETS", category_detail: "PETS_SUPPLIES" }),
      row("c-6", "2026-12-06", "-9.00", "PIXELBOX PETS", { category: "PETS", category_detail: "PETS_SUPPLIES" }),
      row("c-7", "2026-12-07", "-11.00", "EXAMPLE MYSTERY", { category: null }),
      row("c-8", "2026-12-08", "-5.00", "ODDMENTS", { category: "OTHER" }),
    ];
  }));
  assert.deepEqual(txns(db).map((t) => [t.source_txn_id, t.category]), [
    ["c-1", "Household"], ["c-2", "Transfer"], ["c-3", "Credit Card Payment"], ["c-4", "Mortgage"], ["c-5", null], ["c-6", null], ["c-7", null], ["c-8", null],
  ]);
  // Only a category the map has never heard of is reported: no category at all, and one mapped to nothing on purpose, are not.
  assert.deepEqual(counts.unmapped_categories, [{ category: "PETS_SUPPLIES", rows: 2 }]);

  // Giving it a meaning afterwards re-files the rows that had none, and leaves the merchant with a chosen category alone.
  assert.equal(setCategoryMapping(db, "pets", "Pets"), "PETS");
  setCategoryMapping(db, "FOOD_AND_DRINK_GROCERIES", "Food shop");
  const preview = remapCategories(db, true);
  assert.deepEqual(preview.changes, [{ from: null, to: "Pets", rows: 2 }]);
  assert.equal(txns(db).filter((t) => t.category === "Pets").length, 0);
  assert.deepEqual(remapCategories(db).changes, [{ from: null, to: "Pets", rows: 2 }]);
  assert.deepEqual(txns(db).map((t) => t.category), ["Household", "Transfer", "Credit Card Payment", "Mortgage", "Pets", "Pets", null, null]);
  assert.deepEqual(remapCategories(db).changes, []);
  db.close();
});

test("feed category meanings load from a file, fill only the gaps, and are read ahead of the built-in ones", () => {
  const path = join(dir, "category-map.db");
  const file = join(dir, "category-map.json");
  const fin = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", "category-map", ...args], { env: { ...process.env, FIN_DB: path }, encoding: "utf8" });
  const db = openDb(path);
  const rows = () => db.prepare("SELECT feed_category, category FROM feed_category_map ORDER BY 1").all().map((r: any) => [r.feed_category, r.category]);
  setCategoryMapping(db, "PETS", "Example Pets");

  writeFileSync(file, JSON.stringify({ pets: "Something Else", "travel-flights": "Pixelbox Trips", FOOD_AND_DRINK: " Example Food ", OTHER_THING: null }));
  const run = fin("import", file);
  assert.deepEqual([run.status, run.stderr], [0, ""]);
  assert.match(run.stdout, /^3 mappings added, 1 already set here and kept\./);
  assert.doesNotMatch(run.stdout, /Pixelbox|Example|PETS|TRAVEL/i); // counts, and nothing of what was in it
  const loaded = [["FOOD_AND_DRINK", "Example Food"], ["OTHER_THING", null], ["PETS", "Example Pets"], ["TRAVEL_FLIGHTS", "Pixelbox Trips"]];
  assert.deepEqual(rows(), loaded);
  const map = categoryMap(db);
  assert.deepEqual([map.get("FOOD_AND_DRINK"), map.get("PETS"), map.get("OTHER_THING"), map.get("TRAVEL")], ["Example Food", "Example Pets", null, "Travel"]);
  assert.match(fin("import", file).stdout, /^0 mappings added, 4 already set here and kept\./);

  // Wrong anywhere, and none of it is taken; the refusal does not repeat what it read.
  for (const bad of ["{ SECRETSHOP", "[]", "null", "{}", '{"NEW_ONE":"Fine","SECRETSHOP":7}', '{"NEW_ONE":"Fine","SECRETSHOP":""}', '{"NEW_ONE":"Fine"," ":"SECRETSHOP"}', '{"NEW_ONE":"Fine","new-one":"SECRETSHOP"}']) {
    writeFileSync(file, bad);
    const refused = fin("import", file);
    assert.equal(refused.status, 1, bad);
    assert.match(refused.stderr, /Nothing was changed/);
    assert.doesNotMatch(refused.stderr + refused.stdout, /SECRETSHOP/i);
  }
  assert.deepEqual(rows(), loaded);
  assert.equal(fin("import").status, 1);
  assert.equal(fin("export", file).status, 1);
  db.close();
});

test("a balance entered by hand is kept; a pay-stub estimate gives way; an older batch does not overwrite a newer one", () => {
  const db = household();
  linkAll(db);
  setBalance(db, { account: "Checking", balanceCents: 400000, asOf: "2026-12-09" });
  setBalance(db, { account: "Zebra Card", balanceCents: 50000, asOf: "2026-12-09", source: "paystub" });
  const balances = () => db.prepare("SELECT a.name, b.balance_cents, b.source FROM balance_snapshots b JOIN accounts a ON a.id = b.account_id ORDER BY a.name").all().map((r: any) => [r.name, r.balance_cents, r.source]);
  const old = sampleBatch((b) => { b.transactions = []; b.holdings = []; b.coverage = []; });
  const first = apply(db, later((b) => { b.transactions = []; b.holdings = []; b.coverage = []; }));
  assert.deepEqual([first.balances.kept_manual, first.balances.written], [1, 1]);
  assert.deepEqual(balances(), [["Checking", 400000, "manual"], ["Zebra Card", 61234, "testfeed"]]);

  const corrected = apply(db, later((b) => { b.transactions = []; b.holdings = []; b.coverage = []; b.balances[1].current = "640.00"; }));
  assert.equal(corrected.balances.written, 1);
  // The first batch of all, arriving late, would put the old figure back; it is not allowed to.
  const late = apply(db, old);
  assert.deepEqual([late.stale, late.balances.kept_newer, late.balances.kept_manual], [true, 1, 1]);
  assert.deepEqual(balances(), [["Checking", 400000, "manual"], ["Zebra Card", 64000, "testfeed"]]);
  db.close();
});

test("holdings keep the kind Hearth was told, close what a complete snapshot no longer has, and ignore an empty one", () => {
  const db = household();
  linkAll(db);
  // Told once, by a person: this ticker is the employer's stock. And a fund the feed will stop listing.
  setHolding(db, { account: "Sharebox plan", symbol: "NWND", valueCents: 400000, asOf: "2026-11-30", quantity: 100, assetClass: "employer_stock" });
  setHolding(db, { account: "Sharebox plan", symbol: "OLDFUND", valueCents: 90000, asOf: "2026-11-30", assetClass: "fund" });
  const held = () => db.prepare(
    "SELECT symbol, value_cents, asset_class, as_of FROM holdings h WHERE as_of = (SELECT MAX(as_of) FROM holdings WHERE account_id = h.account_id AND symbol = h.symbol) ORDER BY symbol",
  ).all().map((r: any) => [r.symbol, r.value_cents, r.asset_class, r.as_of]);

  const first = apply(db, later((b) => { b.transactions = []; b.balances = []; }));
  assert.deepEqual([first.holdings.written, first.holdings.closed, first.unclassified_symbols], [2, 1, []]);
  assert.deepEqual(held(), [["CASH", 31012, "cash", "2026-12-09"], ["NWND", 497062, "employer_stock", "2026-12-09"], ["OLDFUND", 0, "fund", "2026-12-09"]]);
  // History is added to, not rewritten: the earlier snapshot is still there.
  assert.equal(count(db, "holdings", "as_of = '2026-11-30'"), 2);

  // A snapshot that says it is complete and holds nothing is taken for a feed that failed.
  const empty = apply(db, later((b) => { b.transactions = []; b.balances = []; b.holdings = []; }));
  assert.deepEqual([empty.holdings.empty_snapshots, empty.holdings.closed], [1, 0]);
  assert.deepEqual(held().map((h) => h[1]), [31012, 497062, 0]);

  // Without a claim to be complete, a snapshot only says what it lists.
  const partial = apply(db, later((b) => { b.transactions = []; b.balances = []; b.coverage = []; b.holdings = [{ ...b.holdings[1], as_of: "2026-12-10", value: "320.00" }]; }));
  assert.deepEqual([partial.holdings.written, partial.holdings.closed], [1, 0]);
  assert.deepEqual(held(), [["CASH", 32000, "cash", "2026-12-10"], ["NWND", 497062, "employer_stock", "2026-12-09"], ["OLDFUND", 0, "fund", "2026-12-09"]]);

  // Cash under the feed's own name for it is still cash, and a plan's fund code is kept as it comes.
  const coded = apply(db, later((b) => { b.transactions = []; b.balances = []; b.coverage = []; b.holdings = [
    { ...b.holdings[1], symbol: "CUR:USD", as_of: "2026-12-11", value: "330.00" },
    { ...b.holdings[0], source_security_id: "sec-7", symbol: "PLANFUND.ABC.2050.X", security_name: "Plan Fund 2050", security_type: "mutual fund", as_of: "2026-12-11" },
  ]; }));
  assert.equal(coded.holdings.written, 2);
  assert.deepEqual(held().filter((h) => h[3] === "2026-12-11").map((h) => [h[0], h[2]]), [["CASH", "cash"], ["PLANFUND.ABC.2050.X", "fund"]]);

  // A fund with no ticker and no known kind is named after itself and reported, so its kind can be set.
  const fund = apply(db, later((b) => { b.transactions = []; b.balances = []; b.coverage = []; b.holdings = [{ ...b.holdings[1], source_security_id: "sec-9", security_name: "Example Fund 2055 Trust", security_type: "collective trust", as_of: "2026-12-10" }]; }));
  assert.deepEqual(fund.unclassified_symbols, ["EXAMPLE FUND 2055 TRUST"]);
  db.close();
});

test("investment accounts take balances and holdings from the feed, but not transactions", () => {
  const db = household();
  linkAll(db);
  const counts = apply(db, later((b) => { b.balances = []; b.holdings = []; b.coverage = []; b.transactions = [{ ...row("i-1", "2026-12-01", "-500.00", "BUY NWND"), source_account_id: PLAN }]; }));
  assert.deepEqual([counts.transactions.not_a_cash_account, counts.transactions.inserted, count(db, "transactions")], [1, 0, 0]);
  db.close();
});

test("the inbox is worked through oldest first; each file ends up in processed or failed, owner-only", () => {
  const db = household();
  linkAll(db);
  const inbox = join(dir, "inbox-test");
  mkdirSync(inbox);
  process.env.FIN_INBOX = inbox;
  try {
    const good = later();
    const id = JSON.parse(good).batch_id as string;
    writeFileSync(join(inbox, `20261210T110000Z_${id}.json`), good);
    writeFileSync(join(inbox, "20261210T120000Z_bad.json"), sampleBatch((b) => { b.version = 7; }));
    writeFileSync(join(inbox, "20261210T130000Z_half-written.json.tmp"), "{");

    // A dry run looks, and leaves every file where it was.
    const dry = syncInbox(db, true);
    assert.deepEqual(dry.map((r) => [r.ok, r.dry_run]), [[true, true], [false, true]]);
    assert.deepEqual(readdirSync(inbox).sort(), ["20261210T110000Z_" + id + ".json", "20261210T120000Z_bad.json", "20261210T130000Z_half-written.json.tmp"]);
    assert.equal(count(db, "sync_runs"), 0);

    const results = syncInbox(db);
    assert.deepEqual(results.map((r) => r.ok), [true, false]);
    assert.equal(results[0]!.counts!.transactions.inserted, 3);
    assert.match(results[1]!.errors!.join(" "), /version 7 is not supported/);
    assert.deepEqual(readdirSync(inbox).sort(), [".sync.lock.db", "20261210T130000Z_half-written.json.tmp", "failed", "processed"]);
    assert.deepEqual(readdirSync(join(inbox, "processed")), [`20261210T110000Z_${id}.json`]);
    assert.deepEqual(readdirSync(join(inbox, "failed")).sort(), ["20261210T120000Z_bad.json", "20261210T120000Z_bad.json.error.txt"]);
    assert.match(readFileSync(join(inbox, "failed", "20261210T120000Z_bad.json.error.txt"), "utf8"), /version 7 is not supported/);
    assert.equal(statSync(join(inbox, "processed", `20261210T110000Z_${id}.json`)).mode & 0o777, 0o600);
    assert.equal(statSync(join(inbox, "processed")).mode & 0o777, 0o700);
    assert.deepEqual([count(db, "sync_runs", "status = 'applied'"), count(db, "sync_runs", "status = 'failed'")], [1, 1]);
    const status = syncStatus(db);
    assert.deepEqual([status.sources.map((s) => [s.source, s.batches]), status.linked, status.failed_since_last_sync.length], [[["testfeed", 1]], 3, 1]);

    // The same batch delivered a second time is recognised and put away without being run again.
    writeFileSync(join(inbox, `20261210T140000Z_${id}.json`), good);
    const repeat = syncInbox(db);
    assert.deepEqual([repeat.map((r) => r.already_applied), count(db, "sync_runs", "status = 'applied'"), count(db, "transactions")], [[true], 1, 3]);
    assert.equal(existsSync(join(inbox, "processed", `20261210T140000Z_${id}.json`)), true);
  } finally {
    delete process.env.FIN_INBOX;
    db.close();
  }
});

test("fin link and fin sync work from the command line, and the dry run says so", () => {
  const path = join(dir, "cli.db");
  const fin = (...args: string[]) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: path, FIN_INBOX: join(dir, "cli-inbox") }, encoding: "utf8" });
  fin("account", "add", "Checking", "--type", "checking");
  const file = join(dir, "cli-batch.json");
  writeFileSync(file, later());

  assert.match(fin("link", "--file", file), /acct-checking-0001[\s\S]*Example Checking/);
  assert.match(fin("link", "acct-checking", "Checking", "--file", file), /Linked "Example Checking" \(testfeed\) to "Checking"\.\n.*no transactions from files/);
  const dry = fin("sync", "--file", file, "--dry-run");
  assert.match(dry, /Transactions: 2 would be added, 0 already here, 0 before the cutover, 1 for unlinked accounts/);
  assert.match(dry, /Feed accounts not linked to anything here[\s\S]*acct-card-0001\s+Acme CU · Rewards Pixelcard\s+\[liability\]\s+1 transactions, 1 balances, 0 holdings/);
  assert.match(dry, /Dry run: nothing written, no files moved\./);
  assert.match(fin("sync", "status"), /No batch has been applied yet\./);

  assert.match(fin("sync", "--file", file), /Transactions: 2 added, 0 already here/);
  assert.match(fin("sync", "--file", file), /Transactions: 0 added, 2 already here/);
  assert.match(fin("sync", "status"), /testfeed: last applied .* UTC[\s\S]*1 feed account linked, 2 not linked\.[\s\S]*Nothing to review\./);
  assert.match(fin("sync"), /Nothing waiting in /);
  // Nothing the commands print gives an amount away.
  assert.doesNotMatch(dry, /\$|54\.12|2500/);
});

test("what sync prints by default gives no amount or description away, and what a refused file said is cut short", () => {
  const path = join(dir, "quiet.db");
  const inbox = join(dir, "quiet-inbox");
  const fin = (...args: string[]) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: path, FIN_INBOX: inbox }, encoding: "utf8" });
  const quiet = (text: string, where: string) => {
    // No money (a $ sign, or any figure with cents) and none of the words the batches' descriptions are made of.
    assert.doesNotMatch(text, /\$|\d\.\d{2}\b|HARDWARE|BAKERY|CINEMA|MARKET|PAYROLL/i, where);
    return text;
  };
  fin("account", "add", "Checking", "--type", "checking");
  const base = (rows: object[]) => later((b) => {
    b.accounts = [b.accounts[0]]; b.holdings = []; b.transactions = rows; b.balances = [b.balances[0]];
    b.coverage = [{ source_account_id: CHECKING, kind: "transactions", date_from: "2026-11-10", date_to: "2026-12-09", complete: true }];
  });
  const file = (name: string, text: string) => { const f = join(dir, name); writeFileSync(f, text); return f; };
  const first = file("quiet-1.json", base([row("q-a", "2026-12-01", "-20.00", "PIXELBOX HARDWARE"), row("q-b", "2026-12-02", "-8.00", "BAKERY"), row("q-c", "2026-12-04", "-15.00", "CINEMA")]));
  const second = file("quiet-2.json", base([row("q-a", "2026-12-01", "-23.50", "PIXELBOX HARDWARE"), row("q-c", "2026-12-04", "-15.00", "CINEMA")]));

  quiet(fin("link", "--file", first), "link list");
  quiet(fin("link", "acct-checking", "Checking", "--file", first), "link");
  quiet(fin("sync", "--file", first, "--dry-run"), "dry run");
  quiet(fin("sync", "--file", first), "sync");
  assert.match(quiet(fin("sync", "--file", second), "sync with reviews"), /For review, nothing changed: 1 the feed now reports differently, 1 it no longer lists/);
  const status = quiet(fin("sync", "status"), "status");
  assert.match(status, /2 transactions to review[\s\S]*#\d+  no longer in the feed: dated 2026-12-02, in "Checking"[\s\S]*#\d+  the feed now reports it differently: dated 2026-12-01, in "Checking"/);
  // The figures a person needs to decide are there when asked for, and only then.
  assert.match(fin("sync", "status", "--details"), /feed now says 2026-12-01  -\$23\.50  PIXELBOX HARDWARE; here it is 2026-12-01  -\$20\.00  PIXELBOX HARDWARE/);
  quiet(fin("sync", "map", "PETS", "Pets"), "map");
  quiet(fin("sync", "remap", "--dry-run"), "remap");
  quiet(fin("sync", "reapply", "--dry-run"), "reapply");

  // A file that is not a batch has its say cut to a few words, in the output, the log of runs, and the note left beside it.
  const long = "x".repeat(5000);
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "20261210T150000Z_odd.json"), JSON.stringify({ format: long, version: 1 }));
  writeFileSync(join(inbox, "20261210T150001Z_odd.json"), JSON.stringify({ format: BATCH_FORMAT, version: long }));
  writeFileSync(join(inbox, "20261210T150002Z_odd.json"), sampleBatch((b) => { b[long] = 1; b.accounts[0][`secret-${long}`] = "4821"; }));
  let out = "";
  try { fin("sync"); } catch (err) { out = (err as { stdout: string }).stdout; }
  assert.match(out, /refused/);
  assert.ok(out.length < 1500 && !out.includes("x".repeat(60)), "the refusals stay short");
  for (const name of readdirSync(join(inbox, "failed")).filter((f) => f.endsWith(".error.txt"))) assert.ok(readFileSync(join(inbox, "failed", name), "utf8").length < 400, name);
  for (const r of readBatch(JSON.stringify({ format: long, version: 1 })).ok ? [] : [1]) assert.equal(r, 1);
  const db = openDb(path);
  assert.ok((db.prepare("SELECT MAX(LENGTH(errors)) AS n FROM sync_runs WHERE status = 'failed'").get() as { n: number }).n < 400);
  db.close();
});

test("old batch files are listed for pruning, and only deleted when that is asked for outright", async () => {
  const { utimesSync, symlinkSync } = await import("node:fs");
  const { pruneInbox } = await import("../src/sync.ts");
  const inbox = join(dir, "prune-inbox");
  mkdirSync(join(inbox, "processed"), { recursive: true });
  mkdirSync(join(inbox, "failed"));
  const days = (n: number) => new Date(Date.now() - n * 86_400_000);
  const put = (rel: string, age: number) => { writeFileSync(join(inbox, rel), "{}"); utimesSync(join(inbox, rel), days(age), days(age)); };
  put("processed/old.json", 40); put("processed/recent.json", 3); put("failed/old-bad.json", 45); put("failed/old-bad.json.error.txt", 45);
  put("processed/notes.txt", 90); put("waiting.json", 90);
  writeFileSync(join(dir, "elsewhere.json"), "keep me");
  utimesSync(join(dir, "elsewhere.json"), days(90), days(90));
  symlinkSync(join(dir, "elsewhere.json"), join(inbox, "processed", "link.json"));
  process.env.FIN_INBOX = inbox;
  try {
    const listed = pruneInbox(30);
    assert.deepEqual(listed.map((f) => f.file), ["processed/old.json", "failed/old-bad.json", "failed/old-bad.json.error.txt"]);
    assert.equal(readdirSync(join(inbox, "processed")).length, 4);
    assert.throws(() => pruneInbox(-1), /whole number of days/);
    assert.throws(() => pruneInbox(1.5), /whole number of days/);

    assert.equal(pruneInbox(30, true).length, 3);
    // What is left: the recent batch, a file sync did not put there, a link (and what it points to), and anything still waiting.
    assert.deepEqual(readdirSync(join(inbox, "processed")).sort(), ["link.json", "notes.txt", "recent.json"]);
    assert.deepEqual([readdirSync(join(inbox, "failed")), existsSync(join(inbox, "waiting.json")), readFileSync(join(dir, "elsewhere.json"), "utf8")], [[], true, "keep me"]);

    const fin = (...args: string[]) => execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: join(dir, "prune.db") }, encoding: "utf8" });
    assert.match(fin("sync", "prune", "--older-than", "2"), /processed\/recent\.json  \(3 days old\)\n1 file would be deleted\. Nothing was: add --apply/);
    assert.equal(existsSync(join(inbox, "processed", "recent.json")), true);
    assert.match(fin("sync", "prune", "--older-than", "2", "--apply"), /Deleted 1 file\./);
    assert.equal(existsSync(join(inbox, "processed", "recent.json")), false);
    assert.match(fin("sync", "prune", "--older-than", "2"), /No batch files older than 2 days/);
  } finally {
    delete process.env.FIN_INBOX;
  }
});

// ---------------------------------------------------------------------------------------
// Starting a new database from the feed

import { chmodSync } from "node:fs";
import { freshDatabase } from "../src/fresh.ts";
import { hearthType } from "../src/sync.ts";

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const mode = (file: string) => statSync(file).mode & 0o777;

test("a feed's word for an account becomes one of Hearth's kinds, and a word it does not know is a marked guess", () => {
  const kind = (cls: string, type: string | null, subtype: string | null) => { const t = hearthType({ class: cls as any, type, subtype }); return `${t.type}${t.guessed ? "?" : ""}`; };
  assert.deepEqual(
    [
      kind("cash", "depository", "checking"), kind("cash", "depository", "savings"), kind("cash", "depository", "money market"), kind("cash", "depository", "hsa"),
      kind("liability", "credit", "credit card"), kind("liability", "loan", "mortgage"), kind("liability", "loan", "student"), kind("liability", "credit", null),
      kind("investment", "investment", "401k"), kind("investment", "investment", "Roth"), kind("investment", "investment", "roth 401k"), kind("investment", "investment", "ira"),
      kind("investment", "investment", "stock plan"), kind("investment", "investment", "brokerage"), kind("investment", "investment", "hsa"),
    ],
    ["checking", "savings", "savings", "hsa", "credit_card", "mortgage", "loan", "credit_card", "401k", "roth_ira", "roth_401k", "ira", "brokerage", "brokerage", "hsa"],
  );
  // Not recognised, or at odds with whether the feed says it is owned or owed: the broad class decides, and it is flagged.
  assert.deepEqual(
    [kind("cash", "depository", "ebt"), kind("investment", "investment", "something new"), kind("liability", "other", null), kind("liability", "depository", "savings"), kind("cash", "credit", "credit card")],
    ["checking?", "brokerage?", "other_liability?", "other_liability?", "checking?"],
  );
});

test("an empty database is started from the feed: one linked account each, one owner, no cutover, no numbers", () => {
  const db = openDb(join(dir, `db-${++made}.db`));
  const file = join(dir, `boot-${++made}.json`);
  writeFileSync(file, sampleBatch((b) => {
    // A second account under a name already used, one with no name at all, and one whose kind is new to Hearth.
    b.accounts.push({ source_account_id: "acct-second", institution: "Acme Credit Union", name: "Example Checking 7731", official_name: null, class: "cash", type: "depository", subtype: "checking", currency: "USD" });
    b.accounts.push({ source_account_id: "acct-unnamed", institution: "Acme Credit Union", name: null, official_name: "00044120", class: "cash", type: "depository", subtype: "savings", currency: "USD" });
    b.accounts.push({ source_account_id: "acct-odd", institution: null, name: "Vault", official_name: null, class: "investment", type: "investment", subtype: "something new", currency: "USD" });
  }));
  const result = syncFile(db, file, false, { owner: "Sam" });
  assert.ok(result.ok, (result.errors ?? []).join("\n"));
  assert.deepEqual(result.created!.map((c) => [c.name, c.type, c.guessed, c.institution, c.symbols]), [
    ["Example Checking", "checking", false, "Acme CU", []],
    ["Rewards Pixelcard", "credit_card", false, "Acme CU", []],
    ["Sharebox Plan", "brokerage", false, "Example Brokerage", ["CASH", "NWND"]],
    ["Acme Credit Union Example Checking", "checking", false, "Acme Credit Union", []],
    ["Acme Credit Union Savings", "savings", false, "Acme Credit Union", []],
    ["Vault", "brokerage", true, null, []],
  ]);
  assert.deepEqual(db.prepare("SELECT name, relationship FROM people").all().map((p) => ({ ...p })), [{ name: "Sam", relationship: "self" }]);
  assert.deepEqual(db.prepare("SELECT DISTINCT owner FROM accounts").all().map((a) => ({ ...a })), [{ owner: "Sam" }]);
  assert.deepEqual([count(db, "accounts"), count(db, "account_links"), count(db, "account_links", "cutover_on IS NOT NULL")], [6, 6, 0]);
  // With no cutover and no earlier files, everything the batch holds for those accounts lands.
  const c = result.counts!;
  assert.deepEqual([c.transactions.inserted, c.transactions.before_cutover, c.transactions.unlinked, c.balances.written, c.holdings.written, c.unknown_accounts.length], [3, 0, 0, 2, 2, 0]);
  assert.deepEqual(txns(db).map((t) => [t.account, t.source]), [["Example Checking", "testfeed"], ["Rewards Pixelcard", "testfeed"], ["Example Checking", "testfeed"]]);
  // Nothing that could be part of an account number was kept, in any column of any table.
  const everything = JSON.stringify((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => db.prepare(`SELECT * FROM ${t.name}`).all()));
  for (const digits of ["4821", "9917", "7731", "00044120"]) assert.ok(!everything.includes(digits), digits);

  // Only an empty database is started this way. After that a feed account Hearth has not seen waits to be linked by hand.
  const next = join(dir, `boot-${++made}.json`);
  writeFileSync(next, later((b) => {
    b.accounts.push({ source_account_id: "acct-new", institution: "Acme CU", name: "Pixelbox Savings", official_name: null, class: "cash", type: "depository", subtype: "savings", currency: "USD" });
    b.balances.push({ source_account_id: "acct-new", as_of: "2026-12-09", current: "100.00", available: null, currency: "USD" });
  }));
  const second = syncFile(db, next, false, { owner: "Sam" });
  assert.ok(second.ok && second.created === undefined);
  assert.deepEqual([count(db, "accounts"), second.counts!.unknown_accounts.length, second.counts!.transactions.duplicate, second.counts!.transactions.inserted], [6, 1, 3, 0]);
  db.close();
});

test("whose accounts they are has to be clear: the one person there, or a name given", () => {
  const file = join(dir, `boot-${++made}.json`);
  writeFileSync(file, sampleBatch());
  const none = openDb(join(dir, `db-${++made}.db`));
  const refused = syncFile(none, file, false, {});
  assert.equal(refused.ok, false);
  assert.match(refused.errors!.join("\n"), /Say whose accounts these are with --owner <name>/);
  assert.deepEqual([count(none, "accounts"), count(none, "people"), count(none, "feed_accounts"), count(none, "transactions")], [0, 0, 0, 0]);
  none.close();

  const one = openDb(join(dir, `db-${++made}.db`));
  addPerson(one, { name: "Sam", birthYear: null, relationship: "self" });
  assert.deepEqual(syncFile(one, file, false, {}).created!.map((c) => c.name), ["Example Checking", "Rewards Pixelcard", "Sharebox Plan"]);
  assert.deepEqual([count(one, "people"), count(one, "accounts", "owner = 'Sam'")], [1, 3]);
  one.close();

  const two = openDb(join(dir, `db-${++made}.db`));
  addPerson(two, { name: "Sam", birthYear: null, relationship: "self" });
  addPerson(two, { name: "Robin", birthYear: null, relationship: "partner" });
  assert.match(syncFile(two, file, false, {}).errors!.join("\n"), /Say whose accounts/);
  assert.match(syncFile(two, file, false, { owner: "Kit" }).errors!.join("\n"), /"Kit" isn't in the household\. Choose Sam, Robin/);
  assert.equal(syncFile(two, file, false, { owner: "robin" }).created!.length, 3);
  assert.deepEqual([count(two, "people"), count(two, "accounts", "owner = 'Robin'")], [2, 3]);
  two.close();
});

test("a dry run of the start shows the accounts and counts for every waiting batch, and leaves the database and the inbox as they were", () => {
  const db = openDb(join(dir, `db-${++made}.db`));
  const inbox = join(dir, "boot-inbox");
  mkdirSync(inbox);
  process.env.FIN_INBOX = inbox;
  try {
    writeFileSync(join(inbox, "20261210T100000Z_first.json"), sampleBatch());
    writeFileSync(join(inbox, "20261210T110000Z_second.json"), later((b) => { b.transactions.push(row("t-004", "2026-12-08", "-7.25", "KIOSK")); }));
    const before = fingerprint(db);
    const dry = syncInbox(db, true, { owner: "Sam" });
    assert.equal(fingerprint(db), before);
    assert.deepEqual(readdirSync(inbox).sort(), ["20261210T100000Z_first.json", "20261210T110000Z_second.json"]);
    // The second batch is judged against what the first would have made: no second set of accounts, and only its new row.
    assert.deepEqual(dry.map((r) => [r.ok, r.dry_run, r.created?.length, r.counts!.transactions.inserted, r.counts!.transactions.duplicate, r.counts!.unknown_accounts.length]), [[true, true, 3, 3, 0, 0], [true, true, undefined, 1, 3, 0]]);

    const real = syncInbox(db, false, { owner: "Sam" });
    assert.deepEqual(real.map((r) => [r.created?.map((c) => c.name), r.counts]), dry.map((r) => [r.created?.map((c) => c.name), r.counts]));
    assert.deepEqual([count(db, "accounts"), count(db, "transactions"), count(db, "people"), readdirSync(join(inbox, "processed")).length], [3, 4, 1, 2]);
  } finally {
    delete process.env.FIN_INBOX;
    db.close();
  }
});

test("fin init --fresh never overwrites or deletes a database: it refuses, or renames the old one aside first", () => {
  const home = join(dir, "fresh-home");
  mkdirSync(home, { mode: 0o700 });
  const path = join(home, "finance.db");
  const inbox = join(home, "inbox");
  const run = (...args: string[]) => {
    try { return { code: 0, out: execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: path, FIN_INBOX: inbox }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; }
    catch (err) { const e = err as { status: number; stdout: string; stderr: string }; return { code: e.status, out: e.stdout + e.stderr }; }
  };
  const quiet = (text: string, where: string) => { assert.doesNotMatch(text, /\$|\d\.\d{2}\b|CORNER|MARKET|PAYROLL|STREAMCO|4821|9917/i, where); return text; };
  const backups = () => readdirSync(home).filter((f) => f.startsWith("finance.db.bak-"));

  // Nothing there yet: the dry run creates nothing, the real run creates an empty database with its one person.
  assert.match(run("init", "--fresh", "--owner", "Sam", "--dry-run").out, /would be created at .*finance\.db[\s\S]*Dry run: nothing written, nothing renamed/);
  assert.deepEqual(readdirSync(home), []);
  assert.match(run("init", "--fresh", "--owner", "Sam").out, /A new, empty database created at .*finance\.db\.\nHousehold: Sam, on their own\./);
  assert.equal(mode(path), 0o600);

  // The old tool's database, with something in it, is what must survive.
  let db = openDb(path);
  addAccount(db, { name: "Old checking", type: "checking", owner: "Sam" });
  setBalance(db, { account: "Old checking", balanceCents: 123456, asOf: "2026-12-01" });
  db.close();
  chmodSync(path, 0o644);
  const old = sha(path);

  const refused = run("init", "--fresh");
  assert.equal(refused.code, 1);
  assert.match(refused.out, /A database already exists at .*finance\.db\. Nothing was changed\..*fin init --fresh --force-new/);
  assert.match(run("init", "--fresh", "--force-new", "--dry-run").out, /would be renamed to .*finance\.db\.bak-\d{8}T\d{6}Z[\s\S]*Dry run: nothing written, nothing renamed/);
  assert.deepEqual([sha(path), backups().length], [old, 0]);
  // A database that already has accounts is not one to start from a feed.
  const no = run("sync", "--bootstrap", "--dry-run");
  assert.equal(no.code, 1);
  assert.match(no.out, /already has accounts, so --bootstrap will not make more\. Nothing was changed/);
  assert.equal(sha(path), old);

  assert.match(run("init", "--fresh", "--force-new", "--owner", "Sam").out, /renamed to .*finance\.db\.bak-\d{8}T\d{6}Z \(kept, readable only by you\)[\s\S]*restart it/);
  assert.equal(backups().length, 1);
  const backup = join(home, backups()[0]!);
  assert.deepEqual([sha(backup), mode(backup), mode(path)], [old, 0o600, 0o600]);
  db = openDb(path);
  assert.deepEqual([count(db, "accounts"), count(db, "balance_snapshots"), count(db, "people", "name = 'Sam' AND relationship = 'self'")], [0, 0, 1]);

  // From there: the plan first, in names, symbols and counts; then the real thing; then no second go.
  mkdirSync(inbox, { mode: 0o700 });
  writeFileSync(join(inbox, "20261210T100000Z_first.json"), sampleBatch());
  const mark = fingerprint(db);
  const plan = quiet(run("sync", "--bootstrap", "--dry-run").out, "bootstrap dry run");
  assert.match(plan, /3 accounts would be made from the feed and linked, with no cutover:\n  Example Checking  ·  checking  ·  Acme CU  ·  feed: cash \/ depository \/ checking\n  Rewards Pixelcard  ·  credit_card  ·  Acme CU  ·  feed: liability \/ credit \/ credit card\n  Sharebox Plan  ·  brokerage  ·  Example Brokerage  ·  feed: investment \/ investment \/ stock plan  ·  holds CASH, NWND\n/);
  assert.match(plan, /Transactions: 3 would be added, 0 already here, 0 before the cutover[\s\S]*Dry run: nothing written, no files moved/);
  assert.equal(fingerprint(db), mark);
  assert.match(quiet(run("sync", "--bootstrap").out, "bootstrap"), /3 accounts made from the feed and linked, with no cutover:[\s\S]*Transactions: 3 added/);
  assert.deepEqual([count(db, "accounts", "owner = 'Sam'"), count(db, "account_links", "cutover_on IS NULL"), count(db, "transactions"), count(db, "people")], [3, 3, 3, 1]);
  assert.equal(run("sync", "--bootstrap").code, 1);
  db.close();

  // Options that only mean something with --fresh or --bootstrap are not quietly ignored.
  assert.match(run("init", "--force-new").out, /Those options go with "fin init --fresh"/);
  assert.match(run("sync", "--owner", "Sam").out, /--owner goes with "fin sync --bootstrap"/);
  assert.equal(sha(backup), old);

  // The same from code: a folder others can read is pointed out, and "joint" is nobody's name.
  chmodSync(home, 0o755);
  process.env.FIN_DB = join(home, "other.db");
  try {
    assert.match(freshDatabase({ dryRun: true }).folder_note ?? "", /can be read by other users/);
    assert.throws(() => freshDatabase({ owner: "Joint" }), /not a person's name/);
    assert.equal(existsSync(join(home, "other.db")), false);
  } finally {
    delete process.env.FIN_DB;
  }
});

// ---------------------------------------------------------------------------------------
// Files for an account the feed has sent nothing for yet

import { startServer } from "../src/server.ts";

test("an account started from the feed can take files until the feed sends its first transaction: the day files stop is chosen with the import, and nothing is doubled after", async () => {
  // Started from a feed that had balances but no transactions, as a bank's first batch can be.
  const path = join(dir, `db-${++made}.db`);
  let db = openDb(path);
  const first = join(dir, `quiet-feed-${++made}.json`);
  writeFileSync(first, sampleBatch((b) => { b.transactions = []; }));
  assert.ok(syncFile(db, first, false, { owner: "Sam" }).ok);
  assert.deepEqual([count(db, "transactions"), count(db, "account_links", "cutover_on IS NULL")], [0, 3]);
  db.close();

  const server = await startServer({ port: 0, dbPath: path });
  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${server.url}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const month = async () => (await (await fetch(`${server.url}/api/month?month=2026-12`)).json()) as Record<string, any>;
  const step = async (name: string) => (await month()).accounts.find((a: any) => a.name === name).steps.find((s: any) => s.kind === "transactions");
  const csv = ["Date,Description,Amount", "2026-11-28,RENT,-1500.00", "2026-12-01,PIXELBOX MARKET 12,-54.12", "2026-12-03,COFFEE,-4.50", "2026-12-05,PAYROLL NORTHWIND,2500.00"].join("\n");

  try {
    // The setup list knows the account is linked: nothing is asked of the person, and the sync note can say the feed is silent.
    let d = await month();
    const checking = d.accounts.find((a: any) => a.name === "Example Checking").id as number;
    assert.deepEqual(await step("Example Checking"), { kind: "transactions", state: "waiting", latest: null, sync: true });
    assert.deepEqual(await step("Rewards Pixelcard"), { kind: "transactions", state: "waiting", latest: null, sync: true });
    assert.deepEqual([d.sync.spending_accounts, d.sync.with_transactions], [2, 0]);

    // As it stands every row is left out, and the answer says the day files stop is still open, with the file's last day to offer.
    let preview = (await post(`/api/accounts/${checking}/import`, { csv })).body;
    assert.deepEqual([preview.new, preview.after_cutover, preview.cutover_on, preview.cutover_open, preview.file_last, preview.files_reach], [0, 4, null, true, "2026-12-05", null]);

    // Choosing a day shows what would come in, and writes nothing until the import itself.
    preview = (await post(`/api/accounts/${checking}/import`, { csv, files_through: "2026-12-03" })).body;
    assert.deepEqual([preview.new, preview.after_cutover, preview.cutover_on, preview.files_through, preview.committed], [3, 1, "2026-12-04", "2026-12-03", false]);
    db = openDb(path);
    assert.deepEqual([count(db, "transactions"), count(db, "account_links", "cutover_on IS NOT NULL")], [0, 0]);
    db.close();
    for (const [day, expected] of [["2031-01-01", /can't be later than today/], ["soon", /isn't a date/]] as const) {
      assert.match((await post(`/api/accounts/${checking}/import`, { csv, files_through: day })).body.error, expected);
    }

    const done = await post(`/api/accounts/${checking}/import`, { csv, files_through: "2026-12-03", commit: true });
    assert.deepEqual([done.status, done.body.new, done.body.after_cutover, done.body.cutover_on], [200, 3, 1, "2026-12-04"]);
    db = openDb(path);
    assert.deepEqual(db.prepare("SELECT a.name, l.cutover_on FROM account_links l JOIN accounts a ON a.id = l.account_id ORDER BY a.name").all().map((r: any) => [r.name, r.cutover_on]), [["Example Checking", "2026-12-04"], ["Rewards Pixelcard", null], ["Sharebox Plan", null]]);
    db.close();
    assert.deepEqual(await step("Example Checking"), { kind: "transactions", state: "done", latest: "2026-12-03", sync: true });

    // While the feed is still silent the day can move forward with a later file, but not back behind rows already here.
    assert.match((await post(`/api/accounts/${checking}/import`, { csv, files_through: "2026-12-01" })).body.error, /Files already imported into this account run to 2026-12-03/);
    preview = (await post(`/api/accounts/${checking}/import`, { csv })).body;
    assert.deepEqual([preview.new, preview.duplicates, preview.after_cutover, preview.cutover_open, preview.files_reach], [0, 3, 1, true, "2026-12-03"]);

    // The feed starts sending, with history reaching back over the days the file covered.
    db = openDb(path);
    const next = join(dir, `loud-feed-${++made}.json`);
    writeFileSync(next, later((b) => {
      b.transactions = [
        row("t-001", "2026-12-01", "-54.1200", "PIXELBOX  MARKET #12"), row("t-010", "2026-12-03", "-4.50", "EXAMPLE COFFEE"),
        row("t-002", "2026-12-05", "2500.0000", "PAYROLL NORTHWIND"), row("t-011", "2026-12-08", "-7.25", "KIOSK"),
      ];
    }));
    const counts = syncFile(db, next).counts!;
    assert.deepEqual([counts.transactions.before_cutover, counts.transactions.inserted, counts.transactions.already_in_csv], [2, 2, 0]);
    assert.deepEqual(txns(db).filter((t) => t.account === "Example Checking").map((t) => [t.posted_on, t.amount_cents, t.source_txn_id === null ? "file" : "feed"]),
      [["2026-11-28", -150000, "file"], ["2026-12-01", -5412, "file"], ["2026-12-03", -450, "file"], ["2026-12-05", 250000, "feed"], ["2026-12-08", -725, "feed"]]);
    db.close();

    // From then on the day is fixed: a file can no longer move it, and rows past it stay out.
    d = await month();
    assert.deepEqual([d.sync.spending_accounts, d.sync.with_transactions], [2, 1]);
    assert.match((await post(`/api/accounts/${checking}/import`, { csv, files_through: "2026-12-05" })).body.error, /Bank sync has already sent transactions for this account/);
    preview = (await post(`/api/accounts/${checking}/import`, { csv })).body;
    assert.deepEqual([preview.new, preview.after_cutover, preview.cutover_on, preview.cutover_open], [0, 1, "2026-12-04", false]);

    // An account that is not linked has no such day; its step is an ordinary one.
    const plain = (await post("/api/accounts", { name: "Pixelbox Card", type: "credit_card", balance: 10 })).body.id as number;
    assert.match((await post(`/api/accounts/${plain}/import`, { csv, files_through: "2026-12-03" })).body.error, /isn't linked to bank sync/);
    assert.deepEqual(await step("Pixelbox Card"), { kind: "transactions", state: "todo", latest: null });
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------------------
// Bank sync from the app

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { after } from "node:test";
import { SyncBusyError, syncRunning, withSyncLock } from "../src/sync.ts";

const NODE = [process.execPath, "--disable-warning=ExperimentalWarning", "--input-type=module", "-e"] as const;
const SYNC = JSON.stringify(new URL("../src/sync.ts", import.meta.url).href);
const NAP = "const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);";

/** The stand-in syncs still alive. None outlives the tests, whatever becomes of the test that started it. */
const standIns = new Set<ChildProcess>();
after(() => { for (const child of standIns) child.kill("SIGKILL"); });

/** Another process at work on an inbox, as a sync in mid-run would be. `die` ends it the hard way, with no chance to tidy up. */
async function otherSync(inbox: string): Promise<{ die: () => Promise<void> }> {
  const child = spawn(NODE[0], [...NODE.slice(1), `import { writeSync } from "node:fs"; import { withSyncLock } from ${SYNC}; ${NAP}
    withSyncLock(() => { writeSync(1, "held"); nap(120000); }, process.argv[1]);`, inbox], { stdio: ["ignore", "pipe", "inherit"] });
  standIns.add(child);
  await once(child.stdout!, "data");
  return { die: async () => { child.kill("SIGKILL"); await once(child, "exit"); standIns.delete(child); } };
}

test("one sync works on an inbox at a time; ending one, or losing it, leaves nothing in the way of the next and takes nothing from another", async () => {
  const inbox = join(dir, `lock-${++made}`);
  const file = join(inbox, ".sync.lock.db");
  // Asking whether a sync is running is only a look: with no inbox and no lock yet the answer is no, and nothing is made.
  assert.deepEqual([syncRunning(inbox), existsSync(inbox)], [null, false]);

  // In one process: a second run asked for while the first is at work is turned away, and being turned away takes nothing from the first.
  const order: string[] = [];
  withSyncLock(() => {
    order.push("first in");
    assert.throws(() => withSyncLock(() => order.push("second in"), inbox), SyncBusyError);
    assert.throws(() => withSyncLock(() => order.push("third in"), inbox), SyncBusyError);
    order.push("first out");
  }, inbox);
  assert.deepEqual(order, ["first in", "first out"]);
  // While one is at work, a look says so and since when; once it has ended, a look says nothing is running.
  const before = Date.now();
  const during = withSyncLock(() => syncRunning(inbox), inbox);
  assert.ok(during && Date.parse(during.since) >= before - 5 && Date.parse(during.since) <= Date.now() + 5, `it began just now: ${during?.since}`);
  assert.equal(syncRunning(inbox), null);
  // Work that fails lets go as well.
  assert.throws(() => withSyncLock(() => { throw new Error("the work failed"); }, inbox), /the work failed/);
  assert.equal(withSyncLock(() => "free", inbox), "free");
  // What stays in the inbox is an empty file only its owner can open. It names no one, and nothing is ever removed.
  assert.deepEqual([readdirSync(inbox), statSync(file).size, statSync(file).mode & 0o777], [[".sync.lock.db"], 0, 0o600]);

  // The file is its owner's alone however it comes to be there: made so whatever the process would otherwise allow, and put back to that if found otherwise.
  for (const [umask, found] of [[0o000, null], [0o022, 0o644], [0o000, 0o666]] as const) {
    const quarters = join(dir, `lock-${++made}`);
    mkdirSync(quarters);
    if (found !== null) { writeFileSync(join(quarters, ".sync.lock.db"), ""); chmodSync(join(quarters, ".sync.lock.db"), found); }
    const was = process.umask(umask);
    try { withSyncLock(() => "in", quarters); } finally { process.umask(was); }
    assert.equal(statSync(join(quarters, ".sync.lock.db")).mode & 0o777, 0o600, `umask ${umask.toString(8)}, found as ${found?.toString(8) ?? "nothing"}`);
    // Looking leaves it exactly as it is.
    const [mode, mtime] = [statSync(join(quarters, ".sync.lock.db")).mode, statSync(join(quarters, ".sync.lock.db")).mtimeMs];
    assert.deepEqual([syncRunning(quarters), statSync(join(quarters, ".sync.lock.db")).mode, statSync(join(quarters, ".sync.lock.db")).mtimeMs, readdirSync(quarters)], [null, mode, mtime, [".sync.lock.db"]]);
  }
  // A file there that is no lock at all is not a sync running, and taking the lock says what is wrong with it.
  const odd = join(dir, `lock-${++made}`);
  mkdirSync(odd);
  writeFileSync(join(odd, ".sync.lock.db"), "this is not a lock");
  assert.equal(syncRunning(odd), null);
  assert.throws(() => withSyncLock(() => "in", odd), (err: Error) => !(err instanceof SyncBusyError));

  // Across processes: while another holds it, this one is turned away...
  const started = Date.now();
  const other = await otherSync(inbox);
  // ...at once, not after a wait: the lock is asked for a single time.
  const asked = performance.now();
  assert.throws(() => withSyncLock(() => "in", inbox), SyncBusyError);
  assert.ok(performance.now() - asked < 500, `turned away in ${Math.round(performance.now() - asked)} ms`);
  // A look from here sees the other process's run, and when it began. Looking takes nothing from it, however often.
  const seen = [syncRunning(inbox), syncRunning(inbox), syncRunning(inbox)];
  assert.ok(seen.every((r) => r && r.since === seen[0]!.since) && Date.parse(seen[0]!.since) >= started - 5 && Date.parse(seen[0]!.since) <= Date.now() + 5, JSON.stringify(seen));
  const attempt = () => spawnSync(NODE[0], [...NODE.slice(1), `import { SyncBusyError, withSyncLock } from ${SYNC};
    try { withSyncLock(() => console.log("in"), process.argv[1]); } catch (err) { if (!(err instanceof SyncBusyError)) throw err; console.log("busy"); }`, inbox], { encoding: "utf8" }).stdout.trim();
  assert.throws(() => withSyncLock(() => "in", inbox), SyncBusyError);
  // ...and a run that has come and gone here cannot let go of a lock that is someone else's: a third process is still turned away.
  assert.equal(attempt(), "busy");
  assert.throws(() => withSyncLock(() => "in", inbox), SyncBusyError);
  // The holder is killed outright. Its lock ends with it: no wait, nothing to judge stale, nothing to clear.
  await other.die();
  assert.equal(syncRunning(inbox), null);
  assert.equal(attempt(), "in");
  assert.equal(withSyncLock(() => "in", inbox), "in");

  // Six processes go for it at the same moment, over and over. No two are ever inside together.
  const log = join(inbox, "who.log");
  const at = Date.now() + 1500;
  const racers = Array.from({ length: 6 }, () => spawn(NODE[0], [...NODE.slice(1), `import { appendFileSync } from "node:fs"; import { SyncBusyError, withSyncLock } from ${SYNC}; ${NAP}
    const [inbox, log, at] = process.argv.slice(1);
    nap(Math.max(0, Number(at) - Date.now()));
    for (let i = 0; i < 40; i++) {
      try { withSyncLock(() => { appendFileSync(log, "in " + process.pid + "\\n"); nap(2); appendFileSync(log, "out " + process.pid + "\\n"); }, inbox); }
      catch (err) { if (!(err instanceof SyncBusyError)) throw err; appendFileSync(log, "busy " + process.pid + "\\n"); }
      nap(1);
    }`, inbox, log, String(at)], { stdio: ["ignore", "ignore", "inherit"] }));
  assert.deepEqual(await Promise.all(racers.map(async (r) => (await once(r, "exit"))[0])), [0, 0, 0, 0, 0, 0]);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  const inside = lines.filter((l) => !l.startsWith("busy"));
  assert.equal(lines.length, 6 * 40 + inside.length / 2, "every try either got in or was turned away");
  assert.ok(inside.length >= 2 && lines.length > inside.length, "some got in and some were turned away");
  for (let i = 0; i < inside.length; i += 2) {
    const [word, pid] = inside[i]!.split(" ");
    assert.deepEqual([word, inside[i + 1]], ["in", `out ${pid}`], `whoever went in at line ${i} came out before anyone else went in`);
  }
});

test("the app sees what is waiting in the inbox in counts, applies it only when asked or told to on open, and goes through the same door as fin sync", async () => {
  const home = join(dir, `app-sync-${++made}`);
  mkdirSync(home);
  const path = join(home, "finance.db");
  const inbox = join(home, "inbox"); // beside the database the server was started on; nothing in the environment names it
  assert.equal(process.env.FIN_INBOX, undefined);
  let db = openDb(path);
  for (const [name, type] of [["Checking", "checking"], ["Zebra Card", "credit_card"], ["Sharebox plan", "brokerage"]] as const) addAccount(db, { name, type, owner: "Alex" });
  const read = readBatch(sampleBatch());
  assert.ok(read.ok);
  // The stock plan is left unlinked: what the feed holds for it has nowhere to go yet.
  for (const [feed, account] of [[CHECKING, "Checking"], [CARD, "Zebra Card"]] as const) linkAccount(db, { feedAccount: feed, account, batch: read.batch });
  const untouched = fingerprint(db);
  db.close();

  const server = await startServer({ port: 0, dbPath: path });
  const call = async (method: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${server.url}/api/sync`, { method, headers: { "content-type": "application/json", ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const state = async () => (await call("GET")).body;
  const quiet = (value: unknown, where: string) => assert.doesNotMatch(JSON.stringify(value), /\$|\d\.\d{2}\b|CORNER|MARKET|PAYROLL|STREAMCO|KIOSK|4821|9917/i, where);
  const stored = <T>(look: (db: Db) => T): T => { const d = openDb(path); try { return look(d); } finally { d.close(); } };

  try {
    // Nothing waiting, and no inbox folder yet: that is an answer, not an error.
    let s = await state();
    assert.deepEqual([s.mode, s.pending.batches, s.pending.rejected, s.unlinked, s.reviews, existsSync(inbox)], ["manual", 0, [], [], [], false]);

    // Two good batches, one that is not a batch this version reads, and a file still being written.
    mkdirSync(inbox, { mode: 0o700 });
    writeFileSync(join(inbox, "20261210T100000Z_first.json"), sampleBatch());
    writeFileSync(join(inbox, "20261210T110000Z_second.json"), later((b) => { b.transactions.push(row("t-004", "2026-12-08", "-7.25", "KIOSK")); }));
    writeFileSync(join(inbox, "20261210T120000Z_odd.json"), sampleBatch((b) => { b.version = 7; }));
    writeFileSync(join(inbox, "20261210T130000Z_half.json.tmp"), "{");
    s = await state();
    assert.deepEqual([s.pending.batches, s.pending.accounts, s.pending.transactions, s.pending.balances, s.pending.holdings, s.pending.already_applied], [2, 3, 7, 4, 4, 0]);
    assert.deepEqual(s.pending.rejected.map((r: any) => [r.file, /version 7 is not supported/.test(r.errors.join(" "))]), [["20261210T120000Z_odd.json", true]]);
    quiet(s, "what is waiting is told in counts");

    // Looking changed nothing: not the database, not the inbox. Nor does the app opening, while the setting says to ask.
    const opened = await call("POST", { auto: true });
    assert.deepEqual([opened.status, opened.body.applied, opened.body.state.pending.batches], [200, false, 2]);
    assert.equal(stored(fingerprint), untouched);
    assert.deepEqual(readdirSync(inbox).sort(), ["20261210T100000Z_first.json", "20261210T110000Z_second.json", "20261210T120000Z_odd.json", "20261210T130000Z_half.json.tmp"]);

    // A request says what to do and nothing else: no path, no folder, no file.
    for (const body of [{ apply: true, file: "/etc/passwd" }, { apply: true, inbox: "/tmp" }, { apply: true, path: "../.." }, { auto: true, dir: "/" }, { apply: true, auto: true }, { apply: "yes" }, {}]) {
      assert.equal((await call("POST", body)).status, 400, JSON.stringify(body));
    }
    // It is a write, so it is held to what every write is: this machine's address, and this app's own page.
    assert.equal((await call("POST", { apply: true }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await call("POST", { apply: true }, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await call("POST", { apply: true }, { "sec-fetch-site": "same-site" })).status, 403);
    assert.equal((await call("PUT", { apply: true })).status, 405);
    assert.equal(stored(fingerprint), untouched);

    // While another sync holds the inbox, this one waits its turn: nothing applied, nothing moved.
    assert.equal((await state()).running, null);
    const began = Date.now();
    const other = await otherSync(inbox);
    // It is answered at once, not after a wait.
    let asked = performance.now();
    const busy = await call("POST", { apply: true });
    assert.deepEqual([busy.status, /already running/.test(busy.body.error)], [409, true]);
    assert.ok(performance.now() - asked < 1000, `the app answered in ${Math.round(performance.now() - asked)} ms`);
    // Since nothing takes the inbox from a run that hangs, the app says one is running and since when, for as long as it is. What is waiting is still counted.
    s = await state();
    assert.ok(s.running && Date.parse(s.running.since) >= began - 5 && Date.parse(s.running.since) <= Date.now() + 5, JSON.stringify(s.running));
    assert.deepEqual([Object.keys(s.running), s.pending.batches], [["since"], 2]);
    // The command line says the same: `fin sync` is refused at once with the reason, and `fin sync status` reports the run.
    const fin = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: path, FIN_INBOX: inbox }, encoding: "utf8" });
    asked = performance.now();
    const refused = fin("sync");
    assert.deepEqual([refused.status, refused.stdout, refused.stderr.trim()], [1, "", "Error: A bank sync is already running. Try again in a moment."]);
    assert.ok(performance.now() - asked < 5000, `fin sync answered in ${Math.round(performance.now() - asked)} ms`);
    assert.match(fin("sync", "status").stdout, new RegExp(`^A sync is running now, started ${s.running.since.slice(0, 19).replace("T", " ")} UTC\\.`));
    assert.equal(stored(fingerprint), untouched);
    assert.throws(() => stored((d) => { process.env.FIN_INBOX = inbox; try { return syncInbox(d); } finally { delete process.env.FIN_INBOX; } }), /already running/, "fin sync is held by the same lock");
    // That sync dies without a chance to tidy up, and nothing is left in the way.
    await other.die();
    assert.equal((await state()).running, null);
    assert.doesNotMatch(fin("sync", "status").stdout, /sync is running/);

    const done = await call("POST", { apply: true });
    assert.equal(done.status, 200);
    assert.deepEqual([done.body.applied, done.body.batches, done.body.transactions.added, done.body.transactions.already_here, done.body.balances.written, done.body.to_review, done.body.unlinked_accounts],
      [true, 2, 4, 3, 2, 0, 1]);
    assert.deepEqual(done.body.refused.map((r: any) => [r.file, /version 7/.test(r.errors.join(" "))]), [["20261210T120000Z_odd.json", true]]);
    quiet({ ...done.body, state: undefined }, "the summary is counts");
    // The same end state `fin sync` leaves: runs logged, files put away owner-only, the lock let go (its empty file stays), the half-written file left alone.
    assert.deepEqual(stored((d) => [count(d, "sync_runs", "status = 'applied'"), count(d, "sync_runs", "status = 'failed'"), count(d, "transactions"), count(d, "holdings")]), [2, 1, 4, 0]);
    assert.deepEqual(readdirSync(inbox).sort(), [".sync.lock.db", "20261210T130000Z_half.json.tmp", "failed", "processed"]);
    assert.equal(statSync(join(inbox, ".sync.lock.db")).size, 0);
    assert.deepEqual([readdirSync(join(inbox, "processed")).length, readdirSync(join(inbox, "failed")).sort(), statSync(join(inbox, "processed", "20261210T100000Z_first.json")).mode & 0o777],
      [2, ["20261210T120000Z_odd.json", "20261210T120000Z_odd.json.error.txt"], 0o600]);

    // The refused batch is a warning to read, and the feed account with no account here is named with what it could be linked to.
    s = done.body.state;
    assert.deepEqual([s.pending.batches, s.pending.rejected.length, s.refused.map((r: any) => r.file)], [0, 0, ["20261210T120000Z_odd.json"]]);
    assert.deepEqual(s.unlinked.map((u: any) => [u.source, u.source_account_id, u.institution, u.name, u.kind, u.suggested_type, u.candidates.map((c: any) => c.name)]),
      [["testfeed", PLAN, "Example Brokerage", "Sharebox Plan", "stock plan", "brokerage", ["Sharebox plan"]]]);

    // Linking it from the app adds the link and goes back for what the batches already put away held for it.
    const plan = s.unlinked[0].candidates[0].id as number;
    const visa = stored((d) => (d.prepare("SELECT id FROM accounts WHERE name = 'Zebra Card'").get() as { id: number }).id);
    const feed = { source: "testfeed", source_account_id: PLAN };
    assert.equal((await call("POST", { link: { ...feed, account_id: visa } })).status, 409, "an account that already has a feed");
    assert.equal((await call("POST", { link: { ...feed, account_id: plan, cutover: "none" } })).status, 400, "nothing but the names");
    assert.equal((await call("POST", { link: { source: "testfeed", source_account_id: "acct-nowhere", account_id: plan } })).status, 404);
    const linked = await call("POST", { link: { ...feed, account_id: plan } });
    assert.deepEqual([linked.status, linked.body.linked, linked.body.picked_up.holdings.written > 0], [200, { account: "Sharebox plan", cutover_on: null }, true]);
    assert.equal((await call("POST", { link: { ...feed, account_id: plan } })).status, 409, "linked already");
    assert.deepEqual([(await state()).unlinked.length, stored((d) => count(d, "holdings", "symbol = 'NWND'")) > 0, stored((d) => count(d, "transactions"))], [0, true, 4]);

    // A feed account that is new altogether can be given an account of its own, of the kind the feed suggests.
    writeFileSync(join(inbox, "20261210T140000Z_third.json"), later((b) => {
      b.accounts.push({ source_account_id: "acct-loan", institution: "Acme CU", name: "Auto Loan 5512", official_name: null, class: "liability", type: "loan", subtype: "auto", currency: "USD" });
      b.balances.push({ source_account_id: "acct-loan", as_of: "2026-12-09", current: "9000.00", available: null, currency: "USD" });
      b.accounts.push({ source_account_id: "acct-rainy", institution: "Acme CU", name: "Pixelbox Reserve", official_name: null, class: "cash", type: "depository", subtype: "savings", currency: "USD" });
      b.balances.push({ source_account_id: "acct-rainy", as_of: "2026-12-09", current: "250.00", available: null, currency: "USD" });
      // And the feed now tells one of the rows already here differently.
      b.transactions[0].amount = "-58.0000";
    }));
    const again = await call("POST", { apply: true });
    // Two rows go to review: the one told differently, and the one from the second batch that this complete listing leaves out.
    assert.deepEqual([again.body.batches, again.body.transactions.added, again.body.to_review, again.body.unlinked_accounts], [1, 0, 2, 2]);
    const loan = again.body.state.unlinked.find((u: any) => u.source_account_id === "acct-loan");
    assert.deepEqual([loan.name, loan.kind, loan.suggested_type, loan.candidates.map((c: any) => c.name)], ["Auto Loan", "auto", "loan", []]);
    assert.equal((await call("POST", { link: { source: "testfeed", source_account_id: "acct-loan", account_id: plan } })).status, 409);
    assert.match((await call("POST", { link: { source: "testfeed", source_account_id: "acct-loan", new_account: { type: "savings" } } })).body.error, /The feed calls this a debt/);
    // One person in the household: the new account is theirs, and nobody has to say so.
    stored((d) => addPerson(d, { name: "Alex", birthYear: null, relationship: "self" }));
    const rainy = await call("POST", { link: { source: "testfeed", source_account_id: "acct-rainy", new_account: {} } });
    assert.deepEqual([rainy.status, rainy.body.linked.account, stored((d) => (d.prepare("SELECT owner FROM accounts WHERE name = 'Pixelbox Reserve'").get() as { owner: string }).owner)], [200, "Pixelbox Reserve", "Alex"]);

    // Two people: whose it is must be said, a person or joint. Left out, nothing is made and nothing is linked.
    stored((d) => addPerson(d, { name: "Robin", birthYear: null, relationship: "partner" }));
    const before = stored((d) => [count(d, "accounts"), count(d, "account_links")]);
    for (const [why, account, expected] of [
      ["no owner", {}, /Say whose account this is: one of the people here, or joint/],
      ["an empty owner", { owner: "" }, /Say whose account this is/],
      ["an owner made of spaces", { owner: "   " }, /Say whose account this is/],
      ["someone who is not here", { owner: "Nobody" }, /No one by that name is in the household\. Choose Alex, Robin, or joint/],
    ] as [string, object, RegExp][]) {
      const refused = await call("POST", { link: { source: "testfeed", source_account_id: "acct-loan", new_account: account } });
      assert.deepEqual([refused.status, expected.test(refused.body.error)], [400, true], why);
    }
    assert.deepEqual(stored((d) => [count(d, "accounts"), count(d, "account_links")]), before);
    assert.ok((await state()).unlinked.some((u: any) => u.source_account_id === "acct-loan"), "still waiting to be linked");
    const made = await call("POST", { link: { source: "testfeed", source_account_id: "acct-loan", new_account: { owner: "joint" } } });
    assert.deepEqual([made.status, made.body.linked.account, made.body.picked_up.balances.written], [200, "Auto Loan", 1]);
    assert.deepEqual(stored((d) => ({ ...(d.prepare("SELECT type, class, institution, owner FROM accounts WHERE name = 'Auto Loan'").get() as object) })), { type: "loan", class: "liability", institution: "Acme CU", owner: "joint" });
    // Naming a person works the same way; linking to an account that already exists asks for no owner at all.
    stored((d) => { d.prepare("DELETE FROM account_links WHERE source_account_id = 'acct-rainy'").run(); d.prepare("UPDATE accounts SET name = 'Pixelbox Reserve (old)' WHERE name = 'Pixelbox Reserve'").run(); });
    const hers = await call("POST", { link: { source: "testfeed", source_account_id: "acct-rainy", new_account: { owner: "robin" } } });
    assert.deepEqual([hers.status, stored((d) => (d.prepare("SELECT owner FROM accounts WHERE name = 'Pixelbox Reserve'").get() as { owner: string }).owner)], [200, "Robin"]);

    // What the feed changed was not written over: the row is as it was, and the difference waits for a person.
    s = await state();
    assert.deepEqual(s.reviews.map((r: any) => [r.kind, r.account, r.amount_cents, r.feed?.amount_cents ?? null]), [["not_seen", "Checking", -725, null], ["changed", "Checking", -5412, -5800]]);
    assert.deepEqual(stored((d) => [count(d, "transactions", "source_txn_id = 't-001' AND amount_cents = -5412"), count(d, "transactions", "source_txn_id = 't-004'")]), [1, 1]);
    assert.equal((await call("POST", { dismiss: s.reviews[1].id })).status, 200);
    assert.equal((await call("POST", { dismiss: s.reviews[1].id })).status, 404);
    assert.equal((await call("POST", { dismiss: s.reviews[0].id, remove: true })).status, 400, "settling a review never deletes");
    assert.deepEqual([(await state()).reviews.length, stored((d) => count(d, "transactions", "source_txn_id = 't-001' AND amount_cents = -5412"))], [1, 1]);

    // The setting is kept in the database. With "on open", the app opening is enough to apply what is waiting.
    assert.equal((await call("POST", { mode: "always" })).status, 400);
    assert.equal((await call("POST", { mode: "on_open" })).status, 200);
    assert.deepEqual([(await state()).mode, stored((d) => count(d, "settings", "key = 'bank_sync' AND value = 'on_open'"))], ["on_open", 1]);
    writeFileSync(join(inbox, "20261210T150000Z_fourth.json"), later((b) => { b.transactions = [row("t-020", "2026-12-09", "-3.00", "KIOSK")]; b.holdings = []; b.coverage = []; }));
    const onOpen = await call("POST", { auto: true });
    assert.deepEqual([onOpen.body.applied, onOpen.body.batches, onOpen.body.transactions.added, onOpen.body.state.pending.batches], [true, 1, 1, 0]);
    assert.equal((await call("POST", { mode: "manual" })).status, 200);
    writeFileSync(join(inbox, "20261210T160000Z_fifth.json"), later((b) => { b.transactions = [row("t-021", "2026-12-09", "-4.00", "KIOSK")]; b.holdings = []; b.coverage = []; }));
    assert.deepEqual([(await call("POST", { auto: true })).body.applied, (await state()).pending.batches, stored((d) => count(d, "transactions", "source_txn_id = 't-021'"))], [false, 1, 0]);

    // A file is checked before it is believed: one that is not a batch is refused even when it carries the id of a batch applied in full.
    const applied = stored((d) => (d.prepare("SELECT batch_id FROM sync_runs WHERE status = 'applied' ORDER BY id DESC LIMIT 1").get() as { batch_id: string }).batch_id);
    writeFileSync(join(inbox, "20261210T170000Z_forged.json"), later((b) => { b.batch_id = applied; b.version = 7; }));
    writeFileSync(join(inbox, "20261210T180000Z_repeat.json"), later((b) => { b.batch_id = applied; b.transactions = [row("t-020", "2026-12-09", "-3.00", "KIOSK")]; b.holdings = []; b.coverage = []; }));
    assert.deepEqual([(await state()).pending.batches, (await state()).pending.already_applied, (await state()).pending.rejected.map((r: any) => r.file)], [1, 1, ["20261210T170000Z_forged.json"]]);
    const last = await call("POST", { apply: true });
    assert.deepEqual([last.body.batches, last.body.already_applied, last.body.refused.map((r: any) => r.file)], [1, 1, ["20261210T170000Z_forged.json"]]);
    assert.ok(existsSync(join(inbox, "failed", "20261210T170000Z_forged.json")) && existsSync(join(inbox, "processed", "20261210T180000Z_repeat.json")));
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------------------------------
// Forgetting a feed account that is no longer used. Every id, name and figure here is made up.

import { forgetFeedAccount, reapplyProcessed } from "../src/sync.ts";
import { findChromium, openPage, type Page } from "./helpers/browser.ts";
import { seedDemo } from "./helpers/demo.ts";
import { everything } from "./helpers/older.ts";
import { openSite } from "./helpers/site.ts";

const NEW_CHECKING = "acct-renewed-0001";
/** A batch from after the connection was replaced: the same checking account under the id it has now. */
const renewed = (change: (b: any) => void = () => {}) => later((b) => {
  b.accounts[0].source_account_id = NEW_CHECKING;
  for (const part of [b.balances, b.transactions, b.coverage]) for (const x of part) if (x.source_account_id === CHECKING) x.source_account_id = NEW_CHECKING;
  change(b);
});
const unlinkedIds = (db: Db) => syncStatus(db).unlinked.map((u) => u.source_account_id);
const forgottenIds = (db: Db) => (db.prepare("SELECT source_account_id FROM forgotten_feed_accounts ORDER BY 1").all() as { source_account_id: string }[]).map((r) => r.source_account_id);
/** Everything but the two lists that forgetting moves an id between. */
const besides = (db: Db) => { const { feed_accounts, forgotten_feed_accounts, ...rest } = everything(db); return rest; };

/** A household whose checking account has moved to a new feed id, with both batches put away in the inbox it gives back. */
function replacedConnection(): { db: Db; inbox: string; old: string } {
  const db = household();
  linkAll(db);
  const inbox = join(dir, `forget-inbox-${++made}`);
  mkdirSync(inbox);
  const old = later();
  writeFileSync(join(inbox, "20261210T110000Z_old.json"), old);
  assert.ok(syncInbox(db, false, undefined, inbox).every((r) => r.ok));
  writeFileSync(join(inbox, "20261210T120000Z_new.json"), renewed());
  assert.ok(syncInbox(db, false, undefined, inbox).every((r) => r.ok));
  linkAccount(db, { feedAccount: NEW_CHECKING, account: "Checking" });
  assert.ok(reapplyProcessed(db, false, inbox).every((r) => r.ok));
  return { db, inbox, old };
}

test("a feed account that is linked is not forgotten, nor is one that isn't there or that could be two", () => {
  const { db } = replacedConnection();
  const before = fingerprint(db);
  assert.throws(() => forgetFeedAccount(db, { feedAccount: NEW_CHECKING }), /linked to "Checking", so it is in use\. To forget it, unlink it first: fin unlink "Checking"/);
  assert.throws(() => forgetFeedAccount(db, { feedAccount: "acct-c" }), /matches 2 feed accounts/);
  assert.throws(() => forgetFeedAccount(db, { feedAccount: "acct-nowhere" }), /No feed account "acct-nowhere" has been seen/);
  assert.throws(() => forgetFeedAccount(db, { feedAccount: CHECKING, source: "otherfeed" }), /No feed account/);
  assert.equal(fingerprint(db), before);
  db.close();
});

test("forgetting an unlinked feed account takes it off the list and touches nothing else", () => {
  const { db, inbox } = replacedConnection();
  assert.deepEqual(unlinkedIds(db), [CHECKING]);
  const [before, files] = [besides(db), readdirSync(join(inbox, "processed"))];
  assert.ok(before.transactions!.length > 0 && before.balance_snapshots!.length > 0 && before.holdings!.length > 0 && before.account_links!.length === 3);
  assert.equal(forgetFeedAccount(db, { feedAccount: "acct-check" }).source_account_id, CHECKING); // the start of the id is enough
  assert.deepEqual([unlinkedIds(db), forgottenIds(db), syncStatus(db).linked], [[], [CHECKING], 3]);
  assert.deepEqual(besides(db), before);
  assert.deepEqual(readdirSync(join(inbox, "processed")), files);
  db.close();
});

test("going back over old batches, or applying one again, leaves a forgotten feed account forgotten", () => {
  const { db, inbox, old } = replacedConnection();
  forgetFeedAccount(db, { feedAccount: CHECKING });
  const rows = txns(db);
  const results = reapplyProcessed(db, false, inbox);
  assert.deepEqual(results.map((r) => r.ok), [true, true]);
  // Marked as forgotten in what the batch is said to hold, so that nobody is told to link it.
  assert.deepEqual(results.map((r) => r.counts!.unknown_accounts.map((u) => [u.source_account_id, u.forgotten])), [[[CHECKING, true]], []]);
  apply(db, old); // fin sync --file
  writeFileSync(join(inbox, "20261210T130000Z_again.json"), old); // the courier drops it a second time
  syncInbox(db, false, undefined, inbox);
  assert.deepEqual([unlinkedIds(db), forgottenIds(db), txns(db)], [[], [CHECKING], rows]);

  // Nor does a processed batch that this database has no record of, as after starting a new one beside the same inbox.
  db.exec("DELETE FROM sync_runs");
  reapplyProcessed(db, false, inbox);
  assert.deepEqual([unlinkedIds(db), forgottenIds(db)], [[], [CHECKING]]);
  db.close();
});

test("a new batch that mentions a forgotten feed account brings it back as not linked; a dry run of it does not", () => {
  const { db, inbox } = replacedConnection();
  forgetFeedAccount(db, { feedAccount: CHECKING });
  apply(db, renewed());
  assert.deepEqual(unlinkedIds(db), [], "a new batch that doesn't mention it");
  // One from another feed that happens to use the same id is another account.
  apply(db, later((b) => { b.source = "otherfeed"; }));
  assert.deepEqual([forgottenIds(db), syncStatus(db).unlinked.filter((u) => u.source === "testfeed")], [[CHECKING], []]);

  const mentions = later();
  const before = fingerprint(db);
  apply(db, mentions, true);
  assert.equal(fingerprint(db), before);
  const counts = apply(db, mentions);
  assert.deepEqual(counts.unknown_accounts.map((u) => [u.source_account_id, u.forgotten]), [[CHECKING, undefined]]);
  assert.deepEqual([syncStatus(db).unlinked.filter((u) => u.source === "testfeed").map((u) => u.source_account_id), forgottenIds(db)], [[CHECKING], []]);
  // It is a feed account like any other again: old batches leave it listed, and it can be forgotten once more.
  reapplyProcessed(db, false, inbox);
  assert.ok(unlinkedIds(db).includes(CHECKING));
  forgetFeedAccount(db, { feedAccount: CHECKING, source: "testfeed" });
  assert.deepEqual(forgottenIds(db), [CHECKING]);

  // Linking it from a batch file says it is in use, so it isn't forgotten any more either.
  const read = readBatch(mentions);
  assert.ok(read.ok);
  linkAccount(db, { feedAccount: CHECKING, account: "Checking", source: "testfeed", batch: read.batch });
  assert.deepEqual(forgottenIds(db), []);
  db.close();
});

test("fin feed forget: in the help, refuses a linked one, says what it did and that the account may come back", () => {
  const path = join(dir, "forget-cli.db");
  const inbox = join(dir, "forget-cli-inbox");
  const fin = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: path, FIN_INBOX: inbox }, encoding: "utf8" });
  assert.match(fin("help").stdout, /fin feed forget <feed account id>/);
  fin("account", "add", "Checking", "--type", "checking");
  mkdirSync(inbox);
  writeFileSync(join(inbox, "20261210T110000Z_a.json"), later());
  fin("sync");
  fin("link", CHECKING, "Checking");

  const refused = fin("feed", "forget", "acct-check");
  assert.deepEqual([refused.status, refused.stdout, refused.stderr.trim()], [1, "", `Error: That feed account is linked to "Checking", so it is in use. To forget it, unlink it first: fin unlink "Checking"`]);
  assert.match(fin("feed", "forget").stderr, /Missing feed account id/);
  assert.match(fin("feed", "drop", CARD).stderr, /Unknown command "feed drop"/);
  assert.match(fin("sync", "status").stdout, /1 feed account linked, 2 not linked/);

  const done = fin("feed", "forget", "acct-card");
  assert.equal(done.status, 0);
  assert.match(done.stdout, /^Forgot Acme CU · Rewards Pixelcard, feed account acct-card-0001 \(testfeed\)\. .*transactions, balances and holdings stay\.\nIf a new batch mentions it, it comes back as not linked\. That is expected\./);
  const again = fin("sync", "reapply").stdout;
  assert.match(again, /acct-plan-0001/);
  assert.doesNotMatch(again, /acct-card-0001/);
  assert.match(fin("sync", "status").stdout, /1 feed account linked, 1 not linked/);
  writeFileSync(join(inbox, "20261210T120000Z_b.json"), later());
  assert.match(fin("sync").stdout, /acct-card-0001/);
  assert.match(fin("sync", "status").stdout, /1 feed account linked, 2 not linked/);
});

test("the app forgets a feed account under the same rules, through the same gate as every write", async () => {
  const home = join(dir, `app-forget-${++made}`);
  mkdirSync(join(home, "inbox"), { recursive: true });
  const path = join(home, "finance.db");
  const db = openDb(path);
  addAccount(db, { name: "Checking", type: "checking", owner: "Alex" });
  apply(db, later());
  linkAccount(db, { feedAccount: CHECKING, account: "Checking" });
  const before = fingerprint(db);
  const server = await startServer({ port: 0, dbPath: path });
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${server.url}/api/sync`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const state = async () => (await (await fetch(`${server.url}/api/sync`)).json()) as Record<string, any>;
  const waiting = async () => ((await (await fetch(`${server.url}/api/month`)).json()) as any).sync.unlinked_accounts as number;
  try {
    const card = { source: "testfeed", source_account_id: CARD };
    assert.equal((await post({ forget: card }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await post({ forget: card }, { "sec-fetch-site": "cross-site" })).status, 403);
    const { request } = await import("node:http");
    const otherHost = await new Promise<number>((answer, failed) => {
      const req = request(`${server.url}/api/sync`, { method: "POST", headers: { host: "evil.example", "content-type": "application/json" } }, (res) => { res.resume(); answer(res.statusCode!); });
      req.on("error", failed).end(JSON.stringify({ forget: card }));
    });
    assert.equal(otherHost, 403);

    const linked = await post({ forget: { source: "testfeed", source_account_id: CHECKING } });
    assert.deepEqual([linked.status, /linked to "Checking"/.test(linked.body.error)], [409, true]);
    for (const [body, status] of [
      [{ forget: { source: "testfeed", source_account_id: "acct-card" } }, 404], // from the app, the whole id
      [{ forget: { source_account_id: CARD } }, 404],
      [{ forget: { ...card, force: true } }, 400],
      [{ forget: card, mode: "manual" }, 400],
      [{ forget: CARD }, 400], [{ forget: null }, 400],
    ] as const) assert.equal((await post(body)).status, status, JSON.stringify(body));
    assert.deepEqual([fingerprint(db), await waiting()], [before, 2]);

    assert.deepEqual(await post({ forget: card }), { status: 200, body: { forgotten: true } });
    assert.deepEqual([(await state()).unlinked.map((u: any) => u.source_account_id), await waiting()], [[PLAN], 1]);
    assert.equal((await post({ forget: card })).status, 404, "forgotten already");
  } finally {
    server.close();
    db.close();
  }
});

const chromium = findChromium();
test("in the app: Needs you leads to Forget, which asks first, can be backed out of, and takes the row and the count with it", { skip: chromium ? false : "no Chromium on this machine (HEARTH_TEST_CHROMIUM can name one)" }, async () => {
  const path = seedDemo(after);
  const db = openDb(path);
  const add = db.prepare("INSERT INTO feed_accounts (source, source_account_id, institution, name, class, subtype) VALUES ('testfeed', ?, 'Acme CU', ?, 'cash', 'checking')");
  // Two under one name, as the two sides of a replaced connection can be.
  add.run("acct-old-0001", "Example Checking");
  add.run("acct-old-0002", "Example Checking");
  const start = besides(db);
  let site: Awaited<ReturnType<typeof openSite>> | undefined;
  let p: Page | undefined;
  try {
    site = await openSite(path, undefined, true);
    p = await openPage(chromium!);
    const button = (name: string) => `[...document.querySelectorAll('dialog .sync-item button')].find((b) => b.textContent.startsWith(${JSON.stringify(name)}))`;
    const press = async (name: string) => { await p!.until(`!!${button(name)} && !${button(name)}.disabled`, name); await p!.run(`${button(name)}.click()`); };
    const focused = () => p!.run<string>("document.activeElement.textContent");
    const items = (n: number) => p!.until(`document.querySelectorAll('dialog .sync-item').length === ${n}`, `${n} left`);
    await p.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
    await p.cdp("Page.navigate", { url: `${site.url}/#overview` });
    const link = "[...document.querySelectorAll('.need a')].find((a) => a.textContent === 'Forget an old feed account')";
    await p.until(`!!${link}`, "the way there from Needs you");
    assert.match(await p.run<string>("document.querySelector('.needs').textContent"), /2 accounts not linked yet/);
    await p.run(`${link}.click()`);
    await items(2);

    await press("Forget");
    await p.until("!!document.querySelector('.sync-ask')", "the question");
    assert.equal(await p.run<string>("document.querySelector('.sync-ask p').textContent"), "Forget this old feed account? Its transactions stay.");
    assert.equal(await focused(), "Keep it");
    assert.ok(await p.run<boolean>("document.querySelector('.sheet-body').scrollWidth <= document.querySelector('.sheet-body').clientWidth"), "fits a phone");
    if (process.env.HEARTH_TEST_SHOTS) {
      const { data } = await p.cdp("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(process.env.HEARTH_TEST_SHOTS, "forget-phone.png"), Buffer.from(data, "base64"));
    }
    await press("Keep it");
    await p.until("!document.querySelector('.sync-ask')", "the question to go");
    assert.equal(await focused(), "Forget Acme CU Example Checking");
    assert.equal(unlinkedIds(db).length, 2);

    for (const left of [1, 0]) {
      await press("Forget");
      await press("Forget it");
      await items(left);
      assert.match(await focused(), /^Forgot Acme CU Example Checking\. If a new batch mentions it, it comes back here\.$/);
      assert.equal(unlinkedIds(db).length, left);
    }
    await p.until("!document.querySelector('.needs')?.textContent.includes('not linked')", "the count to go from Needs you");
    assert.deepEqual([forgottenIds(db), besides(db)], [["acct-old-0001", "acct-old-0002"], start]);
  } finally {
    await p?.close();
    await site?.close();
    db.close();
  }
});

// ---- Files given on standard input: how they reach fin when it runs as Hearth's user, who can't read the owner's

import { symlinkSync } from "node:fs";
import { MAX_BATCH_BYTES } from "../src/batch.ts";
import { addToInbox } from "../src/sync.ts";

/** fin, as typed, with `input` on standard input. */
const finWith = (path: string, args: string[], input: string) =>
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.ts", ...args], { env: { ...process.env, FIN_DB: path, FIN_INBOX: "" }, encoding: "utf8", input, maxBuffer: 64 << 20 });

test("fin inbox add: a batch on standard input is checked, put in the inbox whole as 0600, and applied by fin sync", () => {
  const db = household();
  const path = db.location()!;
  linkAll(db);
  db.close();
  const inbox = join(dir, "inbox");
  rmSync(inbox, { recursive: true, force: true });
  const batch = sampleBatch();

  const dry = finWith(path, ["inbox", "add", "--dry-run"], batch);
  assert.deepEqual([dry.status, dry.stderr], [0, ""]);
  assert.match(dry.stdout, /^A usable batch: \d+ accounts?, \d+ transactions?\. Dry run: nothing added\.\n$/);
  assert.equal(existsSync(inbox), false);

  const added = finWith(path, ["inbox", "add"], batch);
  assert.deepEqual([added.status, added.stderr], [0, ""]);
  assert.match(added.stdout, /^Added to the inbox as added-\d{8}T\d{6}Z-[0-9a-f]{8}\.json: \d+ accounts?, \d+ transactions?\. Apply it with: fin sync\n$/);
  const names = readdirSync(inbox);
  assert.equal(names.length, 1);
  assert.equal(statSync(inbox).mode & 0o777, 0o700);
  assert.equal(statSync(join(inbox, names[0]!)).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(inbox, names[0]!), "utf8"), batch);
  assert.doesNotMatch(added.stdout + dry.stdout, /Checking|Zebra|Sharebox|Pixel/i); // counts, not what is in it

  const synced = finWith(path, ["sync"], "");
  assert.equal(synced.status, 0, synced.stderr);
  const after = openDb(path);
  assert.ok(count(after, "transactions") > 0);
  after.close();
  assert.deepEqual(readdirSync(inbox).filter((n) => n.endsWith(".json")), []);
});

test("fin inbox add refuses what a sync would refuse, too much, arguments, and an inbox that isn't a folder of its own, and adds nothing", () => {
  const db = household();
  const path = db.location()!;
  db.close();
  const inbox = join(dir, "inbox");
  rmSync(inbox, { recursive: true, force: true });
  mkdirSync(inbox, { mode: 0o700 });
  for (const bad of ["", "{ not json", "[]", sampleBatch((b) => { b.format = "something-else"; }), sampleBatch((b) => { b.transactions[0].amount = "1,000"; })]) {
    const r = finWith(path, ["inbox", "add"], bad);
    assert.equal(r.status, 1, bad.slice(0, 40));
    assert.match(r.stderr, /Nothing was added/);
  }
  const big = finWith(path, ["inbox", "add"], " ".repeat(MAX_BATCH_BYTES + 1));
  assert.equal(big.status, 1);
  assert.match(big.stderr, /larger than 16 MB/);
  for (const args of [["inbox", "add", "batch.json"], ["inbox", "add", "-"], ["inbox"], ["inbox", "list"]]) assert.equal(finWith(path, args, sampleBatch()).status, 1, args.join(" "));
  assert.deepEqual(readdirSync(inbox), [], "nothing added, nothing half made");

  rmSync(inbox, { recursive: true });
  const elsewhere = mkdtempSync(join(dir, "elsewhere-"));
  symlinkSync(elsewhere, inbox);
  const linked = finWith(path, ["inbox", "add"], sampleBatch());
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /isn't a folder of its own/);
  assert.deepEqual(readdirSync(elsewhere), []);
  rmSync(inbox);
});

test("added to the inbox: 0600 whatever the umask, never over another file, and nothing left half made", () => {
  const db = household();
  const path = db.location()!;
  db.close();
  const inbox = join(dir, "inbox-umask");
  const umask = process.umask(0);
  try {
    const one = addToInbox(sampleBatch(), inbox, new Date("2026-12-17T10:00:00Z"));
    const two = addToInbox(sampleBatch(), inbox, new Date("2026-12-17T10:00:00Z"));
    assert.notEqual(one.name, two.name);
    assert.match(one.name, /^added-20261217T100000Z-[0-9a-f]{8}\.json$/);
    for (const name of readdirSync(inbox)) assert.equal(statSync(join(inbox, name)).mode & 0o777, 0o600, name);
    assert.equal(statSync(inbox).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(inbox).sort(), [one.name, two.name].sort());
  } finally {
    process.umask(umask);
  }
  assert.throws(() => addToInbox(sampleBatch(), join(dir, "no-such-folder", "inbox")), /There is no database there yet/);
  assert.throws(() => addToInbox(sampleBatch() + " ".repeat(MAX_BATCH_BYTES), inbox), /larger than 16 MB\. Send it as several batches\. Nothing was added/);
  assert.equal(readdirSync(inbox).length, 2);
  assert.ok(path);
});

test("fin import and fin category-map import take - for standard input, and it reads the same as the file", () => {
  const csv = "Date,Description,Amount\n2026-11-02,Example Grocer,-42.10\n2026-11-03,Example Pay,1200.00\n";
  const byFile = household(), byStdin = household();
  const [fileDb, stdinDb] = [byFile.location()!, byStdin.location()!];
  byFile.close(); byStdin.close();
  const file = join(dir, "stdin.csv");
  writeFileSync(file, csv);
  const a = finWith(fileDb, ["import", "Checking", file], "");
  const b = finWith(stdinDb, ["import", "Checking", "-"], csv);
  assert.deepEqual([a.status, b.status], [0, 0], a.stderr + b.stderr);
  assert.equal(b.stdout, a.stdout);
  const rowsOf = (path: string) => { const db = openDb(path); try { return txns(db); } finally { db.close(); } };
  assert.equal(rowsOf(stdinDb).length, 2);
  assert.deepEqual(rowsOf(stdinDb), rowsOf(fileDb));
  const tooBig = finWith(stdinDb, ["import", "Checking", "-"], "x".repeat(8 * 1024 * 1024 + 1));
  assert.equal(tooBig.status, 1);
  assert.match(tooBig.stderr, /larger than 8 MB\. Nothing was done/);
  assert.equal(rowsOf(stdinDb).length, 2);

  const mapped = finWith(stdinDb, ["category-map", "import", "-"], JSON.stringify({ PETS: "Example Pets" }));
  assert.deepEqual([mapped.status, mapped.stderr], [0, ""]);
  assert.match(mapped.stdout, /^1 mapping added, 0 already set here and kept\./);
});

import { utimesSync } from "node:fs";

test("fin inbox add makes the inbox this user's alone again, writes all of a batch, and clears away only its own old leftovers", () => {
  const db = household();
  const path = db.location()!;
  db.close();
  const inbox = join(dir, "inbox-tidy");
  rmSync(inbox, { recursive: true, force: true });
  mkdirSync(inbox, { mode: 0o755 });
  chmodSync(inbox, 0o755);
  const hours = (n: number) => new Date(Date.now() - n * 3_600_000);
  const plant = (name: string, age: number, how: "file" | "folder" | "link" = "file") => {
    const at = join(inbox, name);
    if (how === "folder") mkdirSync(at);
    else if (how === "link") symlinkSync("/nonexistent", at);
    else writeFileSync(at, "{ half");
    if (how !== "link") utimesSync(at, hours(age), hours(age));
  };
  plant(".adding-0123456789ab.partial", 2);                    // stopped half way, long ago: goes
  plant(".adding-ba9876543210.partial", 0.25);                 // may still be going: stays
  plant(".adding-short.partial", 2);                           // not a name it makes: stays
  plant("held.json.partial", 2);                               // not its own: stays
  plant(".adding-aaaaaaaaaaaa.partial", 2, "folder");          // not a file: stays
  plant(".adding-bbbbbbbbbbbb.partial", 2, "link");            // not a file: stays

  // Text in more than one byte a character, so what is written is counted in bytes.
  const text = sampleBatch((b) => { b.transactions[0].description = "Café ☕ Example Grocer"; });
  const { name } = addToInbox(text, inbox);
  assert.equal(statSync(inbox).mode & 0o777, 0o700);
  assert.deepEqual(readFileSync(join(inbox, name)), Buffer.from(text, "utf8"));
  assert.deepEqual(readdirSync(inbox).sort(), [".adding-aaaaaaaaaaaa.partial", ".adding-ba9876543210.partial", ".adding-bbbbbbbbbbbb.partial", ".adding-short.partial", "held.json.partial", name].sort());
  assert.ok(path);
});
